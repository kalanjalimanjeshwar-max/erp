import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BACKUP_ARCHIVE_MAGIC,
} from '../security/backup-crypto.service.js';
import { sanitizeSensitiveText } from './audit.service.js';
import { BackupStorageRootConfig, BackupStorageService } from './backup-storage.service.js';
import { fsyncDirectory } from './restore-journal.service.js';
import { renameWithNtfsRetry, unlinkWithNtfsRetry } from '../utils/fs-retry.js';
export { renameWithNtfsRetry, unlinkWithNtfsRetry };

/**
 * CoreERP Phase 11D — Streaming Multipart Backup Upload Staging Service
 *
 * Security invariants:
 * - Streams `multipart/form-data` directly to isolated `<storageRoot>/.backup-uploads/`
 *   with `0o600` exclusive temp files (`wx` / never follows symlinks).
 * - Never writes uploaded bytes into live company storage (`receipts/`, `branding/`, `backups/`).
 * - Never buffers the entire backup archive in memory (constant bounded overlap buffer).
 * - Enforces configurable maximum archive size (`BACKUP_MAX_UPLOAD_MB` / `BACKUP_MAX_ARCHIVE_MB`).
 * - Validates `.coreerp-backup` filename extension & `CERPBAK\0` magic signature immediately.
 * - Rejects multiple file parts, oversized form fields, duplicate/missing boundaries, and malformed bodies.
 * - Always cleans temporary upload files on abort, error, validation failure, or completion.
 */

export const DEFAULT_MAX_BACKUP_UPLOAD_MB = 512;
export const DEFAULT_STALE_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_UPLOAD_LEASE_TTL_MS = 2 * 60 * 1000;
export const DEFAULT_STAGING_RETRY_INTERVAL_MS = 3_000;
export const MAX_STAGING_RETRY_INTERVAL_MS = 30_000;
export const UPLOAD_LEASE_SUFFIX = '.lease.json';
const SWEEP_LOCK_FILE_NAME = '.cleanup.lock';
const SWEEP_LOCK_TTL_MS = 30 * 1000;
const MIN_UPLOAD_LEASE_TTL_MS = 10 * 1000;
const MAX_UPLOAD_LEASE_TTL_MS = 60 * 60 * 1000;
const MIN_STALE_UPLOAD_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_STALE_UPLOAD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_ALLOWED_UPLOAD_MB = 1;
const MAX_ALLOWED_UPLOAD_MB = 2048;
const MAX_TEXT_FIELD_BYTES = 4 * 1024;
const MAX_TEXT_FIELDS = 16;
const MAX_PART_HEADER_BYTES = 8 * 1024;
const BACKUP_UPLOAD_STAGING_DIR_NAME = '.backup-uploads';
const STAGED_UPLOAD_FILE_PREFIX = 'upload-';
const SAFE_UPLOAD_BASENAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const WINDOWS_RESERVED_STEM_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const BOUNDARY_TOKEN_REGEX = /^[A-Za-z0-9'()+_,-./:=?]{1,70}$/;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');
const PROCESS_STARTED_AT_ISO = new Date().toISOString();
const LEASE_HOSTNAME = os.hostname().slice(0, 128);

export type UploadLeasePhase = 'STREAMING' | 'VERIFYING' | 'RESTORING';

export interface UploadLeaseRecord {
  version: 1;
  uploadId: string;
  fileName: string;
  ownerToken: string;
  pid: number;
  hostname: string;
  processStartedAt: string;
  phase: UploadLeasePhase;
  createdAt: string;
  heartbeatAt: string;
  expiresAt: string;
  leaseTtlMs: number;
}

export interface StaleUploadCleanupReport {
  removedCount: number;
  skippedActiveCount: number;
  skippedRecentCount: number;
  skippedSymlinkCount: number;
  skippedLockedCount: number;
  failedCount: number;
  removedOrphanLeasesCount: number;
  removedTempLeaseFilesCount: number;
  completedAt: string;
}

export interface UploadStagingReadinessState {
  ready: boolean;
  retryable: boolean;
  attemptCount: number;
  lastAttemptAt: string | null;
  nextRetryAt: string | null;
  completedAt: string | null;
  lastErrorCode: string | null;
  lastReport: StaleUploadCleanupReport | null;
}

export function resolveUploadLeaseTtlMs(overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.floor(overrideMs);
  }
  const rawEnv = process.env.BACKUP_UPLOAD_LEASE_TTL_MS;
  if (rawEnv && rawEnv.trim()) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(
        Math.min(Math.max(parsed, MIN_UPLOAD_LEASE_TTL_MS), MAX_UPLOAD_LEASE_TTL_MS)
      );
    }
  }
  return DEFAULT_UPLOAD_LEASE_TTL_MS;
}

export function resolveStaleUploadMaxAgeMs(overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.floor(overrideMs);
  }
  const rawEnv = process.env.BACKUP_STALE_UPLOAD_MAX_AGE_MS;
  if (rawEnv && rawEnv.trim()) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(
        Math.min(Math.max(parsed, MIN_STALE_UPLOAD_MAX_AGE_MS), MAX_STALE_UPLOAD_MAX_AGE_MS)
      );
    }
  }
  return DEFAULT_STALE_UPLOAD_MAX_AGE_MS;
}

function sanitizeCleanupWarningText(raw: string): string {
  return sanitizeSensitiveText(raw)
    .replace(
      /\b(passphrase|password|secret|token|apikey|api_key|bank_encryption_key|encryption_key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[REDACTED]'
    )
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[REDACTED_PATH]')
    .replace(/[A-Za-z]:\\[A-Za-z0-9._\\-]+/g, '[REDACTED_PATH]')
    .slice(0, 240);
}

export type BackupUploadErrorCode =
  | 'INVALID_CONTENT_TYPE'
  | 'MALFORMED_MULTIPART'
  | 'INVALID_FILE_TYPE'
  | 'INVALID_BACKUP_SIGNATURE'
  | 'UPLOAD_TOO_LARGE'
  | 'EMPTY_UPLOAD'
  | 'MISSING_FILE'
  | 'UPLOAD_ABORTED'
  | 'SYMLINK_REJECTED'
  | 'UPLOAD_STAGING_NOT_READY'
  | 'UPLOAD_IO_ERROR';

export class BackupUploadError extends Error {
  public readonly code: BackupUploadErrorCode;
  public readonly statusCode: number;

  constructor(code: BackupUploadErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'BackupUploadError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface StagedBackupUpload {
  uploadId: string;
  tempFilePath: string;
  leasePath: string;
  ownerToken: string;
  originalFileName: string;
  sizeBytes: number;
  sha256: string;
  fields: Record<string, string>;
  setPhase: (phase: UploadLeasePhase) => Promise<void>;
  refreshLease: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export function resolveMaxBackupUploadBytes(overrideBytes?: number): number {
  if (
    typeof overrideBytes === 'number' &&
    Number.isFinite(overrideBytes) &&
    overrideBytes > 0
  ) {
    return Math.floor(overrideBytes);
  }
  const rawMb = process.env.BACKUP_MAX_UPLOAD_MB || process.env.BACKUP_MAX_ARCHIVE_MB;
  if (rawMb && rawMb.trim()) {
    const parsed = Number(rawMb.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      const clampedMb = Math.min(Math.max(parsed, MIN_ALLOWED_UPLOAD_MB), MAX_ALLOWED_UPLOAD_MB);
      return Math.floor(clampedMb * 1024 * 1024);
    }
  }
  return DEFAULT_MAX_BACKUP_UPLOAD_MB * 1024 * 1024;
}

/**
 * Sanitizes a filename for HTTP `Content-Disposition: attachment` headers.
 * Strips directory components, quotes, CR/LF, control chars, and non-ASCII hazards.
 */
export function sanitizeDownloadFileName(rawName: string | null | undefined): string {
  const base = path.basename(String(rawName || 'backup.coreerp-backup').replace(/\\/g, '/'));
  const stripped = base
    .replace(/[\r\n\0-\x1f\x7f"';/\\<>:|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const safe = stripped.length > 0 ? stripped.slice(0, 200) : 'backup.coreerp-backup';
  return safe.toLowerCase().endsWith(BACKUP_ARCHIVE_EXTENSION)
    ? safe
    : `${safe}${BACKUP_ARCHIVE_EXTENSION}`;
}

export function buildContentDispositionAttachment(rawFileName: string): string {
  const safeName = sanitizeDownloadFileName(rawFileName);
  const asciiFallback = safeName.replace(/[^A-Za-z0-9._-]/g, '_');
  const encoded = encodeURIComponent(safeName).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function validateSafeUploadFileName(rawName: string | null | undefined): string {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new BackupUploadError('INVALID_FILE_TYPE', 'Uploaded backup filename is missing.', 400);
  }
  if (rawName.includes('\0') || /[\r\n]/.test(rawName)) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      'Uploaded backup filename contains forbidden control characters.',
      400
    );
  }
  const normalizedSlash = rawName.replace(/\\/g, '/');
  const base = path.basename(normalizedSlash);
  if (
    !base ||
    base === '.' ||
    base === '..' ||
    base.startsWith('.') ||
    base.includes('..') ||
    !SAFE_UPLOAD_BASENAME_REGEX.test(base)
  ) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      'Uploaded backup filename is invalid or contains unsafe characters.',
      400
    );
  }
  if (!base.toLowerCase().endsWith(BACKUP_ARCHIVE_EXTENSION)) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      `Only encrypted CoreERP backup files (${BACKUP_ARCHIVE_EXTENSION}) are accepted.`,
      400
    );
  }
  const stem = base.slice(0, base.length - BACKUP_ARCHIVE_EXTENSION.length).split('.')[0] || '';
  if (WINDOWS_RESERVED_STEM_REGEX.test(stem)) {
    throw new BackupUploadError(
      'INVALID_FILE_TYPE',
      'Uploaded backup filename uses a reserved operating system device name.',
      400
    );
  }
  return base;
}

