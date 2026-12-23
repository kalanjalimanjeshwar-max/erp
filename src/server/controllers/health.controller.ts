import { Request, Response } from 'express';
import { checkPostgresHealth, PostgresHealthOptions } from '../db/health.js';
import { ReadinessResponse, HealthResponse } from '../../shared/types.js';
import { APP_VERSION } from '../../shared/constants.js';
import { BackupStorageRootConfig } from '../services/backup-storage.service.js';
import { RestoreReconcilerService } from '../services/restore-reconciler.service.js';

const processStartTime = Date.now();

export interface ReadinessCheckOptions extends PostgresHealthOptions {
  storageConfig?: BackupStorageRootConfig;
}

export class HealthController {
  /**
   * GET /api/health
   * Liveness probe: Returns process health, uptime, and version
   */
  static getHealth(_req: Request, res: Response<HealthResponse>): void {
    const uptimeSeconds = Math.floor((Date.now() - processStartTime) / 1000);
    res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSeconds,
      environment: process.env.NODE_ENV || 'development',
      version: APP_VERSION,
    });
  }

  /**
   * GET /api/ready
   * Readiness probe: Checks real PostgreSQL database connectivity AND restore crash-recovery reconciliation.
   * Returns 200 ONLY when PostgreSQL is connected AND restore reconciliation is READY with zero
   * unresolved or corrupt journals; returns 503 Service Unavailable otherwise.
   */
  static async getReadiness(_req: Request, res: Response<ReadinessResponse>): Promise<void> {
    return HealthController.executeReadiness(_req, res);
  }

  static async executeReadiness(
    _req: Request,
    res: Response<ReadinessResponse>,
    options?: ReadinessCheckOptions
  ): Promise<void> {
    const postgresCheck = await checkPostgresHealth(options);
    const dbConnected = postgresCheck.status === 'connected';

    const reconciliationStatus = dbConnected
      ? await RestoreReconcilerService.evaluateReadiness({
          prismaClient: options?.client,
          storageConfig: options?.storageConfig,
          attemptReconcileIfNotReady: true,
        })
      : RestoreReconcilerService.getReadinessStatus();

    const isReady = dbConnected && reconciliationStatus.ready;
    const reconciliationCheckStatus =
      reconciliationStatus.state === 'READY' && reconciliationStatus.ready
        ? 'ready'
        : reconciliationStatus.state === 'DB_UNAVAILABLE'
          ? 'db_unavailable'
          : reconciliationStatus.state === 'BLOCKED'
            ? 'blocked'
            : 'pending';

    let details: string;
    if (!dbConnected) {
      details = `PostgreSQL connection check failed: ${postgresCheck.error || 'Unavailable'}. Action required: Ensure PostgreSQL is running and DATABASE_URL is reachable.`;
    } else if (!reconciliationStatus.ready) {
      details =
        reconciliationStatus.lastError ||
        `Restore crash-recovery reconciliation is not ready (state=${reconciliationStatus.state}, unresolved=${reconciliationStatus.unresolvedJournalCount}, corrupt=${reconciliationStatus.corruptJournalCount}).`;
    } else {
      details = 'All dependencies are operational and accepting requests.';
    }

    const response: ReadinessResponse = {
      status: isReady ? 'ready' : 'not_ready',
      timestamp: new Date().toISOString(),
      checks: {
        postgres: postgresCheck,
        ...(reconciliationStatus.enforced
          ? {
              restoreReconciliation: {
                status: reconciliationCheckStatus,
                unresolvedJournalCount: reconciliationStatus.unresolvedJournalCount,
                corruptJournalCount: reconciliationStatus.corruptJournalCount,
                ...(reconciliationStatus.lastError ? { details: reconciliationStatus.lastError } : {}),
              },
            }
          : {}),
      },
      details,
    };

    res.status(isReady ? 200 : 503).json(response);
  }
}
