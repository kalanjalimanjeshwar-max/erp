import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import type { Request } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import {
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupStorageService } from '../../src/server/services/backup-storage.service.js';
import {
  BackupUploadStagingService,
  buildContentDispositionAttachment,
  sanitizeDownloadFileName,
  validateSafeUploadFileName,
} from '../../src/server/services/backup-upload-staging.service.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import { resetBackupRateLimitersForTesting } from '../../src/server/middleware/backup-security.middleware.js';
import { RestoreService } from '../../src/server/services/restore.service.js';

const FAST_KDF: BackupScryptParams = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Phase11D-Strong-Passphrase-2026!';
const WRONG_PASSPHRASE = 'Completely-Wrong-Passphrase-999!';
const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';
const SUPER_ADMIN_A_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_A_ID = '44444444-4444-4444-8444-444444444444';
const NOW_ISO = '2026-12-23T02:00:00.000Z';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function createEncryptedArchiveFile(params: {
  outputPath: string;
  companyId?: string;
  companyCode?: string;
  companyName?: string;
  backupId?: string;
  passphrase?: string;
  extraEntries?: Array<{ path: string; content: Buffer; kind?: 'file' | 'database' | 'secrets' }>;
  skipSignatureCheck?: boolean;
}): Promise<{ archivePath: string; sha256: string; sizeBytes: number; backupId: string }> {
  const companyId = params.companyId ?? COMPANY_A_ID;
  const companyCode = params.companyCode ?? 'ACME';
  const companyName = params.companyName ?? 'Acme Corp';
  const backupId = params.backupId ?? crypto.randomUUID();
  const passphrase = params.passphrase ?? PASSPHRASE;

  await BackupCryptoService.writeEncryptedArchive({
    outputPath: params.outputPath,
    passphrase,
    metadata: {
      backupId,
      companyId,
      companyCode,
      companyName,
      createdAt: NOW_ISO,
      schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
      migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
      encryptionMode: 'PASSPHRASE',
      exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
      excludedGlobalModels: ['SystemSetting'],
      bankSecretCount: 0,
      kdfParamsOverride: FAST_KDF,
    },
    writeEntries: async (writer) => {
      for (const desc of BACKUP_COMPANY_MODELS) {
        let rows: Record<string, unknown>[] = [];
        if (desc.modelName === 'Company') {
          rows = [
            {
              id: companyId,
              code: companyCode,
              name: companyName,
              currency: 'USD',
              timezone: 'UTC',
              isConfigured: true,
              country: 'US',
              fiscalYearStartMonth: 1,
              defaultDocumentLanguage: 'EN',
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ];
        } else if (desc.modelName === 'User') {
          rows = [
            {
              id: SUPER_ADMIN_A_ID,
              companyId,
              email: 'super@acme.test',
              fullName: 'Super Admin',
              passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
              role: 'SUPER_ADMIN',
              isActive: true,
              tokenVersion: 1,
              failedLoginAttempts: 0,
              createdAt: NOW_ISO,
              updatedAt: NOW_ISO,
            },
          ];
        }
        await writer.writeBufferEntry({
          path: `db/${desc.modelName}.ndjson`,
          kind: 'database',
          content: Buffer.from(
            rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''),
            'utf8'
          ),
          rowCount: rows.length,
        });
      }

      await writer.writeBufferEntry({
        path: 'secrets/bank-secrets.json',
        kind: 'secrets',
        content: Buffer.from(JSON.stringify({ version: 1, companyId, secrets: {} }), 'utf8'),
      });

      for (const extra of params.extraEntries ?? []) {
        await writer.writeBufferEntry({
          path: extra.path,
          kind: extra.kind ?? 'file',
          content: extra.content,
        });
      }
    },
  });

  const buf = await fs.promises.readFile(params.outputPath);
  return {
    archivePath: params.outputPath,
    sha256: sha256Hex(buf),
    sizeBytes: buf.byteLength,
    backupId,
  };
}

