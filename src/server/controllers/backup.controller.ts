import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response, NextFunction } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { prisma as defaultPrisma } from '../db/client.js';
import {
  MAX_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  BackupScryptParams,
} from '../security/backup-crypto.service.js';
import {
  BackupService,
  BackupHistoryEntry,
  BackupRetentionPolicy,
  safeLogBackupAudit,
  sanitizeLogTextNoPaths,
} from '../services/backup.service.js';
import { BackupStorageRootConfig, BackupStorageService } from '../services/backup-storage.service.js';
import {
  BackupUploadStagingService,
  buildContentDispositionAttachment,
  resolveMaxBackupUploadBytes,
} from '../services/backup-upload-staging.service.js';
import { RestoreService, RestoreExecutionResult } from '../services/restore.service.js';
import { RestoreValidationSummary } from '../services/restore-validator.service.js';
import { RestoreReconcilerService } from '../services/restore-reconciler.service.js';
import type {
  BackupHistoryItemDto,
  BackupListResponseDto,
  BackupUploadVerificationResponseDto,
  CreateBackupApiResponseDto,
  PruneBackupsResponseDto,
  RestoreExecutionResponseDto,
  RestorePreviewSummaryDto,
  VerifyServerBackupResponseDto,
} from '../../shared/types.js';

const createBackupSchema = z.object({
  passphrase: z
    .string()
    .min(
      MIN_BACKUP_PASSPHRASE_LENGTH,
      `Backup passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    )
    .max(MAX_BACKUP_PASSPHRASE_LENGTH, 'Backup passphrase is too long.'),
  notes: z.string().max(500).optional().nullable(),
  pinned: z.boolean().optional(),
});

const passphraseOnlySchema = z.object({
  passphrase: z
    .string()
    .min(1, 'Backup passphrase is required.')
    .max(MAX_BACKUP_PASSPHRASE_LENGTH, 'Backup passphrase is too long.'),
});

const restoreExistingJsonSchema = z.object({
  passphrase: z
    .string()
    .min(1, 'Backup passphrase is required.')
    .max(MAX_BACKUP_PASSPHRASE_LENGTH, 'Backup passphrase is too long.'),
  safetyBackupPassphrase: z
    .string()
    .min(
      MIN_BACKUP_PASSPHRASE_LENGTH,
      `Safety backup passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    )
    .max(MAX_BACKUP_PASSPHRASE_LENGTH, 'Safety backup passphrase is too long.')
    .optional(),
  confirmReplaceExisting: z.literal(true, {
    message: 'Explicit restore confirmation (confirmReplaceExisting: true) is required.',
  }),
  confirmCompanyCode: z.string().min(1, 'Target company code confirmation is required.').max(64),
});

const pruneBackupsSchema = z.object({
  maxCount: z.number().int().min(1).max(365).optional(),
  maxAgeDays: z.number().int().min(1).max(3650).optional(),
  maxTotalBytes: z.number().int().min(1).optional(),
  minKeepCount: z.number().int().min(1).max(100).optional(),
});

function resolveDeps(req: Request): {
  db: PrismaClient;
  storageConfig?: BackupStorageRootConfig;
  maxUploadBytes?: number;
  testKdfOverride?: Partial<BackupScryptParams>;
} {
  const locals = (req.app?.locals || {}) as {
    prismaClient?: PrismaClient;
    backupStorageConfig?: BackupStorageRootConfig;
    backupMaxUploadBytes?: number;
    backupKdfParamsOverride?: Partial<BackupScryptParams>;
  };
  return {
    db: locals.prismaClient ?? defaultPrisma,
    storageConfig: locals.backupStorageConfig,
    maxUploadBytes: locals.backupMaxUploadBytes,
    testKdfOverride:
      process.env.NODE_ENV === 'test' ? locals.backupKdfParamsOverride : undefined,
  };
}

function buildActor(req: Request) {
  return {
    companyId: req.user!.companyId,
    userId: req.user!.userId,
    role: req.user!.role,
    ipAddress: req.ip || req.socket?.remoteAddress || null,
    userAgent: req.get('User-Agent') || null,
    correlationId: req.correlationId || null,
  };
}

