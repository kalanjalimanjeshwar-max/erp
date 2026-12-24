import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'vitest';

export type SymlinkCapabilityKind = 'file-symlink' | 'dir-junction';

export interface SymlinkCapability {
  supported: boolean;
  platform: NodeJS.Platform;
  kind: SymlinkCapabilityKind;
  errorCode?: string;
  reason?: string;
}

const capabilityCache = new Map<SymlinkCapabilityKind, SymlinkCapability>();

export function getDirectoryLinkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

function isCiEnvironment(): boolean {
  const ci = process.env.CI;
  return Boolean(ci && ci !== 'false' && ci !== '0');
}

function probeCapability(kind: SymlinkCapabilityKind): SymlinkCapability {
  const cached = capabilityCache.get(kind);
  if (cached) {
    return cached;
  }

  let probeDir: string | null = null;
  let result: SymlinkCapability;

  try {
    probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-symlink-probe-'));
    const linkPath = path.join(probeDir, kind === 'file-symlink' ? 'link.txt' : 'link-dir');

    if (kind === 'file-symlink') {
      const targetFile = path.join(probeDir, 'target.txt');
      fs.writeFileSync(targetFile, 'probe', 'utf8');
      fs.symlinkSync(targetFile, linkPath, 'file');
    } else {
      const targetDir = path.join(probeDir, 'target-dir');
      fs.mkdirSync(targetDir);
      fs.symlinkSync(targetDir, linkPath, getDirectoryLinkType());
    }

    const isSym = fs.lstatSync(linkPath).isSymbolicLink();
    if (!isSym) {
      result = {
        supported: false,
        platform: process.platform,
        kind,
        reason: `Created ${kind} was not reported as a symbolic link by fs.lstatSync().`,
      };
    } else {
      result = {
        supported: true,
        platform: process.platform,
        kind,
      };
    }
  } catch (err) {
    const errno = err as NodeJS.ErrnoException;
    result = {
      supported: false,
      platform: process.platform,
      kind,
      errorCode: errno?.code,
      reason: errno?.message || String(err),
    };
  } finally {
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    }
  }

  capabilityCache.set(kind, result);
  return result;
}

/**
 * Real filesystem probe for genuine file symlink creation.
 * Never mocks or simulates symlink behavior.
 */
export function probeFileSymlinkCapability(): SymlinkCapability {
  return probeCapability('file-symlink');
}

/**
 * Real filesystem probe for directory link creation (NTFS junction on Windows, dir symlink on POSIX).
 * Never mocks or simulates symlink/junction behavior.
 */
export function probeDirectoryJunctionCapability(): SymlinkCapability {
  return probeCapability('dir-junction');
}

/**
 * Guards a dedicated file-symlink security test block.
 * - Executes unconditionally whenever the host OS can create real file symlinks.
 * - Fails loudly on POSIX/Linux, in CI, when COREERP_REQUIRE_SYMLINKS=1, or on non-privilege errors.
 * - Only on non-CI Windows with EPERM/EACCES, logs an explicit diagnostic and marks the test
 *   as skipped (environment-blocked — never passed).
 */
export function requireFileSymlinkCapability(
  ctx: Pick<TestContext, 'skip'>,
  testLabel: string
): void {
  const cap = probeFileSymlinkCapability();
  if (cap.supported) {
    return;
  }

  const isPrivilegeError = cap.errorCode === 'EPERM' || cap.errorCode === 'EACCES';
  const isMandatoryEnv =
    process.platform !== 'win32' ||
    isCiEnvironment() ||
    process.env.COREERP_REQUIRE_SYMLINKS === '1';

  const diagnostic =
    `[ENV-BLOCKED: FILE_SYMLINK_UNAVAILABLE] ${testLabel} cannot create genuine file symlinks ` +
    `on ${cap.platform} (${cap.errorCode ?? 'UNKNOWN'}): ${cap.reason ?? 'capability probe failed'}. ` +
    `This security test is BLOCKED, NOT PASSED. Run in an elevated Windows shell with symlink ` +
    `privilege or verify in Linux CI.`;

  if (isMandatoryEnv || !isPrivilegeError) {
    throw new Error(diagnostic);
  }

  console.warn(diagnostic);
  ctx.skip(diagnostic);
}
