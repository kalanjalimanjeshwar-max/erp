import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the CoreERP application root directory reliably across:
 * - Source execution via `tsx server.ts` (`<appRoot>/src/server/config/...`)
 * - Compiled production execution via `node dist-server/server.js` (`<appRoot>/dist-server/...`)
 * - Windows Services / Linux systemd where `process.cwd()` may differ from the install directory
 * - Optional explicit `APP_ROOT` override
 */
export function resolveAppRoot(options?: {
  appRootEnv?: string;
  moduleDir?: string;
  cwd?: string;
}): string {
  const envRoot = (
    options?.appRootEnv !== undefined ? options.appRootEnv : process.env.APP_ROOT
  )?.trim();
  if (envRoot) {
    return path.resolve(envRoot);
  }

  const baseDir = options?.moduleDir ? path.resolve(options.moduleDir) : THIS_DIR;
  const cwd = options?.cwd ? path.resolve(options.cwd) : process.cwd();

  // Check well-known relative positions from compiled or source modules
  const candidates = [
    baseDir,
    path.resolve(baseDir, '..'), // e.g., <appRoot>/dist-server
    path.resolve(baseDir, '..', '..', '..'), // e.g., <appRoot>/src/server/config
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }

  return cwd;
}

/**
 * Resolves the unified persistent storage root used for:
 * - receipts (`<STORAGE_ROOT>/receipts/<companyId>/`)
 * - branding (`<STORAGE_ROOT>/branding/<companyId>/`)
 * - backups (`BACKUP_STORAGE_DIR` override or `<STORAGE_ROOT>/backups/<companyId>/`)
 * - restore journals (`<STORAGE_ROOT>/.restore-journal/`)
 * - upload staging (`<STORAGE_ROOT>/.backup-uploads/`)
 *
 * Precedence:
 * 1. Explicit programmatic override (`explicitStorageRoot`)
 * 2. `STORAGE_ROOT` environment variable
 * 3. `<APP_ROOT>/storage` (never blindly trusting an arbitrary `process.cwd()`)
 */
export function resolveStorageRoot(
  explicitStorageRoot?: string,
  options?: { storageRootEnv?: string; appRootEnv?: string; cwd?: string }
): string {
  const explicit = explicitStorageRoot?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const envStorageRoot = (
    options?.storageRootEnv !== undefined ? options.storageRootEnv : process.env.STORAGE_ROOT
  )?.trim();
  if (envStorageRoot) {
    return path.resolve(envStorageRoot);
  }

  return path.resolve(
    resolveAppRoot({ appRootEnv: options?.appRootEnv, cwd: options?.cwd }),
    'storage'
  );
}

/**
 * Normalizes a filesystem path strictly for equality/containment comparison:
 * - On `win32`: compares case-insensitively and normalizes drive letter case (`c:\` -> `C:\`).
 * - On POSIX (`linux`, `darwin`, etc.): preserves exact case sensitivity.
 *
 * Never mutates the returned filesystem path used for I/O.
 */
export function normalizePathForCompare(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const withForwardCheck = targetPath.replace(/\//g, '\\');
    return withForwardCheck.toLowerCase();
  }
  return targetPath;
}

/**
 * Compares two already-normalized absolute paths using platform-appropriate semantics
 * (case-insensitive including drive letter on `win32`, exact case-sensitive on POSIX).
 */
export function areNormalizedPathsEqual(
  pathA: string,
  pathB: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return normalizePathForCompare(pathA, platform) === normalizePathForCompare(pathB, platform);
}

/**
 * Strict containment check ensuring `targetPath` resides inside `baseDir` with a
 * trailing separator boundary (prevents sibling-prefix bypasses such as `/app/storage2`).
 */
export function isPathStrictlyContained(
  baseDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const sep = platform === 'win32' ? '\\' : path.sep;
  const baseCmp = normalizePathForCompare(resolvedBase, platform);
  const targetCmp = normalizePathForCompare(resolvedTarget, platform);
  const basePrefix = baseCmp.endsWith(sep) ? baseCmp : `${baseCmp}${sep}`;
  return targetCmp.startsWith(basePrefix);
}

/**
 * Normalizes Windows drive-letter casing only (e.g., `c:\foo` -> `C:\foo`) when validating
 * canonical Windows paths without altering POSIX paths.
 */
export function normalizeWindowsDriveLetter(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'win32') {
    return targetPath;
  }
  return targetPath.replace(/^([a-z]):/, (_match, drive: string) => `${drive.toUpperCase()}:`);
}