function parseMultipartBoundary(contentTypeHeader: string | undefined): string {
  if (typeof contentTypeHeader !== 'string' || !contentTypeHeader.trim()) {
    throw new BackupUploadError(
      'INVALID_CONTENT_TYPE',
      'Upload request must use multipart/form-data.',
      415
    );
  }
  const [mediaType, ...paramParts] = contentTypeHeader.split(';');
  if (mediaType.trim().toLowerCase() !== 'multipart/form-data') {
    throw new BackupUploadError(
      'INVALID_CONTENT_TYPE',
      'Upload request must use multipart/form-data.',
      415
    );
  }
  for (const part of paramParts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    if (key !== 'boundary') continue;
    let value = part.slice(eqIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (!BOUNDARY_TOKEN_REGEX.test(value)) {
      throw new BackupUploadError(
        'MALFORMED_MULTIPART',
        'Invalid multipart/form-data boundary parameter.',
        400
      );
    }
    return value;
  }
  throw new BackupUploadError(
    'MALFORMED_MULTIPART',
    'Missing multipart/form-data boundary parameter.',
    400
  );
}

function parsePartDisposition(headerBlock: string): {
  fieldName: string;
  fileName: string | null;
} {
  const lines = headerBlock.split('\r\n');
  let dispositionLine: string | null = null;
  for (const line of lines) {
    if (line.toLowerCase().startsWith('content-disposition:')) {
      dispositionLine = line.slice('content-disposition:'.length).trim();
      break;
    }
  }
  if (!dispositionLine || !dispositionLine.toLowerCase().startsWith('form-data')) {
    throw new BackupUploadError(
      'MALFORMED_MULTIPART',
      'Multipart section is missing a valid Content-Disposition: form-data header.',
      400
    );
  }

  const nameMatch = dispositionLine.match(/;\s*name="([^"]+)"/i);
  if (!nameMatch || !nameMatch[1]) {
    throw new BackupUploadError(
      'MALFORMED_MULTIPART',
      'Multipart section is missing a form field name.',
      400
    );
  }
  const fieldName = nameMatch[1];

  const fileNameStarMatch = dispositionLine.match(/;\s*filename\*=UTF-8''([^;\r\n]+)/i);
  if (fileNameStarMatch && fileNameStarMatch[1]) {
    try {
      return { fieldName, fileName: decodeURIComponent(fileNameStarMatch[1].trim()) };
    } catch {
      throw new BackupUploadError(
        'INVALID_FILE_TYPE',
        'Uploaded backup filename encoding is invalid.',
        400
      );
    }
  }

  const fileNameMatch = dispositionLine.match(/;\s*filename="([^"]*)"/i);
  return {
    fieldName,
    fileName: fileNameMatch ? fileNameMatch[1] : null,
  };
}

interface LeaseInspectionResult {
  status: 'ACTIVE' | 'EXPIRED' | 'MISSING' | 'SYMLINK' | 'LOCKED' | 'CORRUPT';
  record?: UploadLeaseRecord;
  mtimeMs?: number;
}

export class BackupUploadStagingService {
  /** In-process registry of active temp upload keys (`<stagingDir>::<fileName>`). */
  private static readonly activeUploadKeys = new Set<string>();
  /** Serialized in-flight stale cleanup chains per resolved staging dir. */
  private static readonly inFlightCleanups = new Map<string, Promise<unknown>>();
  /** Startup staging readiness state per resolved staging dir. */
  private static readonly stagingReadiness = new Map<string, UploadStagingReadinessState>();
  /** Auto-retry timers for transient startup cleanup failures (F-2). */
  private static readonly retryTimers = new Map<string, NodeJS.Timeout>();
  /** Stored retry options per staging dir so retries reuse configured storage/clock/interval. */
  private static readonly retryConfigs = new Map<
    string,
    { storageConfig?: BackupStorageRootConfig; maxAgeMs?: number; baseRetryIntervalMs: number }
  >();

  private static makeActiveKey(stagingDir: string, fileName: string): string {
    const normalizedDir = process.platform === 'win32' ? stagingDir.toLowerCase() : stagingDir;
    return `${normalizedDir}::${fileName}`;
  }

  static getLeasePathForArchive(tempFilePath: string): string {
    return `${tempFilePath}${UPLOAD_LEASE_SUFFIX}`;
  }

  static isUploadFileActive(tempFilePath: string, storageConfig?: BackupStorageRootConfig): boolean {
    const stagingDir = this.getStagingDir(storageConfig);
    return this.activeUploadKeys.has(this.makeActiveKey(stagingDir, path.basename(tempFilePath)));
  }

  static getUploadStagingReadiness(
    storageConfig?: BackupStorageRootConfig
  ): UploadStagingReadinessState {
    const stagingDir = this.getStagingDir(storageConfig);
    const key = process.platform === 'win32' ? stagingDir.toLowerCase() : stagingDir;
    return (
      this.stagingReadiness.get(key) ?? {
        ready: false,
        retryable: true,
        attemptCount: 0,
        lastAttemptAt: null,
        nextRetryAt: null,
        completedAt: null,
        lastErrorCode: null,
        lastReport: null,
      }
    );
  }

