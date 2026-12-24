import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BackupStorageRootConfig,
  BackupStorageService,
} from './backup-storage.service.js';
import {
  RESTORE_TMP_DIR_NAME,
  RestoreAreaStatus,
  RestoreJournalExpectedFile,
  RestoreJournalRecord,
  buildExpectedRestoreAreaPaths,
  fsyncDirectory,
  writeDurableExclusiveFile,
} from './restore-journal.service.js';
import type { ValidatedRestoreFile } from './restore-validator.service.js';
import { renameWithNtfsRetry } from '../utils/fs-retry.js';

/**
 * CoreERP Crash-Safe Staged File Restore Engine (Phase 11C — Remediated)
 *
 * Security, Atomicity & Durability Guarantees:
 * - Stages company receipts & branding inside same-filesystem hidden `.restore-tmp/` directories
 *   co-located under `<receiptsRoot>/.restore-tmp/<companyId>-<restoreId>/` and
 *   `<brandingRoot>/.restore-tmp/<companyId>-<restoreId>/` so POSIX `rename()` is guaranteed
 *   same-device (eliminates cross-mount `EXDEV` hazards even on split Docker volumes).
 * - Writes every staged file with `wx` + `0o600` + `fh.sync()` + parent-dir `fsync`, and
 *   re-verifies on-disk SHA-256 after sync.
 * - Rejects symlinks anywhere along roots, staging, rollback, or live company directories.
 * - Strictly blocks `testHooks` (`onBeforePromoteArea`, `onAfterPromoteArea`) outside `NODE_ENV === 'test'`.
 * - Never deletes live directories before verifying rollback sources, never sets `rolledBack=true`
 *   until rollback succeeds completely, and NEVER deletes rollback/staging snapshots in `cleanup()`
 *   after an unrecovered rollback or promotion failure.
 */

const SAFE_FILE_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export type RestoreFileErrorCode =
  | 'PATH_TRAVERSAL'
  | 'SYMLINK_REJECTED'
  | 'FILE_HASH_MISMATCH'
  | 'STAGING_FAILED'
  | 'PROMOTION_FAILED'
  | 'PROMOTION_PENDING_RECOVERY'
  | 'ROLLBACK_FAILED'
  | 'EXDEV_UNSUPPORTED'
  | 'UNAUTHORIZED_TEST_HOOK';

export class RestoreFileError extends Error {
  public readonly code: RestoreFileErrorCode;
  public readonly statusCode: number;

  constructor(code: RestoreFileErrorCode, message: string, statusCode = 500) {
    super(message);
    this.name = 'RestoreFileError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface StagedFileRestoreSummary {
  companyId: string;
  restoreId: string;
  receiptFileCount: number;
  brandingFileCount: number;
  totalFiles: number;
  totalBytes: number;
}

export type FileArea = 'receipts' | 'branding';

export interface PromoteFileOptions {
  /**
   * When true, PostgreSQL has ALREADY durably committed the restored DB state.
   * Any mid-promotion filesystem error MUST NOT revert live files to stale pre-commit state
   * and MUST preserve staged/rollback/journal artifacts for deterministic roll-forward recovery.
   */
  commitAlreadyPersisted?: boolean;
  /** Durable journal state callback invoked around every area transition. */
  onAreaStatusChange?: (area: FileArea, status: RestoreAreaStatus) => Promise<void>;
  /** Test-only hook (strictly rejected outside NODE_ENV === 'test'). */
  onBeforePromoteArea?: (area: FileArea) => Promise<void> | void;
  /** Test-only hook invoked immediately after an area is promoted (strictly rejected outside NODE_ENV === 'test'). */
  onAfterPromoteArea?: (area: FileArea) => Promise<void> | void;
}

export interface AreaDirectories {
  receipts: string;
  branding: string;
}

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test';
}

function assertTestHooksAllowed(options?: PromoteFileOptions): void {
  if ((options?.onBeforePromoteArea || options?.onAfterPromoteArea) && !isTestRuntime()) {
    throw new RestoreFileError(
      'UNAUTHORIZED_TEST_HOOK',
      'Privileged restore file promotion hooks are prohibited outside test runtime.',
      403
    );
  }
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
  const stat = await lstatOrNull(targetPath);
  if (stat && stat.isSymbolicLink()) {
    throw new RestoreFileError(
      'SYMLINK_REJECTED',
      `Refusing to access symbolic link at ${label}.`,
      400
    );
  }
  return stat;
}

