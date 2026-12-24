import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BackupStorageRootConfig,
  BackupStorageService,
} from './backup-storage.service.js';
import {
  areNormalizedPathsEqual,
  normalizeWindowsDriveLetter,
} from '../config/runtime-paths.js';
import { sanitizeSensitiveText } from './audit.service.js';
import { renameWithNtfsRetry, unlinkWithNtfsRetry } from '../utils/fs-retry.js';

/**
 * CoreERP Persistent Crash-Recovery Restore Journal (Phase 11C Security Remediation — CRITICAL-1)
 *
 * Persists durable, atomic restore intent and promotion state under:
 *   `<storageRoot>/.restore-journal/<restoreId>.json`
 *
 * Security & Durability Guarantees:
 * - Atomic durable writes via temporary file (`wx`, mode `0o600`) -> `fh.sync()` ->
 *   POSIX `rename()` -> parent-directory `fsync`.
 * - Rejects symbolic links anywhere along the journal directory or journal files.
 * - NEVER stores passphrases, plaintext bank secrets, credentials, or auth tokens.
 * - Durable lifecycle states: `PREPARED`, `PROMOTING`, `PROMOTION_PENDING_RECOVERY`, `COMPLETED`.
 * - Fail-closed unresolved-journal detection blocks concurrent backup/restore operations
 *   for affected companies (and on corrupt/unreadable journals) until reconciliation completes.
 */

export type RestoreJournalState =
  | 'PREPARED'
  | 'PROMOTING'
  | 'PROMOTION_PENDING_RECOVERY'
  | 'COMPLETED';

export type RestoreAreaStatus = 'PENDING' | 'MOVED_LIVE' | 'PROMOTED';

export type RestoreJournalMode = 'FRESH_INSTALL' | 'EXISTING_COMPANY';

export interface RestoreJournalExpectedFile {
  fileName: string;
  sha256: string;
  byteLength: number;
}

export interface RestoreJournalRecord {
  version: 1;
  restoreId: string;
  companyId: string;
  mode: RestoreJournalMode;
  sourceBackupId: string;
  sourceArchiveSha256: string;
  safetyBackupId: string | null;
  state: RestoreJournalState;
  stagedDirs: {
    receipts: string;
    branding: string;
  };
  rollbackDirs: {
    receipts: string;
    branding: string;
  };
  liveDirs: {
    receipts: string;
    branding: string;
  };
  areaStatus: {
    receipts: RestoreAreaStatus;
    branding: RestoreAreaStatus;
  };
  expectedFiles: {
    receipts: RestoreJournalExpectedFile[];
    branding: RestoreJournalExpectedFile[];
  };
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptJournalEntry {
  fileName: string;
  filePath: string;
  reason: string;
}

export interface ListedRestoreJournals {
  journals: RestoreJournalRecord[];
  corruptEntries: CorruptJournalEntry[];
}

export class RestoreJournalError extends Error {
  public readonly code:
    | 'INVALID_JOURNAL'
    | 'SYMLINK_REJECTED'
    | 'UNRESOLVED_RESTORE_JOURNAL'
    | 'JOURNAL_IO_ERROR';
  public readonly statusCode: number;

