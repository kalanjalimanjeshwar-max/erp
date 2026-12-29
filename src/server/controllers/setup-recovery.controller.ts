import type { Request, Response, NextFunction } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../db/client.js';
import { MAX_BACKUP_PASSPHRASE_LENGTH } from '../security/backup-crypto.service.js';
import { BackupStorageRootConfig } from '../services/backup-storage.service.js';
import { BackupUploadStagingService } from '../services/backup-upload-staging.service.js';
import { RestoreService } from '../services/restore.service.js';
import { RestoreReconcilerService } from '../services/restore-reconciler.service.js';
import { SetupService } from '../services/setup.service.js';
import { toRestoreExecutionDto, toRestorePreviewDto } from './backup.controller.js';
import type {
  BackupUploadVerificationResponseDto,
  RestoreExecutionResponseDto,
} from '../../shared/types.js';

const freshVerifyFieldsSchema = z.object({
  passphrase: z
    .string()
    .min(1, 'Backup passphrase is required.')
    .max(MAX_BACKUP_PASSPHRASE_LENGTH, 'Backup passphrase is too long.'),
});

function resolveDeps(req: Request): {
  db: PrismaClient;
  storageConfig?: BackupStorageRootConfig;
  maxUploadBytes?: number;
} {
  const locals = (req.app?.locals || {}) as {
    prismaClient?: PrismaClient;
    backupStorageConfig?: BackupStorageRootConfig;
    backupMaxUploadBytes?: number;
  };
  return {
    db: locals.prismaClient ?? defaultPrisma,
    storageConfig: locals.backupStorageConfig,
    maxUploadBytes: locals.backupMaxUploadBytes,
  };
}

/**
 * Ensures the ERP installation is genuinely fresh (connected DB, ZERO companies, ZERO SuperAdmins)
 * before accepting any uploaded recovery archive bytes.
 */