  /**
   * Fails closed if startup staging readiness was explicitly blocked (e.g., symlink on
   * `.backup-uploads/`), if a transient startup cleanup failure is still retrying, or
   * when the caller requires startup readiness enforcement (`gateEnforced`).
   */
  static assertUploadStagingReady(
    storageConfig?: BackupStorageRootConfig,
    options?: { gateEnforced?: boolean }
  ): void {
    const state = this.getUploadStagingReadiness(storageConfig);
    if (state.lastErrorCode === 'SYMLINK_REJECTED') {
      throw new BackupUploadError(
        'SYMLINK_REJECTED',
        'Backup upload staging directory failed security validation.',
        500
      );
    }
    if (state.lastErrorCode && !state.ready) {
      throw new BackupUploadError(
        'UPLOAD_STAGING_NOT_READY',
        'Backup upload staging directory is temporarily unavailable while recovery retries.',
        503
      );
    }
    if (options?.gateEnforced && !state.ready) {
      throw new BackupUploadError(
        'UPLOAD_STAGING_NOT_READY',
        'Backup upload staging initialization is still pending. Please retry shortly.',
        503
      );
    }
  }

  private static mapKeyForDir(stagingDir: string): string {
    return process.platform === 'win32' ? stagingDir.toLowerCase() : stagingDir;
  }

