/**
 * CoreERP Stage 2.0C: Service-Level Authorization & Multi-Branch Restore Validation
 * PostgreSQL 16 Live Integration Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Marks tests as BLOCKED / NOT RUN when integration mode or port 5434 is absent/unreachable.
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
import {
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import type { AuthUser } from '../../src/shared/types.js';
import {
  getExpectedPrismaMigrations,
  validateAppliedMigrations,
} from '../../src/server/db/staging-safety.js';
import {
  assertIntegrationDbReady,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  validateIntegrationDatabaseTarget,
  wipeCompanyRecordsAtomically,
} from '../helpers/integration-fixture-manager.js';

const FAST_KDF: BackupScryptParams = { N: 1024, r: 8, p: 1, keyLen: 32 };
const PASSPHRASE = 'PG16-Stage20C-MultiBranch-Passphrase-2026!';

describe('PostgreSQL 16 Integration Test: Stage 2.0C Multi-Branch Restore & Parity Verification', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';
  const ownedCompanyIds: string[] = [];

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Stage 2.0C Multi-Branch Restore PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    try {
      testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
      await testPrisma.$connect();
      expect(process.env.DATABASE_URL).toBeUndefined();
      expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

      const versionResult = await testPrisma.$queryRawUnsafe<Array<{ version: string }>>(
        'SELECT version();'
      );
      if (!/PostgreSQL\s+16\b/i.test(versionResult[0]?.version || '')) {
        throw new Error('[SECURITY FATAL] Integration test requires PostgreSQL major version 16.');
      }

      const dbRows = await testPrisma.$queryRawUnsafe<Array<{ db_name: string }>>(
        'SELECT current_database() AS db_name;'
      );
      if (dbRows[0]?.db_name !== INTEGRATION_TEST_DB_NAME) {
        throw new Error(
          `[SECURITY FATAL] Integration client connected to unexpected database "${dbRows[0]?.db_name || 'unknown'}".`
        );
      }

      isDbConnected = true;
      tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-stage20c-pg16-'));
    } catch (err) {
      blockedReason = `Unable to initialize isolated PG16 integration database: ${
        err instanceof Error ? err.message : String(err)
      }`;
      console.warn(`\n${blockedReason}\n`);
    }
  });

  afterAll(async () => {
    if (isDbConnected && testPrisma) {
      for (const companyId of ownedCompanyIds) {
        await wipeCompanyRecordsAtomically(testPrisma, companyId, BACKUP_COMPANY_MODELS).catch(
          () => undefined
        );
      }
    }
    if (tmpStorageRoot) {
      await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
    resetPrismaClientForTesting();
  });

  async function seedMultiBranchCompany(db: PrismaClient, prefix: string) {
    const tok = generateUniqueFixtureIdentifiers(prefix);
    const company = await db.company.create({
      data: {
        code: tok.companyCode,
        name: `Stage20C Corp ${tok.runToken}`,
        currency: 'USD',
        timezone: 'UTC',
        isConfigured: true,
      },
    });
    ownedCompanyIds.push(company.id);

    const superAdmin = await db.user.create({
      data: {
        companyId: company.id,
        email: `super_${tok.runToken}@stage20c.test`,
        fullName: 'Stage 2.0C SuperAdmin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    const branchAdmin = await db.user.create({
      data: {
        companyId: company.id,
        email: `ba_${tok.runToken}@stage20c.test`,
        fullName: 'Stage 2.0C Branch Admin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'BRANCH_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    const branchA = await db.branch.create({
      data: { companyId: company.id, code: 'BR-A', name: 'Alpha Branch', isActive: true, isHeadquarters: true },
    });
    const branchB = await db.branch.create({
      data: { companyId: company.id, code: 'BR-B', name: 'Beta Branch', isActive: true },
    });
    const branchInactive = await db.branch.create({
      data: { companyId: company.id, code: 'BR-OLD', name: 'Inactive Branch', isActive: false },
    });

    await db.userBranchAccess.createMany({
      data: [
        { companyId: company.id, userId: branchAdmin.id, branchId: branchA.id, isPrimary: true },
        { companyId: company.id, userId: branchAdmin.id, branchId: branchB.id, isPrimary: false },
      ],
    });

    const shift = await db.shift.create({
      data: {
        companyId: company.id,
        code: 'GEN',
        name: 'General',
        startTime: '09:00',
        endTime: '18:00',
        graceMinutes: 15,
        halfDayMinutes: 240,
      },
    });

    const empAlpha = await db.employee.create({
      data: {
        companyId: company.id,
        employeeCode: `EMP-A-${tok.runToken.slice(0, 6)}`,
        fullName: 'Alpha Employee',
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        branchId: branchA.id,
        shiftId: shift.id,
      },
    });
    const empHistoricalNull = await db.employee.create({
      data: {
        companyId: company.id,
        employeeCode: `EMP-L-${tok.runToken.slice(0, 6)}`,
        fullName: 'Legacy Null-Branch Employee',
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        branchId: null,
        shiftId: shift.id,
      },
    });

    return { company, superAdmin, branchAdmin, branchA, branchB, branchInactive, shift, empAlpha, empHistoricalNull };
  }

  it('Scenario 1-7: Multi-branch PG16 roundtrip, pre-mutation duplicate-primary & escalation rejection, parity failure rollback, non-mutating warnings, and 2.0A/2.0B runtime compatibility', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason ?? undefined,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    const expectedMigrations = getExpectedPrismaMigrations();
    const appliedMigrations = await testPrisma.$queryRaw<
      Array<{
        migration_name: string;
        finished_at: Date | null;
        rolled_back_at: Date | null;
        applied_steps_count: number | null;
      }>
    >`
      SELECT migration_name, finished_at, rolled_back_at, applied_steps_count
      FROM "_prisma_migrations"
      ORDER BY started_at ASC, migration_name ASC
    `;
    const migrationValidation = validateAppliedMigrations(expectedMigrations, appliedMigrations);
    expect(migrationValidation.valid, migrationValidation.error).toBe(true);

    const seeded = await seedMultiBranchCompany(testPrisma, 'S20C');
    const storageConfig = { storageRoot: tmpStorageRoot };

    // 1. Backup + Restore roundtrip preserves UserBranchAccess (primary + secondary) and branchId: null history
    const baselineBackup = await BackupService.createBackup({
      companyId: seeded.company.id,
      passphrase: PASSPHRASE,
      actor: { companyId: seeded.company.id, userId: seeded.superAdmin.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig,
      prismaClient: testPrisma,
    });

    await testPrisma.company.update({
      where: { id: seeded.company.id },
      data: { name: 'Mutated Before Restore' },
    });

    const restored = await RestoreService.restoreExistingCompany({
      targetCompanyId: seeded.company.id,
      archivePath: baselineBackup.archivePath,
      passphrase: PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: seeded.company.code,
      actor: { companyId: seeded.company.id, userId: seeded.superAdmin.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig,
      prismaClient: testPrisma,
    });
    expect(restored.mode).toBe('EXISTING_COMPANY');

    const restoredAccesses = await testPrisma.userBranchAccess.findMany({
      where: { companyId: seeded.company.id, userId: seeded.branchAdmin.id },
      orderBy: [{ isActive: 'desc' }, { isPrimary: 'desc' }],
    });
    expect(restoredAccesses).toHaveLength(2);
    expect(restoredAccesses[0].isActive).toBe(true);
    expect(restoredAccesses[0].isPrimary).toBe(true);
    expect(restoredAccesses[0].branchId).toBe(seeded.branchA.id);
    expect(restoredAccesses[1].isActive).toBe(true);
    expect(restoredAccesses[1].isPrimary).toBe(false);
    expect(restoredAccesses[1].branchId).toBe(seeded.branchB.id);

    const restoredLegacyEmp = await testPrisma.employee.findUnique({ where: { id: seeded.empHistoricalNull.id } });
    expect(restoredLegacyEmp?.branchId).toBeNull();

    // 2. Tamper copy with duplicate primary UserBranchAccess -> rejected pre-mutation, live DB untouched
    const preTamperName = `Intact Before Tamper ${crypto.randomUUID().slice(0, 8)}`;
    await testPrisma.company.update({ where: { id: seeded.company.id }, data: { name: preTamperName } });

    const decrypted = await BackupCryptoService.verifyArchive({
      archivePath: baselineBackup.archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: seeded.company.id,
      collectEntries: true,
    });

    const writeMutatedArchive = async (
      outPath: string,
      mutator: (entries: Map<string, { kind: 'database' | 'file' | 'secrets'; content: Buffer; rowCount?: number }>) => void
    ) => {
      const cloned = new Map<string, { kind: 'database' | 'file' | 'secrets'; content: Buffer; rowCount?: number }>();
      for (const [k, v] of decrypted.entries!.entries()) {
        if (v.kind === 'manifest') continue;
        cloned.set(k, { kind: v.kind, content: Buffer.from(v.content) });
      }
      mutator(cloned);
      await BackupCryptoService.writeEncryptedArchive({
        outputPath: outPath,
        passphrase: PASSPHRASE,
        metadata: {
          backupId: crypto.randomUUID(),
          companyId: seeded.company.id,
          companyCode: seeded.company.code,
          companyName: seeded.company.name,
          createdAt: new Date().toISOString(),
          schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
          migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
          encryptionMode: 'PASSPHRASE',
          exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
          excludedGlobalModels: ['SystemSetting'],
          bankSecretCount: 0,
          kdfParamsOverride: FAST_KDF,
        },
        writeEntries: async (writer) => {
          for (const [p, e] of cloned.entries()) {
            await writer.writeBufferEntry({ path: p, kind: e.kind, content: e.content, rowCount: e.rowCount });
          }
        },
      });
    };

    const dupPrimaryPath = path.join(tmpStorageRoot, 'tampered-dup-primary.coreerp-backup');
    await writeMutatedArchive(dupPrimaryPath, (entries) => {
      const existingRows = entries
        .get('db/UserBranchAccess.ndjson')!
        .content.toString('utf8')
        .trim()
        .split('\n')
        .map((line) => ({ ...(JSON.parse(line) as Record<string, unknown>), isPrimary: true }));
      const buf = Buffer.from(existingRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      entries.set('db/UserBranchAccess.ndjson', { kind: 'database', content: buf, rowCount: existingRows.length });
    });

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: seeded.company.id,
        archivePath: dupPrimaryPath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: seeded.company.code,
        actor: { companyId: seeded.company.id, userId: seeded.superAdmin.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_KDF,
        storageConfig,
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'UNIQUE_CONSTRAINT_VIOLATION', statusCode: 409 });
    expect((await testPrisma.company.findUnique({ where: { id: seeded.company.id } }))?.name).toBe(preTamperName);

    // 4. Forbidden RolePermission privilege escalation rejected pre-mutation, live DB untouched
    const escArchivePath = path.join(tmpStorageRoot, 'tampered-rp-escalation.coreerp-backup');
    await writeMutatedArchive(escArchivePath, (entries) => {
      const rpRow = {
        id: crypto.randomUUID(),
        companyId: seeded.company.id,
        role: 'BRANCH_ADMIN',
        module: 'FISCAL_PERIOD',
        action: 'CREATE',
        isGranted: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      entries.set('db/RolePermission.ndjson', {
        kind: 'database',
        content: Buffer.from(JSON.stringify(rpRow) + '\n', 'utf8'),
        rowCount: 1,
      });
    });

    await expect(
      RestoreService.restoreExistingCompany({
        targetCompanyId: seeded.company.id,
        archivePath: escArchivePath,
        passphrase: PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: seeded.company.code,
        actor: { companyId: seeded.company.id, userId: seeded.superAdmin.id, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_KDF,
        storageConfig,
        prismaClient: testPrisma,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN_PRIVILEGE_ESCALATION', statusCode: 422 });
    expect((await testPrisma.company.findUnique({ where: { id: seeded.company.id } }))?.name).toBe(preTamperName);

    // 3 & 5. Live PG16 catalog parity check fails closed when index missing, rolling back cleanly with prior PG data intact
    try {
      await testPrisma.$executeRawUnsafe(
        'DROP INDEX IF EXISTS "UserBranchAccess_companyId_userId_single_primary_key";'
      );
      await expect(
        RestoreService.restoreExistingCompany({
          targetCompanyId: seeded.company.id,
          archivePath: baselineBackup.archivePath,
          passphrase: PASSPHRASE,
          confirmReplaceExisting: true,
          confirmCompanyCode: seeded.company.code,
          actor: { companyId: seeded.company.id, userId: seeded.superAdmin.id, role: 'SUPER_ADMIN' },
          kdfParamsOverride: FAST_KDF,
          storageConfig,
          prismaClient: testPrisma,
        })
      ).rejects.toMatchObject({ code: 'RESTORE_CONSTRAINT_PARITY_FAILED', statusCode: 409 });

      expect((await testPrisma.company.findUnique({ where: { id: seeded.company.id } }))?.name).toBe(preTamperName);
    } finally {
      await testPrisma.$executeRawUnsafe(
        'CREATE UNIQUE INDEX IF NOT EXISTS "UserBranchAccess_companyId_userId_single_primary_key" ON "UserBranchAccess"("companyId", "userId") WHERE "isPrimary" = true AND "isActive" = true;'
      );
    }

    // 6. Non-mutating warnings for inactive primary branch on real restored snapshot
    const inactivePrimaryPath = path.join(tmpStorageRoot, 'inactive-primary-warning.coreerp-backup');
    await writeMutatedArchive(inactivePrimaryPath, (entries) => {
      const updatedRows = [
        {
          id: crypto.randomUUID(),
          companyId: seeded.company.id,
          userId: seeded.branchAdmin.id,
          branchId: seeded.branchInactive.id,
          isPrimary: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ];
      entries.set('db/UserBranchAccess.ndjson', {
        kind: 'database',
        content: Buffer.from(updatedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8'),
        rowCount: 1,
      });
    });

    const previewWarnings = await RestoreValidatorService.validateArchiveSummaryOnly({
      archivePath: inactivePrimaryPath,
      passphrase: PASSPHRASE,
      expectedCompanyId: seeded.company.id,
    });
    expect(
      previewWarnings.warnings.some((w) => w.includes('BR-OLD') && w.includes('inactive Branch'))
    ).toBe(true);

    // 7. Restored company retains Stage 2.0A/2.0B runtime invariants
    const branchAdminActor: AuthUser = {
      id: seeded.branchAdmin.id,
      userId: seeded.branchAdmin.id,
      companyId: seeded.company.id,
      email: seeded.branchAdmin.email,
      fullName: seeded.branchAdmin.fullName,
      role: 'BRANCH_ADMIN',
      isActive: true,
      tokenVersion: 1,
      allowedBranchIds: [seeded.branchA.id, seeded.branchB.id],
      defaultBranchId: seeded.branchA.id,
      isCompanyWide: false,
    };

    expect(() =>
      BranchScopePolicy.assertCompanyWideOnly(branchAdminActor, 'view biometric health diagnostics')
    ).toThrow();
    await expect(
      BiometricService.getBiometricHealthDiagnostics(seeded.company.id, branchAdminActor)
    ).rejects.toMatchObject({ statusCode: 403 });

    const dirRes = await EmployeeService.listEmployees(
      seeded.company.id,
      {},
      { page: 1, limit: 20 },
      { actor: branchAdminActor }
    );
    expect(dirRes.items.length).toBeGreaterThan(0);
    expect(dirRes.items.every((e) => e.ledgerId === null && e.currentSalary === null)).toBe(true);
  }, 120_000);
});