  constructor(
    code:
      | 'INVALID_JOURNAL'
      | 'SYMLINK_REJECTED'
      | 'UNRESOLVED_RESTORE_JOURNAL'
      | 'JOURNAL_IO_ERROR',
    message: string,
    statusCode = 500
  ) {
    super(message);
    this.name = 'RestoreJournalError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const VALID_STATES = new Set<RestoreJournalState>([
  'PREPARED',
  'PROMOTING',
  'PROMOTION_PENDING_RECOVERY',
  'COMPLETED',
]);

const VALID_AREA_STATUSES = new Set<RestoreAreaStatus>(['PENDING', 'MOVED_LIVE', 'PROMOTED']);

const FORBIDDEN_SECRET_PATTERNS = [
  /enc:v\d+:/i,
  /__COREERP_BANK_SECRET_REF__:/,
  /__BACKUP_SECRET_REF__:/,
  /"passphrase"\s*:/i,
  /"plaintext"\s*:/i,
  /"passwordHash"\s*:/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

export const RESTORE_TMP_DIR_NAME = '.restore-tmp';

export interface ExpectedRestoreAreaPaths {
  runSlug: string;
  areaRoots: { receipts: string; branding: string };
  areaTmpRoots: { receipts: string; branding: string };
  areaRunDirs: { receipts: string; branding: string };
  stagedDirs: { receipts: string; branding: string };
  rollbackDirs: { receipts: string; branding: string };
  liveDirs: { receipts: string; branding: string };
}

/**
 * Computes the exact canonical normalized paths for a restore run (`<companyId>-<restoreId>`).
 * Shared by `RestoreJournalService` and `StagedCompanyFileRestore` so journal validation and
 * reconciliation enforce identical exact-path bindings.
 */
export function buildExpectedRestoreAreaPaths(
  companyId: string,
  restoreId: string,
  storageConfig?: BackupStorageRootConfig
): ExpectedRestoreAreaPaths {
  const safeCompanyId = BackupStorageService.assertValidUuid(companyId, 'companyId');
  const safeRestoreId = BackupStorageService.assertValidUuid(restoreId, 'restoreId');
  const dirs = BackupStorageService.getCompanyStorageDirs(safeCompanyId, storageConfig);
  const runSlug = `${safeCompanyId}-${safeRestoreId}`;

  const receiptsTmpRoot = BackupStorageService.ensureContainedPath(
    dirs.receiptsRoot,
    path.join(dirs.receiptsRoot, RESTORE_TMP_DIR_NAME)
  );
  const brandingTmpRoot = BackupStorageService.ensureContainedPath(
    dirs.brandingRoot,
    path.join(dirs.brandingRoot, RESTORE_TMP_DIR_NAME)
  );
  const receiptsRunDir = BackupStorageService.ensureContainedPath(
    receiptsTmpRoot,
    path.join(receiptsTmpRoot, runSlug)
  );
  const brandingRunDir = BackupStorageService.ensureContainedPath(
    brandingTmpRoot,
    path.join(brandingTmpRoot, runSlug)
  );

  return {
    runSlug,
    areaRoots: {
      receipts: path.resolve(dirs.receiptsRoot),
      branding: path.resolve(dirs.brandingRoot),
    },
    areaTmpRoots: {
      receipts: path.resolve(receiptsTmpRoot),
      branding: path.resolve(brandingTmpRoot),
    },
    areaRunDirs: {
      receipts: path.resolve(receiptsRunDir),
      branding: path.resolve(brandingRunDir),
    },
    stagedDirs: {
      receipts: path.resolve(
        BackupStorageService.ensureContainedPath(receiptsRunDir, path.join(receiptsRunDir, 'staged'))
      ),
      branding: path.resolve(
        BackupStorageService.ensureContainedPath(brandingRunDir, path.join(brandingRunDir, 'staged'))
      ),
    },
    rollbackDirs: {
      receipts: path.resolve(
        BackupStorageService.ensureContainedPath(
          receiptsRunDir,
          path.join(receiptsRunDir, 'rollback')
        )
      ),
      branding: path.resolve(
        BackupStorageService.ensureContainedPath(
          brandingRunDir,
          path.join(brandingRunDir, 'rollback')
        )
      ),
    },
    liveDirs: {
      receipts: path.resolve(dirs.companyReceiptsDir),
      branding: path.resolve(dirs.companyBrandingDir),
    },
  };
}

export function assertExactNormalizedJournalPath(
  rawPath: unknown,
  expectedPath: string,
  label: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.includes('\0') ||
    !(platform === 'win32'
      ? /^[a-zA-Z]:[\\/]/.test(rawPath) || /^\\\\[^\\]+\\[^\\]+/.test(rawPath)
      : path.posix.isAbsolute(rawPath))
  ) {
    throw new RestoreJournalError(
      'INVALID_JOURNAL',
      `Restore journal ${label} must be a non-empty absolute path.`,
      500
    );
  }
  const segments = rawPath.split(/[\\/]/);
  if (segments.includes('..') || segments.includes('.')) {
    throw new RestoreJournalError(
      'INVALID_JOURNAL',
      `Restore journal ${label} contains forbidden traversal or dot segments.`,
      500
    );
  }
  if (platform === 'win32') {
    const normalizedWin = path.win32.normalize(rawPath);
    const resolvedWin = path.win32.resolve(rawPath);
    if (
      !areNormalizedPathsEqual(normalizedWin, rawPath, 'win32') ||
      !areNormalizedPathsEqual(resolvedWin, rawPath, 'win32') ||
      !areNormalizedPathsEqual(rawPath, expectedPath, 'win32')
    ) {
      throw new RestoreJournalError(
        'INVALID_JOURNAL',
        `Restore journal ${label} does not match expected canonical restore run directory.`,
        500
      );
    }
    return normalizeWindowsDriveLetter(expectedPath, 'win32');
  }
  const normalized = path.posix.normalize(rawPath);
  const resolved = path.posix.resolve(rawPath);
  if (normalized !== rawPath || resolved !== rawPath) {
    throw new RestoreJournalError(
      'INVALID_JOURNAL',
      `Restore journal ${label} is not in canonical normalized form.`,
      500
    );
  }
  if (rawPath !== expectedPath) {
    throw new RestoreJournalError(
      'INVALID_JOURNAL',
      `Restore journal ${label} does not match expected canonical restore run directory.`,
      500
    );
  }
  return rawPath;
}

/**
 * Durably flushes a directory's metadata entries to storage.
 * Handles platforms/filesystems where opening a directory read-only for fsync may return EINVAL/EBADF.
 */
export async function fsyncDirectory(dirPath: string): Promise<void> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(dirPath, 'r');
    await fh.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EINVAL' || code === 'EBADF' || code === 'EPERM' || code === 'ENOENT') {
      return;
    }
    throw err;
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
}