function buildTestHarness(params: {
  storageRoot: string;
  companyCount?: number;
  superAdminCount?: number;
  maxUploadBytes?: number;
  liveUser?: {
    id: string;
    companyId: string;
    role: 'SUPER_ADMIN' | 'ADMIN' | 'EMPLOYEE';
    isActive: boolean;
  } | null;
}) {
  const auditLogs: Array<Record<string, unknown>> = [];
  const fakeDb = {
    company: {
      count: vi.fn().mockResolvedValue(params.companyCount ?? 1),
      findUnique: vi.fn().mockResolvedValue({
        id: COMPANY_A_ID,
        code: 'ACME',
        name: 'Acme Corp',
      }),
    },
    companySetting: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
    },
    user: {
      count: vi.fn().mockResolvedValue(params.superAdminCount ?? 1),
      findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
        if (params.liveUser === null) return null;
        if (params.liveUser) return params.liveUser;
        if (where.id === SUPER_ADMIN_A_ID) {
          return { id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN', isActive: true };
        }
        if (where.id === ADMIN_A_ID) {
          return { id: ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'ADMIN', isActive: true };
        }
        return null;
      }),
    },
    auditLog: {
      create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return { id: crypto.randomUUID(), ...data };
      }),
      findFirst: vi.fn().mockResolvedValue(null),
    },
  } as unknown as PrismaClient;

  const app = createApp();
  app.locals.prismaClient = fakeDb;
  app.locals.backupStorageConfig = { storageRoot: params.storageRoot };
  app.locals.backupKdfParamsOverride = FAST_KDF;
  if (params.maxUploadBytes !== undefined) {
    app.locals.backupMaxUploadBytes = params.maxUploadBytes;
  }

  return { app, fakeDb, auditLogs };
}

function mockAuthenticatedUser(user: {
  id: string;
  companyId: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'EMPLOYEE';
  isPreview?: boolean;
}) {
  vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
    userId: user.id,
    companyId: user.companyId,
    role: user.role,
    email: `${user.role.toLowerCase()}@acme.test`,
    tokenVersion: 1,
    isPreview: user.isPreview,
  } as never);
  vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue({
    id: user.id,
    userId: user.id,
    companyId: user.companyId,
    email: `${user.role.toLowerCase()}@acme.test`,
    fullName: user.role,
    role: user.role,
    isActive: true,
    tokenVersion: 1,
    isPreview: user.isPreview,
  });
}

