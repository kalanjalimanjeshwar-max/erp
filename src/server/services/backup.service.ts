import crypto from 'node:crypto';
import fs from 'node:fs';
import { Prisma, PrismaClient, Role } from '@prisma/client';
import { prisma as defaultPrisma } from '../db/client.js';
import { BRANDING_ASSETS_SETTING_KEY } from '../../shared/branding.js';
import { AuditService, sanitizeSensitiveText } from './audit.service.js';
import {
  ArchiveVerificationResult,
  BackupArchiveLimits,
  BackupCryptoError,
  BackupCryptoService,
  BackupEncryptionMode,
  BackupScryptParams,
  DEFAULT_BACKUP_ARCHIVE_LIMITS,
  validateBackupPassphrase,
} from '../security/backup-crypto.service.js';
import { BackupSecretBridge } from '../security/backup-secret-bridge.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
  EXCLUDED_GLOBAL_MODELS,
  fetchScopedModelRows,
  rowsToNdjsonBuffer,
} from './backup-schema-registry.js';
import {
  BackupRecordStatus,
  BackupStorageError,
  BackupStorageRootConfig,
  BackupStorageService,
  BackupTriggerType,
  StoredBackupMetadata,
} from './backup-storage.service.js';
import { RestoreReconcilerService } from './restore-reconciler.service.js';

/**
 * CoreERP Company-Scoped Backup Service (Phase 11B)
 *
 * Implements:
 *   - `createBackup`
 *   - `listBackups`
 *   - `getBackupStream`
 *   - `verifyBackup`
 *   - `deleteBackup`
 *   - `pruneRetention`
 *
 * Zero-Migration Persistence Strategy:
 *   - Bounded backup history metadata is stored in existing `CompanySetting` (`BACKUP_HISTORY_V1`).
 *   - Encrypted archives + sidecar metadata live in `/app/storage/backups/<companyId>/`.
 *   - Immutable lifecycle audit events are persisted in existing `AuditLog` via `AuditService`.
 *
 * Concurrency & Consistency:
 *   - In-process per-company mutual exclusion + PostgreSQL company-scoped transaction advisory lock
 *     (`pg_try_advisory_xact_lock`) inside a `REPEATABLE READ, READ ONLY` snapshot transaction.
 *   - Zero plaintext backup files are ever written to disk.
 *   - Failures are never silent: failed attempts record a sanitized `FAILED` history entry and
 *     emit a `CRITICAL` `BACKUP_FAILED` `AuditLog` record before re-throwing.
 */

export const BACKUP_HISTORY_SETTING_KEY = 'BACKUP_HISTORY_V1';
export const MAX_BACKUP_HISTORY_ENTRIES = 100;
const SNAPSHOT_TX_MAX_WAIT_MS = 10_000;
const SNAPSHOT_TX_TIMEOUT_MS = 120_000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BackupActorContext {
  companyId: string;
  userId: string;
  role: Role;
  ipAddress?: string | null;
  userAgent?: string | null;
  correlationId?: string | null;
}

export interface CreateBackupParams {
  companyId: string;
  passphrase: string;
  triggerType?: BackupTriggerType;
  encryptionMode?: BackupEncryptionMode;
  pinned?: boolean;
  notes?: string | null;
  actor: BackupActorContext;
  verifyReceiptHashes?: boolean;
  limits?: Partial<BackupArchiveLimits>;
  kdfParamsOverride?: Partial<BackupScryptParams>;
  storageConfig?: BackupStorageRootConfig;
  prismaClient?: PrismaClient;
  /** Internal reentrant exclusive lock token issued by `BackupService.withExclusiveCompanyLock`. */
  exclusiveLockToken?: symbol;
}

export interface CompanyStateWatermark {
  version: 1;
  companyId: string;
  companyCode: string;
  companyUpdatedAt: string;
  totalRows: number;
  modelDigest: string;
  filesDigest: string;
  capturedAt: string;
}

export interface CreateBackupResult {
  backup: StoredBackupMetadata;
  archivePath: string;
  companyWatermark: CompanyStateWatermark;
}

export interface BackupHistoryEntry {
  backupId: string;
  companyId: string;
  companyCode: string;
  fileName: string | null;
  archiveSizeBytes: number;
  archiveSha256: string | null;
  createdAt: string;
  createdByUserId: string | null;
  triggerType: BackupTriggerType;
  status: BackupRecordStatus;
  encryptionMode: BackupEncryptionMode;
  schemaVersion: string;
  migrationCount: number;
  totalRows: number;
  fileCount: number;
  totalFileBytes: number;
  pinned: boolean;
  notes?: string | null;
  lastVerifiedAt?: string | null;
  errorSummary?: string | null;
  existsOnDisk?: boolean;
}

export interface BackupRetentionPolicy {
  /** Maximum number of completed non-pinned backups to retain (default: 14) */
  maxCount?: number;
  /** Maximum age in days for completed non-pinned backups (default: 30) */
  maxAgeDays?: number;
  /** Maximum combined disk size in bytes for completed non-pinned backups (optional) */
  maxTotalBytes?: number;
  /** Minimum number of completed backups to ALWAYS preserve (default: 1, cannot be < 1) */
  minKeepCount?: number;
  /** Optional reference clock for deterministic testing */
  now?: Date;
}

export interface PruneRetentionResult {
  companyId: string;
  evaluatedCount: number;
  deletedBackupIds: string[];
  freedBytes: number;
  retainedCount: number;
  cleanedTempFiles: number;
}

export type BackupServiceErrorCode =
  | 'COMPANY_NOT_FOUND'
  | 'BACKUP_IN_PROGRESS'
  | 'BACKUP_LOCK_UNAVAILABLE'
  | 'BACKUP_NOT_FOUND'
  | 'BACKUP_PINNED'
  | 'CROSS_COMPANY_ACCESS_DENIED'
  | 'UNAUTHORIZED_BACKUP_ACCESS'
  | 'INVALID_POLICY';

export class BackupServiceError extends Error {
  public readonly code: BackupServiceErrorCode;
  public readonly statusCode: number;

