import fs from 'node:fs';

/**
 * Transient filesystem error codes commonly emitted on Windows NTFS due to
 * antivirus scanners or brief handle-release windows during atomic renames/unlinks.
 */
export const NTFS_TRANSIENT_ERROR_CODES = new Set(['EBUSY', 'EACCES', 'EPERM']);

/**
 * Bounded backoff delays (ms) for transient Windows NTFS retries (total max wait: 275 ms).
 */
export const NTFS_RETRY_DELAYS_MS = [15, 35, 75, 150] as const;

export interface FsRetryOptions {
  /**
   * Optional platform override (`win32` retries transient NTFS codes; POSIX fails fast).
   * When omitted in callers that pass `'win32-only'` semantics (explicitly passing
   * `process.platform`), retries only engage on Windows so Linux behavior is unchanged.
   */
  platform?: NodeJS.Platform;
  /** Optional custom bounded retry delays in milliseconds. */
  delaysMs?: readonly number[];
  /**
   * If true, retries transient errors only when `platform === 'win32'`.
   * Defaults to `false` to preserve exact existing `backup-upload-staging.service.ts` behavior.
   */
  windowsOnly?: boolean;
}

export function isTransientNtfsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && NTFS_TRANSIENT_ERROR_CODES.has(code);
}

function shouldRetryOnPlatform(options?: FsRetryOptions): boolean {
  if (!options?.windowsOnly) {
    return true;
  }
  const effectivePlatform = options.platform ?? process.platform;
  return effectivePlatform === 'win32';
}

/**
 * Performs `fs.promises.rename` with bounded retries for transient Windows NTFS errors
 * (`EBUSY`, `EACCES`, `EPERM`). Permanent errors (`ENOENT`, `EXDEV`, `EINVAL`, `EISDIR`, etc.)
 * fail immediately without retrying.
 */
export async function renameWithNtfsRetry(
  srcPath: string,
  destPath: string,
  options?: FsRetryOptions
): Promise<void> {
  const delays = shouldRetryOnPlatform(options)
    ? (options?.delaysMs ?? NTFS_RETRY_DELAYS_MS)
    : [];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await fs.promises.rename(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!isTransientNtfsError(err) || attempt === delays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastErr;
}

/**
 * Performs `fs.promises.unlink` with bounded retries for transient Windows NTFS errors
 * (`EBUSY`, `EACCES`, `EPERM`). Treats `ENOENT` as already removed (idempotent).
 * Non-transient errors fail immediately without retrying.
 */
export async function unlinkWithNtfsRetry(
  targetPath: string,
  options?: FsRetryOptions
): Promise<void> {
  const delays = shouldRetryOnPlatform(options)
    ? (options?.delaysMs ?? NTFS_RETRY_DELAYS_MS)
    : [];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await fs.promises.unlink(targetPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return;
      }
      if (!isTransientNtfsError(err) || attempt === delays.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastErr;
}
