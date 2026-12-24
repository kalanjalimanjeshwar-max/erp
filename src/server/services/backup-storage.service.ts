import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_ARCHIVE_EXTENSION,
  BackupEncryptionMode,
} from '../security/backup-crypto.service.js';
import {
  isPathStrictlyContained,
  resolveStorageRoot,
} from '../config/runtime-paths.js';
import { renameWithNtfsRetry, unlinkWithNtfsRetry } from '../utils/fs-retry.js';

/**
 * CoreERP Backup Storage & Company File Bundler Service (Phase 11B)
 *
 * Dedicated backup storage location:
 *   `<storageRoot>/backups/<companyId>/`  (in Docker: `/app/storage/backups/<companyId>/`)
 *
 * Company file sources bundled into encrypted archives:
 *   - `<storageRoot>/receipts/<companyId>/`
 *   - `<storageRoot>/branding/<companyId>/`
 *
 * Security Invariants:
 * - Strict UUID validation for `companyId` and `backupId`.
 * - Strict `path.resolve` + trailing `path.sep` containment on every path.
 * - Never overwrites existing backup archive files (exclusive `wx` / `link` semantics).
 * - Never follows or bundles symlinks, `_setup` staging directories, hidden/temp files,
 *   `.env*` files, or ESSL biometric bridge files.
 * - Never stores passphrases or bank secrets in sidecar metadata files.
 */

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FILE_NAME_REGEX = /^[A-Za-z0-9._-]{1,255}$/;
const META_FILE_SUFFIX = '.meta.json';
const TEMP_FILE_PREFIX = '.tmp-';

export type BackupTriggerType = 'MANUAL' | 'SCHEDULED' | 'PRE_RESTORE_SAFETY';
export type BackupRecordStatus = 'COMPLETED' | 'FAILED';

export interface StoredBackupMetadata {
  version: 1;
  backupId: string;
  companyId: string;
  companyCode: string;
  companyName: string;
  fileName: string;
  archiveSizeBytes: number;
  archiveSha256: string;
  createdAt: string;
  createdByUserId: string | null;
  triggerType: BackupTriggerType;
  status: BackupRecordStatus;
  encryptionMode: BackupEncryptionMode;
  schemaVersion: string;
  migrationCount: number;
  totalRows: number;
  tableCounts: Record<string, number>;
  fileCount: number;
  totalFileBytes: number;
  bankSecretCount: number;
  pinned: boolean;
  notes?: string | null;
  lastVerifiedAt?: string | null;
  errorSummary?: string | null;
}

export interface BundledCompanyFileDescriptor {
  sourceArea: 'receipts' | 'branding';
  fileName: string;
  archivePath: string;
  diskPath: string;
  byteLength: number;
  expectedDbSha256: string | null;
}

export class BackupStorageError extends Error {
  public readonly code:
    | 'INVALID_ID'
    | 'PATH_TRAVERSAL'
    | 'NOT_FOUND'
    | 'ALREADY_EXISTS'
    | 'SYMLINK_REJECTED'
    | 'FILE_HASH_MISMATCH'
    | 'MISSING_REFERENCED_FILE'
    | 'CORRUPT_METADATA'
    | 'IO_ERROR';
  public readonly statusCode: number;

  constructor(
    code:
      | 'INVALID_ID'
      | 'PATH_TRAVERSAL'
      | 'NOT_FOUND'
      | 'ALREADY_EXISTS'
      | 'SYMLINK_REJECTED'
      | 'FILE_HASH_MISMATCH'
      | 'MISSING_REFERENCED_FILE'
      | 'CORRUPT_METADATA'
      | 'IO_ERROR',
    message: string,
    statusCode = 400
  ) {
    super(message);
    this.name = 'BackupStorageError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface BackupStorageRootConfig {
  /** Base storage root directory (default: `<cwd>/storage`, which is `/app/storage` in Docker) */
  storageRoot?: string;
  /** Optional explicit override for backup directory (default: `<storageRoot>/backups`) */
  backupsRoot?: string;
}

export interface CorruptSidecarWarning {
  backupId: string;
  fileName: string;
  reason: string;
}

export class BackupStorageService {
  static resolveStorageRoots(config?: BackupStorageRootConfig): {
    storageRoot: string;
    backupsRoot: string;
    receiptsRoot: string;
    brandingRoot: string;
  } {
    const envBackupDir = process.env.BACKUP_STORAGE_DIR?.trim();
    const hasExplicitStorageRoot = Boolean(config?.storageRoot);
    const storageRoot = resolveStorageRoot(config?.storageRoot);
    // Precedence: explicit `config.backupsRoot` > explicit `config.storageRoot/backups`
    // > `BACKUP_STORAGE_DIR` env override > default `<STORAGE_ROOT>/backups`.
    const backupsRoot = path.resolve(
      config?.backupsRoot ||
        (hasExplicitStorageRoot
          ? path.join(storageRoot, 'backups')
          : envBackupDir || path.join(storageRoot, 'backups'))
    );
    const receiptsRoot = path.resolve(storageRoot, 'receipts');
    const brandingRoot = path.resolve(storageRoot, 'branding');
    return { storageRoot, backupsRoot, receiptsRoot, brandingRoot };
  }

