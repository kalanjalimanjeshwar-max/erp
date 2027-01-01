/**
 * CoreERP Phase 11D — Live PostgreSQL 16 HTTP Backup Download, Upload Restore,
 * Fresh-Install Recovery & Setup-vs-Restore Concurrency Integration Test
 *
 * Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL
 * pointing to isolated localhost:5434/core_erp_integration_test with DATABASE_URL unset.
 * Run via `npm run test:integration` or `npx vitest run --no-file-parallelism ...`
 * because fresh-install recovery asserts an empty database.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { BACKUP_COMPANY_MODELS } from '../../src/server/services/backup-schema-registry.js';
import { BackupUploadStagingService } from '../../src/server/services/backup-upload-staging.service.js';
import { resetBackupRateLimitersForTesting } from '../../src/server/middleware/backup-security.middleware.js';
import { RestoreReconcilerService } from '../../src/server/services/restore-reconciler.service.js';
import { computeFreshInstallBootstrapLockKeys } from '../../src/server/services/setup.service.js';
import {
  INTEGRATION_TEST_DB_NAME,
  validateIntegrationDatabaseTarget,
  wipeCompanyRecordsAtomically,
} from '../helpers/integration-fixture-manager.js';

const FAST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'Phase11D-PG16-Integration-Pass-2026!';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function wipeAllCompanies(db: PrismaClient): Promise<void> {
  const companies = await db.company.findMany({ select: { id: true } });
  for (const c of companies) {
    await wipeCompanyRecordsAtomically(db, c.id, BACKUP_COMPANY_MODELS);
  }
}

describe('Phase 11D — Live PostgreSQL 16 Backup Download, Upload Restore & Fresh Recovery', () => {
  let testPrisma: PrismaClient | null = null;
  let secondPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';
  let isDbConnected = false;
  let blockedReason = '';

  beforeAll(async () => {
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11d-pg-'));
    RestoreReconcilerService.resetStartupStateForTesting();
    resetBackupRateLimitersForTesting();

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 11D HTTP Backup & Restore PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }

    try {
      testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
      secondPrisma = new PrismaClient({ datasources: { db: { url: target.cleanedUrl } } });
      const ver = await testPrisma.$queryRaw<Array<{ ver: string; db: string }>>`
        SELECT version() AS ver, current_database() AS db
      `;
      if (!String(ver[0]?.ver || '').includes('PostgreSQL 16') || ver[0]?.db !== INTEGRATION_TEST_DB_NAME) {
        blockedReason = `Unexpected database target: ${ver[0]?.db} / ${ver[0]?.ver}`;
        return;
      }
      isDbConnected = true;
    } catch (err) {
      blockedReason = `Unable to connect to isolated PG16: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  afterAll(async () => {
    resetBackupRateLimitersForTesting();
    RestoreReconcilerService.resetStartupStateForTesting();
    if (testPrisma && isDbConnected) {
      await wipeAllCompanies(testPrisma).catch(() => undefined);
    }
    if (secondPrisma) {
      await secondPrisma.$disconnect().catch(() => undefined);
    }
    if (testPrisma) {
      await testPrisma.$disconnect().catch(() => undefined);
    }
    await resetPrismaClientForTesting();
    if (tmpStorageRoot) {
      await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true });
    }
  });

  it('completes end-to-end PG16 lifecycle: create -> download -> verify local -> restore existing -> wipe -> fresh-install recovery -> block concurrent bootstrap', async () => {
    if (!isDbConnected || !testPrisma || !secondPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    await wipeAllCompanies(testPrisma);
    const storageConfig = { storageRoot: tmpStorageRoot };

    const company = await testPrisma.company.create({
      data: {
        code: 'P11D',
        name: 'Phase 11D Recovery Corp',
        currency: 'USD',
        timezone: 'UTC',
        isConfigured: true,
      },
    });
    const superAdmin = await testPrisma.user.create({
      data: {
        companyId: company.id,
        email: 'super@p11d.test',
        fullName: 'P11D SuperAdmin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    const token = AuthService.generateSessionToken({
      userId: superAdmin.id,
      companyId: company.id,
      role: 'SUPER_ADMIN',
      email: superAdmin.email,
      tokenVersion: superAdmin.tokenVersion,
    });

    const app = createApp();
    app.locals.prismaClient = testPrisma;
    app.locals.backupStorageConfig = storageConfig;
    app.locals.backupKdfParamsOverride = FAST_KDF;

    // 1. Create encrypted backup via HTTP API
    const createRes = await request(app)
      .post('/api/backups')
      .set('Authorization', `Bearer ${token}`)
      .send({ passphrase: PASSPHRASE, notes: 'PG16 E2E', pinned: true });
    expect(createRes.status).toBe(201);
    const backupId = createRes.body.backup.backupId as string;
    const expectedSha = createRes.body.backup.archiveSha256 as string;

    // 2. Download original encrypted archive via real HTTP streaming server
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let downloadedArchive: Buffer;
    try {
      const dlRes = await fetch(`${baseUrl}/api/backups/${backupId}/download`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get('x-backup-sha256')).toBe(expectedSha);
      expect(dlRes.headers.get('cache-control')).toBe('no-store');
      expect(dlRes.headers.get('x-content-type-options')).toBe('nosniff');
      downloadedArchive = Buffer.from(await dlRes.arrayBuffer());
      expect(sha256Hex(downloadedArchive)).toBe(expectedSha);
      // Regression guard: BACKUP_DOWNLOADED must already be persisted before HTTP download resolves
      const immediateDlAudit = await testPrisma.auditLog.findFirst({
        where: { companyId: company.id, action: 'BACKUP_DOWNLOADED', entityId: backupId },
      });
      expect(immediateDlAudit).not.toBeNull();
      expect(immediateDlAudit?.entity).toBe('CompanyBackup');
      expect(String(immediateDlAudit?.details || '')).toContain(expectedSha);
      expect(String(immediateDlAudit?.details || '')).toContain('"stage":"COMPLETED"');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Confirm server copy is still intact and BACKUP_DOWNLOADED was persisted in PostgreSQL
    const listed = await BackupService.listBackups(company.id, {
      actor: { companyId: company.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      storageConfig,
      prismaClient: testPrisma,
    });
    expect(listed.some((b) => b.backupId === backupId && b.existsOnDisk)).toBe(true);
    const dlAudit = await testPrisma.auditLog.findFirst({
      where: { companyId: company.id, action: 'BACKUP_DOWNLOADED', entityId: backupId },
    });
    expect(dlAudit).not.toBeNull();

    // 3. Upload local archive to verify-upload (read-only)
    const verifyRes = await request(app)
      .post('/api/backups/verify-upload')
      .set('Authorization', `Bearer ${token}`)
      .field('passphrase', PASSPHRASE)
      .attach('backupFile', downloadedArchive, 'offsite.coreerp-backup');
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.valid).toBe(true);
    expect(verifyRes.body.preview.companyCode).toBe('P11D');

    // 4. Restore existing company from uploaded local backup
    await testPrisma.company.update({
      where: { id: company.id },
      data: { name: 'Mutated Before Upload Restore' },
    });
    const restoreExistingRes = await request(app)
      .post('/api/backups/restore-upload')
      .set('Authorization', `Bearer ${token}`)
      .field('passphrase', PASSPHRASE)
      .field('confirmReplaceExisting', 'true')
      .field('confirmCompanyCode', 'P11D')
      .attach('backupFile', downloadedArchive, 'offsite.coreerp-backup');
    expect(restoreExistingRes.status).toBe(200);
    expect(restoreExistingRes.body.mode).toBe('EXISTING_COMPANY');
    expect(restoreExistingRes.body.safetyBackupId).toBeTruthy();
    expect(restoreExistingRes.body.requiresReauthentication).toBe(true);
    expect((restoreExistingRes.body as Record<string, unknown>).safetyBackupArchivePath).toBeUndefined();

    const restoredCompany = await testPrisma.company.findUnique({ where: { id: company.id } });
    expect(restoredCompany?.name).toBe('Phase 11D Recovery Corp');

    // 5. Wipe DB to simulate fresh installation & verify setup-vs-restore advisory lock contention
    await wipeAllCompanies(testPrisma);
    expect(await testPrisma.company.count()).toBe(0);
    expect(await testPrisma.user.count()).toBe(0);

    const [lockK1, lockK2] = computeFreshInstallBootstrapLockKeys();
    let releaseBootLock!: () => void;
    const bootLockHeld = new Promise<void>((r) => {
      releaseBootLock = r;
    });
    let bootLockReady!: () => void;
    const waitBootLockReady = new Promise<void>((r) => {
      bootLockReady = r;
    });
    const heldTx = secondPrisma.$transaction(
      async (tx) => {
        const res = await tx.$queryRaw<Array<{ acquired: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${lockK1}::int, ${lockK2}::int)::boolean AS acquired`
        );
        expect(res[0]?.acquired).toBe(true);
        bootLockReady();
        await bootLockHeld;
      },
      { timeout: 15_000 }
    );
    await waitBootLockReady;
    try {
      const contendedRes = await request(app)
        .post('/api/setup/recovery/restore')
        .field('passphrase', PASSPHRASE)
        .field('confirmFreshInstallRecovery', 'true')
        .attach('backupFile', downloadedArchive, 'offsite.coreerp-backup');
      expect(contendedRes.status).toBe(409);
      expect(contendedRes.body.error.code).toBe('RESTORE_IN_PROGRESS');
    } finally {
      releaseBootLock();
      await heldTx;
    }

    // 6. Complete fresh-install recovery via HTTP API
    const freshRestoreRes = await request(app)
      .post('/api/setup/recovery/restore')
      .field('passphrase', PASSPHRASE)
      .field('confirmFreshInstallRecovery', 'true')
      .attach('backupFile', downloadedArchive, 'offsite.coreerp-backup');
    expect(freshRestoreRes.status).toBe(200);
    expect(freshRestoreRes.body.mode).toBe('FRESH_INSTALL');
    expect(freshRestoreRes.body.companyCode).toBe('P11D');
    expect(await testPrisma.company.count()).toBe(1);
    expect(await testPrisma.user.count({ where: { role: 'SUPER_ADMIN' } })).toBe(1);

    // 7. Second fresh-install attempt is rejected (409 SETUP_ALREADY_INITIALIZED)
    const secondFreshRes = await request(app)
      .post('/api/setup/recovery/restore')
      .field('passphrase', PASSPHRASE)
      .field('confirmFreshInstallRecovery', 'true')
      .attach('backupFile', downloadedArchive, 'offsite.coreerp-backup');
    expect(secondFreshRes.status).toBe(409);
    expect(secondFreshRes.body.error.code).toBe('SETUP_ALREADY_INITIALIZED');

    // Confirm zero leftover temporary upload files in isolated staging dir
    const stagingDir = BackupUploadStagingService.getStagingDir(storageConfig);
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  }, 120_000);
});