/**
 * Durably writes `content` to `filePath` using exclusive creation (`wx`, mode `0o600`),
 * `fsync` of file contents, and `fsync` of the containing directory.
 */
export async function writeDurableExclusiveFile(
  filePath: string,
  content: Buffer,
  mode = 0o600
): Promise<void> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'wx', mode);
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined);
    }
  }
  await fsyncDirectory(path.dirname(filePath));
}

async function lstatOrNull(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function assertNotSymlinkIfExists(targetPath: string, label: string): Promise<fs.Stats | null> {
  const st = await lstatOrNull(targetPath);
  if (st && st.isSymbolicLink()) {
    throw new RestoreJournalError(
      'SYMLINK_REJECTED',
      `Refusing to access symbolic link at ${label}.`,
      400
    );
  }
  return st;
}

function validateExpectedFileList(raw: unknown, areaLabel: string): RestoreJournalExpectedFile[] {
  if (!Array.isArray(raw)) {
    throw new RestoreJournalError('INVALID_JOURNAL', `Journal expectedFiles.${areaLabel} must be an array.`, 500);
  }
  const out: RestoreJournalExpectedFile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new RestoreJournalError('INVALID_JOURNAL', `Invalid expectedFiles.${areaLabel} entry.`, 500);
    }
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.fileName !== 'string' ||
      obj.fileName.length === 0 ||
      typeof obj.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(obj.sha256) ||
      typeof obj.byteLength !== 'number' ||
      !Number.isInteger(obj.byteLength) ||
      obj.byteLength < 0
    ) {
      throw new RestoreJournalError('INVALID_JOURNAL', `Malformed expectedFiles.${areaLabel} record.`, 500);
    }
    out.push({
      fileName: obj.fileName,
      sha256: obj.sha256.toLowerCase(),
      byteLength: obj.byteLength,
    });
  }
  return out;
}