function toHistoryDto(entry: BackupHistoryEntry): BackupHistoryItemDto {
  return {
    backupId: entry.backupId,
    companyId: entry.companyId,
    companyCode: entry.companyCode,
    fileName: entry.fileName,
    archiveSizeBytes: entry.archiveSizeBytes,
    archiveSha256: entry.archiveSha256,
    createdAt: entry.createdAt,
    createdByUserId: entry.createdByUserId,
    triggerType: entry.triggerType,
    status: entry.status,
    encryptionMode: entry.encryptionMode,
    schemaVersion: entry.schemaVersion,
    migrationCount: entry.migrationCount,
    totalRows: entry.totalRows,
    fileCount: entry.fileCount,
    totalFileBytes: entry.totalFileBytes,
    pinned: entry.pinned,
    notes: entry.notes ?? null,
    lastVerifiedAt: entry.lastVerifiedAt ?? null,
    errorSummary: entry.errorSummary ?? null,
    existsOnDisk: entry.existsOnDisk,
  };
}

export function toRestorePreviewDto(summary: RestoreValidationSummary): RestorePreviewSummaryDto {
  return {
    valid: true,
    backupId: summary.backupId,
    companyId: summary.companyId,
    companyCode: summary.companyCode,
    companyName: summary.companyName,
    createdAt: summary.createdAt,
    archiveSha256: summary.archiveSha256,
    schemaVersion: summary.schemaVersion,
    migrationCount: summary.migrationCount,
    modelCount: summary.modelCount,
    totalRows: summary.totalRows,
    tableCounts: { ...summary.tableCounts },
    fileCount: summary.fileCount,
    totalFileBytes: summary.totalFileBytes,
    bankSecretCount: summary.bankSecretCount,
    activeSuperAdminCount: summary.activeSuperAdminCount,
    warnings: [...summary.warnings],
  };
}

export function toRestoreExecutionDto(result: RestoreExecutionResult): RestoreExecutionResponseDto {
  // Never expose absolute server filesystem paths (e.g., safetyBackupArchivePath) to API clients
  return {
    restoreId: result.restoreId,
    mode: result.mode,
    companyId: result.companyId,
    companyCode: result.companyCode,
    companyName: result.companyName,
    sourceBackupId: result.sourceBackupId,
    sourceArchiveSha256: result.sourceArchiveSha256,
    safetyBackupId: result.safetyBackupId,
    restoredModelCount: result.restoredModelCount,
    restoredRowCount: result.restoredRowCount,
    tableCounts: { ...result.tableCounts },
    filesRestoredCount: result.filesRestored.totalFiles,
    filesRestoredBytes: result.filesRestored.totalBytes,
    invalidatedUserSessions: result.invalidatedUserSessions,
    accountingVerified: result.accountingVerification.verified,
    completedAt: result.completedAt,
    requiresReauthentication: true,
  };
}

function resolveValidatedServerArchivePath(
  companyId: string,
  meta: { companyId: string; fileName: string; status: string },
  storageConfig?: BackupStorageRootConfig
): string {
  if (meta.companyId !== companyId) {
    const err = new Error('Access denied: backup does not belong to this company.');
    (err as { statusCode?: number; code?: string }).statusCode = 403;
    (err as { statusCode?: number; code?: string }).code = 'CROSS_COMPANY_ACCESS_DENIED';
    throw err;
  }
  if (meta.status !== 'COMPLETED' || !meta.fileName) {
    const err = new Error('Only completed backups with an archive file can be restored.');
    (err as { statusCode?: number; code?: string }).statusCode = 400;
    (err as { statusCode?: number; code?: string }).code = 'BACKUP_NOT_RESTORABLE';
    throw err;
  }
  return BackupStorageService.getBackupArchivePath(companyId, meta.fileName, storageConfig);
}

