import { Request, Response } from 'express';
import { checkPostgresHealth, PostgresHealthOptions } from '../db/health.js';
import { ReadinessResponse, HealthResponse } from '../../shared/types.js';
import { APP_VERSION } from '../../shared/constants.js';
import { BackupStorageRootConfig } from '../services/backup-storage.service.js';
import { BackupUploadStagingService } from '../services/backup-upload-staging.service.js';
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
   * Readiness probe: Checks real PostgreSQL database connectivity, restore crash-recovery
   * reconciliation, AND upload staging readiness.
   * Returns 200 ONLY when all enforced checks are ready; returns 503 Service Unavailable otherwise.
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

    const shouldCheckUploadStaging = reconciliationStatus.enforced;
    let uploadStagingState = BackupUploadStagingService.getUploadStagingReadiness(
      options?.storageConfig
    );
    if (
      shouldCheckUploadStaging &&
      dbConnected &&
      reconciliationStatus.ready &&
      !uploadStagingState.ready &&
      uploadStagingState.retryable &&
      uploadStagingState.lastErrorCode !== null
    ) {
      uploadStagingState = await BackupUploadStagingService.retryStartupCleanupIfNotReady(
        options?.storageConfig
      );
    }

    const uploadStagingReady =
      (!shouldCheckUploadStaging && uploadStagingState.lastErrorCode === null) ||
      uploadStagingState.ready;
    const uploadStagingStatus: 'ready' | 'pending' | 'retrying' | 'blocked' =
      uploadStagingState.ready
        ? 'ready'
        : uploadStagingState.lastErrorCode === 'SYMLINK_REJECTED' || !uploadStagingState.retryable
          ? 'blocked'
          : uploadStagingState.lastErrorCode
            ? 'retrying'
            : 'pending';

    const isReady = dbConnected && reconciliationStatus.ready && uploadStagingReady;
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
    } else if (!uploadStagingReady) {
      details =
        uploadStagingStatus === 'blocked'
          ? `Backup upload staging is blocked (${uploadStagingState.lastErrorCode || 'SYMLINK_REJECTED'}). Operator verification required.`
          : `Backup upload staging cleanup is not yet ready (status=${uploadStagingStatus}, error=${uploadStagingState.lastErrorCode || 'pending'}). Uploads remain fail-closed while recovery retries.`;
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
        ...(shouldCheckUploadStaging || uploadStagingState.lastErrorCode !== null
          ? {
              uploadStaging: {
                status: uploadStagingStatus,
                lastErrorCode: uploadStagingState.lastErrorCode,
                attemptCount: uploadStagingState.attemptCount,
                ...(uploadStagingState.lastErrorCode
                  ? {
                      details:
                        uploadStagingStatus === 'blocked'
                          ? 'Upload staging failed security validation and requires operator remediation.'
                          : 'Upload staging cleanup is retrying automatically; upload endpoints remain fail-closed (503).',
                    }
                  : {}),
              },
            }
          : {}),
      },
      details,
    };

    res.status(isReady ? 200 : 503).json(response);
  }
}