async function sha256File(filePath: string): Promise<string> {
  const stat = await fs.promises.lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RestoreFileError(
      'SYMLINK_REJECTED',
      'Staged or live restore file is not a regular file.',
      400
    );
  }
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function assertSafeFileName(fileName: string): string {
  if (
    typeof fileName !== 'string' ||
    fileName.length === 0 ||
    fileName.length > 255 ||
    fileName.includes('\0') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    fileName.startsWith('.') ||
    path.basename(fileName) !== fileName ||
    !SAFE_FILE_NAME_REGEX.test(fileName)
  ) {
    throw new RestoreFileError(
      'PATH_TRAVERSAL',
      `Unsafe restore filename rejected: "${String(fileName).slice(0, 64)}"`,
      400
    );
  }
  return fileName;
}

/**
 * Performs an atomic same-filesystem rename with explicit `EXDEV` rejection (never uses unsafe
 * copy/delete fallback on live directories) followed by parent-directory `fsync`.
 */
async function atomicSameFsRename(srcPath: string, destPath: string, label: string): Promise<void> {
  try {
    await renameWithNtfsRetry(srcPath, destPath, { windowsOnly: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV') {
      throw new RestoreFileError(
        'EXDEV_UNSUPPORTED',
        `Cross-filesystem rename (EXDEV) refused while moving ${label}; live and staging directories must reside on the same filesystem.`,
        500
      );
    }
    throw err;
  }
  await fsyncDirectory(path.dirname(destPath));
  if (path.dirname(srcPath) !== path.dirname(destPath)) {
    await fsyncDirectory(path.dirname(srcPath));
  }
}

/**
 * Verifies that `dirPath` contains the exact set of expected regular files (no symlinks,
 * no missing files, no extra unexpected files, exact byteLength and SHA-256 match).
 */
export async function verifyDirectoryMatchesExpectedFiles(
  dirPath: string,
  expectedFiles: readonly RestoreJournalExpectedFile[],
  label: string
): Promise<{ valid: boolean; reason?: string }> {
  const dirStat = await assertNotSymlinkIfExists(dirPath, label);

  if (expectedFiles.length === 0) {
    if (!dirStat) {
      return { valid: true };
    }
    if (!dirStat.isDirectory()) {
      return { valid: false, reason: `${label} exists but is not a directory.` };
    }
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    if (entries.length > 0) {
      return {
        valid: false,
        reason: `${label} expected 0 files but contains ${entries.length} unexpected entry(ies).`,
      };
    }
    return { valid: true };
  }

  if (!dirStat || !dirStat.isDirectory()) {
    return {
      valid: false,
      reason: `${label} is missing (expected ${expectedFiles.length} file(s)).`,
    };
  }

  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  const expectedByName = new Map(expectedFiles.map((f) => [f.fileName, f]));
  const seen = new Set<string>();

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) {
      return {
        valid: false,
        reason: `${label} contains unexpected non-regular/symlink entry "${entry.name}".`,
      };
    }
    const expected = expectedByName.get(entry.name);
    if (!expected) {
      return {
        valid: false,
        reason: `${label} contains unreferenced file "${entry.name}".`,
      };
    }
    const fullPath = BackupStorageService.ensureContainedPath(dirPath, path.join(dirPath, entry.name));
    const st = await fs.promises.lstat(fullPath);
    if (st.size !== expected.byteLength) {
      return {
        valid: false,
        reason: `${label}/${entry.name} byte length mismatch (expected ${expected.byteLength}, found ${st.size}).`,
      };
    }
    const actualSha = await sha256File(fullPath);
    if (actualSha !== expected.sha256) {
      return {
        valid: false,
        reason: `${label}/${entry.name} SHA-256 mismatch.`,
      };
    }
    seen.add(entry.name);
  }

  for (const expected of expectedFiles) {
    if (!seen.has(expected.fileName)) {
      return {
        valid: false,
        reason: `${label} is missing expected file "${expected.fileName}".`,
      };
    }
  }

  return { valid: true };
}

export class StagedCompanyFileRestore {
  private readonly companyId: string;
  private readonly restoreId: string;
  private readonly storageRoot: string;
  private readonly areaRoots: Record<FileArea, string>;
  private readonly areaTmpRoots: Record<FileArea, string>;
  private readonly areaRunDirs: Record<FileArea, string>;
  private readonly stagedAreaDirs: Record<FileArea, string>;
  private readonly rollbackAreaDirs: Record<FileArea, string>;
  private readonly liveAreaDirs: Record<FileArea, string>;