  static assertValidUuid(value: string, label: string): string {
    if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
      throw new BackupStorageError('INVALID_ID', `Invalid ${label} identifier.`, 400);
    }
    return value;
  }

  static ensureContainedPath(baseDir: string, targetPath: string): string {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    if (!isPathStrictlyContained(resolvedBase, resolvedTarget)) {
      throw new BackupStorageError(
        'PATH_TRAVERSAL',
        'Resolved storage path escapes permitted containment directory.',
        400
      );
    }
    return resolvedTarget;
  }

  static getCompanyBackupDir(companyId: string, config?: BackupStorageRootConfig): string {
    const safeCompanyId = this.assertValidUuid(companyId, 'companyId');
    const { backupsRoot } = this.resolveStorageRoots(config);
    return this.ensureContainedPath(backupsRoot, path.join(backupsRoot, safeCompanyId));
  }

  /**
   * Resolves all company-scoped storage directories (receipts & branding) with strict
   * UUID validation and root containment guarantees. Never resolves to `_setup` or another company.
   */
  static getCompanyStorageDirs(
    companyId: string,
    config?: BackupStorageRootConfig
  ): {
    storageRoot: string;
    receiptsRoot: string;
    brandingRoot: string;
    companyReceiptsDir: string;
    companyBrandingDir: string;
  } {
    const safeCompanyId = this.assertValidUuid(companyId, 'companyId');
    const { storageRoot, receiptsRoot, brandingRoot } = this.resolveStorageRoots(config);
    const companyReceiptsDir = this.ensureContainedPath(
      receiptsRoot,
      path.join(receiptsRoot, safeCompanyId)
    );
    const companyBrandingDir = this.ensureContainedPath(
      brandingRoot,
      path.join(brandingRoot, safeCompanyId)
    );
    return {
      storageRoot,
      receiptsRoot,
      brandingRoot,
      companyReceiptsDir,
      companyBrandingDir,
    };
  }

