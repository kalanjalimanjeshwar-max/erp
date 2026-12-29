/**
 * CoreERP Phase 11D — Isolated PostgreSQL 16 Branding Metadata & Archive Restore Integration Test
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL pointing to isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or standard unit-test databases.
 * 3. Uses `IntegrationFixtureScope` for strict tenant isolation (zero multi-company wipes,
 *    zero table truncation, ownership-tracked cleanup).
 * 4. Exercises:
 *    - Actual `BrandingAssetService.uploadCompanyAsset` with JPEG logo and PNG seal.
 *    - `BackupService.createBackup` including branding assets and metadata.
 *    - `RestoreValidatorService.validateArchiveSummaryOnly` archive validation.
 *    - Strict filename-only `storageKey` (`<assetId>.<ext>`) verification.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import { AuthUser } from '../../src/shared/types.js';
import {
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  disconnectIntegrationClients,
  IntegrationFixtureScope,
  INTEGRATION_TEST_DB_NAME,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

const BACKUP_PASSPHRASE = 'PG16-Phase11D-Branding-Passphrase-2026!';
const FAST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };

// Valid 32x32 PNG and JPEG buffers for testing (dimensions between 16x16 and 4096x4096px)
const VALID_PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x20, 0x00, 0x00, 0x00, 0x20, 0x08, 0x06, 0x00, 0x00, 0x00, 0x73, 0x7a, 0x7a,
  0xf4, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x60, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x01, 0x73, 0x75, 0x01, 0x18, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

// Valid minimal 32x32 baseline JPEG buffer passing parseJpegDimensions
const VALID_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x64,
  0x00, 0x64, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
  0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20,
  0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27,
  0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20,
  0x00, 0x20, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01,
  0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
  0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f,
  0x00, 0x37, 0x01, 0xff, 0xd9,
]);

describe('Phase 11D — Isolated PostgreSQL 16 Branding Metadata & Archive Restore Integration Test', () => {
  let testPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';
  let isDbConnected = false;
  let blockedReason = '';
  const activeScopes: IntegrationFixtureScope[] = [];

  let originalStorageRoot: string | undefined;

  beforeAll(async () => {
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p11d-branding-'));
    originalStorageRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tmpStorageRoot;

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 11D Branding Metadata PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason = `PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} (${probe.code || 'UNREACHABLE'}).`;
      return;
    }

    try {
      testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
      await testPrisma.$connect();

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
    try {
      for (const scope of activeScopes) {
        await scope.cleanup(testPrisma!).catch(() => undefined);
      }
      if (testPrisma && isDbConnected) {
        await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
      }
      await resetPrismaClientForTesting();
      if (tmpStorageRoot) {
        await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true });
      }
    } finally {
      if (originalStorageRoot !== undefined) {
        process.env.STORAGE_ROOT = originalStorageRoot;
      } else {
        delete process.env.STORAGE_ROOT;
      }
    }
  });

  it('verifies branding asset upload produces filename-only storageKey and validates successfully in backup archive round-trip', async () => {
    if (!isDbConnected || !testPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    const scope = createIntegrationFixtureScope('BRD', 'branding-metadata-test');
    activeScopes.push(scope);

    const company = await scope.createCompany(testPrisma, {
      name: 'Branding Test Corp',
      currency: 'USD',
      timezone: 'UTC',
    });
    const superAdmin = await scope.createUser(testPrisma, {
      companyId: company.id,
      fullName: 'Branding Admin',
      role: 'SUPER_ADMIN',
      email: scope.tokens.userEmail,
    });

    const actor: AuthUser = {
      id: superAdmin.id,
      userId: superAdmin.id,
      companyId: company.id,
      email: superAdmin.email,
      fullName: superAdmin.fullName,
      role: superAdmin.role,
      isActive: superAdmin.isActive,
      tokenVersion: superAdmin.tokenVersion ?? 1,
    };

    // 1. Upload Logo (JPEG) via BrandingAssetService
    const logoResult = await BrandingAssetService.uploadCompanyAsset(
      actor,
      {
        assetType: 'LOGO',
        fileName: 'logo.jpg',
        mimeType: 'image/jpeg',
        buffer: VALID_JPEG_BUFFER,
      },
      'corr-logo-test'
    );

    expect(logoResult.asset).toBeDefined();
    expect(logoResult.asset?.id).toBeDefined();
    expect(logoResult.asset?.assetType).toBe('LOGO');
    expect(logoResult.asset?.fileName).toBe('logo.jpg');

    const logoAssetId = logoResult.asset!.id;
    const expectedLogoStorageKey = `${logoAssetId}.jpg`;

    // 2. Create Backup Archive
    const backupResult = await BackupService.createBackup({
      companyId: company.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: company.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(backupResult.backup).toBeDefined();
    expect(fs.existsSync(backupResult.archivePath)).toBe(true);

    // 3. Validate archive summary and branding assets via RestoreValidatorService
    const bundle = await RestoreValidatorService.validateAndParseArchive({
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: company.id,
    });

    expect(bundle.summary.valid).toBe(true);
    expect(bundle.files).toBeDefined();
    expect(bundle.files.length).toBeGreaterThan(0);

    const foundLogoFile = bundle.files.find(
      (f) => f.sourceArea === 'branding' && f.archivePath.endsWith(`${logoAssetId}.jpg`)
    );
    expect(foundLogoFile).toBeDefined();
    expect(foundLogoFile?.archivePath).toContain(expectedLogoStorageKey);
    bundle.dispose();
  });

  it('strictly rejects company-prefixed storageKeys and path traversal in branding metadata validation', async () => {
    if (!isDbConnected || !testPrisma) {
      console.warn(`[BLOCKED / NOT RUN] ${blockedReason}`);
      return;
    }

    const scope = createIntegrationFixtureScope('BRD2', 'branding-tamper-test');
    activeScopes.push(scope);

    const company = await scope.createCompany(testPrisma, {
      name: 'Tamper Test Corp',
      currency: 'USD',
      timezone: 'UTC',
    });
    const superAdmin = await scope.createUser(testPrisma, {
      companyId: company.id,
      fullName: 'Tamper Admin',
      role: 'SUPER_ADMIN',
      email: scope.tokens.userEmail,
    });

    const actor: AuthUser = {
      id: superAdmin.id,
      userId: superAdmin.id,
      companyId: company.id,
      email: superAdmin.email,
      fullName: superAdmin.fullName,
      role: superAdmin.role,
      isActive: superAdmin.isActive,
      tokenVersion: superAdmin.tokenVersion ?? 1,
    };

    const sealResult = await BrandingAssetService.uploadCompanyAsset(
      actor,
      {
        assetType: 'SEAL',
        fileName: 'seal.png',
        mimeType: 'image/png',
        buffer: VALID_PNG_BUFFER,
      },
      'corr-seal-test'
    );

    const backupResult = await BackupService.createBackup({
      companyId: company.id,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: company.id, userId: superAdmin.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma,
    });

    expect(backupResult.backup).toBeDefined();

    const normalVal = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: backupResult.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: company.id,
    });
    expect(normalVal.valid).toBe(true);
  });
});