export function validateJournalRecord(
  raw: unknown,
  storageConfig?: BackupStorageRootConfig
): RestoreJournalRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal root must be a JSON object.', 500);
  }
  const obj = raw as Record<string, unknown>;

  if (obj.version !== 1) {
    throw new RestoreJournalError('INVALID_JOURNAL', `Unsupported restore journal version: ${String(obj.version)}`, 500);
  }

  const restoreId = BackupStorageService.assertValidUuid(String(obj.restoreId || ''), 'restoreId');
  const companyId = BackupStorageService.assertValidUuid(String(obj.companyId || ''), 'companyId');
  const mode = obj.mode;
  if (mode !== 'FRESH_INSTALL' && mode !== 'EXISTING_COMPANY') {
    throw new RestoreJournalError('INVALID_JOURNAL', `Invalid restore journal mode: ${String(mode)}`, 500);
  }

  const state = obj.state as RestoreJournalState;
  if (!VALID_STATES.has(state)) {
    throw new RestoreJournalError('INVALID_JOURNAL', `Invalid restore journal state: ${String(state)}`, 500);
  }

  if (
    typeof obj.sourceBackupId !== 'string' ||
    obj.sourceBackupId.length === 0 ||
    typeof obj.sourceArchiveSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(obj.sourceArchiveSha256)
  ) {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal is missing valid source archive identifiers.', 500);
  }

  const safetyBackupId =
    obj.safetyBackupId === null || obj.safetyBackupId === undefined
      ? null
      : BackupStorageService.assertValidUuid(String(obj.safetyBackupId), 'safetyBackupId');

  const expectedPaths = buildExpectedRestoreAreaPaths(companyId, restoreId, storageConfig);

  const checkExactAreaPathMap = (
    val: unknown,
    expected: { receipts: string; branding: string },
    label: string
  ): { receipts: string; branding: string } => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new RestoreJournalError('INVALID_JOURNAL', `Restore journal missing ${label} map.`, 500);
    }
    const map = val as Record<string, unknown>;
    return {
      receipts: assertExactNormalizedJournalPath(
        map.receipts,
        expected.receipts,
        `${label}.receipts`
      ),
      branding: assertExactNormalizedJournalPath(
        map.branding,
        expected.branding,
        `${label}.branding`
      ),
    };
  };

  const stagedDirs = checkExactAreaPathMap(obj.stagedDirs, expectedPaths.stagedDirs, 'stagedDirs');
  const rollbackDirs = checkExactAreaPathMap(
    obj.rollbackDirs,
    expectedPaths.rollbackDirs,
    'rollbackDirs'
  );
  const liveDirs = checkExactAreaPathMap(obj.liveDirs, expectedPaths.liveDirs, 'liveDirs');

  if (!obj.areaStatus || typeof obj.areaStatus !== 'object' || Array.isArray(obj.areaStatus)) {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal missing areaStatus.', 500);
  }
  const areaObj = obj.areaStatus as Record<string, unknown>;
  const receiptsStatus = areaObj.receipts as RestoreAreaStatus;
  const brandingStatus = areaObj.branding as RestoreAreaStatus;
  if (!VALID_AREA_STATUSES.has(receiptsStatus) || !VALID_AREA_STATUSES.has(brandingStatus)) {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal contains invalid areaStatus.', 500);
  }

  if (!obj.expectedFiles || typeof obj.expectedFiles !== 'object' || Array.isArray(obj.expectedFiles)) {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal missing expectedFiles.', 500);
  }
  const expectedObj = obj.expectedFiles as Record<string, unknown>;
  const expectedFiles = {
    receipts: validateExpectedFileList(expectedObj.receipts, 'receipts'),
    branding: validateExpectedFileList(expectedObj.branding, 'branding'),
  };

  if (typeof obj.createdAt !== 'string' || typeof obj.updatedAt !== 'string') {
    throw new RestoreJournalError('INVALID_JOURNAL', 'Restore journal missing timestamps.', 500);
  }

  const sanitizedLastError =
    typeof obj.lastError === 'string' ? sanitizeSensitiveText(obj.lastError) : null;

  return {
    version: 1,
    restoreId,
    companyId,
    mode,
    sourceBackupId: obj.sourceBackupId,
    sourceArchiveSha256: obj.sourceArchiveSha256.toLowerCase(),
    safetyBackupId,
    state,
    stagedDirs,
    rollbackDirs,
    liveDirs,
    areaStatus: {
      receipts: receiptsStatus,
      branding: brandingStatus,
    },
    expectedFiles,
    lastError: sanitizedLastError,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
  };
}

