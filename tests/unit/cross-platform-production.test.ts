import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  areNormalizedPathsEqual,
  isPathStrictlyContained,
  normalizeWindowsDriveLetter,
  resolveAppRoot,
  resolveStorageRoot,
} from '../../src/server/config/runtime-paths.js';
import { BackupStorageService } from '../../src/server/services/backup-storage.service.js';
import {
  RestoreJournalService,
  assertExactNormalizedJournalPath,
  buildExpectedRestoreAreaPaths,
} from '../../src/server/services/restore-journal.service.js';
import { StagedCompanyFileRestore } from '../../src/server/services/restore-file.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { createSecurityHeadersMiddleware } from '../../src/server/middleware/security-headers.middleware.js';
import { createApp, resolveExpressTrustProxy } from '../../src/server/app.js';
import { envSchema } from '../../src/server/config/env.js';
import {
  isHttpsRequest,
  resolveTrustedRequestOrigins,
} from '../../src/server/security/origin.policy.js';
import * as fsRetry from '../../src/server/utils/fs-retry.js';
import {
  renameWithNtfsRetry,
  unlinkWithNtfsRetry,
} from '../../src/server/utils/fs-retry.js';

describe('Cross-Platform Production Compatibility (Phases A–E)', () => {
  const originalStorageRoot = process.env.STORAGE_ROOT;
  const originalAppRoot = process.env.APP_ROOT;
  const originalBackupDir = process.env.BACKUP_STORAGE_DIR;
  let tempDir = '';

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-xplat-'));
  });

  afterEach(async () => {
    if (originalStorageRoot === undefined) delete process.env.STORAGE_ROOT;
    else process.env.STORAGE_ROOT = originalStorageRoot;
    if (originalAppRoot === undefined) delete process.env.APP_ROOT;
    else process.env.APP_ROOT = originalAppRoot;
    if (originalBackupDir === undefined) delete process.env.BACKUP_STORAGE_DIR;
    else process.env.BACKUP_STORAGE_DIR = originalBackupDir;
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('resolves unified APP_ROOT and STORAGE_ROOT independent of arbitrary process.cwd()', () => {
    const fakeDistServer = path.join(tempDir, 'dist-server');
    fs.mkdirSync(fakeDistServer, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'package.json'), '{"name":"coreerp"}');

    delete process.env.APP_ROOT;
    delete process.env.STORAGE_ROOT;
    delete process.env.BACKUP_STORAGE_DIR;

    expect(resolveAppRoot({ moduleDir: fakeDistServer, cwd: '/unrelated/system32' })).toBe(tempDir);
    expect(resolveAppRoot({ appRootEnv: tempDir, cwd: '/unrelated/system32' })).toBe(tempDir);

    const unifiedData = path.join(tempDir, 'unified-data');
    process.env.STORAGE_ROOT = unifiedData;
    expect(resolveStorageRoot(undefined, { cwd: '/unrelated/system32' })).toBe(unifiedData);

    const roots = BackupStorageService.resolveStorageRoots();
    expect(roots.storageRoot).toBe(unifiedData);
    expect(roots.receiptsRoot).toBe(path.join(unifiedData, 'receipts'));
    expect(roots.brandingRoot).toBe(path.join(unifiedData, 'branding'));
    expect(roots.backupsRoot).toBe(path.join(unifiedData, 'backups'));

    // Explicit programmatic storageRoot overrides env STORAGE_ROOT
    const explicitRoot = path.join(tempDir, 'explicit');
    const explicitRoots = BackupStorageService.resolveStorageRoots({ storageRoot: explicitRoot });
    expect(explicitRoots.storageRoot).toBe(explicitRoot);
    expect(explicitRoots.backupsRoot).toBe(path.join(explicitRoot, 'backups'));
  });

  it('normalizes Windows drive-letter casing in restore-journal checks while preserving POSIX case sensitivity and traversal protection', () => {
    // Windows drive-letter case normalization succeeds for identical canonical directory
    const expectedWin = 'D:\\CoreERP-Data\\storage\\receipts\\.restore-tmp\\run-1\\staged';
    const lowerDriveWin = 'd:\\coreerp-data\\storage\\receipts\\.restore-tmp\\run-1\\staged';
    expect(
      assertExactNormalizedJournalPath(lowerDriveWin, expectedWin, 'stagedDirs.receipts', 'win32')
    ).toBe(expectedWin);
    expect(normalizeWindowsDriveLetter('d:\\CoreERP', 'win32')).toBe('D:\\CoreERP');
    expect(areNormalizedPathsEqual(lowerDriveWin, expectedWin, 'win32')).toBe(true);

    // Traversal, dot segments, relative paths, null bytes, and sibling-prefix escapes are strictly rejected
    expect(() =>
      assertExactNormalizedJournalPath(
        'd:\\CoreERP-Data\\..\\escape',
        expectedWin,
        'stagedDirs.receipts',
        'win32'
      )
    ).toThrow(/forbidden traversal/i);
    expect(() =>
      assertExactNormalizedJournalPath(
        'D:\\CoreERP-Data\\storage\\receipts2\\.restore-tmp\\run-1\\staged',
        expectedWin,
        'stagedDirs.receipts',
        'win32'
      )
    ).toThrow(/does not match/i);
    expect(() =>
      assertExactNormalizedJournalPath('relative\\path', expectedWin, 'stagedDirs.receipts', 'win32')
    ).toThrow(/absolute path/i);
    expect(() =>
      assertExactNormalizedJournalPath(
        `${lowerDriveWin}\0`,
        expectedWin,
        'stagedDirs.receipts',
        'win32'
      )
    ).toThrow(/absolute path/i);

    // POSIX remains strictly case-sensitive
    expect(
      isPathStrictlyContained('/opt/coreerp/storage', '/opt/coreerp/storage/receipts/abc', 'linux')
    ).toBe(true);
    expect(
      isPathStrictlyContained('/opt/coreerp/storage', '/opt/coreerp/storage2/receipts/abc', 'linux')
    ).toBe(false);
    expect(
      areNormalizedPathsEqual('/opt/CoreERP/storage', '/opt/coreerp/storage', 'linux')
    ).toBe(false);
    expect(() =>
      assertExactNormalizedJournalPath(
        '/opt/coreerp/storage',
        '/opt/CoreERP/storage',
        'stagedDirs.receipts',
        'linux'
      )
    ).toThrow(/does not match/i);

    // Regression proof: platform='linux' uses path.posix.* directly (never generic host path.*).
    // On Linux path === path.posix so spying on path.* would intercept path.posix.* itself.
    const hasSeparateHostPath = path !== path.posix;
    const hostNormalizeSpy = hasSeparateHostPath ? vi.spyOn(path, 'normalize') : null;
    const hostResolveSpy = hasSeparateHostPath ? vi.spyOn(path, 'resolve') : null;
    const hostIsAbsSpy = hasSeparateHostPath ? vi.spyOn(path, 'isAbsolute') : null;
    try {
      expect(
        assertExactNormalizedJournalPath(
          '/opt/CoreERP/storage',
          '/opt/CoreERP/storage',
          'stagedDirs.receipts',
          'linux'
        )
      ).toBe('/opt/CoreERP/storage');
      expect(() =>
        assertExactNormalizedJournalPath(
          '/opt/coreerp/storage',
          '/opt/CoreERP/storage',
          'stagedDirs.receipts',
          'linux'
        )
      ).toThrow(/does not match/i);
      expect(() =>
        assertExactNormalizedJournalPath(
          '/opt//coreerp/storage',
          '/opt/coreerp/storage',
          'stagedDirs.receipts',
          'linux'
        )
      ).toThrow(/canonical normalized form/i);
      expect(() =>
        assertExactNormalizedJournalPath(
          '/opt/coreerp/../escape',
          '/opt/coreerp/storage',
          'stagedDirs.receipts',
          'linux'
        )
      ).toThrow(/forbidden traversal/i);
      expect(() =>
        assertExactNormalizedJournalPath(
          'C:\\opt\\coreerp\\storage',
          '/opt/coreerp/storage',
          'stagedDirs.receipts',
          'linux'
        )
      ).toThrow(/absolute path/i);
      if (hasSeparateHostPath) {
        expect(hostNormalizeSpy).not.toHaveBeenCalled();
        expect(hostResolveSpy).not.toHaveBeenCalled();
        expect(hostIsAbsSpy).not.toHaveBeenCalled();
      }
    } finally {
      hostNormalizeSpy?.mockRestore();
      hostResolveSpy?.mockRestore();
      hostIsAbsSpy?.mockRestore();
    }
  });

  it('disables X-Powered-By and sets global security headers safely across HTTP/HTTPS and CSP modes', async () => {
    const app = createApp();
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['x-powered-by']).toBeUndefined();
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(healthRes.headers['permissions-policy']).toContain('camera=()');
    // Default CSP starts in report-only mode so existing SPA, PDF, QR, and previews stay unbroken
    expect(healthRes.headers['content-security-policy-report-only']).toContain("img-src 'self' data: blob:");
    // Plain HTTP requests must not emit HSTS
    expect(healthRes.headers['strict-transport-security']).toBeUndefined();

    // Verify production mode + HTTPS proxy header emits HSTS, X-Frame-Options: SAMEORIGIN, and enforced CSP when configured
    const prodApp = express();
    prodApp.disable('x-powered-by');
    prodApp.set('trust proxy', 1);
    prodApp.use(createSecurityHeadersMiddleware({ isProduction: true, cspMode: 'enforce' }));
    prodApp.get('/ping', (_req, res) => res.json({ ok: true }));

    const httpsRes = await request(prodApp).get('/ping').set('X-Forwarded-Proto', 'https');
    expect(httpsRes.status).toBe(200);
    expect(httpsRes.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(httpsRes.headers['strict-transport-security']).toContain('max-age=31536000');
    expect(httpsRes.headers['content-security-policy']).toContain("object-src 'none'");
    expect(httpsRes.headers['content-security-policy']).toContain("frame-ancestors 'self'");
  });

  it('validates new cross-platform env fields without weakening production secret enforcement', () => {
    const validProd = envSchema.safeParse({
      NODE_ENV: 'production',
      PORT: '3000',
      DATABASE_URL: 'postgresql://app:pass@127.0.0.1:5432/core_erp?schema=public',
      SESSION_SECRET: 'a'.repeat(64),
      BANK_ENCRYPTION_KEY: 'b'.repeat(64),
      STORAGE_ROOT: '/var/lib/coreerp/storage',
      APP_ROOT: '/opt/coreerp',
      COOKIE_SECURE: 'true',
      TRUST_PROXY_HOPS: '2',
      CSP_MODE: 'enforce',
      LOG_FORMAT: 'json',
    });
    expect(validProd.success).toBe(true);

    const invalidHops = envSchema.safeParse({
      NODE_ENV: 'production',
      PORT: '3000',
      DATABASE_URL: 'postgresql://app:pass@127.0.0.1:5432/core_erp?schema=public',
      SESSION_SECRET: 'a'.repeat(64),
      BANK_ENCRYPTION_KEY: 'b'.repeat(64),
      TRUST_PROXY_HOPS: '99',
    });
    expect(invalidHops.success).toBe(false);
  });

  it('aligns Express trust proxy, req.ip, req.protocol, CSRF origin, cookies, and HSTS across TRUST_PROXY_HOPS 0, 1, 2, 5 and invalid values', async () => {
    const origHops = process.env.TRUST_PROXY_HOPS;
    const origCookieSecure = process.env.COOKIE_SECURE;

    const buildProbeApp = (hops?: number | string) => {
      const app = createApp({ trustProxyHops: hops });
      app.get('/__probe', (req, res) => {
        res.json({
          trustProxy: req.app.get('trust proxy'),
          ip: req.ip,
          protocol: req.protocol,
          isHttps: isHttpsRequest(req),
          trustedOrigins: Array.from(resolveTrustedRequestOrigins(req)),
        });
      });
      return app;
    };

    try {
      delete process.env.TRUST_PROXY_HOPS;
      delete process.env.COOKIE_SECURE;

      // Invalid values fail closed to false (never trust arbitrary forwarded headers)
      expect(resolveExpressTrustProxy('99')).toBe(false);
      expect(resolveExpressTrustProxy('-1')).toBe(false);
      expect(resolveExpressTrustProxy('abc')).toBe(false);
      expect(resolveExpressTrustProxy('0')).toBe(false);
      expect(resolveExpressTrustProxy(undefined)).toBe(1);

      // Hop 0 (direct HTTP): ignores spoofed X-Forwarded-For and X-Forwarded-Proto completely
      const app0 = buildProbeApp('0');
      const res0 = await request(app0)
        .get('/__probe')
        .set('Host', 'erp.internal:3000')
        .set('X-Forwarded-For', '203.0.113.99, 10.0.0.1')
        .set('X-Forwarded-Proto', 'https');
      expect(res0.body.trustProxy).toBe(false);
      expect(res0.body.ip).not.toBe('203.0.113.99');
      expect(res0.body.ip).not.toBe('10.0.0.1');
      expect(res0.body.protocol).toBe('http');
      expect(res0.body.isHttps).toBe(false);
      expect(res0.body.trustedOrigins).toContain('http://erp.internal:3000');
      expect(res0.body.trustedOrigins).not.toContain('https://erp.internal:3000');
      expect(res0.headers['strict-transport-security']).toBeUndefined();

      // Even if COOKIE_SECURE=true on plain HTTP with hop 0, cookies may use Secure while HSTS MUST NOT fire
      process.env.COOKIE_SECURE = 'true';
      const res0Cookie = await request(app0)
        .get('/__probe')
        .set('Host', 'erp.internal:3000')
        .set('X-Forwarded-Proto', 'https');
      expect(res0Cookie.body.isHttps).toBe(true);
      expect(res0Cookie.headers['strict-transport-security']).toBeUndefined();
      delete process.env.COOKIE_SECURE;

      // Hop 1: rightmost proxy value wins; spoofed leftmost client headers are ignored
      const app1 = buildProbeApp('1');
      const res1Spoof = await request(app1)
        .get('/__probe')
        .set('Host', 'erp.example.com')
        .set('X-Forwarded-For', '198.51.100.77, 203.0.113.10')
        .set('X-Forwarded-Proto', 'https, http');
      expect(res1Spoof.body.trustProxy).toBe(1);
      expect(res1Spoof.body.ip).toBe('203.0.113.10');
      expect(res1Spoof.body.protocol).toBe('http');
      expect(res1Spoof.body.isHttps).toBe(false);
      expect(res1Spoof.headers['strict-transport-security']).toBeUndefined();

      const res1Https = await request(app1)
        .get('/__probe')
        .set('Host', 'erp.example.com')
        .set('X-Forwarded-For', '203.0.113.10')
        .set('X-Forwarded-Proto', 'https');
      expect(res1Https.body.ip).toBe('203.0.113.10');
      expect(res1Https.body.protocol).toBe('https');
      expect(res1Https.body.isHttps).toBe(true);
      expect(res1Https.body.trustedOrigins).toContain('https://erp.example.com');
      expect(res1Https.headers['strict-transport-security']).toContain('max-age=31536000');

      // Hop 2 (CDN -> reverse proxy): ignores leftmost spoofed entry, selects boundary hop
      const app2 = buildProbeApp('2');
      const res2 = await request(app2)
        .get('/__probe')
        .set('Host', 'erp.example.com')
        .set('X-Forwarded-For', '198.51.100.1, 203.0.113.20, 10.0.0.2')
        .set('X-Forwarded-Proto', 'http, https, http');
      expect(res2.body.trustProxy).toBe(2);
      expect(res2.body.ip).toBe('203.0.113.20');
      expect(res2.body.protocol).toBe('https');
      expect(res2.body.isHttps).toBe(true);
      expect(res2.headers['strict-transport-security']).toContain('max-age=31536000');

      // Hop 5 (max allowed multi-hop chain)
      const app5 = buildProbeApp('5');
      const res5 = await request(app5)
        .get('/__probe')
        .set('Host', 'erp.example.com')
        .set('X-Forwarded-For', '192.0.2.1, 192.0.2.2, 192.0.2.3, 192.0.2.4, 192.0.2.5, 192.0.2.6')
        .set('X-Forwarded-Proto', 'http, https, http, http, http, http');
      expect(res5.body.trustProxy).toBe(5);
      expect(res5.body.ip).toBe('192.0.2.2');
      expect(res5.body.protocol).toBe('https');
      expect(res5.body.isHttps).toBe(true);
      expect(res5.headers['strict-transport-security']).toContain('max-age=31536000');
    } finally {
      if (origHops === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = origHops;
      if (origCookieSecure === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = origCookieSecure;
    }
  });

  it('retries transient NTFS errors cleanly on win32 without weakening Linux fail-fast or permanent errors', async () => {
    const src = path.join(tempDir, 'retry-src.txt');
    const dest = path.join(tempDir, 'retry-dest.txt');
    await fs.promises.writeFile(src, 'payload');

    const realRename = fs.promises.rename.bind(fs.promises);
    const realUnlink = fs.promises.unlink.bind(fs.promises);

    // 1. Bounded exhaustion for persistent EBUSY on win32
    let persistentCalls = 0;
    const persistentSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      persistentCalls += 1;
      const err = new Error('EBUSY') as NodeJS.ErrnoException;
      err.code = 'EBUSY';
      throw err;
    });
    await expect(
      renameWithNtfsRetry(src, dest, { windowsOnly: true, platform: 'win32', delaysMs: [1, 1] })
    ).rejects.toThrow('EBUSY');
    expect(persistentCalls).toBe(3); // 1 initial + 2 retries
    persistentSpy.mockRestore();

    // 2. Linux windowsOnly fails fast on first attempt (zero retries)
    let linuxCalls = 0;
    const linuxSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      linuxCalls += 1;
      const err = new Error('EACCES') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    });
    await expect(
      renameWithNtfsRetry(src, dest, { windowsOnly: true, platform: 'linux', delaysMs: [1, 1] })
    ).rejects.toThrow('EACCES');
    expect(linuxCalls).toBe(1);
    linuxSpy.mockRestore();

    // 3. Non-transient EXDEV fails immediately even on win32
    let exdevCalls = 0;
    const exdevSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      exdevCalls += 1;
      const err = new Error('EXDEV') as NodeJS.ErrnoException;
      err.code = 'EXDEV';
      throw err;
    });
    await expect(
      renameWithNtfsRetry(src, dest, { windowsOnly: true, platform: 'win32', delaysMs: [1, 1] })
    ).rejects.toThrow('EXDEV');
    expect(exdevCalls).toBe(1);
    exdevSpy.mockRestore();

    // 4. Idempotent ENOENT on unlink returns cleanly without retry
    let enoentCalls = 0;
    const enoentSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async () => {
      enoentCalls += 1;
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    await unlinkWithNtfsRetry(path.join(tempDir, 'missing.txt'), {
      windowsOnly: true,
      platform: 'win32',
      delaysMs: [1, 1],
    });
    expect(enoentCalls).toBe(1);
    enoentSpy.mockRestore();

    const storageConfig = { storageRoot: tempDir };
    const companyId = crypto.randomUUID();
    const restoreId = crypto.randomUUID();
    const backupId = crypto.randomUUID();

    // 5a. RestoreJournalService: verifies delegation to shared fs-retry helpers with windowsOnly: true
    // (kept separate from global process.platform='win32' spy because validateJournalRecord checks
    // Windows drive-letter regex against POSIX /tmp paths on Linux hosts)
    {
      const paths = buildExpectedRestoreAreaPaths(companyId, restoreId, storageConfig);
      const renameHelperSpy = vi.spyOn(fsRetry, 'renameWithNtfsRetry');
      const unlinkHelperSpy = vi.spyOn(fsRetry, 'unlinkWithNtfsRetry');
      await RestoreJournalService.createPreparedJournal({
        restoreId,
        companyId,
        mode: 'EXISTING_COMPANY',
        sourceBackupId: backupId,
        sourceArchiveSha256: 'a'.repeat(64),
        safetyBackupId: null,
        stagedDirs: paths.stagedDirs,
        rollbackDirs: paths.rollbackDirs,
        liveDirs: paths.liveDirs,
        expectedFiles: { receipts: [], branding: [] },
        storageConfig,
      });
      expect(renameHelperSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(`${restoreId}.json`),
        { windowsOnly: true }
      );
      await RestoreJournalService.deleteJournal(restoreId, storageConfig);
      expect(unlinkHelperSpy).toHaveBeenCalledWith(
        expect.stringContaining(`${restoreId}.json`),
        { windowsOnly: true }
      );
      renameHelperSpy.mockRestore();
      unlinkHelperSpy.mockRestore();
    }

    // 5b. Real service integration under simulated win32 platform
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

    try {
      // BackupStorageService: transient EACCES on metadata update rename and deleteBackupFiles unlink
      const meta = {
        version: 1 as const,
        backupId,
        companyId,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        fileName: BackupStorageService.buildArchiveFileName('ACME', backupId, '2026-12-24T00:00:00Z'),
        archiveSizeBytes: 12,
        archiveSha256: 'b'.repeat(64),
        createdAt: '2026-12-24T00:00:00.000Z',
        createdByUserId: null,
        triggerType: 'MANUAL' as const,
        status: 'COMPLETED' as const,
        encryptionMode: 'PASSPHRASE' as const,
        schemaVersion: '1',
        migrationCount: 27,
        totalRows: 0,
        tableCounts: {},
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: false,
      };
      await BackupStorageService.writeBackupMetadata(meta, { config: storageConfig });
      let bRenameTries = 0;
      const bRenameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => {
        bRenameTries += 1;
        if (bRenameTries === 1) {
          const err = new Error('EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return realRename(a, b);
      });
      await BackupStorageService.writeBackupMetadata(
        { ...meta, pinned: true },
        { allowUpdate: true, config: storageConfig }
      );
      expect(bRenameTries).toBe(2);
      bRenameSpy.mockRestore();

      let bUnlinkTries = 0;
      const bUnlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
        bUnlinkTries += 1;
        if (bUnlinkTries === 1) {
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return realUnlink(target);
      });
      const delRes = await BackupStorageService.deleteBackupFiles(companyId, backupId, meta, storageConfig);
      expect(delRes.deletedMeta).toBe(true);
      expect(bUnlinkTries).toBe(2);
      bUnlinkSpy.mockRestore();

      // StagedCompanyFileRestore: transient EBUSY during promoteStagedFiles atomic rename
      const r2Id = crypto.randomUUID();
      const stagedBuf = Buffer.from('hello-receipt');
      const stage = await StagedCompanyFileRestore.stageFiles({
        companyId,
        restoreId: r2Id,
        storageConfig,
        files: [
          {
            sourceArea: 'receipts',
            fileName: 'r1.txt',
            archivePath: 'files/receipts/r1.txt',
            sha256: crypto.createHash('sha256').update(stagedBuf).digest('hex'),
            byteLength: stagedBuf.length,
            content: stagedBuf,
          },
        ],
      });
      let rfRenameTries = 0;
      const rfRenameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => {
        rfRenameTries += 1;
        if (rfRenameTries === 1) {
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return realRename(a, b);
      });
      await stage.promoteStagedFiles();
      expect(rfRenameTries).toBeGreaterThanOrEqual(2);
      rfRenameSpy.mockRestore();
      await stage.cleanup({ force: true });

      // BrandingAssetService: transient EACCES on deleteStagedSetupAsset unlink
      process.env.STORAGE_ROOT = tempDir;
      const assetId = crypto.randomUUID();
      const setupDir = path.join(tempDir, 'branding', '_setup');
      await fs.promises.mkdir(setupDir, { recursive: true });
      const key = `${assetId}.png`;
      await fs.promises.writeFile(path.join(setupDir, key), Buffer.from('png-data'));
      await fs.promises.writeFile(
        path.join(setupDir, `${assetId}.meta.json`),
        JSON.stringify({ id: assetId, storageKey: key, assetType: 'LOGO', status: 'ACTIVE' })
      );
      let brUnlinkTries = 0;
      const brUnlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
        brUnlinkTries += 1;
        if (brUnlinkTries === 1) {
          const err = new Error('EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return realUnlink(target);
      });
      await BrandingAssetService.deleteStagedSetupAsset(assetId);
      expect(brUnlinkTries).toBeGreaterThanOrEqual(2);
      expect(fs.existsSync(path.join(setupDir, `${assetId}.meta.json`))).toBe(false);
      brUnlinkSpy.mockRestore();
    } finally {
      platformSpy.mockRestore();
    }
  });
});