  static stopRetryTimer(storageConfig?: BackupStorageRootConfig): void {
    const key = this.mapKeyForDir(this.getStagingDir(storageConfig));
    const timer = this.retryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(key);
    }
    this.retryConfigs.delete(key);
  }

  static stopAllRetryTimers(): void {
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    this.retryConfigs.clear();
  }

  static resetStateForTesting(): void {
    this.stopAllRetryTimers();
    this.activeUploadKeys.clear();
    this.inFlightCleanups.clear();
    this.stagingReadiness.clear();
  }

  static getStagingDir(storageConfig?: BackupStorageRootConfig): string {
    const { storageRoot } = BackupStorageService.resolveStorageRoots(storageConfig);
    return BackupStorageService.ensureContainedPath(
      storageRoot,
      path.join(storageRoot, BACKUP_UPLOAD_STAGING_DIR_NAME)
    );
  }

  static async ensureStagingDir(storageConfig?: BackupStorageRootConfig): Promise<string> {
    const dir = this.getStagingDir(storageConfig);
    try {
      const existing = await fs.promises.lstat(dir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new BackupUploadError(
          'SYMLINK_REJECTED',
          'Backup upload staging directory cannot be a symlink or non-directory.',
          500
        );
      }
      return dir;
    } catch (err) {
      if (err instanceof BackupUploadError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new BackupUploadError(
          'UPLOAD_IO_ERROR',
          'Unable to access isolated backup upload staging directory.',
          500
        );
      }
    }
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const created = await fs.promises.lstat(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new BackupUploadError(
        'SYMLINK_REJECTED',
        'Backup upload staging directory cannot be a symlink or non-directory.',
        500
      );
    }
    return dir;
  }

  /**
   * Atomically writes a durable lease file (`wx` 0600 -> fsync -> close -> NTFS-safe rename -> dir fsync).
   */
  private static async writeLeaseFileAtomic(
    stagingDir: string,
    leasePath: string,
    record: UploadLeaseRecord
  ): Promise<void> {
    const containedLeasePath = BackupStorageService.ensureContainedPath(stagingDir, leasePath);
    const tmpName = `${path.basename(containedLeasePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = BackupStorageService.ensureContainedPath(
      stagingDir,
      path.join(stagingDir, tmpName)
    );

    const payload = Buffer.from(JSON.stringify(record), 'utf8');
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(tmpPath, 'wx', 0o600);
      await fh.writeFile(payload);
      await fh.sync();
      await fh.close();
      fh = null;

      await renameWithNtfsRetry(tmpPath, containedLeasePath);
      await fsyncDirectory(stagingDir);
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
      await unlinkWithNtfsRetry(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Inspects an upload's durable lease sidecar fail-closed.
   */
  private static async inspectLeaseFile(
    stagingDir: string,
    leasePath: string,
    nowMs: number
  ): Promise<LeaseInspectionResult> {
    let contained: string;
    try {
      contained = BackupStorageService.ensureContainedPath(stagingDir, leasePath);
    } catch {
      return { status: 'SYMLINK' };
    }

    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(contained);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { status: 'MISSING' };
      }
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
        return { status: 'LOCKED' };
      }
      return { status: 'CORRUPT' };
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      return { status: 'SYMLINK' };
    }

    let raw: string;
    try {
      raw = await fs.promises.readFile(contained, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return { status: 'MISSING' };
      }
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
        return { status: 'LOCKED', mtimeMs: st.mtimeMs };
      }
      return { status: 'CORRUPT', mtimeMs: st.mtimeMs };
    }

    try {
      const parsed = JSON.parse(raw) as Partial<UploadLeaseRecord>;
      if (
        !parsed ||
        parsed.version !== 1 ||
        typeof parsed.ownerToken !== 'string' ||
        parsed.ownerToken.length < 16 ||
        typeof parsed.expiresAt !== 'string' ||
        typeof parsed.fileName !== 'string'
      ) {
        return { status: 'CORRUPT', mtimeMs: st.mtimeMs };
      }
      const expiresMs = Date.parse(parsed.expiresAt);
      if (!Number.isFinite(expiresMs)) {
        return { status: 'CORRUPT', mtimeMs: st.mtimeMs };
      }
      if (nowMs < expiresMs) {
        return { status: 'ACTIVE', record: parsed as UploadLeaseRecord, mtimeMs: st.mtimeMs };
      }
      return { status: 'EXPIRED', record: parsed as UploadLeaseRecord, mtimeMs: st.mtimeMs };
    } catch {
      return { status: 'CORRUPT', mtimeMs: st.mtimeMs };
    }
  }

  /**
   * Releases a lease file ONLY when its durable `ownerToken` matches the caller's token
   * (prevents PID reuse or accidental removal of another process's lease).
   */
  private static async releaseLeaseIfOwned(
    stagingDir: string,
    leasePath: string,
    ownerToken: string
  ): Promise<void> {
    const inspected = await this.inspectLeaseFile(stagingDir, leasePath, Date.now());
    if (inspected.status === 'MISSING' || inspected.status === 'SYMLINK') {
      return;
    }
    if (inspected.record && inspected.record.ownerToken !== ownerToken) {
      return;
    }
    try {
      await unlinkWithNtfsRetry(leasePath);
      await fsyncDirectory(stagingDir).catch(() => undefined);
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException)?.code;
      if (errCode !== 'ENOENT') {
        console.warn(
          JSON.stringify({
            event: 'BACKUP_UPLOAD_LEASE_RELEASE_WARNING',
            errorCode: typeof errCode === 'string' ? errCode : 'LEASE_UNLINK_ERROR',
            fileName: path.basename(leasePath),
            message: sanitizeCleanupWarningText('Failed to remove upload lease sidecar file.'),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
  }

  /**
   * Best-effort cross-process sweep mutex (`<stagingDir>/.cleanup.lock`) to prevent redundant
   * simultaneous sweeps across booting replicas. Per-upload leases remain authoritative.
   */
  private static async acquireCrossProcessSweepLock(
    stagingDir: string,
    nowMs: number
  ): Promise<string | null> {
    const lockPath = BackupStorageService.ensureContainedPath(
      stagingDir,
      path.join(stagingDir, SWEEP_LOCK_FILE_NAME)
    );
    const ownerToken = crypto.randomBytes(16).toString('hex');
    const payload = JSON.stringify({
      version: 1,
      ownerToken,
      pid: process.pid,
      hostname: LEASE_HOSTNAME,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + SWEEP_LOCK_TTL_MS).toISOString(),
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fh: fs.promises.FileHandle | null = null;
      try {
        fh = await fs.promises.open(lockPath, 'wx', 0o600);
        await fh.writeFile(Buffer.from(payload, 'utf8'));
        await fh.sync();
        await fh.close();
        fh = null;
        return ownerToken;
      } catch (err) {
        if (fh) {
          await fh.close().catch(() => undefined);
        }
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }
        // Check whether existing lock file is expired or symlinked
        try {
          const st = await fs.promises.lstat(lockPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new BackupUploadError(
              'SYMLINK_REJECTED',
              'Upload staging cleanup lock cannot be a symlink or non-file.',
              500
            );
          }
          const raw = await fs.promises.readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { expiresAt?: string };
          const expiresMs = parsed?.expiresAt ? Date.parse(parsed.expiresAt) : NaN;
          const isExpired = Number.isFinite(expiresMs)
            ? nowMs >= expiresMs
            : nowMs - st.mtimeMs >= SWEEP_LOCK_TTL_MS;
          if (isExpired && attempt === 0) {
            await unlinkWithNtfsRetry(lockPath).catch(() => undefined);
            continue;
          }
        } catch (inspectErr) {
          if (inspectErr instanceof BackupUploadError) {
            throw inspectErr;
          }
          const inspCode = (inspectErr as NodeJS.ErrnoException)?.code;
          if (inspCode === 'ENOENT' && attempt === 0) {
            continue;
          }
        }
        return null;
      }
    }
    return null;
  }

  private static async releaseCrossProcessSweepLock(
    stagingDir: string,
    ownerToken: string
  ): Promise<void> {
    const lockPath = BackupStorageService.ensureContainedPath(
      stagingDir,
      path.join(stagingDir, SWEEP_LOCK_FILE_NAME)
    );
    try {
      const st = await fs.promises.lstat(lockPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return;
      }
      const raw = await fs.promises.readFile(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { ownerToken?: string };
      if (parsed?.ownerToken !== ownerToken) {
        return;
      }
      await unlinkWithNtfsRetry(lockPath).catch(() => undefined);
    } catch {
      // Already removed or unreadable; expires automatically after SWEEP_LOCK_TTL_MS
    }
  }

  static async safeUnlinkStagedFile(
    tempFilePath: string,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    const stagingDir = this.getStagingDir(storageConfig);
    let contained: string;
    try {
      contained = BackupStorageService.ensureContainedPath(stagingDir, tempFilePath);
    } catch {
      return;
    }
    try {
      const st = await fs.promises.lstat(contained);
      if (!st.isSymbolicLink() && st.isFile()) {
        await unlinkWithNtfsRetry(contained);
      }
    } catch (err) {
      const errCode = (err as NodeJS.ErrnoException)?.code;
      if (errCode !== 'ENOENT') {
        console.warn(
          JSON.stringify({
            event: 'BACKUP_UPLOAD_CLEANUP_WARNING',
            errorCode: typeof errCode === 'string' ? errCode : 'UNLINK_ERROR',
            fileName: path.basename(contained),
            message: sanitizeCleanupWarningText('Failed to delete temporary upload file.'),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
  }

  /**
   * Serialized, idempotent stale upload cleanup returning detailed diagnostic counts.
   * - Validates staging directory containment and rejects symlinks.
   * - Never deletes active in-process uploads OR any file guarded by an active durable
   *   cross-process lease (`expiresAt > now`), even when `mtimeMs` is older than `maxAgeMs`.
   * - Falls back to `mtimeMs >= now - maxAgeMs` protection when no lease file is present.
   * - Fails closed on symlinked, locked, or recent corrupt lease files.
   * - Isolates per-file `EBUSY`/`EACCES`/`EPERM` and IO errors so one locked file never blocks
   *   cleanup of other stale files or server startup.
   * - Never logs absolute filesystem paths or secrets.
   */
  static async cleanupStaleUploadsWithReport(
    maxAgeMs = resolveStaleUploadMaxAgeMs(),
    storageConfig?: BackupStorageRootConfig,
    options?: { nowMs?: number }
  ): Promise<StaleUploadCleanupReport> {
    const stagingDir = this.getStagingDir(storageConfig);
    const key = this.mapKeyForDir(stagingDir);
    const existing = this.inFlightCleanups.get(key) as
      | (Promise<StaleUploadCleanupReport> & { __maxAgeMs?: number; __nowMs?: number })
      | undefined;

    if (existing) {
      if (existing.__maxAgeMs === maxAgeMs && existing.__nowMs === options?.nowMs) {
        return await existing;
      }
      // Different parameters (F-4): wait for current sweep, then run with caller's parameters
      await existing.catch(() => undefined);
    }

    const sweepPromise = this.executeStaleUploadSweep(stagingDir, maxAgeMs, options?.nowMs).finally(
      () => {
        if (this.inFlightCleanups.get(key) === sweepPromise) {
          this.inFlightCleanups.delete(key);
        }
      }
    ) as Promise<StaleUploadCleanupReport> & { __maxAgeMs?: number; __nowMs?: number };
    sweepPromise.__maxAgeMs = maxAgeMs;
    sweepPromise.__nowMs = options?.nowMs;
    this.inFlightCleanups.set(key, sweepPromise);
    return await sweepPromise;
  }

  private static async executeStaleUploadSweep(
    stagingDir: string,
    maxAgeMs: number,
    nowMs = Date.now()
  ): Promise<StaleUploadCleanupReport> {
    const report: StaleUploadCleanupReport = {
      removedCount: 0,
      skippedActiveCount: 0,
      skippedRecentCount: 0,
      skippedSymlinkCount: 0,
      skippedLockedCount: 0,
      failedCount: 0,
      removedOrphanLeasesCount: 0,
      removedTempLeaseFilesCount: 0,
      completedAt: new Date(nowMs).toISOString(),
    };

    const effectiveMaxAgeMs =
      typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs > 0
        ? maxAgeMs
        : DEFAULT_STALE_UPLOAD_MAX_AGE_MS;

    // Validate staging dir itself before reading entries (never follow a symlinked staging dir)
    let dirStat: fs.Stats;
    try {
      dirStat = await fs.promises.lstat(stagingDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return report;
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new BackupUploadError(
        'SYMLINK_REJECTED',
        'Backup upload staging directory cannot be a symlink or non-directory.',
        500
      );
    }

    // Acquire best-effort cross-process sweep mutex; if another replica holds a fresh lock,
    // wait briefly once, otherwise proceed safely relying on per-upload durable leases.
    let sweepLockToken = await this.acquireCrossProcessSweepLock(stagingDir, nowMs);
    if (!sweepLockToken) {
      await new Promise((r) => setTimeout(r, 80));
      sweepLockToken = await this.acquireCrossProcessSweepLock(stagingDir, nowMs);
    }

    try {
      const entries = await fs.promises.readdir(stagingDir, { withFileTypes: true });
      const cutoff = nowMs - effectiveMaxAgeMs;
      const presentArchives = new Set(
        entries
          .filter(
            (e) =>
              e.isFile() &&
              e.name.startsWith(STAGED_UPLOAD_FILE_PREFIX) &&
              e.name.endsWith(BACKUP_ARCHIVE_EXTENSION)
          )
          .map((e) => e.name)
      );

      for (const entry of entries) {
        if (entry.name === SWEEP_LOCK_FILE_NAME) {
          continue;
        }
        if (entry.isSymbolicLink()) {
          report.skippedSymlinkCount += 1;
          console.warn(
            JSON.stringify({
              event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
              errorCode: 'SYMLINK_REJECTED',
              fileName: entry.name,
              message: 'Skipped symlink entry inside upload staging directory.',
              timestamp: new Date().toISOString(),
            })
          );
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }

        // Clean orphan lease temp files (`upload-*.coreerp-backup.lease.json.*.tmp`)
        if (
          entry.name.startsWith(STAGED_UPLOAD_FILE_PREFIX) &&
          entry.name.includes(`${BACKUP_ARCHIVE_EXTENSION}${UPLOAD_LEASE_SUFFIX}.`) &&
          entry.name.endsWith('.tmp')
        ) {
          try {
            const tmpPath = BackupStorageService.ensureContainedPath(
              stagingDir,
              path.join(stagingDir, entry.name)
            );
            const st = await fs.promises.lstat(tmpPath);
            if (!st.isSymbolicLink() && st.isFile() && st.mtimeMs < cutoff) {
              await unlinkWithNtfsRetry(tmpPath);
              report.removedTempLeaseFilesCount += 1;
            }
          } catch (err) {
            const errCode = (err as NodeJS.ErrnoException)?.code;
            if (errCode !== 'ENOENT') {
              report.skippedLockedCount += 1;
            }
          }
          continue;
        }

        // Clean orphan lease sidecar files whose archive no longer exists
        if (
          entry.name.startsWith(STAGED_UPLOAD_FILE_PREFIX) &&
          entry.name.endsWith(`${BACKUP_ARCHIVE_EXTENSION}${UPLOAD_LEASE_SUFFIX}`)
        ) {
          const archiveName = entry.name.slice(0, entry.name.length - UPLOAD_LEASE_SUFFIX.length);
          if (presentArchives.has(archiveName)) {
            continue;
          }
          if (this.activeUploadKeys.has(this.makeActiveKey(stagingDir, archiveName))) {
            continue;
          }
          const orphanLeasePath = BackupStorageService.ensureContainedPath(
            stagingDir,
            path.join(stagingDir, entry.name)
          );
          const leaseInfo = await this.inspectLeaseFile(stagingDir, orphanLeasePath, nowMs);
          if (
            leaseInfo.status === 'ACTIVE' ||
            leaseInfo.status === 'LOCKED' ||
            leaseInfo.status === 'SYMLINK' ||
            leaseInfo.status === 'MISSING'
          ) {
            continue;
          }
          if (leaseInfo.status === 'CORRUPT' && (leaseInfo.mtimeMs ?? nowMs) >= cutoff) {
            continue;
          }
          if (
            leaseInfo.status === 'EXPIRED' ||
            (leaseInfo.status === 'CORRUPT' && (leaseInfo.mtimeMs ?? nowMs) < cutoff)
          ) {
            try {
              await unlinkWithNtfsRetry(orphanLeasePath);
              report.removedOrphanLeasesCount += 1;
            } catch (err) {
              const errCode = (err as NodeJS.ErrnoException)?.code;
              if (errCode === 'EBUSY' || errCode === 'EACCES' || errCode === 'EPERM') {
                report.skippedLockedCount += 1;
              } else if (errCode !== 'ENOENT') {
                report.failedCount += 1;
              }
            }
          }
          continue;
        }

        if (
          !entry.name.startsWith(STAGED_UPLOAD_FILE_PREFIX) ||
          !entry.name.endsWith(BACKUP_ARCHIVE_EXTENSION)
        ) {
          continue;
        }

        if (this.activeUploadKeys.has(this.makeActiveKey(stagingDir, entry.name))) {
          report.skippedActiveCount += 1;
          continue;
        }

        let fullPath: string;
        try {
          fullPath = BackupStorageService.ensureContainedPath(
            stagingDir,
            path.join(stagingDir, entry.name)
          );
        } catch {
          report.skippedSymlinkCount += 1;
          continue;
        }

        const leasePath = this.getLeasePathForArchive(fullPath);

        try {
          const st = await fs.promises.lstat(fullPath);
          if (st.isSymbolicLink()) {
            report.skippedSymlinkCount += 1;
            console.warn(
              JSON.stringify({
                event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
                errorCode: 'SYMLINK_REJECTED',
                fileName: entry.name,
                message: 'Skipped symlink entry inside upload staging directory.',
                timestamp: new Date().toISOString(),
              })
            );
            continue;
          }
          if (!st.isFile()) {
            continue;
          }

          // Cross-process durable lease check (authoritative over file mtimeMs)
          const leaseInfo = await this.inspectLeaseFile(stagingDir, leasePath, nowMs);
          if (leaseInfo.status === 'SYMLINK') {
            report.skippedSymlinkCount += 1;
            console.warn(
              JSON.stringify({
                event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
                errorCode: 'SYMLINK_REJECTED',
                fileName: path.basename(leasePath),
                message: 'Skipped upload archive with symlinked lease file.',
                timestamp: new Date().toISOString(),
              })
            );
            continue;
          }
          if (leaseInfo.status === 'LOCKED') {
            report.skippedLockedCount += 1;
            console.warn(
              JSON.stringify({
                event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
                errorCode: 'LEASE_LOCKED',
                fileName: path.basename(leasePath),
                message: 'Skipped upload archive whose lease file is currently locked.',
                timestamp: new Date().toISOString(),
              })
            );
            continue;
          }
          if (leaseInfo.status === 'ACTIVE') {
            // Active lease from this or another process protects the file regardless of mtimeMs
            report.skippedActiveCount += 1;
            continue;
          }
          if (leaseInfo.status === 'CORRUPT') {
            const leaseMtime = leaseInfo.mtimeMs ?? st.mtimeMs;
            if (leaseMtime >= cutoff && st.mtimeMs >= cutoff) {
              report.skippedRecentCount += 1;
              continue;
            }
          }
          if (leaseInfo.status === 'MISSING' && st.mtimeMs >= cutoff) {
            report.skippedRecentCount += 1;
            continue;
          }

          // Re-check in-process active registry AND durable lease right before unlinking
          if (this.activeUploadKeys.has(this.makeActiveKey(stagingDir, entry.name))) {
            report.skippedActiveCount += 1;
            continue;
          }
          const finalLeaseCheck = await this.inspectLeaseFile(stagingDir, leasePath, nowMs);
          if (
            finalLeaseCheck.status === 'ACTIVE' ||
            finalLeaseCheck.status === 'LOCKED' ||
            finalLeaseCheck.status === 'SYMLINK'
          ) {
            report.skippedActiveCount += 1;
            continue;
          }

          await unlinkWithNtfsRetry(fullPath);
          report.removedCount += 1;

          // Remove expired/corrupt lease sidecar ONLY after the archive is safely deleted
          if (finalLeaseCheck.status === 'EXPIRED' || finalLeaseCheck.status === 'CORRUPT') {
            await unlinkWithNtfsRetry(leasePath).catch(() => undefined);
          }
        } catch (err) {
          const errCode = (err as NodeJS.ErrnoException)?.code;
          if (errCode === 'ENOENT') {
            continue;
          }
          if (errCode === 'EBUSY' || errCode === 'EACCES' || errCode === 'EPERM') {
            report.skippedLockedCount += 1;
          } else {
            report.failedCount += 1;
          }
          console.warn(
            JSON.stringify({
              event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
              errorCode: typeof errCode === 'string' ? errCode : 'CLEANUP_ERROR',
              fileName: entry.name,
              message: sanitizeCleanupWarningText(
                err instanceof Error ? err.message : 'Unable to remove stale upload file.'
              ),
              timestamp: new Date().toISOString(),
            })
          );
        }
      }

      if (report.removedCount > 0 || report.removedOrphanLeasesCount > 0) {
        await fsyncDirectory(stagingDir).catch(() => undefined);
      }

      report.completedAt = new Date().toISOString();
      return report;
    } finally {
      if (sweepLockToken) {
        await this.releaseCrossProcessSweepLock(stagingDir, sweepLockToken);
      }
    }
  }

  /**
   * Removes orphaned temporary upload files older than `maxAgeMs` without active cross-process leases.
   */
  static async cleanupStaleUploads(
    maxAgeMs = resolveStaleUploadMaxAgeMs(),
    storageConfig?: BackupStorageRootConfig
  ): Promise<number> {
    try {
      const report = await this.cleanupStaleUploadsWithReport(maxAgeMs, storageConfig);
      return report.removedCount;
    } catch (err) {
      const errCode =
        err instanceof BackupUploadError
          ? err.code
          : (err as NodeJS.ErrnoException)?.code || 'CLEANUP_ERROR';
      console.warn(
        JSON.stringify({
          event: 'BACKUP_STALE_UPLOAD_CLEANUP_WARNING',
          errorCode: errCode,
          message: sanitizeCleanupWarningText(
            err instanceof Error ? err.message : 'Stale upload cleanup failed.'
          ),
          timestamp: new Date().toISOString(),
        })
      );
      return 0;
    }
  }

  private static scheduleStagingRetry(
    stagingDir: string,
    attemptCount: number,
    options?: {
      storageConfig?: BackupStorageRootConfig;
      maxAgeMs?: number;
      retryIntervalMs?: number;
    }
  ): string | null {
    const key = this.mapKeyForDir(stagingDir);
    const existingTimer = this.retryTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.retryTimers.delete(key);
    }

    const baseIntervalMs =
      options?.retryIntervalMs ??
      this.retryConfigs.get(key)?.baseRetryIntervalMs ??
      DEFAULT_STAGING_RETRY_INTERVAL_MS;
    if (baseIntervalMs <= 0) {
      return null;
    }

    const backoffMultiplier = Math.min(8, Math.pow(2, Math.max(0, attemptCount - 1)));
    const delayMs = Math.min(baseIntervalMs * backoffMultiplier, MAX_STAGING_RETRY_INTERVAL_MS);
    const nextRetryAt = new Date(Date.now() + delayMs).toISOString();

    this.retryConfigs.set(key, {
      storageConfig: options?.storageConfig,
      maxAgeMs: options?.maxAgeMs,
      baseRetryIntervalMs: baseIntervalMs,
    });

    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      const saved = this.retryConfigs.get(key);
      void this.runStartupCleanup(saved?.storageConfig ?? options?.storageConfig, {
        maxAgeMs: saved?.maxAgeMs ?? options?.maxAgeMs,
        retryIntervalMs: saved?.baseRetryIntervalMs ?? baseIntervalMs,
        autoRetry: true,
      });
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.retryTimers.set(key, timer);
    return nextRetryAt;
  }

  /**
   * Triggers a single serialized retry if staging cleanup previously failed with a retryable error.
   */
  static async retryStartupCleanupIfNotReady(
    storageConfig?: BackupStorageRootConfig
  ): Promise<UploadStagingReadinessState> {
    const current = this.getUploadStagingReadiness(storageConfig);
    if (current.ready || !current.retryable) {
      return current;
    }
    const key = this.mapKeyForDir(this.getStagingDir(storageConfig));
    const saved = this.retryConfigs.get(key);
    return await this.runStartupCleanup(storageConfig, {
      maxAgeMs: saved?.maxAgeMs,
      retryIntervalMs: saved?.baseRetryIntervalMs,
      autoRetry: true,
    });
  }

  /**
   * Invoked automatically during server startup reconciliation before accepting backup uploads.
   * - Individual stale-file `EBUSY`/`EACCES` errors do NOT block readiness or unrelated startup.
   * - Transient staging directory errors (e.g., `EACCES`/`EBUSY`/`EIO`) keep upload endpoints
   *   fail-closed (`ready: false, retryable: true`) and automatically schedule retries with
   *   capped backoff until cleanup succeeds (F-2).
   * - Fatal security errors (`SYMLINK_REJECTED`) keep upload endpoints fail-closed
   *   (`ready: false, retryable: false`, HTTP `500`) without spinning retry loops.
   */
  static async runStartupCleanup(
    storageConfig?: BackupStorageRootConfig,
    options?: {
      maxAgeMs?: number;
      nowMs?: number;
      retryIntervalMs?: number;
      autoRetry?: boolean;
    }
  ): Promise<UploadStagingReadinessState> {
    const stagingDir = this.getStagingDir(storageConfig);
    const key = this.mapKeyForDir(stagingDir);
    const prev = this.stagingReadiness.get(key);
    const attemptCount = (prev?.attemptCount ?? 0) + 1;
    const lastAttemptAt = new Date().toISOString();

    try {
      const report = await this.cleanupStaleUploadsWithReport(
        options?.maxAgeMs ?? resolveStaleUploadMaxAgeMs(),
        storageConfig,
        { nowMs: options?.nowMs }
      );
      this.stopRetryTimer(storageConfig);
      const state: UploadStagingReadinessState = {
        ready: true,
        retryable: true,
        attemptCount,
        lastAttemptAt,
        nextRetryAt: null,
        completedAt: report.completedAt,
        lastErrorCode: null,
        lastReport: report,
      };
      this.stagingReadiness.set(key, state);
      return state;
    } catch (err) {
      const errCode =
        err instanceof BackupUploadError
          ? err.code
          : (err as NodeJS.ErrnoException)?.code || 'UPLOAD_STAGING_UNAVAILABLE';
      const normalizedCode = String(errCode);
      const isFatalSecurityError = normalizedCode === 'SYMLINK_REJECTED';
      const retryable = !isFatalSecurityError;

      console.warn(
        JSON.stringify({
          event: 'BACKUP_UPLOAD_STAGING_INIT_WARNING',
          errorCode: normalizedCode,
          retryable,
          attemptCount,
          message: sanitizeCleanupWarningText(
            err instanceof Error ? err.message : 'Upload staging initialization failed.'
          ),
          timestamp: lastAttemptAt,
        })
      );

      let nextRetryAt: string | null = null;
      if (retryable && options?.autoRetry !== false) {
        nextRetryAt = this.scheduleStagingRetry(stagingDir, attemptCount, {
          storageConfig,
          maxAgeMs: options?.maxAgeMs,
          retryIntervalMs: options?.retryIntervalMs,
        });
      }

      const state: UploadStagingReadinessState = {
        ready: false,
        retryable,
        attemptCount,
        lastAttemptAt,
        nextRetryAt,
        completedAt: null,
        lastErrorCode: normalizedCode,
        lastReport: null,
      };
      this.stagingReadiness.set(key, state);
      return state;
    }
  }

  /**
   * Streams a single `.coreerp-backup` file + bounded text fields from a `multipart/form-data`
   * request into `<storageRoot>/.backup-uploads/upload-<uuid>.coreerp-backup` protected by a
   * durable cross-process lease file (`<tempFilePath>.lease.json`) with periodic heartbeats
   * spanning STREAMING, VERIFYING, and RESTORING until `cleanup()` completes.
   */
  static async streamMultipartBackupUpload(
    req: Request,
    options?: {
      storageConfig?: BackupStorageRootConfig;
      maxFileBytes?: number;
      expectedFileFieldName?: string;
      leaseTtlMs?: number;
    }
  ): Promise<StagedBackupUpload> {
    const boundary = parseMultipartBoundary(req.headers['content-type']);
    const maxFileBytes = resolveMaxBackupUploadBytes(options?.maxFileBytes);

    let requestAborted = false;
    let earlyRequestError: unknown = null;
    const onRequestAborted = () => {
      requestAborted = true;
    };
    const onRequestError = (err: unknown) => {
      if (earlyRequestError === null) {
        earlyRequestError = err;
      }
    };
    // Attach listeners synchronously before any async filesystem I/O so an early
    // client reset (ECONNRESET) or abort never fires on a listener-less stream.
    req.once('aborted', onRequestAborted);
    req.on('error', onRequestError);

    const throwIfEarlyRequestTerminated = (): void => {
      if (earlyRequestError !== null) {
        const errCode = (earlyRequestError as NodeJS.ErrnoException)?.code;
        if (errCode === 'ECONNRESET' || errCode === 'ERR_STREAM_PREMATURE_CLOSE') {
          throw new BackupUploadError(
            'UPLOAD_ABORTED',
            'Backup upload connection was interrupted before completion.',
            400
          );
        }
        throw new BackupUploadError(
          'UPLOAD_IO_ERROR',
          'Failed to process streaming backup upload.',
          500
        );
      }
      if (requestAborted) {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Backup upload connection was interrupted before completion.',
          400
        );
      }
    };

    try {
    const stagingDir = await this.ensureStagingDir(options?.storageConfig);
    if (earlyRequestError !== null || requestAborted) {
      if (!req.readableEnded && !req.destroyed) {
        req.resume();
      }
      throwIfEarlyRequestTerminated();
    }

    // Quick fail-fast for obviously oversized Content-Length before streaming
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string' && rawContentLength.trim()) {
      const parsedLen = Number(rawContentLength.trim());
      // Allow up to 64 KiB of multipart framing + form fields overhead
      if (Number.isFinite(parsedLen) && parsedLen > maxFileBytes + 64 * 1024) {
        req.resume();
        throw new BackupUploadError(
          'UPLOAD_TOO_LARGE',
          `Backup upload exceeds the maximum permitted size of ${Math.round(maxFileBytes / (1024 * 1024))} MB.`,
          413
        );
      }
    }

    const uploadId = crypto.randomUUID();
    const ownerToken = crypto.randomBytes(16).toString('hex');
    const leaseTtlMs = resolveUploadLeaseTtlMs(options?.leaseTtlMs);
    const tempFileName = `${STAGED_UPLOAD_FILE_PREFIX}${uploadId}${BACKUP_ARCHIVE_EXTENSION}`;
    const tempFilePath = BackupStorageService.ensureContainedPath(
      stagingDir,
      path.join(stagingDir, tempFileName)
    );
    const leasePath = this.getLeasePathForArchive(tempFilePath);
    const activeUploadKey = this.makeActiveKey(stagingDir, tempFileName);
    this.activeUploadKeys.add(activeUploadKey);

    const createdAtIso = new Date().toISOString();
    let currentLease: UploadLeaseRecord = {
      version: 1,
      uploadId,
      fileName: tempFileName,
      ownerToken,
      pid: process.pid,
      hostname: LEASE_HOSTNAME,
      processStartedAt: PROCESS_STARTED_AT_ISO,
      phase: 'STREAMING',
      createdAt: createdAtIso,
      heartbeatAt: createdAtIso,
      expiresAt: new Date(Date.now() + leaseTtlMs).toISOString(),
      leaseTtlMs,
    };

    try {
      // Acquire durable cross-process lease BEFORE opening or writing any archive bytes
      await this.writeLeaseFileAtomic(stagingDir, leasePath, currentLease);
    } catch (leaseErr) {
      this.activeUploadKeys.delete(activeUploadKey);
      req.resume();
      throw new BackupUploadError(
        'UPLOAD_IO_ERROR',
        `Unable to acquire durable upload staging lease: ${sanitizeCleanupWarningText(
          leaseErr instanceof Error ? leaseErr.message : 'IO error'
        )}`,
        500
      );
    }

    let cleanupStarted = false;
    let leaseWriteChain: Promise<void> = Promise.resolve();
    const persistLeaseUpdate = (nextPhase?: UploadLeasePhase): Promise<void> => {
      if (cleanupStarted) {
        return Promise.resolve();
      }
      const next = leaseWriteChain.then(async () => {
        if (cleanupStarted) {
          return;
        }
        const now = Date.now();
        currentLease = {
          ...currentLease,
          phase: nextPhase ?? currentLease.phase,
          heartbeatAt: new Date(now).toISOString(),
          expiresAt: new Date(now + leaseTtlMs).toISOString(),
        };
        try {
          await this.writeLeaseFileAtomic(stagingDir, leasePath, currentLease);
        } catch (err) {
          console.warn(
            JSON.stringify({
              event: 'BACKUP_UPLOAD_LEASE_HEARTBEAT_WARNING',
              errorCode: (err as NodeJS.ErrnoException)?.code || 'HEARTBEAT_ERROR',
              fileName: tempFileName,
              message: sanitizeCleanupWarningText('Failed to refresh durable upload lease heartbeat.'),
              timestamp: new Date().toISOString(),
            })
          );
        }
      });
      leaseWriteChain = next;
      return next;
    };

    const heartbeatIntervalMs = Math.max(500, Math.floor(leaseTtlMs / 3));
    const heartbeatTimer = setInterval(() => {
      void persistLeaseUpdate();
    }, heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    const firstBoundary = Buffer.from(`--${boundary}`, 'ascii');
    const delimiter = Buffer.from(`\r\n--${boundary}`, 'ascii');

    type ParserState = 'PREAMBLE' | 'HEADERS' | 'BODY' | 'AFTER_BOUNDARY' | 'DONE';
    let state: ParserState = 'PREAMBLE';
    let buffer: Buffer = Buffer.alloc(0);

    const fields: Record<string, string> = {};
    let fieldCount = 0;

    let currentFieldName = '';
    let currentIsFile = false;
    let currentFieldChunks: Buffer[] = [];
    let currentFieldBytes = 0;

    let sawFile = false;
    let originalFileName: string | null = null;
    let fileHandle: fs.promises.FileHandle | null = null;
    let pendingOpen: Promise<fs.promises.FileHandle> | null = null;
    let pendingWrite: Promise<void> | null = null;
    let fileSizeBytes = 0;
    const sha256Hasher = crypto.createHash('sha256');
    let magicProbe = Buffer.alloc(0);
    let magicValidated = false;
    let cleanupPromise: Promise<void> | null = null;

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) {
        return cleanupPromise;
      }
      cleanupStarted = true;
      clearInterval(heartbeatTimer);
      cleanupPromise = (async () => {
        try {
          await leaseWriteChain.catch(() => undefined);
          if (pendingOpen) {
            const openPromise = pendingOpen;
            pendingOpen = null;
            try {
              const openedHandle = await openPromise;
              if (!fileHandle) {
                fileHandle = openedHandle;
              }
            } catch {
              // Open failed; nothing to close
            }
          }
          if (pendingWrite) {
            const writePromise = pendingWrite;
            pendingWrite = null;
            await writePromise.catch(() => undefined);
          }
          if (fileHandle) {
            const fh = fileHandle;
            fileHandle = null;
            await fh.close().catch(() => undefined);
          }
          await this.safeUnlinkStagedFile(tempFilePath, options?.storageConfig);
          await this.releaseLeaseIfOwned(stagingDir, leasePath, ownerToken);
        } finally {
          this.activeUploadKeys.delete(activeUploadKey);
        }
      })();
      return cleanupPromise;
    };

    const writeFileBytes = async (chunk: Buffer): Promise<void> => {
      if (chunk.length === 0) return;

      if (cleanupStarted || requestAborted) {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Backup upload connection was interrupted before completion.',
          400
        );
      }

      if (fileSizeBytes + chunk.length > maxFileBytes) {
        throw new BackupUploadError(
          'UPLOAD_TOO_LARGE',
          `Backup upload exceeds the maximum permitted size of ${Math.round(maxFileBytes / (1024 * 1024))} MB.`,
          413
        );
      }

      if (!magicValidated) {
        const needed = BACKUP_ARCHIVE_MAGIC.length - magicProbe.length;
        const take = chunk.subarray(0, Math.min(needed, chunk.length));
        magicProbe = Buffer.concat([magicProbe, take]);
        if (magicProbe.length >= BACKUP_ARCHIVE_MAGIC.length) {
          if (!magicProbe.subarray(0, BACKUP_ARCHIVE_MAGIC.length).equals(BACKUP_ARCHIVE_MAGIC)) {
            throw new BackupUploadError(
              'INVALID_BACKUP_SIGNATURE',
              'Uploaded file is not a valid encrypted CoreERP backup archive (invalid header signature).',
              400
            );
          }
          magicValidated = true;
        }
      }

      if (!fileHandle) {
        const openTask = fs.promises.open(tempFilePath, 'wx', 0o600);
        pendingOpen = openTask;
        try {
          fileHandle = await openTask;
        } finally {
          if (pendingOpen === openTask) {
            pendingOpen = null;
          }
        }
        if (cleanupStarted || requestAborted) {
          throw new BackupUploadError(
            'UPLOAD_ABORTED',
            'Backup upload connection was interrupted before completion.',
            400
          );
        }
      }

      const activeHandle = fileHandle;
      const writeTask = (async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await activeHandle.write(chunk, offset, chunk.length - offset);
          if (bytesWritten <= 0) {
            throw new BackupUploadError(
              'UPLOAD_IO_ERROR',
              'Failed writing uploaded backup bytes to temporary staging storage.',
              500
            );
          }
          offset += bytesWritten;
        }
      })();
      pendingWrite = writeTask;
      try {
        await writeTask;
      } finally {
        if (pendingWrite === writeTask) {
          pendingWrite = null;
        }
      }

      sha256Hasher.update(chunk);
      fileSizeBytes += chunk.length;
    };

    const finalizeCurrentPart = async (): Promise<void> => {
      if (currentIsFile) {
        if (fileSizeBytes === 0) {
          throw new BackupUploadError('EMPTY_UPLOAD', 'Uploaded backup archive file is empty.', 400);
        }
        if (!magicValidated) {
          throw new BackupUploadError(
            'INVALID_BACKUP_SIGNATURE',
            'Uploaded file is too short to be a valid CoreERP backup archive.',
            400
          );
        }
        if (fileHandle) {
          const fh = fileHandle;
          await fh.sync();
          fileHandle = null;
          await fh.close();
        }
      } else {
        fields[currentFieldName] = Buffer.concat(currentFieldChunks).toString('utf8');
        currentFieldChunks = [];
        currentFieldBytes = 0;
      }
    };

    const processBuffer = async (): Promise<void> => {
      while (state !== 'DONE') {
        if (state === 'PREAMBLE') {
          const idx = buffer.indexOf(firstBoundary);
          if (idx === -1) {
            // Keep tail in case boundary spans chunk edge
            if (buffer.length > firstBoundary.length * 2) {
              buffer = buffer.subarray(buffer.length - firstBoundary.length);
            }
            return;
          }
          buffer = buffer.subarray(idx + firstBoundary.length);
          state = 'AFTER_BOUNDARY';
          continue;
        }

        if (state === 'AFTER_BOUNDARY') {
          if (buffer.length < 2) return;
          const marker = buffer.subarray(0, 2).toString('ascii');
          if (marker === '--') {
            state = 'DONE';
            buffer = Buffer.alloc(0);
            return;
          }
          if (marker === '\r\n') {
            buffer = buffer.subarray(2);
            state = 'HEADERS';
            continue;
          }
          throw new BackupUploadError(
            'MALFORMED_MULTIPART',
            'Malformed multipart boundary terminator.',
            400
          );
        }

        if (state === 'HEADERS') {
          const headerEnd = buffer.indexOf(HEADER_SEPARATOR);
          if (headerEnd === -1) {
            if (buffer.length > MAX_PART_HEADER_BYTES) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Multipart section headers exceed maximum permitted size.',
                400
              );
            }
            return;
          }
          const headerBlock = buffer.subarray(0, headerEnd).toString('utf8');
          buffer = buffer.subarray(headerEnd + HEADER_SEPARATOR.length);

          const { fieldName, fileName } = parsePartDisposition(headerBlock);
          currentFieldName = fieldName;

          if (fileName !== null) {
            if (sawFile) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Only a single backup archive file may be uploaded per request.',
                400
              );
            }
            if (
              options?.expectedFileFieldName &&
              fieldName !== options.expectedFileFieldName
            ) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                `Unexpected file upload field "${fieldName}". Expected "${options.expectedFileFieldName}".`,
                400
              );
            }
            originalFileName = validateSafeUploadFileName(fileName);
            sawFile = true;
            currentIsFile = true;
          } else {
            fieldCount += 1;
            if (fieldCount > MAX_TEXT_FIELDS) {
              throw new BackupUploadError(
                'MALFORMED_MULTIPART',
                'Too many form fields in backup upload request.',
                400
              );
            }
            currentIsFile = false;
            currentFieldChunks = [];
            currentFieldBytes = 0;
          }
          state = 'BODY';
          continue;
        }

        if (state === 'BODY') {
          const delimIdx = buffer.indexOf(delimiter);
          if (delimIdx !== -1) {
            const payloadSlice = buffer.subarray(0, delimIdx);
            if (currentIsFile) {
              await writeFileBytes(payloadSlice);
            } else {
              currentFieldBytes += payloadSlice.length;
              if (currentFieldBytes > MAX_TEXT_FIELD_BYTES) {
                throw new BackupUploadError(
                  'MALFORMED_MULTIPART',
                  `Form field "${currentFieldName}" exceeds maximum permitted length.`,
                  400
                );
              }
              currentFieldChunks.push(Buffer.from(payloadSlice));
            }
            await finalizeCurrentPart();
            buffer = buffer.subarray(delimIdx + delimiter.length);
            state = 'AFTER_BOUNDARY';
            continue;
          }

          // Flush safe prefix while keeping rolling overlap buffer (`delimiter.length - 1`)
          const keepBytes = delimiter.length - 1;
          if (buffer.length > keepBytes) {
            const flushEnd = buffer.length - keepBytes;
            const safeSlice = buffer.subarray(0, flushEnd);
            if (currentIsFile) {
              await writeFileBytes(safeSlice);
            } else {
              currentFieldBytes += safeSlice.length;
              if (currentFieldBytes > MAX_TEXT_FIELD_BYTES) {
                throw new BackupUploadError(
                  'MALFORMED_MULTIPART',
                  `Form field "${currentFieldName}" exceeds maximum permitted length.`,
                  400
                );
              }
              currentFieldChunks.push(Buffer.from(safeSlice));
            }
            buffer = buffer.subarray(flushEnd);
          }
          return;
        }
      }
    };

    try {
      throwIfEarlyRequestTerminated();
      for await (const rawChunk of req) {
        if (requestAborted) {
          throw new BackupUploadError(
            'UPLOAD_ABORTED',
            'Backup upload connection was interrupted before completion.',
            400
          );
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        await processBuffer();
        if ((state as ParserState) === 'DONE') {
          break;
        }
      }

      if (requestAborted || (state as ParserState) !== 'DONE') {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Upload stream ended before the backup archive transfer completed.',
          400
        );
      }

      if (!sawFile || !originalFileName) {
        throw new BackupUploadError(
          'MISSING_FILE',
          'Please attach a .coreerp-backup archive file to upload.',
          400
        );
      }

      // Sanity check file exists as a regular non-symlink file
      const st = await fs.promises.lstat(tempFilePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new BackupUploadError(
          'SYMLINK_REJECTED',
          'Staged backup upload file is not a regular file.',
          500
        );
      }

      return {
        uploadId,
        tempFilePath,
        leasePath,
        ownerToken,
        originalFileName,
        sizeBytes: fileSizeBytes,
        sha256: sha256Hasher.digest('hex'),
        fields,
        setPhase: (phase: UploadLeasePhase) => persistLeaseUpdate(phase),
        refreshLease: () => persistLeaseUpdate(),
        cleanup,
      };
    } catch (err) {
      await cleanup();
      // Ensure unread request body doesn't leave socket hanging
      if (!req.readableEnded && !req.destroyed) {
        req.resume();
      }
      if (err instanceof BackupUploadError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
        throw new BackupUploadError(
          'UPLOAD_ABORTED',
          'Backup upload connection was interrupted before completion.',
          400
        );
      }
      throw new BackupUploadError(
        'UPLOAD_IO_ERROR',
        'Failed to process streaming backup upload.',
        500
      );
    }
    } finally {
      req.removeListener('aborted', onRequestAborted);
      req.removeListener('error', onRequestError);
    }
  }
}