  private stagedCounts: Record<FileArea, number> = { receipts: 0, branding: 0 };
  private expectedFiles: Record<FileArea, RestoreJournalExpectedFile[]> = {
    receipts: [],
    branding: [],
  };
  private totalBytes = 0;
  private isStaged = false;
  private movedOriginal: Record<FileArea, boolean> = { receipts: false, branding: false };
  private promoted: Record<FileArea, boolean> = { receipts: false, branding: false };
  private rolledBack = false;
  private hasUnrecoveredFailure = false;

  private constructor(
    companyId: string,
    restoreId: string,
    dirs: ReturnType<typeof BackupStorageService.getCompanyStorageDirs>
  ) {
    this.companyId = companyId;
    this.restoreId = restoreId;
    this.storageRoot = dirs.storageRoot;
    this.areaRoots = {
      receipts: dirs.receiptsRoot,
      branding: dirs.brandingRoot,
    };

    const runSlug = `${companyId}-${restoreId}`;
    const receiptsTmpRoot = BackupStorageService.ensureContainedPath(
      dirs.receiptsRoot,
      path.join(dirs.receiptsRoot, RESTORE_TMP_DIR_NAME)
    );
    const brandingTmpRoot = BackupStorageService.ensureContainedPath(
      dirs.brandingRoot,
      path.join(dirs.brandingRoot, RESTORE_TMP_DIR_NAME)
    );
    this.areaTmpRoots = {
      receipts: receiptsTmpRoot,
      branding: brandingTmpRoot,
    };

    const receiptsRunDir = BackupStorageService.ensureContainedPath(
      receiptsTmpRoot,
      path.join(receiptsTmpRoot, runSlug)
    );
    const brandingRunDir = BackupStorageService.ensureContainedPath(
      brandingTmpRoot,
      path.join(brandingTmpRoot, runSlug)
    );
    this.areaRunDirs = {
      receipts: receiptsRunDir,
      branding: brandingRunDir,
    };

    this.stagedAreaDirs = {
      receipts: BackupStorageService.ensureContainedPath(
        receiptsRunDir,
        path.join(receiptsRunDir, 'staged')
      ),
      branding: BackupStorageService.ensureContainedPath(
        brandingRunDir,
        path.join(brandingRunDir, 'staged')
      ),
    };
    this.rollbackAreaDirs = {
      receipts: BackupStorageService.ensureContainedPath(
        receiptsRunDir,
        path.join(receiptsRunDir, 'rollback')
      ),
      branding: BackupStorageService.ensureContainedPath(
        brandingRunDir,
        path.join(brandingRunDir, 'rollback')
      ),
    };
    this.liveAreaDirs = {
      receipts: dirs.companyReceiptsDir,
      branding: dirs.companyBrandingDir,
    };
  }

  /**
   * Validates and durably stages all company receipt & branding files into same-filesystem
   * isolated staging directories (`<areaRoot>/.restore-tmp/<companyId>-<restoreId>/staged`).
   * Existing live files are NOT modified until `promoteStagedFiles()` is called.
   */
  static async stageFiles(params: {
    companyId: string;
    restoreId: string;
    files: readonly ValidatedRestoreFile[];
    storageConfig?: BackupStorageRootConfig;
  }): Promise<StagedCompanyFileRestore> {
    const safeCompanyId = BackupStorageService.assertValidUuid(params.companyId, 'companyId');
    const safeRestoreId = BackupStorageService.assertValidUuid(params.restoreId, 'restoreId');
    const dirs = BackupStorageService.getCompanyStorageDirs(safeCompanyId, params.storageConfig);

    const stager = new StagedCompanyFileRestore(safeCompanyId, safeRestoreId, dirs);
    await stager.performStaging(params.files);
    return stager;
  }

  getSummary(): StagedFileRestoreSummary {
    return {
      companyId: this.companyId,
      restoreId: this.restoreId,
      receiptFileCount: this.stagedCounts.receipts,
      brandingFileCount: this.stagedCounts.branding,
      totalFiles: this.stagedCounts.receipts + this.stagedCounts.branding,
      totalBytes: this.totalBytes,
    };
  }

  getJournalPaths(): {
    stagedDirs: AreaDirectories;
    rollbackDirs: AreaDirectories;
    liveDirs: AreaDirectories;
    expectedFiles: {
      receipts: RestoreJournalExpectedFile[];
      branding: RestoreJournalExpectedFile[];
    };
  } {
    return {
      stagedDirs: { ...this.stagedAreaDirs },
      rollbackDirs: { ...this.rollbackAreaDirs },
      liveDirs: { ...this.liveAreaDirs },
      expectedFiles: {
        receipts: this.expectedFiles.receipts.map((f) => ({ ...f })),
        branding: this.expectedFiles.branding.map((f) => ({ ...f })),
      },
    };
  }