  constructor(code: BackupServiceErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'BackupServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Computes a deterministic pair of signed 32-bit integers for PostgreSQL
 * `pg_try_advisory_xact_lock(int4, int4)` scoped exclusively to one company.
 */
export function computeCompanyBackupAdvisoryLockKeys(companyId: string): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(`coreerp_company_backup_lock:v1:${companyId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function computeCompanyBackupHistoryLockKeys(companyId: string): [number, number] {
  const digest = crypto
    .createHash('sha256')
    .update(`coreerp_company_backup_history_lock:v1:${companyId}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

function filterRowsForCompanyWatermark(
  modelName: string,
  rows: Record<string, unknown>[]
): Record<string, unknown>[] {
  if (modelName === 'CompanySetting') {
    return rows.filter((row) => row.key !== BACKUP_HISTORY_SETTING_KEY);
  }
  if (modelName === 'AuditLog') {
    // Exclude BackupService's own lifecycle telemetry entries written after the safety backup
    // snapshot so the safety backup + verification does not invalidate its own watermark.
    return rows.filter((row) => row.entity !== 'CompanyBackup');
  }
  return rows;
}

function updateCompanyWatermarkModelHasher(
  hasher: crypto.Hash,
  modelName: string,
  rawRows: Record<string, unknown>[]
): number {
  const filtered = filterRowsForCompanyWatermark(modelName, rawRows);
  hasher.update(`${modelName}:${filtered.length}\n`, 'utf8');
  if (filtered.length > 0) {
    hasher.update(rowsToNdjsonBuffer(filtered));
  }
  hasher.update('\0', 'utf8');
  return filtered.length;
}

function computeFilesDigestFromDescriptors(
  entries: ReadonlyArray<{ path: string; byteLength: number; sha256: string }>
): string {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const hash = crypto.createHash('sha256');
  for (const entry of sorted) {
    hash.update(`${entry.path}|${entry.byteLength}|${entry.sha256}\n`, 'utf8');
  }
  return hash.digest('hex');
}

async function computeCompanyFilesWatermarkDigest(
  companyId: string,
  storageConfig?: BackupStorageRootConfig
): Promise<string> {
  // Reuse the EXACT same directory scanning, filename filtering (skipping dotfiles, `_`-prefixed
  // files, and unsafe names), and fail-closed symlink rejection as `BackupService.createBackup()`.
  const collectedFiles = await BackupStorageService.collectCompanyFilesForBackup({
    companyId,
    config: storageConfig,
    verifyExpectedHashes: false,
  });

  const descriptors: Array<{ path: string; byteLength: number; sha256: string }> = [];
  for (const file of collectedFiles) {
    const sha256 = await BackupStorageService.computeFileSha256(file.diskPath);
    descriptors.push({
      path: file.archivePath,
      byteLength: file.byteLength,
      sha256,
    });
  }
  return computeFilesDigestFromDescriptors(descriptors);
}

/**
 * Computes a deterministic cryptographic watermark of a company's business database rows (all 47
 * models, excluding host-local `BACKUP_HISTORY_V1` and `CompanyBackup` audit entries) and live
 * storage files (`receipts` + `branding`) inside an active PostgreSQL transaction.
 *
 * Used to detect any concurrent modification between the pre-restore safety backup snapshot and
 * the destructive restore transaction (`409 CONCURRENT_MODIFICATION_DETECTED`).
 */
export async function computeCompanyStateWatermarkInTx(
  tx: Prisma.TransactionClient,
  companyId: string,
  storageConfig?: BackupStorageRootConfig
): Promise<CompanyStateWatermark | null> {
  const txRecord = tx as unknown as Record<string, unknown>;
  const exportedParentIds = new Map<string, Set<string>>();
  const modelHasher = crypto.createHash('sha256');
  let totalRows = 0;

  const companyDescriptor = BACKUP_COMPANY_MODELS[0];
  const companyRows = await fetchScopedModelRows({
    tx: txRecord,
    descriptor: companyDescriptor,
    companyId,
    exportedParentIds,
  });
  if (companyRows.length === 0) {
    return null;
  }

  const companyCode = String(companyRows[0].code || '');
  const companyUpdatedRaw = companyRows[0].updatedAt;
  const companyUpdatedAt =
    companyUpdatedRaw instanceof Date
      ? companyUpdatedRaw.toISOString()
      : String(companyUpdatedRaw || '');

  totalRows += updateCompanyWatermarkModelHasher(
    modelHasher,
    companyDescriptor.modelName,
    companyRows
  );

  for (let i = 1; i < BACKUP_COMPANY_MODELS.length; i += 1) {
    const descriptor = BACKUP_COMPANY_MODELS[i];
    const delegate = txRecord[descriptor.delegateName] as
      | { findMany?: unknown }
      | undefined;
    if (
      (!delegate || typeof delegate.findMany !== 'function') &&
      process.env.NODE_ENV === 'test'
    ) {
      totalRows += updateCompanyWatermarkModelHasher(modelHasher, descriptor.modelName, []);
      continue;
    }
    const rows = await fetchScopedModelRows({
      tx: txRecord,
      descriptor,
      companyId,
      exportedParentIds,
    });
    totalRows += updateCompanyWatermarkModelHasher(modelHasher, descriptor.modelName, rows);
  }

  const filesDigest = await computeCompanyFilesWatermarkDigest(companyId, storageConfig);

  return {
    version: 1,
    companyId,
    companyCode,
    companyUpdatedAt,
    totalRows,
    modelDigest: modelHasher.digest('hex'),
    filesDigest,
    capturedAt: new Date().toISOString(),
  };
}

function extractValidatedReceiptFileName(companyId: string, storageKey: string): string {
  const trimmed = storageKey.trim();
  const expectedPrefix = `${companyId}/`;
  if (
    !trimmed.startsWith(expectedPrefix) ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    throw new BackupStorageError(
      'PATH_TRAVERSAL',
      `ExpenseClaimAttachment storageKey "${trimmed}" violates company storage prefix containment.`,
      400
    );
  }
  const remainder = trimmed.slice(expectedPrefix.length);
  if (!remainder || remainder.includes('/')) {
    throw new BackupStorageError(
      'PATH_TRAVERSAL',
      `ExpenseClaimAttachment storageKey "${trimmed}" contains an invalid file segment.`,
      400
    );
  }
  return remainder;
}

function resolveBrandingExtension(mimeType: unknown): string | null {
  if (typeof mimeType !== 'string') return null;
  const clean = mimeType.split(';')[0].trim().toLowerCase();
  if (clean === 'image/png') return 'png';
  if (clean === 'image/jpeg' || clean === 'image/jpg' || clean === 'image/pjpeg') return 'jpg';
  if (clean === 'image/webp') return 'webp';
  return null;
}

function extractExpectedBrandingFiles(
  companyId: string,
  settingValue: string,
  expectedFiles: Set<string>,
  expectedHashes: Map<string, string>
): void {
  if (!settingValue.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(settingValue);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const state = parsed as Record<string, unknown>;
  for (const slot of ['logo', 'seal', 'signature', 'paymentQr']) {
    const item = state[slot];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const asset = item as Record<string, unknown>;
    if (asset.status !== 'ACTIVE') continue;
    if (asset.companyId && asset.companyId !== companyId) continue;
    const assetId = typeof asset.id === 'string' ? asset.id.trim() : '';
    const ext = resolveBrandingExtension(asset.mimeType);
    if (!assetId || !ext) continue;
    const binaryName = `${assetId}.${ext}`;
    const metaName = `${assetId}.meta.json`;
    expectedFiles.add(binaryName);
    expectedFiles.add(metaName);
    if (typeof asset.sha256Hash === 'string' && asset.sha256Hash.trim().length === 64) {
      expectedHashes.set(binaryName, asset.sha256Hash.trim());
    }
  }
}

function sanitizeBackupErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Strip any accidental credential URI or envelope-looking string
  return raw
    .replace(/(postgresql|postgres):\/\/[^@\s]+@/gi, '$1://***:***@')
    .replace(/enc:v\d+:[^\s'"]+/gi, '[ENCRYPTED_ENVELOPE]')
    .slice(0, 500);
}

/**
 * Redacts secrets, credentials, passphrases, 64-hex keys, and absolute filesystem paths
 * before writing structured operational warning telemetry.
 */
export function sanitizeLogTextNoPaths(input: string): string {
  return sanitizeSensitiveText(input)
    .replace(
      /\b(passphrase|password|secret|token|apikey|api_key|bank_encryption_key|encryption_key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[REDACTED]'
    )
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[REDACTED_PATH]')
    .replace(/[A-Za-z]:\\[A-Za-z0-9._\\-]+/g, '[REDACTED_PATH]')
    .slice(0, 300);
}

/**
 * Persists a backup/download/upload audit entry without allowing an audit-store outage
 * to interrupt the primary operation, while emitting structured, sanitized warning telemetry
 * instead of suppressing failures silently.
 */
export async function safeLogBackupAudit(
  entry: Parameters<typeof AuditService.log>[0],
  db: PrismaClient | Prisma.TransactionClient,
  context: { operation: string; companyId?: string | null; backupId?: string | null }
): Promise<boolean> {
  try {
    await AuditService.log(entry, db);
    return true;
  } catch (err) {
    const errCode = (err as { code?: string })?.code;
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      JSON.stringify({
        event: 'BACKUP_AUDIT_WRITE_FAILED',
        operation: context.operation,
        action: entry.action,
        companyId: context.companyId ?? entry.companyId ?? null,
        backupId: context.backupId ?? entry.entityId ?? null,
        errorCode: typeof errCode === 'string' ? errCode.slice(0, 64) : 'AUDIT_WRITE_ERROR',
        message: sanitizeLogTextNoPaths(rawMsg),
        timestamp: new Date().toISOString(),
      })
    );
    return false;
  }
}

function toHistoryEntry(
  meta: StoredBackupMetadata,
  existsOnDisk: boolean
): BackupHistoryEntry {
  return {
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
    existsOnDisk,
  };
}

function resolveEnvArchiveLimits(overrides?: Partial<BackupArchiveLimits>): BackupArchiveLimits {
  const envMaxMb = Number(process.env.BACKUP_MAX_ARCHIVE_MB);
  const maxArchiveBytes =
    Number.isFinite(envMaxMb) && envMaxMb >= 1
      ? Math.floor(envMaxMb * 1024 * 1024)
      : DEFAULT_BACKUP_ARCHIVE_LIMITS.maxArchiveBytes;
  return {
    ...DEFAULT_BACKUP_ARCHIVE_LIMITS,
    maxArchiveBytes,
    ...overrides,
  };
}

export class BackupService {
  /** In-process per-company exclusive write locks (companyId -> owner token). */
  private static readonly activeCompanyLocks = new Map<string, symbol>();
  /** In-process per-company shared read/verify reference counts (verifyBackup, getBackupStream). */
  private static readonly activeCompanyReads = new Map<string, number>();

  static isCompanyBackupActive(companyId: string): boolean {
    return this.activeCompanyLocks.has(companyId);
  }

  private static acquireInProcessLock(companyId: string, providedToken?: symbol): {
    token: symbol;
    ownedByCaller: boolean;
  } {
    if (providedToken !== undefined) {
      const currentOwner = this.activeCompanyLocks.get(companyId);
      if (currentOwner !== providedToken) {
        throw new BackupServiceError(
          'BACKUP_IN_PROGRESS',
          'Provided exclusive company lock token is invalid or no longer active.',
          409
        );
      }
      return { token: providedToken, ownedByCaller: true };
    }

    const activeReads = this.activeCompanyReads.get(companyId) ?? 0;
    if (this.activeCompanyLocks.has(companyId) || activeReads > 0) {
      throw new BackupServiceError(
        'BACKUP_IN_PROGRESS',
        'A backup operation is already in progress for this company. Please wait for it to finish.',
        409
      );
    }
    const token = Symbol(`company-lock:${companyId}`);
    this.activeCompanyLocks.set(companyId, token);
    return { token, ownedByCaller: false };
  }

  private static releaseInProcessLock(companyId: string, token: symbol, ownedByCaller: boolean): void {
    if (ownedByCaller) {
      return;
    }
    if (this.activeCompanyLocks.get(companyId) === token) {
      this.activeCompanyLocks.delete(companyId);
    }
  }

  /**
   * Executes a critical company-scoped operation (e.g., RestoreService) under the exact same
   * in-process exclusive lock used by BackupService, passing a scoped reentrant `lockToken`
   * so nested safety-backup and verification steps can execute within ONE continuous exclusive
   * lock span while blocking all external concurrent backup/delete/prune/verify/stream calls.
   */
  static async withExclusiveCompanyLock<T>(
    companyId: string,
    fn: (lockToken: symbol) => Promise<T>
  ): Promise<T> {
    const safeCompanyId = BackupStorageService.assertValidUuid(companyId, 'companyId');
    const lease = this.acquireInProcessLock(safeCompanyId);
    try {
      return await fn(lease.token);
    } finally {
      this.releaseInProcessLock(safeCompanyId, lease.token, lease.ownedByCaller);
    }
  }

  private static acquireCompanyReadLease(companyId: string, exclusiveLockToken?: symbol): boolean {
    if (exclusiveLockToken !== undefined) {
      if (this.activeCompanyLocks.get(companyId) !== exclusiveLockToken) {
        throw new BackupServiceError(
          'BACKUP_IN_PROGRESS',
          'Provided exclusive company lock token is invalid or no longer active.',
          409
        );
      }
      return false;
    }
    if (this.activeCompanyLocks.has(companyId)) {
      throw new BackupServiceError(
        'BACKUP_IN_PROGRESS',
        'Cannot read or verify backups while a backup write, delete, or prune operation is in progress for this company.',
        409
      );
    }
    this.activeCompanyReads.set(companyId, (this.activeCompanyReads.get(companyId) ?? 0) + 1);
    return true;
  }

  private static releaseCompanyReadLease(companyId: string, acquiredLease: boolean): void {
    if (!acquiredLease) {
      return;
    }
    const current = this.activeCompanyReads.get(companyId) ?? 0;
    if (current <= 1) {
      this.activeCompanyReads.delete(companyId);
    } else {
      this.activeCompanyReads.set(companyId, current - 1);
    }
  }

  /**
   * Fail-closed service-level RBAC + tenant isolation + live DB active SUPER_ADMIN verification
   * enforced across every BackupService entry point independent of route middleware.
   */
  private static async assertAuthorizedBackupActor(
    db: PrismaClient,
    targetCompanyId: string,
    actor: Partial<BackupActorContext> | null | undefined,
    operation: string
  ): Promise<BackupActorContext> {
    if (!actor || typeof actor !== 'object') {
      throw new BackupServiceError(
        'UNAUTHORIZED_BACKUP_ACCESS',
        `Access denied: authenticated SUPER_ADMIN actor is required for ${operation}.`,
        403
      );
    }

    if (actor.role !== 'SUPER_ADMIN') {
      throw new BackupServiceError(
        'UNAUTHORIZED_BACKUP_ACCESS',
        `Access denied: SUPER_ADMIN role is required for ${operation}.`,
        403
      );
    }

    if (!actor.companyId || actor.companyId !== targetCompanyId) {
      throw new BackupServiceError(
        'CROSS_COMPANY_ACCESS_DENIED',
        `Access denied: actor company does not match target company for ${operation}.`,
        403
      );
    }

    const actorUserId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
    if (!actorUserId || !UUID_REGEX.test(actorUserId)) {
      throw new BackupServiceError(
        'UNAUTHORIZED_BACKUP_ACCESS',
        `Access denied: valid SUPER_ADMIN userId is required for ${operation}.`,
        403
      );
    }

    const userDelegate = (db as unknown as {
      user?: {
        findUnique?: (args: {
          where: { id: string };
          select: { id: true; companyId: true; role: true; isActive: true };
        }) => Promise<{ id: string; companyId: string; role: Role; isActive: boolean } | null>;
      };
    })?.user;

    if (!userDelegate || typeof userDelegate.findUnique !== 'function') {
      throw new BackupServiceError(
        'UNAUTHORIZED_BACKUP_ACCESS',
        `Access denied: unable to verify live SUPER_ADMIN authorization against PostgreSQL for ${operation}.`,
        403
      );
    }

    const liveUser = await userDelegate.findUnique({
      where: { id: actorUserId },
      select: { id: true, companyId: true, role: true, isActive: true },
    });

    if (
      !liveUser ||
      liveUser.companyId !== targetCompanyId ||
      liveUser.role !== 'SUPER_ADMIN' ||
      liveUser.isActive !== true
    ) {
      throw new BackupServiceError(
        'UNAUTHORIZED_BACKUP_ACCESS',
        `Access denied: live database verification requires an active SUPER_ADMIN user belonging to the target company for ${operation}.`,
        403
      );
    }

    return {
      companyId: targetCompanyId,
      userId: actorUserId,
      role: 'SUPER_ADMIN',
      ipAddress: actor.ipAddress ?? null,
      userAgent: actor.userAgent ?? null,
      correlationId: actor.correlationId ?? null,
    };
  }

  /**
   * Creates a complete, encrypted, company-scoped `.coreerp-backup` archive containing:
   * - Consistent `REPEATABLE READ, READ ONLY` snapshot of all 47 company-scoped Prisma models
   * - Portable bank secrets bridge across all 4 encrypted DB surfaces
   * - Bundled `storage/receipts/<companyId>/` and `storage/branding/<companyId>/` files
   * - Authenticated header + SHA-256 manifest
   *
   * The PostgreSQL transaction advisory lock (`pg_try_advisory_xact_lock`) stays held across
   * database snapshotting, file verification/bundling, encrypted streaming, atomic archive
   * promotion, and sidecar metadata creation.
   */
  static async createBackup(params: CreateBackupParams): Promise<CreateBackupResult> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    const authorizedActor = await this.assertAuthorizedBackupActor(
      db,
      companyId,
      params.actor,
      'createBackup'
    );
    validateBackupPassphrase(params.passphrase);

    // Fail closed if startup reconciliation is pending or an unresolved restore journal exists
    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const triggerType: BackupTriggerType = params.triggerType || 'MANUAL';
    const encryptionMode: BackupEncryptionMode = params.encryptionMode || 'PASSPHRASE';
    const backupId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const correlationId = authorizedActor.correlationId || `backup-${backupId.slice(0, 8)}`;

    const lockLease = this.acquireInProcessLock(companyId, params.exclusiveLockToken);

    let tempArchivePath: string | null = null;
    let promotedArchivePath: string | null = null;
    let writtenMetaPath: string | null = null;
    let companyCodeForAudit = 'UNKNOWN';

    try {
      const [lockKey1, lockKey2] = computeCompanyBackupAdvisoryLockKeys(companyId);

      // Steps 1–5 execute inside a single REPEATABLE READ, READ ONLY transaction holding
      // the company-scoped PostgreSQL advisory lock continuously through archive promotion
      // and sidecar metadata creation.
      const { metadata, finalArchivePath, companyWatermark } = await db.$transaction(
        async (tx) => {
          const txRecord = tx as unknown as Record<string, unknown>;

          // Fail closed if raw SQL primitives are absent on the Prisma client
          if (typeof tx.$executeRawUnsafe !== 'function' || typeof tx.$queryRaw !== 'function') {
            throw new BackupServiceError(
              'BACKUP_LOCK_UNAVAILABLE',
              'Database transaction client does not support READ ONLY enforcement or PostgreSQL advisory locks.',
              503
            );
          }

          // Enforce PostgreSQL READ ONLY snapshot mode inside REPEATABLE READ transaction
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');

          // Acquire company-scoped transaction advisory lock (held until transaction commit/rollback)
          const lockRows = await tx.$queryRaw<Array<{ acquired: boolean }>>(
            Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockKey1}::int, ${lockKey2}::int) AS acquired`
          );
          const acquired = Array.isArray(lockRows) && lockRows[0]?.acquired === true;
          if (!acquired) {
            throw new BackupServiceError(
              'BACKUP_IN_PROGRESS',
              'Another backup or recovery operation currently holds the database lock for this company.',
              409
            );
          }

          const exportedParentIds = new Map<string, Set<string>>();
          const companyDescriptor = BACKUP_COMPANY_MODELS[0];
          const companyRows = await fetchScopedModelRows({
            tx: txRecord,
            descriptor: companyDescriptor,
            companyId,
            exportedParentIds,
          });
          if (companyRows.length === 0) {
            throw new BackupServiceError(
              'COMPANY_NOT_FOUND',
              `Company "${companyId}" was not found.`,
              404
            );
          }

          const companyCode = String(companyRows[0].code || 'COMPANY');
          const companyName = String(companyRows[0].name || 'Company');
          companyCodeForAudit = companyCode;

          // Only create the company backup directory AFTER confirming the company exists
          await BackupStorageService.ensureCompanyBackupDir(companyId, params.storageConfig);
          await BackupStorageService.cleanupStaleTempFiles(
            companyId,
            60 * 60 * 1000,
            params.storageConfig
          );

          const fileName = BackupStorageService.buildArchiveFileName(
            companyCode,
            backupId,
            createdAt
          );
          tempArchivePath = BackupStorageService.getTempArchivePath(
            companyId,
            backupId,
            params.storageConfig
          );
          const targetFinalArchivePath = BackupStorageService.getBackupArchivePath(
            companyId,
            fileName,
            params.storageConfig
          );

          const bankSecrets = BackupSecretBridge.createEmptyPayload(companyId);
          const expectedReceiptHashes = new Map<string, string>();
          const expectedBrandingFiles = new Set<string>();
          const expectedBrandingHashes = new Map<string, string>();
          const watermarkModelHasher = crypto.createHash('sha256');
          let watermarkTotalRows = 0;

          const archiveMetadata = {
            backupId,
            companyId,
            companyCode,
            companyName,
            createdAt,
            schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
            migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
            encryptionMode,
            exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
            excludedGlobalModels: EXCLUDED_GLOBAL_MODELS.map((m) => m.modelName),
            bankSecretCount: 0,
            kdfParamsOverride: params.kdfParamsOverride,
          };

          let secretsBufToZero: Buffer | null = null;
          let archiveWriteResult: Awaited<
            ReturnType<typeof BackupCryptoService.writeEncryptedArchive>
          >;
          try {
            // Stream each model sequentially (1 table in memory at a time) directly into gzip + AES-256-GCM
            archiveWriteResult = await BackupCryptoService.writeEncryptedArchive({
              outputPath: tempArchivePath,
              passphrase: params.passphrase,
              limits: resolveEnvArchiveLimits(params.limits),
              metadata: archiveMetadata,
              writeEntries: async (writer) => {
                watermarkTotalRows += updateCompanyWatermarkModelHasher(
                  watermarkModelHasher,
                  companyDescriptor.modelName,
                  companyRows
                );

                // Write Company root entry first
                const sanitizedCompanyRows = BackupSecretBridge.extractFromModelRows(
                  companyDescriptor.modelName,
                  companyRows,
                  bankSecrets
                );
                await writer.writeBufferEntry({
                  path: `db/${companyDescriptor.modelName}.ndjson`,
                  kind: 'database',
                  content: rowsToNdjsonBuffer(sanitizedCompanyRows),
                  rowCount: sanitizedCompanyRows.length,
                });

                // Stream remaining 46 company-scoped models one at a time in topological FK order
                for (let i = 1; i < BACKUP_COMPANY_MODELS.length; i += 1) {
                  const descriptor = BACKUP_COMPANY_MODELS[i];
                  let rows = await fetchScopedModelRows({
                    tx: txRecord,
                    descriptor,
                    companyId,
                    exportedParentIds,
                  });

                  if (descriptor.modelName === 'CompanySetting') {
                    // Extract active branding asset references before scrubbing host-local backup history
                    for (const row of rows) {
                      if (
                        row.key === BRANDING_ASSETS_SETTING_KEY &&
                        typeof row.value === 'string'
                      ) {
                        extractExpectedBrandingFiles(
                          companyId,
                          row.value,
                          expectedBrandingFiles,
                          expectedBrandingHashes
                        );
                      }
                    }
                    // Exclude host-local backup history metadata so portable backups do not carry
                    // stale source-server archive filenames into future target instances.
                    rows = rows.filter((row) => row.key !== BACKUP_HISTORY_SETTING_KEY);
                  }

                  watermarkTotalRows += updateCompanyWatermarkModelHasher(
                    watermarkModelHasher,
                    descriptor.modelName,
                    rows
                  );

                  if (descriptor.modelName === 'ExpenseClaimAttachment') {
                    for (const row of rows) {
                      const storageKey = typeof row.storageKey === 'string' ? row.storageKey : '';
                      const sha256Hash = typeof row.sha256Hash === 'string' ? row.sha256Hash : '';
                      if (storageKey) {
                        const fileName = extractValidatedReceiptFileName(companyId, storageKey);
                        expectedReceiptHashes.set(fileName, sha256Hash);
                      }
                    }
                  }

                  const sanitizedRows = BackupSecretBridge.extractFromModelRows(
                    descriptor.modelName,
                    rows,
                    bankSecrets
                  );

                  await writer.writeBufferEntry({
                    path: `db/${descriptor.modelName}.ndjson`,
                    kind: 'database',
                    content: rowsToNdjsonBuffer(sanitizedRows),
                    rowCount: sanitizedRows.length,
                  });
                }

                // Propagate exact extracted secret count into archive manifest metadata
                archiveMetadata.bankSecretCount = bankSecrets.secretCount;

                // Stream portable bank secrets ONLY inside the AES-256-GCM ciphertext stream
                const secretsBuf = Buffer.from(JSON.stringify(bankSecrets), 'utf8');
                secretsBufToZero = secretsBuf;
                // Clear in-memory decrypted secret map immediately after serialization
                for (const refKey of Object.keys(bankSecrets.secrets)) {
                  delete bankSecrets.secrets[refKey];
                }
                await writer.writeBufferEntry({
                  path: 'secrets/bank-secrets.json',
                  kind: 'secrets',
                  content: secretsBuf,
                });

                // Collect & validate company-owned receipts & branding files while DB lock is still held
                const bundledFiles = await BackupStorageService.collectCompanyFilesForBackup({
                  companyId,
                  config: params.storageConfig,
                  expectedReceiptHashes,
                  expectedBrandingFiles,
                  expectedBrandingHashes,
                  verifyExpectedHashes: params.verifyReceiptHashes !== false,
                });

                // Stream each company storage file directly from disk in bounded chunks (with O_NOFOLLOW & hash re-check)
                for (const file of bundledFiles) {
                  await writer.writeFileEntryFromDisk({
                    path: file.archivePath,
                    diskPath: file.diskPath,
                    byteLength: file.byteLength,
                    sourceArea: file.sourceArea,
                    expectedDbSha256: file.expectedDbSha256,
                  });
                }
              },
            });
          } finally {
            if (secretsBufToZero) {
              secretsBufToZero.fill(0);
              secretsBufToZero = null;
            }
            for (const refKey of Object.keys(bankSecrets.secrets)) {
              delete bankSecrets.secrets[refKey];
            }
          }

          // Reflect exact extracted bank secret count in metadata/manifest summary
          const exactBankSecretCount = bankSecrets.secretCount;

          // 4. Promote temp archive atomically without overwriting any existing archive
          await BackupStorageService.promoteTempArchiveNoOverwrite(
            tempArchivePath,
            targetFinalArchivePath
          );
          tempArchivePath = null;
          promotedArchivePath = targetFinalArchivePath;

          // 5. Write sidecar metadata file (strictly non-sensitive fields only)
          const builtMetadata: StoredBackupMetadata = {
            version: 1,
            backupId,
            companyId,
            companyCode,
            companyName,
            fileName,
            archiveSizeBytes: archiveWriteResult.archiveSizeBytes,
            archiveSha256: archiveWriteResult.archiveSha256,
            createdAt,
            createdByUserId: params.actor?.userId ?? null,
            triggerType,
            status: 'COMPLETED',
            encryptionMode,
            schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
            migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
            totalRows: archiveWriteResult.manifest.totalRows,
            tableCounts: archiveWriteResult.manifest.tableCounts,
            fileCount: archiveWriteResult.manifest.fileCount,
            totalFileBytes: archiveWriteResult.manifest.totalFileBytes,
            bankSecretCount: exactBankSecretCount,
            pinned: Boolean(params.pinned),
            notes: params.notes ? String(params.notes).slice(0, 500) : null,
            lastVerifiedAt: null,
            errorSummary: null,
          };

          writtenMetaPath = await BackupStorageService.writeBackupMetadata(builtMetadata, {
            allowUpdate: false,
            config: params.storageConfig,
          });

          const companyUpdatedRaw = companyRows[0].updatedAt;
          const companyUpdatedAt =
            companyUpdatedRaw instanceof Date
              ? companyUpdatedRaw.toISOString()
              : String(companyUpdatedRaw || '');
          const fileManifestEntries = archiveWriteResult.manifest.entries
            .filter((e) => e.kind === 'file')
            .map((e) => ({ path: e.path, byteLength: e.byteLength, sha256: e.sha256 }));
          const builtWatermark: CompanyStateWatermark = {
            version: 1,
            companyId,
            companyCode,
            companyUpdatedAt,
            totalRows: watermarkTotalRows,
            modelDigest: watermarkModelHasher.digest('hex'),
            filesDigest: computeFilesDigestFromDescriptors(fileManifestEntries),
            capturedAt: createdAt,
          };

          return {
            metadata: builtMetadata,
            finalArchivePath: targetFinalArchivePath,
            companyWatermark: builtWatermark,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          maxWait: SNAPSHOT_TX_MAX_WAIT_MS,
          timeout: SNAPSHOT_TX_TIMEOUT_MS,
        }
      );

      // 6. Atomically persist bounded backup metadata into CompanySetting (under history advisory lock)
      await this.upsertHistoryEntryInCompanySetting(
        db,
        companyId,
        toHistoryEntry(metadata, true)
      );

      // 7. Record immutable audit log event
      await AuditService.log(
        {
          companyId,
          userId: params.actor?.userId ?? null,
          action: 'BACKUP_CREATED',
          entity: 'CompanyBackup',
          entityId: backupId,
          severity: 'INFO',
          correlationId,
          ipAddress: params.actor?.ipAddress ?? null,
          userAgent: params.actor?.userAgent ?? null,
          metadata: {
            backupId,
            companyCode: metadata.companyCode,
            fileName: metadata.fileName,
            triggerType,
            encryptionMode,
            archiveSizeBytes: metadata.archiveSizeBytes,
            archiveSha256: metadata.archiveSha256,
            totalRows: metadata.totalRows,
            fileCount: metadata.fileCount,
            totalFileBytes: metadata.totalFileBytes,
            portableBankFieldCount: metadata.bankSecretCount,
            schemaVersion: metadata.schemaVersion,
            protectedFromPruning: metadata.pinned,
          },
        },
        db
      );

      return {
        backup: metadata,
        archivePath: finalArchivePath,
        companyWatermark,
      };
    } catch (err) {
      // Clean up any partial temp file AND any promoted archive/sidecar left behind by a
      // post-promotion failure (metadata write, history upsert, or audit failure).
      if (tempArchivePath) {
        await fs.promises.unlink(tempArchivePath).catch(() => undefined);
      }
      if (writtenMetaPath) {
        await fs.promises.unlink(writtenMetaPath).catch(() => undefined);
      }
      if (promotedArchivePath) {
        await fs.promises.unlink(promotedArchivePath).catch(() => undefined);
      }

      const safeSummary = sanitizeBackupErrorMessage(err);

      // Never fail silently: record failure in bounded CompanySetting history + CRITICAL AuditLog
      const failedHistoryEntry: BackupHistoryEntry = {
        backupId,
        companyId,
        companyCode: companyCodeForAudit,
        fileName: null,
        archiveSizeBytes: 0,
        archiveSha256: null,
        createdAt,
        createdByUserId: params.actor?.userId ?? null,
        triggerType,
        status: 'FAILED',
        encryptionMode,
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        totalRows: 0,
        fileCount: 0,
        totalFileBytes: 0,
        pinned: false,
        notes: params.notes ? String(params.notes).slice(0, 500) : null,
        lastVerifiedAt: null,
        errorSummary: safeSummary,
        existsOnDisk: false,
      };

      // Best-effort failure telemetry (only when company exists; never masks original error)
      if (!(err instanceof BackupServiceError && err.code === 'COMPANY_NOT_FOUND')) {
        await this.upsertHistoryEntryInCompanySetting(db, companyId, failedHistoryEntry).catch(
          () => undefined
        );
        await safeLogBackupAudit(
          {
            companyId,
            userId: params.actor?.userId ?? null,
            action: 'BACKUP_FAILED',
            entity: 'CompanyBackup',
            entityId: backupId,
            severity: 'CRITICAL',
            correlationId,
            ipAddress: params.actor?.ipAddress ?? null,
            userAgent: params.actor?.userAgent ?? null,
            metadata: {
              backupId,
              triggerType,
              encryptionMode,
              errorCode: (err as { code?: string })?.code || 'BACKUP_ERROR',
              errorSummary: safeSummary,
            },
          },
          db,
          { operation: 'createBackup.failureAudit', companyId, backupId }
        );
      }

      throw err;
    } finally {
      this.releaseInProcessLock(companyId, lockLease.token, lockLease.ownedByCaller);
    }
  }

  /**
   * Lists backups strictly scoped to `companyId`, reconciling bounded `CompanySetting`
   * history entries with on-disk sidecars in `/app/storage/backups/<companyId>/`.
   */
  static async listBackups(
    companyId: string,
    options: {
      actor: BackupActorContext;
      includeFailed?: boolean;
      storageConfig?: BackupStorageRootConfig;
      prismaClient?: PrismaClient;
    }
  ): Promise<BackupHistoryEntry[]> {
    const safeCompanyId = BackupStorageService.assertValidUuid(companyId, 'companyId');
    const db = options?.prismaClient || defaultPrisma;
    await this.assertAuthorizedBackupActor(db, safeCompanyId, options?.actor, 'listBackups');

    const [diskMetas, settingHistory] = await Promise.all([
      BackupStorageService.listCompanyBackupsOnDisk(safeCompanyId, options?.storageConfig),
      this.readHistoryFromCompanySetting(db, safeCompanyId),
    ]);

    const byId = new Map<string, BackupHistoryEntry>();

    // First populate from on-disk sidecars (authoritative for existing archives)
    for (const meta of diskMetas) {
      if (meta.companyId !== safeCompanyId) continue;
      let existsOnDisk = false;
      try {
        const archivePath = BackupStorageService.getBackupArchivePath(
          safeCompanyId,
          meta.fileName,
          options?.storageConfig
        );
        const st = await fs.promises.lstat(archivePath);
        existsOnDisk = st.isFile() && !st.isSymbolicLink();
      } catch {
        existsOnDisk = false;
      }
      byId.set(meta.backupId, toHistoryEntry(meta, existsOnDisk));
    }

    // Merge history entries from CompanySetting (e.g., FAILED attempts or archived records)
    for (const entry of settingHistory) {
      if (entry.companyId !== safeCompanyId) continue;
      if (!byId.has(entry.backupId)) {
        if (entry.status === 'FAILED' && options?.includeFailed === false) {
          continue;
        }
        byId.set(entry.backupId, { ...entry, existsOnDisk: false });
      }
    }

    const merged = Array.from(byId.values());
    merged.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return options?.includeFailed === false
      ? merged.filter((item) => item.status !== 'FAILED')
      : merged;
  }

  /**
   * Read-only metadata & containment preflight for `HEAD /api/backups/:backupId/download`.
   * Validates company ownership, readiness, sidecar presence, and non-symlink regular file
   * status WITHOUT opening the archive stream or recording a download audit event.
   */
  static async getBackupDownloadMetadata(params: {
    companyId: string;
    backupId: string;
    actor: BackupActorContext;
    storageConfig?: BackupStorageRootConfig;
    prismaClient?: PrismaClient;
  }): Promise<{
    meta: StoredBackupMetadata;
    fileName: string;
    contentLength: number;
    sha256: string;
  }> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    await this.assertAuthorizedBackupActor(
      db,
      companyId,
      params.actor,
      'getBackupDownloadMetadata'
    );
    const backupId = BackupStorageService.assertValidUuid(params.backupId, 'backupId');

    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const meta = await BackupStorageService.readBackupMetadata(
      companyId,
      backupId,
      params.storageConfig
    );
    if (!meta) {
      throw new BackupServiceError(
        'BACKUP_NOT_FOUND',
        `Backup "${backupId}" was not found for this company.`,
        404
      );
    }
    if (meta.companyId !== companyId) {
      throw new BackupServiceError(
        'CROSS_COMPANY_ACCESS_DENIED',
        'Access denied: backup does not belong to the requested company.',
        403
      );
    }
    if (meta.status !== 'COMPLETED' || !meta.fileName) {
      throw new BackupServiceError(
        'BACKUP_NOT_FOUND',
        'Requested backup archive is not available for download.',
        404
      );
    }

    const archivePath = BackupStorageService.getBackupArchivePath(
      companyId,
      meta.fileName,
      params.storageConfig
    );
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(archivePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new BackupServiceError(
          'BACKUP_NOT_FOUND',
          'Backup archive file was not found on storage.',
          404
        );
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BackupStorageError(
        'SYMLINK_REJECTED',
        'Backup archive target is not a regular file.',
        500
      );
    }

    return {
      meta,
      fileName: meta.fileName,
      contentLength: st.size,
      sha256: meta.archiveSha256,
    };
  }

  /**
   * Opens a bounded, company-isolated read stream for downloading an existing backup archive.
   * Logs `BACKUP_DOWNLOAD_INITIATED` only; stream consumers (e.g., `BackupController.download`)
   * emit the terminal `BACKUP_DOWNLOADED`, `BACKUP_DOWNLOAD_ABORTED`, or `BACKUP_DOWNLOAD_FAILED`
   * audit event once streaming finishes or terminates.
   */
  static async getBackupStream(params: {
    companyId: string;
    backupId: string;
    actor: BackupActorContext;
    storageConfig?: BackupStorageRootConfig;
    prismaClient?: PrismaClient;
  }): Promise<{
    stream: fs.ReadStream;
    meta: StoredBackupMetadata;
    fileName: string;
    contentLength: number;
    sha256: string;
    correlationId: string;
  }> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    const authorizedActor = await this.assertAuthorizedBackupActor(
      db,
      companyId,
      params.actor,
      'getBackupStream'
    );
    const backupId = BackupStorageService.assertValidUuid(params.backupId, 'backupId');
    const correlationId = authorizedActor.correlationId || `backup-dl-${backupId.slice(0, 8)}`;

    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const acquiredReadLease = this.acquireCompanyReadLease(companyId);
    let leaseReleased = false;
    const releaseOnce = () => {
      if (!leaseReleased) {
        leaseReleased = true;
        this.releaseCompanyReadLease(companyId, acquiredReadLease);
      }
    };

    try {
      const opened = await BackupStorageService.openBackupArchiveStream(
        companyId,
        backupId,
        params.storageConfig
      );

      if (opened.meta.companyId !== companyId) {
        opened.stream.destroy();
        throw new BackupServiceError(
          'CROSS_COMPANY_ACCESS_DENIED',
          'Access denied: backup does not belong to the requested company.',
          403
        );
      }

      opened.stream.once('close', releaseOnce);
      opened.stream.once('end', releaseOnce);
      opened.stream.once('error', releaseOnce);

      await safeLogBackupAudit(
        {
          companyId,
          userId: params.actor?.userId ?? null,
          action: 'BACKUP_DOWNLOAD_INITIATED',
          entity: 'CompanyBackup',
          entityId: backupId,
          severity: 'INFO',
          correlationId,
          ipAddress: params.actor?.ipAddress ?? null,
          userAgent: params.actor?.userAgent ?? null,
          metadata: {
            backupId,
            fileName: opened.meta.fileName,
            archiveSizeBytes: opened.sizeBytes,
            archiveSha256: opened.meta.archiveSha256,
            stage: 'INITIATED',
          },
        },
        db,
        { operation: 'getBackupStream.initiateAudit', companyId, backupId }
      );

      return {
        stream: opened.stream,
        meta: opened.meta,
        fileName: opened.meta.fileName,
        contentLength: opened.sizeBytes,
        sha256: opened.meta.archiveSha256,
        correlationId,
      };
    } catch (err) {
      releaseOnce();
      throw err;
    }
  }

  /**
   * Cryptographically verifies an existing company backup archive (header AAD, AES-256-GCM
   * auth tag, decompression limits, entry path safety, per-entry SHA-256 manifest, and
   * outer archive SHA-256 against sidecar metadata).
   */
  static async verifyBackup(params: {
    companyId: string;
    backupId: string;
    passphrase: string;
    actor: BackupActorContext;
    limits?: Partial<BackupArchiveLimits>;
    storageConfig?: BackupStorageRootConfig;
    prismaClient?: PrismaClient;
    /** Internal reentrant exclusive lock token issued by `BackupService.withExclusiveCompanyLock`. */
    exclusiveLockToken?: symbol;
  }): Promise<ArchiveVerificationResult> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    const authorizedActor = await this.assertAuthorizedBackupActor(
      db,
      companyId,
      params.actor,
      'verifyBackup'
    );
    const backupId = BackupStorageService.assertValidUuid(params.backupId, 'backupId');
    const correlationId = authorizedActor.correlationId || `backup-verify-${backupId.slice(0, 8)}`;

    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const acquiredReadLease = this.acquireCompanyReadLease(companyId, params.exclusiveLockToken);
    try {
      const meta = await BackupStorageService.readBackupMetadata(
        companyId,
        backupId,
        params.storageConfig
      );
      if (!meta) {
        throw new BackupServiceError(
          'BACKUP_NOT_FOUND',
          `Backup "${backupId}" was not found for this company.`,
          404
        );
      }
      if (meta.companyId !== companyId) {
        throw new BackupServiceError(
          'CROSS_COMPANY_ACCESS_DENIED',
          'Access denied: backup does not belong to the requested company.',
          403
        );
      }

      const archivePath = BackupStorageService.getBackupArchivePath(
        companyId,
        meta.fileName,
        params.storageConfig
      );

      try {
        const result = await BackupCryptoService.verifyArchive({
          archivePath,
          passphrase: params.passphrase,
          expectedCompanyId: companyId,
          limits: resolveEnvArchiveLimits(params.limits),
        });

        if (meta.archiveSha256 && result.archiveSha256 !== meta.archiveSha256) {
          throw new BackupCryptoError(
            'TAMPERED',
            'Backup archive outer SHA-256 digest does not match recorded backup metadata.',
            400
          );
        }

        const verifiedAt = new Date().toISOString();
        const updatedMeta: StoredBackupMetadata = {
          ...meta,
          lastVerifiedAt: verifiedAt,
        };
        // Only update metadata if sidecar still exists on disk (never resurrect a deleted sidecar)
        const currentMeta = await BackupStorageService.readBackupMetadata(
          companyId,
          backupId,
          params.storageConfig
        );
        if (currentMeta) {
          await BackupStorageService.writeBackupMetadata(updatedMeta, {
            allowUpdate: true,
            config: params.storageConfig,
          });
          await this.upsertHistoryEntryInCompanySetting(
            db,
            companyId,
            toHistoryEntry(updatedMeta, true)
          ).catch(() => undefined);
        }

        await safeLogBackupAudit(
          {
            companyId,
            userId: params.actor?.userId ?? null,
            action: 'BACKUP_VERIFIED',
            entity: 'CompanyBackup',
            entityId: backupId,
            severity: 'INFO',
            correlationId,
            ipAddress: params.actor?.ipAddress ?? null,
            userAgent: params.actor?.userAgent ?? null,
            metadata: {
              backupId,
              fileName: meta.fileName,
              archiveSha256: result.archiveSha256,
              verifiedEntryCount: result.verifiedEntryCount,
              uncompressedBytes: result.uncompressedBytes,
              schemaVersion: result.manifest.schemaVersion,
            },
          },
          db,
          { operation: 'verifyBackup.successAudit', companyId, backupId }
        );

        return result;
      } catch (err) {
        await safeLogBackupAudit(
          {
            companyId,
            userId: params.actor?.userId ?? null,
            action: 'BACKUP_VERIFICATION_FAILED',
            entity: 'CompanyBackup',
            entityId: backupId,
            severity: 'WARN',
            correlationId,
            ipAddress: params.actor?.ipAddress ?? null,
            userAgent: params.actor?.userAgent ?? null,
            metadata: {
              backupId,
              fileName: meta.fileName,
              errorCode: (err as { code?: string })?.code || 'VERIFICATION_FAILED',
              errorSummary: sanitizeBackupErrorMessage(err),
            },
          },
          db,
          { operation: 'verifyBackup.failureAudit', companyId, backupId }
        );
        throw err;
      }
    } finally {
      this.releaseCompanyReadLease(companyId, acquiredReadLease);
    }
  }

  /**
   * Executes a backup maintenance operation while holding the PostgreSQL company transaction
   * advisory lock (`pg_try_advisory_xact_lock`) for multi-process mutual exclusion against
   * concurrent backups, restores, deletions, and retention pruning (LOW-1).
   */
  private static async runWithCompanyAdvisoryXactLock<T>(
    db: PrismaClient,
    companyId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    const [lockKey1, lockKey2] = computeCompanyBackupAdvisoryLockKeys(companyId);
    return await db.$transaction(
      async (tx) => {
        if (typeof tx.$queryRaw !== 'function') {
          throw new BackupServiceError(
            'BACKUP_LOCK_UNAVAILABLE',
            'Database transaction client does not support PostgreSQL advisory locks.',
            503
          );
        }
        const lockRows = await tx.$queryRaw<Array<{ acquired: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockKey1}::int, ${lockKey2}::int) AS acquired`
        );
        const acquired = Array.isArray(lockRows) && lockRows[0]?.acquired === true;
        if (!acquired) {
          throw new BackupServiceError(
            'BACKUP_IN_PROGRESS',
            'Another backup or recovery operation currently holds the database lock for this company.',
            409
          );
        }
        return await fn(tx);
      },
      {
        maxWait: 10_000,
        timeout: 60_000,
      }
    );
  }

  /**
   * Deletes an existing company backup archive and sidecar metadata.
   * Refuses deletion of pinned backups unless `allowPinned: true`.
   * Holds BOTH the in-process exclusive company lock and PostgreSQL company advisory lock (LOW-1).
   */
  static async deleteBackup(params: {
    companyId: string;
    backupId: string;
    allowPinned?: boolean;
    actor: BackupActorContext;
    storageConfig?: BackupStorageRootConfig;
    prismaClient?: PrismaClient;
    /** Internal reentrant exclusive lock token issued by `BackupService.withExclusiveCompanyLock`. */
    exclusiveLockToken?: symbol;
  }): Promise<{ backupId: string; deleted: boolean }> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    await this.assertAuthorizedBackupActor(db, companyId, params.actor, 'deleteBackup');
    const backupId = BackupStorageService.assertValidUuid(params.backupId, 'backupId');

    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const lockLease = this.acquireInProcessLock(companyId, params.exclusiveLockToken);
    try {
      return await this.runWithCompanyAdvisoryXactLock(db, companyId, async (tx) => {
        const meta = await BackupStorageService.readBackupMetadata(
          companyId,
          backupId,
          params.storageConfig
        );
        if (!meta) {
          throw new BackupServiceError(
            'BACKUP_NOT_FOUND',
            `Backup "${backupId}" was not found for this company.`,
            404
          );
        }
        if (meta.companyId !== companyId) {
          throw new BackupServiceError(
            'CROSS_COMPANY_ACCESS_DENIED',
            'Access denied: backup does not belong to the requested company.',
            403
          );
        }
        if (meta.pinned && !params.allowPinned) {
          throw new BackupServiceError(
            'BACKUP_PINNED',
            'Backup is protected (pinned) and cannot be deleted without explicit unpinning/override.',
            409
          );
        }

        await BackupStorageService.deleteBackupFiles(companyId, backupId, meta, params.storageConfig);
        await this.removeHistoryEntryFromCompanySetting(
          tx as unknown as PrismaClient,
          companyId,
          backupId
        ).catch(() => undefined);

        await safeLogBackupAudit(
          {
            companyId,
            userId: params.actor?.userId ?? null,
            action: 'BACKUP_DELETED',
            entity: 'CompanyBackup',
            entityId: backupId,
            severity: 'WARN',
            correlationId: params.actor?.correlationId || `backup-del-${backupId.slice(0, 8)}`,
            ipAddress: params.actor?.ipAddress ?? null,
            userAgent: params.actor?.userAgent ?? null,
            metadata: {
              backupId,
              fileName: meta.fileName,
              archiveSizeBytes: meta.archiveSizeBytes,
            },
          },
          tx,
          { operation: 'deleteBackup.audit', companyId, backupId }
        );

        return { backupId, deleted: true };
      });
    } finally {
      this.releaseInProcessLock(companyId, lockLease.token, lockLease.ownedByCaller);
    }
  }

  /**
   * Prunes older non-pinned company backups according to retention thresholds while ALWAYS:
   * - Protecting all `pinned: true` backups.
   * - Preserving at least `minKeepCount` (minimum 1) most recent completed backups.
   * - Cleaning up stale temporary files inside the company's backup directory.
   * - Holding BOTH the in-process exclusive company lock and PostgreSQL company advisory lock (LOW-1).
   */
  static async pruneRetention(params: {
    companyId: string;
    policy: BackupRetentionPolicy;
    actor: BackupActorContext;
    storageConfig?: BackupStorageRootConfig;
    prismaClient?: PrismaClient;
    /** Internal reentrant exclusive lock token issued by `BackupService.withExclusiveCompanyLock`. */
    exclusiveLockToken?: symbol;
  }): Promise<PruneRetentionResult> {
    const companyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const db = params.prismaClient || defaultPrisma;
    await this.assertAuthorizedBackupActor(db, companyId, params.actor, 'pruneRetention');

    const minKeepCount = params.policy.minKeepCount ?? 1;
    if (!Number.isInteger(minKeepCount) || minKeepCount < 1) {
      throw new BackupServiceError(
        'INVALID_POLICY',
        'Retention policy minKeepCount must be an integer >= 1 to prevent wiping all company backups.',
        400
      );
    }

    const maxCount = params.policy.maxCount;
    if (maxCount !== undefined && (!Number.isInteger(maxCount) || maxCount < 1)) {
      throw new BackupServiceError('INVALID_POLICY', 'Retention maxCount must be an integer >= 1.');
    }

    const maxAgeDays = params.policy.maxAgeDays;
    if (maxAgeDays !== undefined && (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0)) {
      throw new BackupServiceError('INVALID_POLICY', 'Retention maxAgeDays must be > 0.');
    }

    const maxTotalBytes = params.policy.maxTotalBytes;
    if (maxTotalBytes !== undefined && (!Number.isFinite(maxTotalBytes) || maxTotalBytes <= 0)) {
      throw new BackupServiceError('INVALID_POLICY', 'Retention maxTotalBytes must be > 0.');
    }

    const nowMs = (params.policy.now || new Date()).getTime();
    const maxAgeMs = maxAgeDays !== undefined ? maxAgeDays * 24 * 60 * 60 * 1000 : null;

    await RestoreReconcilerService.assertReadyForBackupOrRestore(companyId, params.storageConfig);

    const lockLease = this.acquireInProcessLock(companyId, params.exclusiveLockToken);
    try {
      return await this.runWithCompanyAdvisoryXactLock(db, companyId, async (tx) => {
        const cleanedTempFiles = await BackupStorageService.cleanupStaleTempFiles(
          companyId,
          60 * 60 * 1000,
          params.storageConfig
        );

        const allDiskBackups = await BackupStorageService.listCompanyBackupsOnDisk(
          companyId,
          params.storageConfig
        );
        const completed = allDiskBackups
          .filter((b) => b.companyId === companyId && b.status === 'COMPLETED')
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        // Always protect the newest `minKeepCount` completed backups + every pinned backup
        const protectedIds = new Set<string>();
        for (let i = 0; i < Math.min(minKeepCount, completed.length); i += 1) {
          protectedIds.add(completed[i].backupId);
        }
        for (const b of completed) {
          if (b.pinned) {
            protectedIds.add(b.backupId);
          }
        }

        const toDelete = new Map<string, StoredBackupMetadata>();
        let keptNonPinnedCount = 0;
        let cumulativeNonPinnedBytes = 0;

        for (const backup of completed) {
          if (backup.pinned) {
            continue;
          }

          const ageMs = nowMs - new Date(backup.createdAt).getTime();
          const exceedsCount = maxCount !== undefined && keptNonPinnedCount >= maxCount;
          const exceedsAge = maxAgeMs !== undefined && ageMs > maxAgeMs;
          const exceedsBytes =
            maxTotalBytes !== undefined &&
            cumulativeNonPinnedBytes + backup.archiveSizeBytes > maxTotalBytes;

          if ((exceedsCount || exceedsAge || exceedsBytes) && !protectedIds.has(backup.backupId)) {
            toDelete.set(backup.backupId, backup);
          } else {
            keptNonPinnedCount += 1;
            cumulativeNonPinnedBytes += backup.archiveSizeBytes;
          }
        }

        const deletedBackupIds: string[] = [];
        let freedBytes = 0;

        for (const [backupId, meta] of toDelete.entries()) {
          await BackupStorageService.deleteBackupFiles(companyId, backupId, meta, params.storageConfig);
          await this.removeHistoryEntryFromCompanySetting(
            tx as unknown as PrismaClient,
            companyId,
            backupId
          ).catch(() => undefined);
          deletedBackupIds.push(backupId);
          freedBytes += meta.archiveSizeBytes;
        }

        const retainedCount = completed.length - deletedBackupIds.length;

        if (deletedBackupIds.length > 0 || cleanedTempFiles > 0) {
          await safeLogBackupAudit(
            {
              companyId,
              userId: params.actor?.userId ?? null,
              action: 'BACKUP_RETENTION_PRUNED',
              entity: 'CompanyBackup',
              entityId: companyId,
              severity: 'INFO',
              correlationId: params.actor?.correlationId || `backup-prune-${Date.now()}`,
              ipAddress: params.actor?.ipAddress ?? null,
              userAgent: params.actor?.userAgent ?? null,
              metadata: {
                evaluatedCount: completed.length,
                deletedCount: deletedBackupIds.length,
                deletedBackupIds,
                freedBytes,
                retainedCount,
                cleanedTempFiles,
              },
            },
            tx,
            { operation: 'pruneRetention.audit', companyId }
          );
        }

        return {
          companyId,
          evaluatedCount: completed.length,
          deletedBackupIds,
          freedBytes,
          retainedCount,
          cleanedTempFiles,
        };
      });
    } finally {
      this.releaseInProcessLock(companyId, lockLease.token, lockLease.ownedByCaller);
    }
  }

  private static async readHistoryFromCompanySetting(
    db: PrismaClient,
    companyId: string
  ): Promise<BackupHistoryEntry[]> {
    const settingDelegate = (db as unknown as {
      companySetting?: {
        findUnique?: (args: unknown) => Promise<{ value: string } | null>;
      };
    }).companySetting;

    if (!settingDelegate?.findUnique) {
      return [];
    }

    const row = await settingDelegate.findUnique({
      where: { companyId_key: { companyId, key: BACKUP_HISTORY_SETTING_KEY } },
    });
    if (!row?.value) {
      return [];
    }

    try {
      const parsed = JSON.parse(row.value) as { version?: number; entries?: BackupHistoryEntry[] };
      if (!parsed || !Array.isArray(parsed.entries)) {
        return [];
      }
      return parsed.entries.filter((e) => e && e.companyId === companyId);
    } catch {
      return [];
    }
  }

  private static async mutateHistoryInLockedTransaction(
    db: PrismaClient,
    companyId: string,
    mutator: (existing: BackupHistoryEntry[]) => BackupHistoryEntry[]
  ): Promise<void> {
    const runWithClient = async (client: unknown) => {
      const txObj = client as {
        $queryRaw?: (query: Prisma.Sql) => Promise<unknown>;
        companySetting?: {
          findUnique?: (args: unknown) => Promise<{ value: string } | null>;
          upsert?: (args: unknown) => Promise<unknown>;
        };
      };
      if (typeof txObj.$queryRaw === 'function') {
        const [k1, k2] = computeCompanyBackupHistoryLockKeys(companyId);
        await txObj.$queryRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(${k1}::int, ${k2}::int)::text AS locked`
        );
      }

      const fallbackSetting = (db as unknown as {
        companySetting?: {
          findUnique?: (args: unknown) => Promise<{ value: string } | null>;
          upsert?: (args: unknown) => Promise<unknown>;
        };
      }).companySetting;

      const settingDelegate =
        txObj.companySetting?.findUnique && txObj.companySetting?.upsert
          ? txObj.companySetting
          : fallbackSetting;

      if (!settingDelegate?.upsert) {
        return;
      }

      let existing: BackupHistoryEntry[] = [];
      if (settingDelegate.findUnique) {
        const row = await settingDelegate.findUnique({
          where: { companyId_key: { companyId, key: BACKUP_HISTORY_SETTING_KEY } },
        });
        if (row?.value) {
          try {
            const parsed = JSON.parse(row.value) as {
              version?: number;
              entries?: BackupHistoryEntry[];
            };
            if (parsed && Array.isArray(parsed.entries)) {
              existing = parsed.entries.filter((e) => e && e.companyId === companyId);
            }
          } catch {
            existing = [];
          }
        }
      }

      const updated = mutator(existing);
      const serialized = JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        entries: updated,
      });

      await settingDelegate.upsert({
        where: { companyId_key: { companyId, key: BACKUP_HISTORY_SETTING_KEY } },
        create: {
          companyId,
          key: BACKUP_HISTORY_SETTING_KEY,
          value: serialized,
        },
        update: {
          value: serialized,
        },
      });
    };

    if (typeof (db as unknown as { $transaction?: unknown }).$transaction === 'function') {
      await db.$transaction(async (tx) => {
        await runWithClient(tx);
      });
    } else {
      await runWithClient(db);
    }
  }

  private static async upsertHistoryEntryInCompanySetting(
    db: PrismaClient,
    companyId: string,
    entry: BackupHistoryEntry
  ): Promise<void> {
    await this.mutateHistoryInLockedTransaction(db, companyId, (existing) => {
      const filtered = existing.filter((e) => e.backupId !== entry.backupId);
      return [entry, ...filtered]
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, MAX_BACKUP_HISTORY_ENTRIES);
    });
  }

  private static async removeHistoryEntryFromCompanySetting(
    db: PrismaClient,
    companyId: string,
    backupId: string
  ): Promise<void> {
    await this.mutateHistoryInLockedTransaction(db, companyId, (existing) =>
      existing.filter((e) => e.backupId !== backupId)
    );
  }
}

export { BackupCryptoError, BackupStorageError };