export class BackupController {
  /**
   * GET /api/backups
   */
  static async list(
    req: Request,
    res: Response<BackupListResponseDto>,
    next: NextFunction
  ): Promise<void> {
    try {
      const { db, storageConfig, maxUploadBytes } = resolveDeps(req);
      const entries = await BackupService.listBackups(req.user!.companyId, {
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        backups: entries.map(toHistoryDto),
        maxUploadBytes: resolveMaxBackupUploadBytes(maxUploadBytes),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/backups
   */
  static async create(
    req: Request,
    res: Response<CreateBackupApiResponseDto>,
    next: NextFunction
  ): Promise<void> {
    try {
      const parsed = createBackupSchema.parse(req.body);
      const { db, storageConfig, testKdfOverride } = resolveDeps(req);
      const result = await BackupService.createBackup({
        companyId: req.user!.companyId,
        passphrase: parsed.passphrase,
        triggerType: 'MANUAL',
        pinned: parsed.pinned ?? false,
        notes: parsed.notes ?? null,
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
        kdfParamsOverride: testKdfOverride,
      });

      const meta = result.backup;
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({
        backup: {
          backupId: meta.backupId,
          companyId: meta.companyId,
          companyCode: meta.companyCode,
          fileName: meta.fileName,
          archiveSizeBytes: meta.archiveSizeBytes,
          archiveSha256: meta.archiveSha256,
          createdAt: meta.createdAt,
          createdByUserId: meta.createdByUserId,
          triggerType: meta.triggerType,
          status: meta.status,
          encryptionMode: meta.encryptionMode,
          schemaVersion: meta.schemaVersion,
          migrationCount: meta.migrationCount,
          totalRows: meta.totalRows,
          fileCount: meta.fileCount,
          totalFileBytes: meta.totalFileBytes,
          pinned: meta.pinned,
          notes: meta.notes ?? null,
          lastVerifiedAt: meta.lastVerifiedAt ?? null,
          errorSummary: meta.errorSummary ?? null,
          existsOnDisk: true,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET / HEAD /api/backups/:backupId/download
   * - `HEAD`: validates authorization, readiness, company ownership, and archive integrity
   *   metadata without opening a read stream or emitting download audit records.
   * - `GET`: streams the original encrypted `.coreerp-backup` directly from disk via
   *   `BackupService.getBackupStream()`. Emits exactly ONE terminal audit event
   *   (`BACKUP_DOWNLOADED`, `BACKUP_DOWNLOAD_ABORTED`, or `BACKUP_DOWNLOAD_FAILED`).
   */
  static async download(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { db, storageConfig } = resolveDeps(req);
      const companyId = req.user!.companyId;
      const backupId = String(req.params.backupId || '').trim();
      const actor = buildActor(req);

      if (req.method === 'HEAD') {
        const meta = await BackupService.getBackupDownloadMetadata({
          companyId,
          backupId,
          actor,
          storageConfig,
          prismaClient: db,
        });
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', buildContentDispositionAttachment(meta.fileName));
        res.setHeader('Content-Length', String(meta.contentLength));
        if (meta.sha256) {
          res.setHeader('X-Backup-SHA256', meta.sha256);
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.status(200).end();
        return;
      }

      const opened = await BackupService.getBackupStream({
        companyId,
        backupId,
        actor,
        storageConfig,
        prismaClient: db,
      });

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', buildContentDispositionAttachment(opened.fileName));
      res.setHeader('Content-Length', String(opened.contentLength));
      if (opened.sha256) {
        res.setHeader('X-Backup-SHA256', opened.sha256);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      let bytesSent = 0;
      let reqAborted = false;
      let resClosedEarly = false;
      let sourceStreamError: unknown = null;
      let auditFailureError: unknown = null;
      let firstFailureKind: 'source' | 'audit' | 'abort' | null = null;
      let terminalOutcomeRecorded = false;

      const recordTerminalAuditOnce = async (params: {
        action: 'BACKUP_DOWNLOADED' | 'BACKUP_DOWNLOAD_ABORTED' | 'BACKUP_DOWNLOAD_FAILED';
        severity: 'INFO' | 'WARN';
        stage: 'COMPLETED' | 'ABORTED' | 'FAILED';
        errorCode?: string;
        errorSummary?: string;
      }): Promise<boolean> => {
        if (terminalOutcomeRecorded) {
          return true;
        }
        terminalOutcomeRecorded = true;
        const persisted = await safeLogBackupAudit(
          {
            companyId,
            userId: actor.userId,
            action: params.action,
            entity: 'CompanyBackup',
            entityId: backupId,
            severity: params.severity,
            correlationId: opened.correlationId,
            ipAddress: actor.ipAddress,
            userAgent: actor.userAgent,
            metadata: {
              backupId,
              fileName: opened.fileName,
              archiveSizeBytes: opened.contentLength,
              archiveSha256: opened.sha256,
              bytesSent,
              stage: params.stage,
              ...(params.errorCode ? { errorCode: params.errorCode } : {}),
              ...(params.errorSummary ? { errorSummary: params.errorSummary } : {}),
            },
          },
          db,
          { operation: `download.${params.stage.toLowerCase()}Audit`, companyId, backupId }
        );
        if (!persisted && params.action === 'BACKUP_DOWNLOADED') {
          terminalOutcomeRecorded = false;
        }
        return persisted;
      };

      // Hold back only the final 1 byte (copied so the read chunk slab can be GC'd immediately)
      // and flush the BACKUP_DOWNLOADED audit write inside Transform.flush() BEFORE releasing
      // the final byte and ending the HTTP response. This guarantees any HTTP client observing
      // download completion sees a persisted BACKUP_DOWNLOADED record with zero post-response race.
      let heldLastByte: Buffer | null = null;
      const byteCounter = new Transform({
        transform(chunk, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length === 0) {
            callback();
            return;
          }
          if (heldLastByte !== null) {
            this.push(heldLastByte);
            bytesSent += heldLastByte.length;
          }
          if (buf.length === 1) {
            heldLastByte = Buffer.from(buf);
            callback();
            return;
          }
          const head = buf.subarray(0, buf.length - 1);
          this.push(head);
          bytesSent += head.length;
          heldLastByte = Buffer.from(buf.subarray(buf.length - 1));
          callback();
        },
        flush(callback) {
          if (reqAborted || resClosedEarly || sourceStreamError !== null || res.destroyed) {
            heldLastByte = null;
            callback();
            return;
          }
          const previousBytesSent = bytesSent;
          if (heldLastByte !== null) {
            bytesSent += heldLastByte.length;
          }
          void (async () => {
            try {
              const auditPersisted = await recordTerminalAuditOnce({
                action: 'BACKUP_DOWNLOADED',
                severity: 'INFO',
                stage: 'COMPLETED',
              });

              if (reqAborted || resClosedEarly || sourceStreamError !== null || res.destroyed) {
                bytesSent = previousBytesSent;
                heldLastByte = null;
                if (this.destroyed) {
                  callback();
                } else {
                  callback(
                    Object.assign(new Error('Backup download interrupted before completion.'), {
                      code: firstFailureKind === 'source' ? 'STREAM_ERROR' : 'CLIENT_ABORTED',
                    })
                  );
                }
                return;
              }

              if (!auditPersisted) {
                bytesSent = previousBytesSent;
                heldLastByte = null;
                const auditErr = Object.assign(
                  new Error('Mandatory BACKUP_DOWNLOADED audit persistence failed.'),
                  { code: 'BACKUP_AUDIT_WRITE_FAILED' }
                );
                auditFailureError = auditErr;
                if (firstFailureKind === null) {
                  firstFailureKind = 'audit';
                }
                if (this.destroyed) {
                  callback();
                } else {
                  callback(auditErr);
                }
                return;
              }

              if (heldLastByte !== null && !this.destroyed) {
                this.push(heldLastByte);
              }
              heldLastByte = null;
              callback();
            } catch (flushErr) {
              bytesSent = previousBytesSent;
              heldLastByte = null;
              const err =
                flushErr instanceof Error
                  ? flushErr
                  : new Error('Unexpected failure persisting BACKUP_DOWNLOADED audit.');
              auditFailureError = err;
              if (firstFailureKind === null) {
                firstFailureKind = 'audit';
              }
              if (this.destroyed) {
                callback();
              } else {
                callback(err);
              }
            }
          })();
        },
      });
      const onSourceError = (err: unknown) => {
        sourceStreamError = err;
        if (firstFailureKind === null) {
          firstFailureKind = 'source';
        }
      };
      const onReqAborted = () => {
        reqAborted = true;
        if (firstFailureKind === null) {
          firstFailureKind = 'abort';
        }
      };
      const onResClose = () => {
        if (!res.writableEnded) {
          resClosedEarly = true;
          if (firstFailureKind === null) {
            firstFailureKind = 'abort';
          }
        }
      };

      // Register source error listener before pipeline() so server read failures (e.g. EIO)
      // are captured before pipeline tears down the HTTP socket and fires req.aborted / res.close.
      opened.stream.once('error', onSourceError);
      req.once('aborted', onReqAborted);
      res.once('close', onResClose);

      try {
        await pipeline(opened.stream, byteCounter, res);
        if (reqAborted || resClosedEarly || !res.writableEnded) {
          await recordTerminalAuditOnce({
            action: 'BACKUP_DOWNLOAD_ABORTED',
            severity: 'WARN',
            stage: 'ABORTED',
            errorCode: 'CLIENT_ABORTED',
            errorSummary: 'Client disconnected before download completed.',
          });
        } else {
          await recordTerminalAuditOnce({
            action: 'BACKUP_DOWNLOADED',
            severity: 'INFO',
            stage: 'COMPLETED',
          });
        }
      } catch (streamErr) {
        opened.stream.destroy();
        const isSourceFailure = firstFailureKind === 'source';
        const isAuditFailure = firstFailureKind === 'audit';
        const effectiveErr = isSourceFailure
          ? (sourceStreamError ?? streamErr)
          : isAuditFailure
            ? (auditFailureError ?? streamErr)
            : streamErr;
        const errCode = String((effectiveErr as NodeJS.ErrnoException)?.code || 'STREAM_ERROR');
        const isClientAbort =
          !isSourceFailure &&
          !isAuditFailure &&
          (firstFailureKind === 'abort' ||
            reqAborted ||
            resClosedEarly ||
            errCode === 'ERR_STREAM_PREMATURE_CLOSE' ||
            errCode === 'ECONNRESET' ||
            errCode === 'EPIPE');

        if (isClientAbort) {
          await recordTerminalAuditOnce({
            action: 'BACKUP_DOWNLOAD_ABORTED',
            severity: 'WARN',
            stage: 'ABORTED',
            errorCode: errCode === 'STREAM_ERROR' ? 'CLIENT_ABORTED' : errCode,
            errorSummary: 'Client disconnected before backup stream completed.',
          });
        } else {
          const safeSummary = sanitizeLogTextNoPaths(
            effectiveErr instanceof Error
              ? effectiveErr.message
              : 'Backup download stream failed.'
          );
          await recordTerminalAuditOnce({
            action: 'BACKUP_DOWNLOAD_FAILED',
            severity: 'WARN',
            stage: 'FAILED',
            errorCode: errCode,
            errorSummary: safeSummary,
          });
        }

        if (!res.headersSent) {
          throw streamErr;
        }
        // Headers already flushed; destroy response so HTTP clients never interpret a
        // truncated or un-audited stream as a completed download.
        if (!res.destroyed) {
          res.destroy();
        }
      } finally {
        byteCounter.destroy();
        opened.stream.removeListener('error', onSourceError);
        req.removeListener('aborted', onReqAborted);
        res.removeListener('close', onResClose);
      }
    } catch (err) {
      if (req.method === 'HEAD' && !res.headersSent) {
        const errCode = (err as { code?: string })?.code;
        if (typeof errCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(errCode)) {
          res.setHeader('X-Error-Code', errCode);
        }
      }
      next(err);
    }
  }

  /**
   * POST /api/backups/:backupId/verify
   */
  static async verify(
    req: Request,
    res: Response<VerifyServerBackupResponseDto>,
    next: NextFunction
  ): Promise<void> {
    try {
      const parsed = passphraseOnlySchema.parse(req.body);
      const { db, storageConfig } = resolveDeps(req);
      const backupId = String(req.params.backupId || '').trim();
      const result = await BackupService.verifyBackup({
        companyId: req.user!.companyId,
        backupId,
        passphrase: parsed.passphrase,
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        valid: result.valid,
        backupId,
        companyId: req.user!.companyId,
        archiveSha256: result.archiveSha256,
        verifiedAt: new Date().toISOString(),
        entryCount: result.verifiedEntryCount,
        totalUncompressedBytes: result.uncompressedBytes,
        schemaVersion: result.header.schemaVersion,
        migrationCount: result.header.migrationCount,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * DELETE /api/backups/:backupId
   */
  static async delete(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { db, storageConfig } = resolveDeps(req);
      const backupId = String(req.params.backupId || '').trim();
      const allowPinned = req.query.allowPinned === 'true';
      const result = await BackupService.deleteBackup({
        companyId: req.user!.companyId,
        backupId,
        allowPinned,
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/backups/prune
   */
  static async prune(
    req: Request,
    res: Response<PruneBackupsResponseDto>,
    next: NextFunction
  ): Promise<void> {
    try {
      const policy = pruneBackupsSchema.parse(req.body ?? {}) as BackupRetentionPolicy;
      const { db, storageConfig } = resolveDeps(req);
      const result = await BackupService.pruneRetention({
        companyId: req.user!.companyId,
        policy,
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/backups/:backupId/restore-preview
   * Validates an existing company-scoped server backup without modifying the DB or files.
   */
  static async previewServerRestore(
    req: Request,
    res: Response<{ valid: true; preview: RestorePreviewSummaryDto }>,
    next: NextFunction
  ): Promise<void> {
    try {
      const parsed = passphraseOnlySchema.parse(req.body);
      const { db, storageConfig } = resolveDeps(req);
      const companyId = req.user!.companyId;
      const backupId = BackupStorageService.assertValidUuid(
        String(req.params.backupId || '').trim(),
        'backupId'
      );

      await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, storageConfig);

      const meta = await BackupStorageService.readBackupMetadata(
        companyId,
        backupId,
        storageConfig
      );
      if (!meta) {
        const err = new Error(`Backup "${backupId}" was not found for this company.`);
        (err as { statusCode?: number; code?: string }).statusCode = 404;
        (err as { statusCode?: number; code?: string }).code = 'BACKUP_NOT_FOUND';
        throw err;
      }

      const archivePath = resolveValidatedServerArchivePath(companyId, meta, storageConfig);
      const summary = await RestoreService.validateBackupForRestore({
        mode: 'EXISTING_COMPANY',
        actor: buildActor(req),
        archivePath,
        passphrase: parsed.passphrase,
        expectedCompanyId: companyId,
        requireActiveSuperAdmin: true,
        prismaClient: db,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        valid: true,
        preview: toRestorePreviewDto(summary),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/backups/:backupId/restore
   * Restores an existing company from a server-side backup using Phase 11C RestoreService.
   */
  static async restoreServerBackup(
    req: Request,
    res: Response<RestoreExecutionResponseDto>,
    next: NextFunction
  ): Promise<void> {
    try {
      const parsed = restoreExistingJsonSchema.parse(req.body);
      const { db, storageConfig, testKdfOverride } = resolveDeps(req);
      const companyId = req.user!.companyId;
      const backupId = BackupStorageService.assertValidUuid(
        String(req.params.backupId || '').trim(),
        'backupId'
      );

      await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, storageConfig);

      const meta = await BackupStorageService.readBackupMetadata(
        companyId,
        backupId,
        storageConfig
      );
      if (!meta) {
        const err = new Error(`Backup "${backupId}" was not found for this company.`);
        (err as { statusCode?: number; code?: string }).statusCode = 404;
        (err as { statusCode?: number; code?: string }).code = 'BACKUP_NOT_FOUND';
        throw err;
      }

      const archivePath = resolveValidatedServerArchivePath(companyId, meta, storageConfig);
      const result = await RestoreService.restoreExistingCompany({
        targetCompanyId: companyId,
        archivePath,
        passphrase: parsed.passphrase,
        safetyBackupPassphrase: parsed.safetyBackupPassphrase,
        confirmReplaceExisting: parsed.confirmReplaceExisting,
        confirmCompanyCode: parsed.confirmCompanyCode.trim().toUpperCase(),
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
        kdfParamsOverride: testKdfOverride,
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(toRestoreExecutionDto(result));
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/backups/verify-upload
   * Streams a locally stored `.coreerp-backup` into isolated staging, verifies integrity,
   * company ownership, schema compatibility, and passphrase WITHOUT touching DB or live files,
   * then deletes the temporary upload immediately.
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
      const companyId = req.user!.companyId;

      await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, storageConfig);
      BackupUploadStagingService.assertUploadStagingReady(storageConfig, {
        gateEnforced: RestoreReconcilerService.isStartupGateEnforced(),
      });

      staged = await BackupUploadStagingService.streamMultipartBackupUpload(req, {
        storageConfig,
        maxFileBytes: maxUploadBytes,
      });

      const passphrase = passphraseOnlySchema.parse({
        passphrase: staged.fields.passphrase || '',
      }).passphrase;

      await staged.setPhase('VERIFYING');
      const summary = await RestoreService.validateBackupForRestore({
        mode: 'EXISTING_COMPANY',
        actor: buildActor(req),
        archivePath: staged.tempFilePath,
        passphrase,
        expectedCompanyId: companyId,
        requireActiveSuperAdmin: true,
        prismaClient: db,
      });

      await safeLogBackupAudit(
        {
          companyId,
          userId: req.user!.userId,
          action: 'BACKUP_UPLOAD_VERIFIED',
          entity: 'CompanyBackup',
          entityId: summary.backupId,
          severity: 'INFO',
          correlationId: req.correlationId || `backup-upload-verify-${summary.backupId.slice(0, 8)}`,
          ipAddress: req.ip || req.socket?.remoteAddress || null,
          userAgent: req.get('User-Agent') || null,
          metadata: {
            backupId: summary.backupId,
            fileName: staged.originalFileName,
            archiveSizeBytes: staged.sizeBytes,
            archiveSha256: staged.sha256,
            totalRows: summary.totalRows,
            fileCount: summary.fileCount,
          },
        },
        db,
        { operation: 'verifyUpload.audit', companyId, backupId: summary.backupId }
      );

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
   * POST /api/backups/restore-upload
   * Streams a locally stored `.coreerp-backup` into isolated staging and restores the
   * authenticated SuperAdmin's company via Phase 11C `RestoreService.restoreExistingCompany()`.
   * Temp upload is always closed and deleted before the HTTP response is sent.
   */
  static async restoreUpload(
    req: Request,
    res: Response<RestoreExecutionResponseDto>,
    next: NextFunction
  ): Promise<void> {
    let staged: Awaited<ReturnType<typeof BackupUploadStagingService.streamMultipartBackupUpload>> | null =
      null;
    let responseBody: RestoreExecutionResponseDto;
    try {
      const { db, storageConfig, maxUploadBytes, testKdfOverride } = resolveDeps(req);
      const companyId = req.user!.companyId;

      await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, storageConfig);
      BackupUploadStagingService.assertUploadStagingReady(storageConfig, {
        gateEnforced: RestoreReconcilerService.isStartupGateEnforced(),
      });

      staged = await BackupUploadStagingService.streamMultipartBackupUpload(req, {
        storageConfig,
        maxFileBytes: maxUploadBytes,
      });

      const confirmReplace = staged.fields.confirmReplaceExisting === 'true';
      const parsed = restoreExistingJsonSchema.parse({
        passphrase: staged.fields.passphrase || '',
        safetyBackupPassphrase: staged.fields.safetyBackupPassphrase || undefined,
        confirmReplaceExisting: confirmReplace,
        confirmCompanyCode: staged.fields.confirmCompanyCode || '',
      });

      await staged.setPhase('RESTORING');
      const result = await RestoreService.restoreExistingCompany({
        targetCompanyId: companyId,
        archivePath: staged.tempFilePath,
        passphrase: parsed.passphrase,
        safetyBackupPassphrase: parsed.safetyBackupPassphrase,
        confirmReplaceExisting: parsed.confirmReplaceExisting,
        confirmCompanyCode: parsed.confirmCompanyCode.trim().toUpperCase(),
        actor: buildActor(req),
        storageConfig,
        prismaClient: db,
        kdfParamsOverride: testKdfOverride,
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