  hasPendingRecovery(): boolean {
    return this.hasUnrecoveredFailure;
  }

  private async performStaging(files: readonly ValidatedRestoreFile[]): Promise<void> {
    try {
      await assertNotSymlinkIfExists(this.storageRoot, 'storageRoot');
      for (const area of ['receipts', 'branding'] as const) {
        await assertNotSymlinkIfExists(this.areaRoots[area], `${area}Root`);
        await assertNotSymlinkIfExists(this.liveAreaDirs[area], `live ${area} directory`);
        await fs.promises.mkdir(this.areaRoots[area], { recursive: true, mode: 0o750 });
        await assertNotSymlinkIfExists(this.areaRoots[area], `${area}Root`);

        await assertNotSymlinkIfExists(this.areaTmpRoots[area], `${area}RestoreTmpRoot`);
        await fs.promises.mkdir(this.areaTmpRoots[area], { recursive: true, mode: 0o700 });
        await assertNotSymlinkIfExists(this.areaTmpRoots[area], `${area}RestoreTmpRoot`);

        await fs.promises.mkdir(this.areaRunDirs[area], { recursive: false, mode: 0o700 });
        await fs.promises.mkdir(this.stagedAreaDirs[area], { recursive: false, mode: 0o700 });
      }

      const seenKeys = new Set<string>();

      for (const file of files) {
        if (file.sourceArea !== 'receipts' && file.sourceArea !== 'branding') {
          throw new RestoreFileError(
            'PATH_TRAVERSAL',
            `Unsupported restore file area: ${String(file.sourceArea)}`,
            400
          );
        }
        const safeName = assertSafeFileName(file.fileName);
        const dedupeKey = `${file.sourceArea}:${safeName}`;
        if (seenKeys.has(dedupeKey)) {
          throw new RestoreFileError(
            'STAGING_FAILED',
            `Duplicate staged file reference detected: ${dedupeKey}`,
            400
          );
        }
        seenKeys.add(dedupeKey);

        const actualMemSha = crypto.createHash('sha256').update(file.content).digest('hex');
        if (actualMemSha !== file.sha256) {
          throw new RestoreFileError(
            'FILE_HASH_MISMATCH',
            `SHA-256 mismatch for restore file ${file.archivePath} before staging.`,
            422
          );
        }

        const areaDir = this.stagedAreaDirs[file.sourceArea];
        const destPath = BackupStorageService.ensureContainedPath(
          areaDir,
          path.join(areaDir, safeName)
        );

        await writeDurableExclusiveFile(destPath, file.content, 0o600);

        // Re-verify on-disk hash after fsync to guarantee byte-for-byte durability
        const writtenSha = await sha256File(destPath);
        if (writtenSha !== file.sha256) {
          throw new RestoreFileError(
            'FILE_HASH_MISMATCH',
            `On-disk SHA-256 verification failed after staging ${file.archivePath}.`,
            500
          );
        }

        this.stagedCounts[file.sourceArea] += 1;
        this.totalBytes += file.content.byteLength;
        this.expectedFiles[file.sourceArea].push({
          fileName: safeName,
          sha256: file.sha256,
          byteLength: file.content.byteLength,
        });
      }

      for (const area of ['receipts', 'branding'] as const) {
        await fsyncDirectory(this.stagedAreaDirs[area]);
        await fsyncDirectory(this.areaRunDirs[area]);
        await fsyncDirectory(this.areaTmpRoots[area]);
      }

      this.isStaged = true;
    } catch (err) {
      await this.cleanup({ force: true });
      if (err instanceof RestoreFileError) {
        throw err;
      }
      throw new RestoreFileError(
        'STAGING_FAILED',
        `Failed to stage company files for restore: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
  }

  /**
   * Snapshots pre-existing live directories into same-filesystem rollback dirs and atomically
   * promotes staged files into `<receiptsRoot>/<companyId>` and `<brandingRoot>/<companyId>`.
   *
   * - In `commitAlreadyPersisted: true` mode (used by RestoreService after PG COMMIT):
   *   Never reverts to pre-commit files and NEVER deletes staging/rollback dirs on error; throws
   *   `PROMOTION_PENDING_RECOVERY` so `RestoreReconcilerService` can deterministically roll forward.
   * - In standalone mode (`commitAlreadyPersisted: false`):
   *   Attempts safe rollback on error; if rollback fails, preserves rollback snapshots and throws `ROLLBACK_FAILED`.
   */
  async promoteStagedFiles(options?: PromoteFileOptions): Promise<void> {
    assertTestHooksAllowed(options);

    if (!this.isStaged) {
      throw new RestoreFileError(
        'PROMOTION_FAILED',
        'Cannot promote files before staging completes.',
        500
      );
    }

    const commitAlreadyPersisted = options?.commitAlreadyPersisted === true;

    try {
      const areas: FileArea[] = ['receipts', 'branding'];

      for (const area of areas) {
        const areaRoot = this.areaRoots[area];
        const liveDir = this.liveAreaDirs[area];
        const rollbackDir = this.rollbackAreaDirs[area];
        const stagedDir = this.stagedAreaDirs[area];

        await fs.promises.mkdir(areaRoot, { recursive: true, mode: 0o750 });
        await assertNotSymlinkIfExists(areaRoot, `${area}Root`);
        await assertNotSymlinkIfExists(this.areaTmpRoots[area], `${area}RestoreTmpRoot`);

        const existingStat = await assertNotSymlinkIfExists(liveDir, `live ${area} directory`);
        if (existingStat) {
          if (!existingStat.isDirectory()) {
            throw new RestoreFileError(
              'PROMOTION_FAILED',
              `Expected directory at live ${area} path for company ${this.companyId}.`,
              500
            );
          }
          await atomicSameFsRename(liveDir, rollbackDir, `live ${area} -> rollback`);
          this.movedOriginal[area] = true;
          if (options?.onAreaStatusChange) {
            await options.onAreaStatusChange(area, 'MOVED_LIVE');
          }
        }

        if (options?.onBeforePromoteArea) {
          await options.onBeforePromoteArea(area);
        }

        if (this.stagedCounts[area] > 0) {
          await fs.promises.chmod(stagedDir, 0o750);
          await atomicSameFsRename(stagedDir, liveDir, `staged ${area} -> live`);
          this.promoted[area] = true;
        } else {
          // Zero restored files for this area: remove empty staged directory cleanly
          await fs.promises.rm(stagedDir, { recursive: true, force: true });
          await fsyncDirectory(this.areaRunDirs[area]);
        }

        if (options?.onAreaStatusChange) {
          await options.onAreaStatusChange(area, 'PROMOTED');
        }

        if (options?.onAfterPromoteArea) {
          await options.onAfterPromoteArea(area);
        }
      }
    } catch (err) {
      if (commitAlreadyPersisted) {
        this.hasUnrecoveredFailure = true;
        const detail = err instanceof Error ? err.message : 'unknown error';
        throw new RestoreFileError(
          'PROMOTION_PENDING_RECOVERY',
          `Database restore committed, but filesystem promotion encountered an error (${detail}). Staging, rollback, and recovery journal artifacts have been preserved for reconciliation.`,
          500
        );
      }

      // Standalone/pre-commit failure path: attempt safe rollback; NEVER swallow ROLLBACK_FAILED
      try {
        await this.rollbackPromotedFiles();
      } catch (rollbackErr) {
        this.hasUnrecoveredFailure = true;
        if (rollbackErr instanceof RestoreFileError) {
          throw rollbackErr;
        }
        throw new RestoreFileError(
          'ROLLBACK_FAILED',
          `File promotion failed and rollback did not complete cleanly: ${rollbackErr instanceof Error ? rollbackErr.message : 'unknown error'}. Rollback snapshots have been preserved.`,
          500
        );
      }

      if (err instanceof RestoreFileError) {
        throw err;
      }
      throw new RestoreFileError(
        'PROMOTION_FAILED',
        `Failed to promote staged company files: ${err instanceof Error ? err.message : 'unknown error'}`,
        500
      );
    }
  }

  /**
   * Safely reverts promoted company directories back to their pre-restore state.
   *
   * CRITICAL-2 Guarantees:
   * - Never removes `liveDir` before verifying `rollbackDir` is intact and non-symlink.
   * - Moves `liveDir` aside to a sibling temp path instead of deleting it before `rename(rollbackDir, liveDir)` succeeds.
   * - Sets `this.rolledBack = true` ONLY after ALL areas complete without error.
   * - On failure, sets `this.hasUnrecoveredFailure = true`, preserves `rollbackDir` intact,
   *   and throws `RestoreFileError('ROLLBACK_FAILED')`.
   */
  async rollbackPromotedFiles(): Promise<void> {
    if (this.rolledBack) {
      return;
    }

    const errors: string[] = [];
    const areas: FileArea[] = ['branding', 'receipts'];

    for (const area of areas) {
      const liveDir = this.liveAreaDirs[area];
      const rollbackDir = this.rollbackAreaDirs[area];
      const runDir = this.areaRunDirs[area];

      try {
        if (this.movedOriginal[area]) {
          // 1. Verify rollback snapshot exists and is a real directory before touching liveDir
          const rollbackStat = await assertNotSymlinkIfExists(rollbackDir, `${area} rollback snapshot`);
          if (!rollbackStat || !rollbackStat.isDirectory()) {
            throw new RestoreFileError(
              'ROLLBACK_FAILED',
              `Rollback snapshot for ${area} is missing or invalid; refusing to delete live ${area} directory.`,
              500
            );
          }

          // 2. Move any promoted/present live directory aside (never rm before restore succeeds)
          const liveNow = await assertNotSymlinkIfExists(liveDir, `live ${area} directory`);
          let parkedLivePath: string | null = null;
          if (liveNow) {
            parkedLivePath = BackupStorageService.ensureContainedPath(
              runDir,
              path.join(runDir, `parked-live-${crypto.randomBytes(4).toString('hex')}`)
            );
            await atomicSameFsRename(liveDir, parkedLivePath, `live ${area} -> parked`);
          }

          // 3. Atomically restore rollback snapshot -> liveDir
          try {
            await atomicSameFsRename(rollbackDir, liveDir, `rollback ${area} -> live`);
          } catch (restoreRenameErr) {
            // Best-effort put parked live dir back so live dir does not vanish; rollbackDir stays intact!
            if (parkedLivePath) {
              await renameWithNtfsRetry(parkedLivePath, liveDir, { windowsOnly: true }).catch(() => undefined);
            }
            throw restoreRenameErr;
          }

          // 4. Only delete parked promoted copy AFTER rollbackDir -> liveDir succeeded
          if (parkedLivePath) {
            await fs.promises.rm(parkedLivePath, { recursive: true, force: true }).catch(() => undefined);
          }

          this.promoted[area] = false;
          this.movedOriginal[area] = false;
        } else if (this.promoted[area]) {
          // No pre-existing live dir existed before restore (e.g., fresh install): safely remove promoted dir
          const liveNow = await assertNotSymlinkIfExists(liveDir, `promoted ${area} directory`);
          if (liveNow) {
            await fs.promises.rm(liveDir, { recursive: true, force: true });
            await fsyncDirectory(this.areaRoots[area]);
          }
          this.promoted[area] = false;
        }
      } catch (err) {
        errors.push(`${area}: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
    }

    if (errors.length > 0) {
      this.hasUnrecoveredFailure = true;
      throw new RestoreFileError(
        'ROLLBACK_FAILED',
        `Failed to rollback company files cleanly (${errors.join('; ')}). Rollback snapshots have been preserved.`,
        500
      );
    }

    this.rolledBack = true;
  }

  /**
   * Removes temporary staging/rollback directories for this restore run.
   * CRITICAL-2: Refuses to delete rollback/staging directories when `hasUnrecoveredFailure` is true
   * unless `options.force === true` (only used after verified reconciliation or staging-only abort).
   */
  async cleanup(options?: { force?: boolean }): Promise<void> {
    if (this.hasUnrecoveredFailure && !options?.force) {
      return;
    }

    for (const area of ['receipts', 'branding'] as const) {
      await fs.promises
        .rm(this.areaRunDirs[area], { recursive: true, force: true })
        .catch(() => undefined);
      await fsyncDirectory(this.areaTmpRoots[area]).catch(() => undefined);
    }
  }

  /**
   * Static helper verifying that a journal's staged, rollback, and live directory paths
   * exactly match the canonical normalized `<areaRoot>/.restore-tmp/<companyId>-<restoreId>/{staged,rollback}`
   * and `<areaRoot>/<companyId>` paths (preventing cross-run or traversal tampering).
   */
  private static assertExactJournalAreaPaths(
    journal: RestoreJournalRecord,
    area: FileArea,
    storageConfig?: BackupStorageRootConfig
  ): {
    areaRoot: string;
    areaTmpRoot: string;
    runDir: string;
    stagedDir: string;
    rollbackDir: string;
    liveDir: string;
  } {
    const expected = buildExpectedRestoreAreaPaths(
      journal.companyId,
      journal.restoreId,
      storageConfig
    );
    const areaRoot = expected.areaRoots[area];
    const areaTmpRoot = expected.areaTmpRoots[area];
    const runDir = expected.areaRunDirs[area];
    const expectedStagedDir = expected.stagedDirs[area];
    const expectedRollbackDir = expected.rollbackDirs[area];
    const expectedLiveDir = expected.liveDirs[area];

    const verifyExact = (raw: string, target: string, label: string): string => {
      if (
        typeof raw !== 'string' ||
        raw.length === 0 ||
        raw.includes('\0') ||
        !path.isAbsolute(raw) ||
        raw.split(/[\\/]/).includes('..') ||
        raw.split(/[\\/]/).includes('.') ||
        path.normalize(raw) !== raw ||
        path.resolve(raw) !== raw ||
        raw !== target
      ) {
        throw new RestoreFileError(
          'PATH_TRAVERSAL',
          `Journal ${label} does not match expected canonical path for company ${journal.companyId} restore ${journal.restoreId}.`,
          400
        );
      }
      return raw;
    };

    const stagedDir = BackupStorageService.ensureContainedPath(
      runDir,
      verifyExact(journal.stagedDirs[area], expectedStagedDir, `stagedDirs.${area}`)
    );
    const rollbackDir = BackupStorageService.ensureContainedPath(
      runDir,
      verifyExact(journal.rollbackDirs[area], expectedRollbackDir, `rollbackDirs.${area}`)
    );
    const liveDir = BackupStorageService.ensureContainedPath(
      areaRoot,
      verifyExact(journal.liveDirs[area], expectedLiveDir, `liveDirs.${area}`)
    );

    if (stagedDir !== expectedStagedDir || rollbackDir !== expectedRollbackDir || liveDir !== expectedLiveDir) {
      throw new RestoreFileError(
        'PATH_TRAVERSAL',
        `Journal ${area} paths failed canonical containment verification for restore ${journal.restoreId}.`,
        400
      );
    }

    return { areaRoot, areaTmpRoot, runDir, stagedDir, rollbackDir, liveDir };
  }

  /**
   * Static reconciler helper: rolls forward a single area for a journal whose DB transaction
   * has a verified `COMPANY_RESTORE_COMPLETED` commit witness in PostgreSQL.
   */
  static async reconcileCommittedAreaFromJournal(
    journal: RestoreJournalRecord,
    area: FileArea,
    storageConfig?: BackupStorageRootConfig
  ): Promise<{ action: 'PROMOTED' | 'ALREADY_LIVE_VERIFIED' }> {
    const { areaRoot, stagedDir, rollbackDir, liveDir } = this.assertExactJournalAreaPaths(
      journal,
      area,
      storageConfig
    );

    const expectedFiles = journal.expectedFiles[area];
    const stagedStat = await assertNotSymlinkIfExists(stagedDir, `journal staged ${area}`);
    const liveStat = await assertNotSymlinkIfExists(liveDir, `journal live ${area}`);
    const rollbackStat = await assertNotSymlinkIfExists(rollbackDir, `journal rollback ${area}`);

    if (stagedStat && stagedStat.isDirectory()) {
      // Verify staged files match expected SHA-256 before moving anything
      const stagedCheck = await verifyDirectoryMatchesExpectedFiles(
        stagedDir,
        expectedFiles,
        `staged ${area}`
      );
      if (!stagedCheck.valid) {
        throw new RestoreFileError(
          'FILE_HASH_MISMATCH',
          `Cannot roll forward ${area}: ${stagedCheck.reason}`,
          500
        );
      }

      // Preserve pre-restore live dir into rollbackDir if not already moved
      if (liveStat) {
        if (!liveStat.isDirectory()) {
          throw new RestoreFileError('PROMOTION_FAILED', `Live ${area} path is not a directory.`, 500);
        }
        if (!rollbackStat) {
          await atomicSameFsRename(liveDir, rollbackDir, `reconcile live ${area} -> rollback`);
        } else {
          // Rollback snapshot already holds pre-restore files; verify if live already matches expected
          const liveCheck = await verifyDirectoryMatchesExpectedFiles(
            liveDir,
            expectedFiles,
            `live ${area}`
          );
          if (liveCheck.valid) {
            await fs.promises.rm(stagedDir, { recursive: true, force: true });
            return { action: 'ALREADY_LIVE_VERIFIED' };
          }
          await fs.promises.rm(liveDir, { recursive: true, force: true });
          await fsyncDirectory(areaRoot);
        }
      }

      if (expectedFiles.length > 0) {
        await fs.promises.chmod(stagedDir, 0o750);
        await atomicSameFsRename(stagedDir, liveDir, `reconcile staged ${area} -> live`);
      } else {
        await fs.promises.rm(stagedDir, { recursive: true, force: true });
        await fsyncDirectory(path.dirname(stagedDir));
      }

      // Final post-promotion verification on live directory
      const postCheck = await verifyDirectoryMatchesExpectedFiles(
        liveDir,
        expectedFiles,
        `reconciled live ${area}`
      );
      if (!postCheck.valid) {
        throw new RestoreFileError(
          'FILE_HASH_MISMATCH',
          `Post-reconciliation verification failed for ${area}: ${postCheck.reason}`,
          500
        );
      }

      return { action: 'PROMOTED' };
    }

    // Staged dir already moved earlier: verify live directory matches expected restored files
    if (expectedFiles.length === 0 && liveStat && !rollbackStat) {
      // Restored state has zero files for this area, but pre-restore live dir was not yet cleared
      await atomicSameFsRename(liveDir, rollbackDir, `reconcile empty-area live ${area} -> rollback`);
      return { action: 'PROMOTED' };
    }

    const liveCheck = await verifyDirectoryMatchesExpectedFiles(
      liveDir,
      expectedFiles,
      `live ${area}`
    );
    if (!liveCheck.valid) {
      throw new RestoreFileError(
        'PROMOTION_PENDING_RECOVERY',
        `Committed restore ${journal.restoreId} has missing staged ${area} and live directory failed verification: ${liveCheck.reason}`,
        500
      );
    }

    return { action: 'ALREADY_LIVE_VERIFIED' };
  }

  /**
   * Static reconciler helper: cleans up an aborted/uncommitted journal whose DB transaction
   * NEVER committed. Restores any rollback snapshot if live dir was moved, and removes ONLY
   * safely contained temporary staging/run directories once live files are confirmed intact.
   */
  static async reconcileAbortedAreaFromJournal(
    journal: RestoreJournalRecord,
    area: FileArea,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    const { stagedDir, rollbackDir, liveDir } = this.assertExactJournalAreaPaths(
      journal,
      area,
      storageConfig
    );

    const rollbackStat = await assertNotSymlinkIfExists(rollbackDir, `aborted rollback ${area}`);
    if (rollbackStat) {
      if (!rollbackStat.isDirectory()) {
        throw new RestoreFileError('ROLLBACK_FAILED', `Aborted rollback ${area} is not a directory.`, 500);
      }
      const liveNow = await assertNotSymlinkIfExists(liveDir, `aborted live ${area}`);
      let parkedPath: string | null = null;
      if (liveNow) {
        parkedPath = BackupStorageService.ensureContainedPath(
          path.dirname(rollbackDir),
          path.join(path.dirname(rollbackDir), `parked-aborted-${crypto.randomBytes(4).toString('hex')}`)
        );
        await atomicSameFsRename(liveDir, parkedPath, `aborted live ${area} -> parked`);
      }
      try {
        await atomicSameFsRename(rollbackDir, liveDir, `aborted rollback ${area} -> live`);
      } catch (err) {
        if (parkedPath) {
          await renameWithNtfsRetry(parkedPath, liveDir, { windowsOnly: true }).catch(() => undefined);
        }
        throw err;
      }
      if (parkedPath) {
        await fs.promises.rm(parkedPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // Only delete staging dir (and run dir once rollback is confirmed empty/gone)
    const stagedStat = await assertNotSymlinkIfExists(stagedDir, `aborted staged ${area}`);
    if (stagedStat) {
      await fs.promises.rm(stagedDir, { recursive: true, force: true });
      await fsyncDirectory(path.dirname(stagedDir));
    }
  }

  /**
   * Removes contained `.restore-tmp/<companyId>-<restoreId>` run directories for a verified
   * completed or cleanly aborted journal.
   */
  static async removeCompletedJournalRunDirs(
    journal: RestoreJournalRecord,
    storageConfig?: BackupStorageRootConfig
  ): Promise<void> {
    for (const area of ['receipts', 'branding'] as const) {
      const { areaTmpRoot, runDir } = this.assertExactJournalAreaPaths(
        journal,
        area,
        storageConfig
      );
      const st = await lstatOrNull(runDir);
      if (st && !st.isSymbolicLink()) {
        await fs.promises.rm(runDir, { recursive: true, force: true });
        await fsyncDirectory(areaTmpRoot);
      }
    }
  }
}