  static async ensureCompanyBackupDir(
    companyId: string,
    config?: BackupStorageRootConfig
  ): Promise<string> {
    const dir = this.getCompanyBackupDir(companyId, config);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o750 });
    return dir;
  }

  /**
   * Builds a deterministic, collision-resistant, path-safe archive filename.
   */
  static buildArchiveFileName(companyCode: string, backupId: string, createdAtIso: string): string {
    const safeCode =
      String(companyCode || 'COMPANY')
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '_')
        .slice(0, 32) || 'COMPANY';
    const stamp = createdAtIso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace(/[^A-Z0-9]/gi, '');
    const shortId = this.assertValidUuid(backupId, 'backupId').slice(0, 8);
    return `coreerp_${safeCode}_${stamp}_${shortId}${BACKUP_ARCHIVE_EXTENSION}`;
  }

  static getBackupArchivePath(
    companyId: string,
    fileName: string,
    config?: BackupStorageRootConfig
  ): string {
    const dir = this.getCompanyBackupDir(companyId, config);
    const base = path.basename(fileName);
    if (
      !base ||
      base !== fileName ||
      !SAFE_FILE_NAME_REGEX.test(base) ||
      !base.endsWith(BACKUP_ARCHIVE_EXTENSION) ||
      base.startsWith('.')
    ) {
      throw new BackupStorageError('PATH_TRAVERSAL', 'Invalid backup archive filename.', 400);
    }
    return this.ensureContainedPath(dir, path.join(dir, base));
  }

  static getBackupMetadataPath(
    companyId: string,
    backupId: string,
    config?: BackupStorageRootConfig
  ): string {
    const dir = this.getCompanyBackupDir(companyId, config);
    const safeBackupId = this.assertValidUuid(backupId, 'backupId');
    return this.ensureContainedPath(dir, path.join(dir, `${safeBackupId}${META_FILE_SUFFIX}`));
  }

  /**
   * Allocates a unique temporary file path inside `<backupsRoot>/<companyId>/` for atomic writing.
   */
  static getTempArchivePath(
    companyId: string,
    backupId: string,
    config?: BackupStorageRootConfig
  ): string {
    const dir = this.getCompanyBackupDir(companyId, config);
    const safeBackupId = this.assertValidUuid(backupId, 'backupId');
    const nonce = crypto.randomBytes(6).toString('hex');
    return this.ensureContainedPath(
      dir,
      path.join(dir, `${TEMP_FILE_PREFIX}${safeBackupId}-${nonce}${BACKUP_ARCHIVE_EXTENSION}`)
    );
  }

  /**
   * Atomically promotes a freshly written encrypted temp archive to its final path
   * WITHOUT ever overwriting an existing archive (uses hard-link `fs.promises.link` + `unlink`).
   */
  static async promoteTempArchiveNoOverwrite(
    tempPath: string,
    finalPath: string
  ): Promise<void> {
    try {
      await fs.promises.link(tempPath, finalPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new BackupStorageError(
          'ALREADY_EXISTS',
          'Backup archive already exists; refusing to overwrite existing archive.',
          409
        );
      }
      throw new BackupStorageError(
        'IO_ERROR',
        `Failed to finalize backup archive: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
    await unlinkWithNtfsRetry(tempPath, { windowsOnly: true }).catch(() => undefined);
  }

  /**
   * Writes backup metadata sidecar `<backupId>.meta.json` with restrictive `0o600` mode.
   * For initial creation, uses `wx` (exclusive); for updates (e.g. `lastVerifiedAt` or `pinned`),
   * uses atomic temp-file rename.
   */
  static async writeBackupMetadata(
    meta: StoredBackupMetadata,
    options?: { allowUpdate?: boolean; config?: BackupStorageRootConfig }
  ): Promise<string> {
    const dir = await this.ensureCompanyBackupDir(meta.companyId, options?.config);
    const metaPath = this.getBackupMetadataPath(meta.companyId, meta.backupId, options?.config);
    const payload = Buffer.from(JSON.stringify(meta, null, 2), 'utf8');

    if (!options?.allowUpdate) {
      let fh: fs.promises.FileHandle | null = null;
      try {
        fh = await fs.promises.open(metaPath, 'wx', 0o600);
        await fh.writeFile(payload);
        await fh.sync();
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          throw new BackupStorageError(
            'ALREADY_EXISTS',
            `Backup metadata for ${meta.backupId} already exists.`,
            409
          );
        }
        throw new BackupStorageError(
          'IO_ERROR',
          `Failed to write backup metadata: ${err instanceof Error ? err.message : 'unknown error'}`,
          500
        );
      } finally {
        if (fh) await fh.close().catch(() => undefined);
      }
      return metaPath;
    }

    const tmpMeta = this.ensureContainedPath(
      dir,
      path.join(dir, `${TEMP_FILE_PREFIX}${meta.backupId}-${crypto.randomBytes(4).toString('hex')}.meta.json`)
    );
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(tmpMeta, 'wx', 0o600);
      await fh.writeFile(payload);
      await fh.sync();
      await fh.close();
      fh = null;
      await renameWithNtfsRetry(tmpMeta, metaPath, { windowsOnly: true });
      return metaPath;
    } catch (err) {
      if (fh) await fh.close().catch(() => undefined);
      await unlinkWithNtfsRetry(tmpMeta, { windowsOnly: true }).catch(() => undefined);
      throw new BackupStorageError(
        'IO_ERROR',
        `Failed to update backup metadata: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
  }

  static async readBackupMetadata(
    companyId: string,
    backupId: string,
    config?: BackupStorageRootConfig
  ): Promise<StoredBackupMetadata | null> {
    const metaPath = this.getBackupMetadataPath(companyId, backupId, config);
    try {
      const stat = await fs.promises.lstat(metaPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new BackupStorageError('SYMLINK_REJECTED', 'Rejected non-regular backup metadata file.', 400);
      }
      const raw = await fs.promises.readFile(metaPath, 'utf8');
      let parsedUnknown: unknown;
      try {
        parsedUnknown = JSON.parse(raw);
      } catch {
        throw new BackupStorageError(
          'CORRUPT_METADATA',
          `Backup metadata sidecar for "${backupId}" contains malformed JSON.`,
          500
        );
      }
      if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
        throw new BackupStorageError(
          'CORRUPT_METADATA',
          `Backup metadata sidecar for "${backupId}" is not a JSON object.`,
          500
        );
      }
      const parsed = parsedUnknown as Partial<StoredBackupMetadata>;
      if (
        parsed.version !== 1 ||
        typeof parsed.fileName !== 'string' ||
        parsed.fileName.length === 0 ||
        typeof parsed.createdAt !== 'string' ||
        parsed.createdAt.length === 0 ||
        typeof parsed.status !== 'string'
      ) {
        throw new BackupStorageError(
          'CORRUPT_METADATA',
          `Backup metadata sidecar for "${backupId}" is missing required fields.`,
          500
        );
      }
      if (parsed.companyId !== companyId || parsed.backupId !== backupId) {
        throw new BackupStorageError(
          'PATH_TRAVERSAL',
          'Backup metadata ownership does not match requested company or backup ID.',
          403
        );
      }
      return parsed as StoredBackupMetadata;
    } catch (err) {
      if (err instanceof BackupStorageError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') return null;
      throw new BackupStorageError(
        'IO_ERROR',
        `Failed to read backup metadata: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
  }

  /**
   * Lists all valid stored backup metadata sidecars exclusively within `<backupsRoot>/<companyId>/`,
   * isolating any individual corrupted sidecar so listing and retention remain operational.
   */
  static async listCompanyBackupsWithDiagnostics(
    companyId: string,
    config?: BackupStorageRootConfig
  ): Promise<{ backups: StoredBackupMetadata[]; corruptSidecars: CorruptSidecarWarning[] }> {
    const dir = this.getCompanyBackupDir(companyId, config);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { backups: [], corruptSidecars: [] };
      }
      throw new BackupStorageError(
        'IO_ERROR',
        `Failed to list company backups directory: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }

    const results: StoredBackupMetadata[] = [];
    const corruptSidecars: CorruptSidecarWarning[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!entry.name.endsWith(META_FILE_SUFFIX) || entry.name.startsWith(TEMP_FILE_PREFIX)) {
        continue;
      }
      const backupId = entry.name.slice(0, -META_FILE_SUFFIX.length);
      if (!UUID_REGEX.test(backupId)) continue;
      try {
        const meta = await this.readBackupMetadata(companyId, backupId, config);
        if (meta) {
          results.push(meta);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'corrupt sidecar metadata';
        corruptSidecars.push({ backupId, fileName: entry.name, reason });
        console.warn(
          `[BackupStorageService] Skipping corrupt backup metadata sidecar (${entry.name}) for company ${companyId}: ${reason}`
        );
      }
    }

    results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { backups: results, corruptSidecars };
  }

  /**
   * Lists all stored backup metadata sidecars exclusively within `<backupsRoot>/<companyId>/`.
   */
  static async listCompanyBackupsOnDisk(
    companyId: string,
    config?: BackupStorageRootConfig
  ): Promise<StoredBackupMetadata[]> {
    const { backups } = await this.listCompanyBackupsWithDiagnostics(companyId, config);
    return backups;
  }

  /**
   * Opens a safe, contained read stream for an existing company backup archive.
   */
  static async openBackupArchiveStream(
    companyId: string,
    backupId: string,
    config?: BackupStorageRootConfig
  ): Promise<{
    stream: fs.ReadStream;
    meta: StoredBackupMetadata;
    archivePath: string;
    sizeBytes: number;
  }> {
    const meta = await this.readBackupMetadata(companyId, backupId, config);
    if (!meta) {
      throw new BackupStorageError('NOT_FOUND', `Backup "${backupId}" was not found for this company.`, 404);
    }
    const archivePath = this.getBackupArchivePath(companyId, meta.fileName, config);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(archivePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new BackupStorageError(
          'NOT_FOUND',
          `Backup archive file for "${backupId}" is missing from storage.`,
          404
        );
      }
      throw new BackupStorageError(
        'IO_ERROR',
        `Unable to access backup archive: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new BackupStorageError('SYMLINK_REJECTED', 'Backup archive path is not a regular file.', 400);
    }

    const stream = fs.createReadStream(archivePath, { highWaterMark: 64 * 1024 });
    return {
      stream,
      meta,
      archivePath,
      sizeBytes: stat.size,
    };
  }

  /**
   * Deletes a company's backup archive and sidecar metadata from disk.
   */
  static async deleteBackupFiles(
    companyId: string,
    backupId: string,
    meta?: StoredBackupMetadata | null,
    config?: BackupStorageRootConfig
  ): Promise<{ deletedArchive: boolean; deletedMeta: boolean }> {
    const resolvedMeta = meta ?? (await this.readBackupMetadata(companyId, backupId, config));
    let deletedArchive = false;
    let deletedMeta = false;

    if (resolvedMeta) {
      const archivePath = this.getBackupArchivePath(companyId, resolvedMeta.fileName, config);
      try {
        const st = await fs.promises.lstat(archivePath);
        if (st.isFile() && !st.isSymbolicLink()) {
          await unlinkWithNtfsRetry(archivePath, { windowsOnly: true });
          deletedArchive = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new BackupStorageError(
            'IO_ERROR',
            `Failed to delete backup archive file: ${err instanceof Error ? err.message : 'unknown error'}`,
            500
          );
        }
      }
    }

    const metaPath = this.getBackupMetadataPath(companyId, backupId, config);
    try {
      const st = await fs.promises.lstat(metaPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        await unlinkWithNtfsRetry(metaPath, { windowsOnly: true });
        deletedMeta = true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new BackupStorageError(
          'IO_ERROR',
          `Failed to delete backup metadata file: ${err instanceof Error ? err.message : 'unknown error'}`,
          500
        );
      }
    }

    return { deletedArchive, deletedMeta };
  }

  /**
   * Cleans up orphaned `.tmp-*` files older than `maxAgeMs` inside a company's backup directory.
   */
  static async cleanupStaleTempFiles(
    companyId: string,
    maxAgeMs = 60 * 60 * 1000,
    config?: BackupStorageRootConfig
  ): Promise<number> {
    const dir = this.getCompanyBackupDir(companyId, config);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
      return 0;
    }

    const now = Date.now();
    let cleaned = 0;
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!entry.name.startsWith(TEMP_FILE_PREFIX)) continue;
      const fullPath = this.ensureContainedPath(dir, path.join(dir, entry.name));
      try {
        const st = await fs.promises.lstat(fullPath);
        if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs >= maxAgeMs) {
          await unlinkWithNtfsRetry(fullPath, { windowsOnly: true });
          cleaned += 1;
        }
      } catch {
        // Ignore transient cleanup race
      }
    }
    return cleaned;
  }

  /**
   * Collects all company-owned files to bundle into the backup archive:
   * - `storage/receipts/<companyId>/*`
   * - `storage/branding/<companyId>/*` (binaries, `.fallback.png`, `.meta.json`)
   *
   * Explicitly excludes:
   * - `storage/branding/_setup/` (transient setup staging)
   * - All other companies' directories
   * - Symlinks, subdirectories, hidden/temp files, `.env*`, ESSL runtime files
   *
   * Optionally cross-checks `ExpenseClaimAttachment` SHA-256 hashes against disk files
   * when `expectedReceiptHashes` is provided (mapping `fileName -> sha256Hash`).
   */
  static async collectCompanyFilesForBackup(params: {
    companyId: string;
    config?: BackupStorageRootConfig;
    expectedReceiptHashes?: Map<string, string>;
    expectedBrandingFiles?: Set<string>;
    expectedBrandingHashes?: Map<string, string>;
    verifyExpectedHashes?: boolean;
  }): Promise<BundledCompanyFileDescriptor[]> {
    const safeCompanyId = this.assertValidUuid(params.companyId, 'companyId');
    const { receiptsRoot, brandingRoot } = this.resolveStorageRoots(params.config);

    const collected: BundledCompanyFileDescriptor[] = [];
    const collectedByArea: Record<'receipts' | 'branding', Set<string>> = {
      receipts: new Set<string>(),
      branding: new Set<string>(),
    };

    const areas: Array<{ area: 'receipts' | 'branding'; rootDir: string }> = [
      { area: 'receipts', rootDir: receiptsRoot },
      { area: 'branding', rootDir: brandingRoot },
    ];

    for (const { area, rootDir } of areas) {
      const companyDir = this.ensureContainedPath(rootDir, path.join(rootDir, safeCompanyId));
      let dirEntries: fs.Dirent[];
      try {
        const dirStat = await fs.promises.lstat(companyDir);
        if (dirStat.isSymbolicLink()) {
          throw new BackupStorageError(
            'SYMLINK_REJECTED',
            `Company ${area} storage directory cannot be a symbolic link.`,
            400
          );
        }
        if (!dirStat.isDirectory()) {
          continue;
        }
        dirEntries = await fs.promises.readdir(companyDir, { withFileTypes: true });
      } catch (err) {
        if (err instanceof BackupStorageError) throw err;
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue;
        }
        throw new BackupStorageError(
          'IO_ERROR',
          `Failed to scan company ${area} directory: ${err instanceof Error ? err.message : 'unknown error'}`,
          500
        );
      }

      // Deterministic sorted order
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirEntries) {
        // Reject symlinks explicitly (defense against escaping company storage via symlink)
        if (entry.isSymbolicLink()) {
          throw new BackupStorageError(
            'SYMLINK_REJECTED',
            `Symbolic link "${entry.name}" inside company ${area} storage is prohibited.`,
            400
          );
        }
        // Only regular files directly inside `<area>/<companyId>/` are valid; skip nested dirs/temp files
        if (!entry.isFile()) continue;
        if (
          entry.name.startsWith('.') ||
          entry.name.startsWith('_') ||
          !SAFE_FILE_NAME_REGEX.test(entry.name)
        ) {
          continue;
        }

        const diskPath = this.ensureContainedPath(companyDir, path.join(companyDir, entry.name));
        const st = await fs.promises.lstat(diskPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new BackupStorageError(
            'SYMLINK_REJECTED',
            `Symbolic link detected while inspecting "${entry.name}" in ${area} storage.`,
            400
          );
        }

        const expectedDbSha256 =
          area === 'receipts'
            ? (params.expectedReceiptHashes?.get(entry.name) ?? null)
            : (params.expectedBrandingHashes?.get(entry.name) ?? null);

        if (params.verifyExpectedHashes && expectedDbSha256) {
          const actualSha = await this.computeFileSha256(diskPath);
          if (actualSha !== expectedDbSha256) {
            throw new BackupStorageError(
              'FILE_HASH_MISMATCH',
              area === 'receipts'
                ? `Receipt attachment "${entry.name}" failed SHA-256 verification against ExpenseClaimAttachment record.`
                : `Branding asset "${entry.name}" failed SHA-256 verification against BRANDING_ASSETS_V1 record.`,
              500
            );
          }
        }

        collectedByArea[area].add(entry.name);
        collected.push({
          sourceArea: area,
          fileName: entry.name,
          archivePath: `files/${area}/${safeCompanyId}/${entry.name}`,
          diskPath,
          byteLength: st.size,
          expectedDbSha256,
        });
      }
    }

    // Fail closed if any DB-referenced ExpenseClaimAttachment file is missing on disk
    if (params.expectedReceiptHashes && params.expectedReceiptHashes.size > 0) {
      const missingReceipts: string[] = [];
      for (const expectedFileName of params.expectedReceiptHashes.keys()) {
        if (!collectedByArea.receipts.has(expectedFileName)) {
          missingReceipts.push(expectedFileName);
        }
      }
      if (missingReceipts.length > 0) {
        throw new BackupStorageError(
          'MISSING_REFERENCED_FILE',
          `Referenced receipt attachment file(s) missing from company storage: ${missingReceipts.slice(0, 5).join(', ')}.`,
          500
        );
      }
    }

    // Fail closed if any active BRANDING_ASSETS_V1 file is missing on disk
    if (params.expectedBrandingFiles && params.expectedBrandingFiles.size > 0) {
      const missingBranding: string[] = [];
      for (const expectedFileName of params.expectedBrandingFiles) {
        if (!collectedByArea.branding.has(expectedFileName)) {
          missingBranding.push(expectedFileName);
        }
      }
      if (missingBranding.length > 0) {
        throw new BackupStorageError(
          'MISSING_REFERENCED_FILE',
          `Referenced active branding asset file(s) missing from company storage: ${missingBranding.slice(0, 5).join(', ')}.`,
          500
        );
      }
    }

    return collected;
  }

  static async computeFileSha256(filePath: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    try {
      for await (const chunk of rs) {
        hash.update(chunk);
      }
      return hash.digest('hex');
    } finally {
      rs.destroy();
    }
  }
}