async function assertFreshInstallationPrecondition(db: PrismaClient): Promise<void> {
  // When using the default Prisma client, delegate to SetupService.getSetupStatus()
  if (db === defaultPrisma) {
    const status = await SetupService.getSetupStatus();
    if (!status.databaseConnected) {
      const err = new Error('PostgreSQL database is currently unreachable.');
      (err as { statusCode?: number; code?: string }).statusCode = 503;
      (err as { statusCode?: number; code?: string }).code = 'DATABASE_UNREACHABLE';
      throw err;
    }
    if (status.hasCompany || status.hasSuperAdmin || !status.isSetupRequired) {
      const err = new Error(
        'Fresh-installation recovery is locked because a company or Super Admin already exists. Sign in as Super Admin to restore from Backup & Restore.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'SETUP_ALREADY_INITIALIZED';
      throw err;
    }
    return;
  }

  // Test/injected DB path: verify exact same zero-company & zero-SuperAdmin invariant
  const [companyCount, superAdminCount] = await Promise.all([
    db.company.count(),
    db.user.count({ where: { role: 'SUPER_ADMIN' } }),
  ]);
  if (companyCount > 0 || superAdminCount > 0) {
    const err = new Error(
      'Fresh-installation recovery is locked because a company or Super Admin already exists. Sign in as Super Admin to restore from Backup & Restore.'
    );
    (err as { statusCode?: number; code?: string }).statusCode = 409;
    (err as { statusCode?: number; code?: string }).code = 'SETUP_ALREADY_INITIALIZED';
    throw err;
  }
}

export class SetupRecoveryController {
  /**
   * POST /api/setup/recovery/verify-upload
   * Streams and validates a local `.coreerp-backup` for fresh-install recovery
   * WITHOUT modifying PostgreSQL or promoting any files.
   */
  static async verifyUpload(
    req: Request,
    res: Response<BackupUploadVerificationResponseDto>,
    next: NextFunction
  ): Promise<void> {
    let staged: Awaited<ReturnType<typeof BackupUploadStagingService.streamMultipartBackupUpload>> | null =
      null;
    let responseBody: BackupUploadVerificationResponseDto;
    try {
      const { db, storageConfig, maxUploadBytes } = resolveDeps(req);
      await RestoreReconcilerService.assertReadyForBackupOrRestore(undefined, storageConfig);
      BackupUploadStagingService.assertUploadStagingReady(storageConfig, {
        gateEnforced: RestoreReconcilerService.isStartupGateEnforced(),
      });
      await assertFreshInstallationPrecondition(db);

      staged = await BackupUploadStagingService.streamMultipartBackupUpload(req, {
        storageConfig,
        maxFileBytes: maxUploadBytes,
      });

      const { passphrase } = freshVerifyFieldsSchema.parse({
        passphrase: staged.fields.passphrase || '',
      });

      await staged.setPhase('VERIFYING');
      const summary = await RestoreService.validateBackupForRestore({
        mode: 'FRESH_INSTALL',
        archivePath: staged.tempFilePath,
        passphrase,
        requireActiveSuperAdmin: true,
        prismaClient: db,
      });

      responseBody = {
        valid: true,
        fileName: staged.originalFileName,
        archiveSizeBytes: staged.sizeBytes,
        archiveSha256: staged.sha256,
        preview: toRestorePreviewDto(summary),
      };
    } catch (err) {
      if (staged) {
        const toClean = staged;
        staged = null;
        await toClean.cleanup();
      }
      next(err);
      return;
    } finally {
      if (staged) {
        const toClean = staged;
        staged = null;
        await toClean.cleanup();
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(responseBody);
  }

  /**
   * POST /api/setup/recovery/restore
   * Streams a local `.coreerp-backup` into isolated staging and restores the fresh ERP
   * installation via Phase 11C `RestoreService.restoreFreshInstallation()`.
   */
  static async restore(
    req: Request,
    res: Response<RestoreExecutionResponseDto>,
    next: NextFunction
  ): Promise<void> {
    let staged: Awaited<ReturnType<typeof BackupUploadStagingService.streamMultipartBackupUpload>> | null =
      null;
    let responseBody: RestoreExecutionResponseDto;
    try {
      const { db, storageConfig, maxUploadBytes } = resolveDeps(req);
      await RestoreReconcilerService.assertReadyForBackupOrRestore(undefined, storageConfig);
      BackupUploadStagingService.assertUploadStagingReady(storageConfig, {
        gateEnforced: RestoreReconcilerService.isStartupGateEnforced(),
      });
      await assertFreshInstallationPrecondition(db);

      staged = await BackupUploadStagingService.streamMultipartBackupUpload(req, {
        storageConfig,
        maxFileBytes: maxUploadBytes,
      });

      const { passphrase } = freshVerifyFieldsSchema.parse({
        passphrase: staged.fields.passphrase || '',
      });
      if (staged.fields.confirmFreshInstallRecovery !== 'true') {
        const err = new Error(
          'Explicit confirmation (confirmFreshInstallRecovery: true) is required before restoring a fresh installation.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'CONFIRMATION_REQUIRED';
        throw err;
      }

      await staged.setPhase('RESTORING');
      const result = await RestoreService.restoreFreshInstallation({
        archivePath: staged.tempFilePath,
        passphrase,
        confirmFreshInstallRecovery: true,
        actorMeta: {
          ipAddress: req.ip || req.socket?.remoteAddress || null,
          userAgent: req.get('User-Agent') || null,
          correlationId: req.correlationId || null,
        },
        storageConfig,
        prismaClient: db,
      });

      responseBody = toRestoreExecutionDto(result);
    } catch (err) {
      if (staged) {
        const toClean = staged;
        staged = null;
        await toClean.cleanup();
      }
      next(err);
      return;
    } finally {
      if (staged) {
        const toClean = staged;
        staged = null;
        await toClean.cleanup();
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(responseBody);
  }
}