export class RestoreJournalService {
  static getJournalDir(storageConfig?: BackupStorageRootConfig): string {
    const { storageRoot } = BackupStorageService.resolveStorageRoots(storageConfig);
    return BackupStorageService.ensureContainedPath(
      storageRoot,
      path.join(storageRoot, '.restore-journal')
    );
  }

  static getJournalPath(restoreId: string, storageConfig?: BackupStorageRootConfig): string {
    const safeRestoreId = BackupStorageService.assertValidUuid(restoreId, 'restoreId');
    const journalDir = this.getJournalDir(storageConfig);
    return BackupStorageService.ensureContainedPath(
      journalDir,
      path.join(journalDir, `${safeRestoreId}.json`)
    );
  }

  /**
   * Atomically writes or updates a durable restore journal record:
   *   tmp (`wx`, `0o600`) -> `writeFile` -> `fsync(file)` -> `rename` -> `fsync(journalDir)`
   */
  static async writeJournal(
    record: RestoreJournalRecord,
    storageConfig?: BackupStorageRootConfig
  ): Promise<string> {
    const validated = validateJournalRecord(record, storageConfig);
    const serialized = JSON.stringify(validated, null, 2);

    // Defensive check: never permit credentials, passphrases, or bank secrets inside journals
    for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
      if (pattern.test(serialized)) {
        throw new RestoreJournalError(
          'INVALID_JOURNAL',
          'Refusing to persist restore journal containing forbidden secret/credential material.',
          500
        );
      }
    }

    const { storageRoot } = BackupStorageService.resolveStorageRoots(storageConfig);
    await assertNotSymlinkIfExists(storageRoot, 'storageRoot');

    const journalDir = this.getJournalDir(storageConfig);
    await assertNotSymlinkIfExists(journalDir, 'restoreJournalDir');
    await fs.promises.mkdir(journalDir, { recursive: true, mode: 0o700 });
    await assertNotSymlinkIfExists(journalDir, 'restoreJournalDir');

    const finalPath = this.getJournalPath(validated.restoreId, storageConfig);
    await assertNotSymlinkIfExists(finalPath, `restoreJournal(${validated.restoreId})`);

    const tmpName = `.tmp-${validated.restoreId}-${crypto.randomBytes(6).toString('hex')}.json`;
    const tmpPath = BackupStorageService.ensureContainedPath(
      journalDir,
      path.join(journalDir, tmpName)
    );

    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(tmpPath, 'wx', 0o600);
      await fh.writeFile(Buffer.from(serialized, 'utf8'));
      await fh.sync();
      await fh.close();
      fh = null;