describe('Phase 11D — Backup Download, Streaming Upload, Verification & Security', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11d-http-'));
    RestoreReconcilerService.resetStartupStateForTesting();
    resetBackupRateLimitersForTesting();
  });

  afterEach(async () => {
    RestoreReconcilerService.resetStartupStateForTesting();
    resetBackupRateLimitersForTesting();
    vi.restoreAllMocks();
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  it('sanitizes download Content-Disposition and upload filenames against traversal and CRLF injection', () => {
    expect(sanitizeDownloadFileName('../../evil\r\nSet-Cookie: a=b.coreerp-backup')).not.toMatch(/[\r\n/\\]/);
    const disp = buildContentDispositionAttachment('company "ACME"\r\nX-Evil: 1.coreerp-backup');
    expect(disp).toMatch(/^attachment; filename="/);
    expect(disp).not.toContain('\r');
    expect(disp).not.toContain('\n');

    expect(() => validateSafeUploadFileName('../secret.coreerp-backup')).not.toThrow(); // basename stripped safely
    expect(validateSafeUploadFileName('dir/nested/acme.coreerp-backup')).toBe('acme.coreerp-backup');
    expect(() => validateSafeUploadFileName('.hidden.coreerp-backup')).toThrow();
    expect(() => validateSafeUploadFileName('evil.zip')).toThrow();
    expect(() => validateSafeUploadFileName('bad\0name.coreerp-backup')).toThrow();
  });

  it('streams encrypted backup downloads with security headers, exact SHA-256, BACKUP_DOWNLOADED audit log, and preserves server copy', async () => {
    const backupId = crypto.randomUUID();
    const companyDir = await BackupStorageService.ensureCompanyBackupDir(COMPANY_A_ID, {
      storageRoot: tempDir,
    });
    const fileName = BackupStorageService.buildArchiveFileName('ACME', backupId, NOW_ISO);
    const archivePath = path.join(companyDir, fileName);

    const created = await createEncryptedArchiveFile({ outputPath: archivePath, backupId });
    await BackupStorageService.writeBackupMetadata(
      {
        version: 1,
        backupId,
        companyId: COMPANY_A_ID,
        companyCode: 'ACME',
        companyName: 'Acme Corp',
        fileName,
        archiveSizeBytes: created.sizeBytes,
        archiveSha256: created.sha256,
        createdAt: NOW_ISO,
        createdByUserId: SUPER_ADMIN_A_ID,
        triggerType: 'MANUAL',
        status: 'COMPLETED',
        encryptionMode: 'PASSPHRASE',
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        totalRows: 2,
        tableCounts: { Company: 1, User: 1 },
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: false,
      },
      { config: { storageRoot: tempDir } }
    );

    mockAuthenticatedUser({ id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' });
    const { app, auditLogs } = buildTestHarness({ storageRoot: tempDir });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const resp = await fetch(`${baseUrl}/api/backups/${backupId}/download`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(resp.status).toBe(200);
      expect(resp.headers.get('cache-control')).toBe('no-store');
      expect(resp.headers.get('x-content-type-options')).toBe('nosniff');
      expect(resp.headers.get('x-backup-sha256')).toBe(created.sha256);
      expect(resp.headers.get('content-disposition')).toContain(`attachment; filename="${fileName}"`);

      const downloadedBytes = Buffer.from(await resp.arrayBuffer());
      expect(downloadedBytes.byteLength).toBe(created.sizeBytes);
      expect(sha256Hex(downloadedBytes)).toBe(created.sha256);

      // Server copy MUST remain intact after download
      expect(fs.existsSync(archivePath)).toBe(true);

      // Single BACKUP_DOWNLOADED audit entry logged without passphrase/secrets
      const dlLogs = auditLogs.filter((l) => l.action === 'BACKUP_DOWNLOADED');
      expect(dlLogs).toHaveLength(1);
      expect(String(dlLogs[0].details || '')).toContain(created.sha256);
      expect(String(dlLogs[0].details || '')).not.toContain(PASSPHRASE);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects non-SuperAdmin, preview users, and cross-company backup download attempts', async () => {
    const backupId = crypto.randomUUID();
    const companyBDir = await BackupStorageService.ensureCompanyBackupDir(COMPANY_B_ID, {
      storageRoot: tempDir,
    });
    const fileNameB = BackupStorageService.buildArchiveFileName('BETA', backupId, NOW_ISO);
    const createdB = await createEncryptedArchiveFile({
      outputPath: path.join(companyBDir, fileNameB),
      companyId: COMPANY_B_ID,
      companyCode: 'BETA',
      backupId,
    });
    await BackupStorageService.writeBackupMetadata(
      {
        version: 1,
        backupId,
        companyId: COMPANY_B_ID,
        companyCode: 'BETA',
        companyName: 'Beta Ltd',
        fileName: fileNameB,
        archiveSizeBytes: createdB.sizeBytes,
        archiveSha256: createdB.sha256,
        createdAt: NOW_ISO,
        createdByUserId: null,
        triggerType: 'MANUAL',
        status: 'COMPLETED',
        encryptionMode: 'PASSPHRASE',
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        totalRows: 2,
        tableCounts: { Company: 1, User: 1 },
        fileCount: 0,
        totalFileBytes: 0,
        bankSecretCount: 0,
        pinned: false,
      },
      { config: { storageRoot: tempDir } }
    );

    const { app } = buildTestHarness({ storageRoot: tempDir });

    // 1. ADMIN rejected (403 SUPER_ADMIN_REQUIRED)
    mockAuthenticatedUser({ id: ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'ADMIN' });
    const adminRes = await request(app)
      .get('/api/backups')
      .set('Authorization', 'Bearer test-token');
    expect(adminRes.status).toBe(403);
    expect(adminRes.body.error.code).toBe('SUPER_ADMIN_REQUIRED');

    // 2. Preview SUPER_ADMIN rejected
    mockAuthenticatedUser({
      id: SUPER_ADMIN_A_ID,
      companyId: COMPANY_A_ID,
      role: 'SUPER_ADMIN',
      isPreview: true,
    });
    const previewRes = await request(app)
      .get('/api/backups')
      .set('Authorization', 'Bearer test-token');
    expect(previewRes.status).toBe(403);

    // 3. Company A SUPER_ADMIN cannot download Company B's backup
    mockAuthenticatedUser({ id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' });
    const crossCoRes = await request(app)
      .get(`/api/backups/${backupId}/download`)
      .set('Authorization', 'Bearer test-token');
    expect(crossCoRes.status).toBe(404);
  });

  it('streams uploaded backup for verification, enforces size limits, rejects invalid signatures/wrong passphrase/cross-company/path traversal, and cleans up temp staging', async () => {
    const validPath = path.join(tempDir, 'valid-upload.coreerp-backup');
    const created = await createEncryptedArchiveFile({ outputPath: validPath });
    const validBuf = await fs.promises.readFile(validPath);

    const wrongCoPath = path.join(tempDir, 'other-co.coreerp-backup');
    await createEncryptedArchiveFile({
      outputPath: wrongCoPath,
      companyId: COMPANY_B_ID,
      companyCode: 'BETA',
      companyName: 'Beta Ltd',
    });
    const wrongCoBuf = await fs.promises.readFile(wrongCoPath);

    mockAuthenticatedUser({ id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' });
    const { app, auditLogs } = buildTestHarness({ storageRoot: tempDir });
    const stagingDir = BackupUploadStagingService.getStagingDir({ storageRoot: tempDir });

    // 1. Valid upload verification succeeds & returns preview without leaving temp file
    const okRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'acme-offsite.coreerp-backup');
    expect(okRes.status).toBe(200);
    expect(okRes.body.valid).toBe(true);
    expect(okRes.body.archiveSha256).toBe(created.sha256);
    expect(okRes.body.preview.companyCode).toBe('ACME');
    expect(okRes.body.preview.totalRows).toBe(2);
    expect(fs.readdirSync(stagingDir)).toEqual([]);
    expect(auditLogs.some((l) => l.action === 'BACKUP_UPLOAD_VERIFIED')).toBe(true);

    // 2. Wrong passphrase fails cleanly & cleans temp upload
    const wrongPassRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', WRONG_PASSPHRASE)
      .attach('backupFile', validBuf, 'acme-offsite.coreerp-backup');
    expect(wrongPassRes.status).toBeGreaterThanOrEqual(400);
    expect(wrongPassRes.status).toBeLessThan(500);
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 3. Wrong company archive rejected (cross-company isolation) & cleans temp upload
    const wrongCoRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', wrongCoBuf, 'beta.coreerp-backup');
    expect(wrongCoRes.status).toBe(403);
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 4. Invalid file signature rejected immediately
    const badMagicRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', Buffer.from('NOT-A-BACKUP-ZIP-BOMB'), 'fake.coreerp-backup');
    expect(badMagicRes.status).toBe(400);
    expect(badMagicRes.body.error.code).toBe('INVALID_BACKUP_SIGNATURE');
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 5. Unsupported extension rejected
    const badExtRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'archive.zip');
    expect(badExtRes.status).toBe(400);
    expect(badExtRes.body.error.code).toBe('INVALID_FILE_TYPE');

    // 6. Configurable maximum upload size enforced (413)
    const { app: smallCapApp } = buildTestHarness({
      storageRoot: tempDir,
      maxUploadBytes: 128,
    });
    const tooLargeRes = await request(smallCapApp)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'too-big.coreerp-backup');
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.body.error.code).toBe('UPLOAD_TOO_LARGE');
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });

  it('rejects zip-bomb / decompression limit overrun and path-traversal entries during upload verification', async () => {
    const bombPath = path.join(tempDir, 'bomb.coreerp-backup');
    // Create a legitimately encrypted archive whose uncompressed entry exceeds a tight test limit
    const bigZeroPayload = Buffer.alloc(1024 * 1024, 0x41);
    await createEncryptedArchiveFile({
      outputPath: bombPath,
      extraEntries: [
        {
          path: `files/receipts/${COMPANY_A_ID}/big.bin`,
          content: bigZeroPayload,
          kind: 'file',
        },
      ],
    });
    const bombBuf = await fs.promises.readFile(bombPath);

    // Direct validator decompression limit rejects zip bomb
    await expect(
      RestoreService.validateBackupForRestore({
        archivePath: bombPath,
        passphrase: PASSPHRASE,
        expectedCompanyId: COMPANY_A_ID,
        limits: { maxUncompressedBytes: 64 * 1024 },
      })
    ).rejects.toThrow();

    // Archive writer itself blocks zip-slip path traversal entries
    const travPath = path.join(tempDir, 'traversal.coreerp-backup');
    await expect(
      BackupCryptoService.writeEncryptedArchive({
        outputPath: travPath,
        passphrase: PASSPHRASE,
        metadata: {
          backupId: crypto.randomUUID(),
          companyId: COMPANY_A_ID,
          companyCode: 'ACME',
          companyName: 'Acme Corp',
          createdAt: NOW_ISO,
          schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
          migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
          encryptionMode: 'PASSPHRASE',
          exportedModels: [],
          excludedGlobalModels: [],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_KDF,
        },
        writeEntries: async (writer) => {
          await writer.writeBufferEntry({
            path: 'files/receipts/../../etc/passwd',
            kind: 'file',
            content: Buffer.from('root:x:0:0:'),
          });
        },
      })
    ).rejects.toThrow();

    // Also verify HTTP endpoint rejects bombBuf when referencing unreferenced file & cleans staging
    mockAuthenticatedUser({ id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' });
    const { app } = buildTestHarness({ storageRoot: tempDir });
    const res = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', bombBuf, 'unreferenced.coreerp-backup');
    expect(res.status).toBe(422);
    const stagingDir = BackupUploadStagingService.getStagingDir({ storageRoot: tempDir });
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });

  it('blocks fresh-installation recovery once a company or SuperAdmin exists and allows verify-upload on a truly fresh installation', async () => {
    const validPath = path.join(tempDir, 'fresh.coreerp-backup');
    await createEncryptedArchiveFile({ outputPath: validPath });
    const validBuf = await fs.promises.readFile(validPath);

    // Initialized installation -> 409 SETUP_ALREADY_INITIALIZED
    const { app: initApp } = buildTestHarness({
      storageRoot: tempDir,
      companyCount: 1,
      superAdminCount: 1,
    });
    const blockedRes = await request(initApp)
      .post('/api/setup/recovery/verify-upload')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(blockedRes.status).toBe(409);
    expect(blockedRes.body.error.code).toBe('SETUP_ALREADY_INITIALIZED');

    // Fresh installation (0 companies, 0 SuperAdmins) -> 200 valid preview
    const { app: freshApp } = buildTestHarness({
      storageRoot: tempDir,
      companyCount: 0,
      superAdminCount: 0,
    });
    const okRes = await request(freshApp)
      .post('/api/setup/recovery/verify-upload')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(okRes.status).toBe(200);
    expect(okRes.body.valid).toBe(true);
    expect(okRes.body.preview.companyName).toBe('Acme Corp');

    // Fresh restore without explicit confirmation -> 400 CONFIRMATION_REQUIRED
    const noConfirmRes = await request(freshApp)
      .post('/api/setup/recovery/restore')
      .field('passphrase', PASSPHRASE)
      .field('confirmFreshInstallRecovery', 'false')
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(noConfirmRes.status).toBe(400);
    expect(noConfirmRes.body.error.code).toBe('CONFIRMATION_REQUIRED');
  });

  it('rate limits repeated setup recovery verification attempts with 429 and Retry-After', async () => {
    const { app } = buildTestHarness({
      storageRoot: tempDir,
      companyCount: 0,
      superAdminCount: 0,
    });
    let saw429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await request(app)
        .post('/api/setup/recovery/verify-upload')
        .field('passphrase', 'short')
        .attach('backupFile', Buffer.from('BADMAGIC0000'), 'bad.coreerp-backup');
      if (r.status === 429) {
        saw429 = true;
        expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        break;
      }
    }
    expect(saw429).toBe(true);
  });

  it('cleans up temp staging immediately after fresh-install recovery verify-upload and restore failures', async () => {
    const validPath = path.join(tempDir, 'fresh-cleanup.coreerp-backup');
    await createEncryptedArchiveFile({ outputPath: validPath });
    const validBuf = await fs.promises.readFile(validPath);

    const { app: freshApp } = buildTestHarness({
      storageRoot: tempDir,
      companyCount: 0,
      superAdminCount: 0,
    });
    const stagingDir = BackupUploadStagingService.getStagingDir({ storageRoot: tempDir });

    const okRes = await request(freshApp)
      .post('/api/setup/recovery/verify-upload')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(okRes.status).toBe(200);
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    const wrongPassRes = await request(freshApp)
      .post('/api/setup/recovery/verify-upload')
      .field('passphrase', WRONG_PASSPHRASE)
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(wrongPassRes.status).toBeGreaterThanOrEqual(400);
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    const badMagicRes = await request(freshApp)
      .post('/api/setup/recovery/verify-upload')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', Buffer.from('NOT-A-VALID-ARCHIVE'), 'bad.coreerp-backup');
    expect(badMagicRes.status).toBe(400);
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    const noConfirmRes = await request(freshApp)
      .post('/api/setup/recovery/restore')
      .field('passphrase', PASSPHRASE)
      .field('confirmFreshInstallRecovery', 'false')
      .attach('backupFile', validBuf, 'fresh.coreerp-backup');
    expect(noConfirmRes.status).toBe(400);
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });

  it('cleans up temp staging on stream errors, client aborts, chunked size-limit overrun, and concurrent idempotent cleanup calls', async () => {
    const boundary = '----CoreERPCleanupTestBoundary';
    const contentType = `multipart/form-data; boundary=${boundary}`;
    const partHeader = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="backupFile"; filename="stream.coreerp-backup"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    );
    const validMagicPrefix = Buffer.concat([
      Buffer.from('CERPBAK\0', 'ascii'),
      Buffer.alloc(256, 0x42),
    ]);
    const closingBoundary = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const stagingDir = BackupUploadStagingService.getStagingDir({ storageRoot: tempDir });

    // 1. Mid-upload stream error
    const errStream = new PassThrough();
    Object.assign(errStream, { headers: { 'content-type': contentType } });
    const errPromise = BackupUploadStagingService.streamMultipartBackupUpload(
      errStream as unknown as Request,
      { storageConfig: { storageRoot: tempDir }, maxFileBytes: 1024 * 1024 }
    );
    errStream.write(partHeader);
    errStream.write(validMagicPrefix);
    await new Promise((r) => setTimeout(r, 20));
    errStream.destroy(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await expect(errPromise).rejects.toMatchObject({ code: 'UPLOAD_ABORTED' });
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 2. Client abort event mid-upload
    const abortStream = new PassThrough();
    Object.assign(abortStream, { headers: { 'content-type': contentType } });
    const abortPromise = BackupUploadStagingService.streamMultipartBackupUpload(
      abortStream as unknown as Request,
      { storageConfig: { storageRoot: tempDir }, maxFileBytes: 1024 * 1024 }
    );
    abortStream.write(partHeader);
    abortStream.write(validMagicPrefix);
    await new Promise((r) => setTimeout(r, 20));
    abortStream.emit('aborted');
    abortStream.end();
    await expect(abortPromise).rejects.toMatchObject({ code: 'UPLOAD_ABORTED' });
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 3. Streaming size-limit overrun without Content-Length header
    const bigStream = new PassThrough();
    Object.assign(bigStream, { headers: { 'content-type': contentType } });
    const bigPromise = BackupUploadStagingService.streamMultipartBackupUpload(
      bigStream as unknown as Request,
      { storageConfig: { storageRoot: tempDir }, maxFileBytes: 128 }
    );
    bigStream.write(partHeader);
    bigStream.write(validMagicPrefix);
    bigStream.end(closingBoundary);
    await expect(bigPromise).rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE', statusCode: 413 });
    expect(fs.readdirSync(stagingDir)).toEqual([]);

    // 4. Concurrent idempotent cleanup() waits until unlink finishes
    const okStream = new PassThrough();
    Object.assign(okStream, { headers: { 'content-type': contentType } });
    const okPromise = BackupUploadStagingService.streamMultipartBackupUpload(
      okStream as unknown as Request,
      { storageConfig: { storageRoot: tempDir }, maxFileBytes: 1024 * 1024 }
    );
    okStream.write(partHeader);
    okStream.write(validMagicPrefix);
    okStream.end(closingBoundary);
    const staged = await okPromise;
    expect(fs.existsSync(staged.tempFilePath)).toBe(true);

    const unlinkCompletionOrder: string[] = [];
    await Promise.all([
      staged.cleanup().then(() => {
        expect(fs.existsSync(staged.tempFilePath)).toBe(false);
        unlinkCompletionOrder.push('c1');
      }),
      staged.cleanup().then(() => {
        expect(fs.existsSync(staged.tempFilePath)).toBe(false);
        unlinkCompletionOrder.push('c2');
      }),
      staged.cleanup().then(() => {
        expect(fs.existsSync(staged.tempFilePath)).toBe(false);
        unlinkCompletionOrder.push('c3');
      }),
    ]);
    expect(unlinkCompletionOrder).toHaveLength(3);
    await expect(staged.cleanup()).resolves.toBeUndefined();
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });

  it('never deletes another active concurrent upload staging file when a sibling upload succeeds or fails', async () => {
    const validPath = path.join(tempDir, 'concurrent-valid.coreerp-backup');
    await createEncryptedArchiveFile({ outputPath: validPath });
    const validBuf = await fs.promises.readFile(validPath);

    mockAuthenticatedUser({ id: SUPER_ADMIN_A_ID, companyId: COMPANY_A_ID, role: 'SUPER_ADMIN' });
    const { app } = buildTestHarness({ storageRoot: tempDir });
    const stagingDir = BackupUploadStagingService.getStagingDir({ storageRoot: tempDir });

    const boundary = '----CoreERPConcurrentBoundary';
    const partHeader = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="backupFile"; filename="active-a.coreerp-backup"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    );
    const partialPayload = Buffer.concat([
      Buffer.from('CERPBAK\0', 'ascii'),
      Buffer.alloc(512, 0x33),
    ]);

    // Start upload A and hold it open while its temp file sits on disk
    const streamA = new PassThrough();
    Object.assign(streamA, {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
    const promiseA = BackupUploadStagingService.streamMultipartBackupUpload(
      streamA as unknown as Request,
      { storageConfig: { storageRoot: tempDir }, maxFileBytes: 1024 * 1024 }
    );
    streamA.write(partHeader);
    streamA.write(partialPayload);

    // Wait until upload A's staging file is physically created on disk
    let fileAName = '';
    for (let i = 0; i < 40; i++) {
      const entries = fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : [];
      if (entries.length === 1) {
        fileAName = entries[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fileAName).toMatch(/^upload-.*\.coreerp-backup$/);

    // While upload A is active, run upload B (failure: wrong passphrase)
    const badResB = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', WRONG_PASSPHRASE)
      .attach('backupFile', validBuf, 'sibling-bad.coreerp-backup');
    expect(badResB.status).toBeGreaterThanOrEqual(400);
    expect(fs.readdirSync(stagingDir)).toEqual([fileAName]);

    // While upload A is active, run upload C (success)
    const okResC = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', 'Bearer test-token')
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', validBuf, 'sibling-ok.coreerp-backup');
    expect(okResC.status).toBe(200);
    expect(fs.readdirSync(stagingDir)).toEqual([fileAName]);

    // Now abort upload A and confirm staging directory is completely clean
    streamA.emit('aborted');
    streamA.end();
    await expect(promiseA).rejects.toMatchObject({ code: 'UPLOAD_ABORTED' });
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });
});