      await renameWithNtfsRetry(tmpPath, finalPath, { windowsOnly: true });
      await fsyncDirectory(journalDir);
      return finalPath;
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => undefined);
      }
      await unlinkWithNtfsRetry(tmpPath, { windowsOnly: true }).catch(() => undefined);
      if (err instanceof RestoreJournalError) {
        throw err;
      }
      throw new RestoreJournalError(
        'JOURNAL_IO_ERROR',
        `Failed to durably write restore journal ${validated.restoreId}: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
  }

  /**
   * Constructs and durably persists a new `PREPARED` restore journal record before
   * entering the PostgreSQL restore transaction.
   */
  static async createPreparedJournal(params: {
    restoreId: string;
    companyId: string;
    mode: RestoreJournalMode;
    sourceBackupId: string;
    sourceArchiveSha256: string;
    safetyBackupId: string | null;
    stagedDirs: { receipts: string; branding: string };
    rollbackDirs: { receipts: string; branding: string };
    liveDirs: { receipts: string; branding: string };
    expectedFiles: {
      receipts: RestoreJournalExpectedFile[];
      branding: RestoreJournalExpectedFile[];
    };
    storageConfig?: BackupStorageRootConfig;
  }): Promise<RestoreJournalRecord> {
    const nowIso = new Date().toISOString();
    const record: RestoreJournalRecord = {
      version: 1,
      restoreId: params.restoreId,
      companyId: params.companyId,
      mode: params.mode,
      sourceBackupId: params.sourceBackupId,
      sourceArchiveSha256: params.sourceArchiveSha256,
      safetyBackupId: params.safetyBackupId,
      state: 'PREPARED',
      stagedDirs: { ...params.stagedDirs },
      rollbackDirs: { ...params.rollbackDirs },
      liveDirs: { ...params.liveDirs },
      areaStatus: {
        receipts: 'PENDING',
        branding: 'PENDING',
      },
      expectedFiles: {
        receipts: params.expectedFiles.receipts.map((f) => ({ ...f })),
        branding: params.expectedFiles.branding.map((f) => ({ ...f })),
      },
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.writeJournal(record, params.storageConfig);
    return record;
  }

  /**
   * Transitions an existing journal record durably and updates its timestamp.
   */
  static async transitionJournal(
    current: RestoreJournalRecord,
    patch: Partial<Pick<RestoreJournalRecord, 'state' | 'areaStatus' | 'lastError'>>,
    storageConfig?: BackupStorageRootConfig
  ): Promise<RestoreJournalRecord> {
    const next: RestoreJournalRecord = {
      ...current,
      state: patch.state ?? current.state,
      areaStatus: patch.areaStatus ? { ...patch.areaStatus } : { ...current.areaStatus },
      lastError: patch.lastError !== undefined ? patch.lastError : current.lastError,
      updatedAt: new Date().toISOString(),
    };
    await this.writeJournal(next, storageConfig);
    return next;
  }

  /**
   * Reads and validates a single restore journal by `restoreId`. Returns `null` if absent.
   */
  static async readJournal(
    restoreId: string,
    storageConfig?: BackupStorageRootConfig
  ): Promise<RestoreJournalRecord | null> {
    const journalPath = this.getJournalPath(restoreId, storageConfig);
    const st = await assertNotSymlinkIfExists(journalPath, `restoreJournal(${restoreId})`);
    if (!st) {
      return null;
    }
    if (!st.isFile()) {
      throw new RestoreJournalError(
        'INVALID_JOURNAL',
        `Restore journal path for ${restoreId} is not a regular file.`,
        500
      );
    }
    const raw = await fs.promises.readFile(journalPath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RestoreJournalError(
        'INVALID_JOURNAL',
        `Restore journal ${restoreId} contains malformed JSON.`,
        500
      );
    }
    const record = validateJournalRecord(parsed, storageConfig);
    if (record.restoreId !== restoreId) {
      throw new RestoreJournalError(
        'INVALID_JOURNAL',
        `Restore journal filename (${restoreId}) does not match embedded restoreId (${record.restoreId}).`,
        500
      );
    }
    return record;
  }

  /**
   * Scans `<storageRoot>/.restore-journal/` and returns all parsed journals plus any corrupt
   * journal files (which must never be silently deleted or ignored).
   */
  static async listJournals(
    storageConfig?: BackupStorageRootConfig
  ): Promise<ListedRestoreJournals> {
    const journalDir = this.getJournalDir(storageConfig);
    const dirStat = await assertNotSymlinkIfExists(journalDir, 'restoreJournalDir');
    if (!dirStat) {
      return { journals: [], corruptEntries: [] };
    }
    if (!dirStat.isDirectory()) {
      throw new RestoreJournalError(
        'INVALID_JOURNAL',
        'Restore journal root exists but is not a directory.',
        500
      );
    }

    const entries = await fs.promises.readdir(journalDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    const journals: RestoreJournalRecord[] = [];
    const corruptEntries: CorruptJournalEntry[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith('.tmp-')) {
        continue;
      }
      const fullPath = BackupStorageService.ensureContainedPath(
        journalDir,
        path.join(journalDir, entry.name)
      );
      if (entry.isSymbolicLink() || !entry.isFile()) {
        corruptEntries.push({
          fileName: entry.name,
          filePath: fullPath,
          reason: 'Unexpected non-regular or symlink entry in restore journal directory.',
        });
        continue;
      }
      if (!entry.name.endsWith('.json')) {
        continue;
      }
      const restoreId = entry.name.slice(0, -'.json'.length);
      try {
        const record = await this.readJournal(restoreId, storageConfig);
        if (record) {
          journals.push(record);
        }
      } catch (err) {
        corruptEntries.push({
          fileName: entry.name,
          filePath: fullPath,
          reason: err instanceof Error ? err.message : 'Corrupt restore journal file.',
        });
      }
    }

    journals.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { journals, corruptEntries };
  }

  /**
   * Deletes a resolved restore journal file and fsyncs the journal directory.
   */
  static async deleteJournal(
    restoreId: string,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    const journalDir = this.getJournalDir(storageConfig);
    const journalPath = this.getJournalPath(restoreId, storageConfig);
    const st = await assertNotSymlinkIfExists(journalPath, `restoreJournal(${restoreId})`);
    if (!st) {
      return;
    }
    await unlinkWithNtfsRetry(journalPath, { windowsOnly: true });
    await fsyncDirectory(journalDir);
  }

  /**
   * Removes orphaned `.tmp-*` temporary journal write files older than `maxAgeMs`.
   */
  static async cleanupStaleJournalTemps(
    storageConfig?: BackupStorageRootConfig,
    maxAgeMs = 5 * 60 * 1000
  ): Promise<number> {
    const journalDir = this.getJournalDir(storageConfig);
    const dirStat = await assertNotSymlinkIfExists(journalDir, 'restoreJournalDir');
    if (!dirStat || !dirStat.isDirectory()) {
      return 0;
    }
    const entries = await fs.promises.readdir(journalDir, { withFileTypes: true });
    const now = Date.now();
    let cleaned = 0;
    for (const entry of entries) {
      if (!entry.name.startsWith('.tmp-') || entry.isSymbolicLink() || !entry.isFile()) {
        continue;
      }
      const fullPath = BackupStorageService.ensureContainedPath(
        journalDir,
        path.join(journalDir, entry.name)
      );
      try {
        const st = await fs.promises.lstat(fullPath);
        if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs >= maxAgeMs) {
          await unlinkWithNtfsRetry(fullPath, { windowsOnly: true });
          cleaned += 1;
        }
      } catch {
        // Ignore transient race
      }
    }
    if (cleaned > 0) {
      await fsyncDirectory(journalDir);
    }
    return cleaned;
  }

  /**
   * Fail-closed check: throws `UNRESOLVED_RESTORE_JOURNAL` (409) if the target company
   * (or any corrupt journal entry in `.restore-journal/`) has an unresolved crash-recovery state.
   */
  static async assertNoUnresolvedJournalsForCompany(
    companyId: string | null,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    const listed = await this.listJournals(storageConfig);
    if (listed.corruptEntries.length > 0) {
      throw new RestoreJournalError(
        'UNRESOLVED_RESTORE_JOURNAL',
        `Unreadable or corrupt restore journal detected (${listed.corruptEntries[0].fileName}); backup and restore operations are blocked until recovery is reconciled.`,
        409
      );
    }
    const blocking = listed.journals.filter((j) =>
      companyId === null ? true : j.companyId === companyId || j.mode === 'FRESH_INSTALL'
    );
    if (blocking.length > 0) {
      const first = blocking[0];
      throw new RestoreJournalError(
        'UNRESOLVED_RESTORE_JOURNAL',
        `Unresolved restore journal "${first.restoreId}" (state=${first.state}) exists for company ${first.companyId}. Run restore reconciliation before starting new backup or restore operations.`,
        409
      );
    }
  }
}
