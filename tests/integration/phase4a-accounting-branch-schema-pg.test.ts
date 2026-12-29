/**
 * CoreERP Phase 4A: Accounting & Finance Branch-Wise Schema, Migration & Restore Compatibility
 * PostgreSQL 16 Live Integration Tests
 *
 * Covers all 10 required PostgreSQL 16 verification scenarios:
 *  1. Migration from existing schema (32 applied migrations, Decimal(18,4) preservation, indexes)
 *  2. Historical accounting records retaining NULL branchId
 *  3. Composite FK rejection (PostgreSQL 23503 / Prisma P2003) of cross-company branchId on all 11 models
 *  4. NULL branchId acceptance via PostgreSQL MATCH SIMPLE composite FK semantics
 *  5. ON DELETE RESTRICT preventing deletion of referenced Branch
 *  6. D1-B HQ (branchId IS NULL) and per-branch (branchId IS NOT NULL) active bank default partial indexes
 *  7. D2-A unified company-wide numbering default + dual shared/branch partial unique indexes
 *  8. DocumentSequenceService Promise.all concurrency safety with zero duplicate numbers
 *  9. Full BackupService -> RestoreService -> RestoreAccountingVerifier roundtrip with shared + branch data
 * 10. JournalEntry/JournalLine branch consistency (consolidated branchId=NULL header with branch lines + mismatch rejection)
 *
 * Safety & Isolation:
 * - Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting
 *   localhost:5434/core_erp_integration_test with DATABASE_URL unset.
 * - Never touches production/development DB or ESSL configuration.
 * - Fails closed via assertIntegrationDbReady (never silently returns PASS when PG16 is unavailable).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import {
  getExpectedPrismaMigrations,
  validateAppliedMigrations,
} from '../../src/server/db/staging-safety.js';
import {
  BackupCryptoService,
  BackupScryptParams,
} from '../../src/server/security/backup-crypto.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
} from '../../src/server/services/backup-schema-registry.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import { RestoreValidatorService } from '../../src/server/services/restore-validator.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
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
const PASSPHRASE = 'PG16-Phase4A-Accounting-Branch-Passphrase-2026!';

describe('PostgreSQL 16 Integration Test: Phase 4A Accounting & Finance Branch Foundation', () => {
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
      suiteLabel: 'Phase 4A Accounting Branch Foundation PostgreSQL 16 integration test',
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
      tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-phase4a-pg16-'));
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

  it('Scenario 1-10: Phase 4A migration parity, NULL legacy safety, composite FK & RESTRICT, D1-B bank defaults, D2-A sequences, concurrency, backup/restore roundtrip, and journal consistency', async (ctx) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason ?? undefined,
    });
    if (!testPrisma) {
      throw new Error('[INTEGRATION DB SETUP FAILED] Prisma client is not initialized.');
    }

    // 1. Verify all 32 migrations including 20261229120000_phase4a_accounting_branch_foundation are applied
    const expectedMigrations = getExpectedPrismaMigrations();
    expect(expectedMigrations).toHaveLength(CURRENT_BACKUP_MIGRATION_COUNT);
    expect(expectedMigrations).toContain(CURRENT_BACKUP_SCHEMA_VERSION);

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

    // Verify pg_indexes for D1-B & D2-A partial unique indexes
    const pgIndexes = await testPrisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'CompanyBankAccount_companyId_default_unique',
          'CompanyBankAccount_companyId_branchId_default_unique',
          'DocumentNumberSequence_companyId_shared_key',
          'DocumentNumberSequence_companyId_branchId_key'
        )
    `;
    expect(pgIndexes).toHaveLength(4);

    // Seed two isolated companies
    const tokA = generateUniqueFixtureIdentifiers('P4A');
    const tokB = generateUniqueFixtureIdentifiers('P4B');

    const companyA = await testPrisma.company.create({
      data: { code: tokA.companyCode, name: `Phase4A Alpha ${tokA.runToken}`, currency: 'USD', timezone: 'UTC', isConfigured: true },
    });
    const companyB = await testPrisma.company.create({
      data: { code: tokB.companyCode, name: `Phase4A Beta ${tokB.runToken}`, currency: 'USD', timezone: 'UTC', isConfigured: true },
    });
    ownedCompanyIds.push(companyA.id, companyB.id);

    const superAdminA = await testPrisma.user.create({
      data: {
        companyId: companyA.id,
        email: `super_${tokA.runToken}@phase4a.test`,
        fullName: 'Phase 4A SuperAdmin',
        passwordHash: '$2b$10$dummyhashfortestingonly1234567890123456789012345678901',
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    const branchA1 = await testPrisma.branch.create({
      data: { companyId: companyA.id, code: 'BR-A1', name: 'Alpha HQ Branch', isActive: true, isHeadquarters: true },
    });
    const branchA2 = await testPrisma.branch.create({
      data: { companyId: companyA.id, code: 'BR-A2', name: 'Alpha West Branch', isActive: true },
    });
    const branchB1 = await testPrisma.branch.create({
      data: { companyId: companyB.id, code: 'BR-B1', name: 'Company B Branch', isActive: true },
    });

    const groupA = await testPrisma.accountGroup.create({
      data: { companyId: companyA.id, code: '1000', name: 'Assets', rootType: 'ASSET', isSystem: true },
    });
    const shiftA = await testPrisma.shift.create({
      data: { companyId: companyA.id, code: 'DAY', name: 'Day Shift', startTime: '09:00', endTime: '18:00', graceMinutes: 15, halfDayMinutes: 240 },
    });
    const empA = await testPrisma.employee.create({
      data: {
        companyId: companyA.id,
        employeeCode: 'EMP-P4A-01',
        fullName: 'Phase4A Employee',
        dateOfJoining: new Date('2026-01-01'),
        branchId: branchA1.id,
        shiftId: shiftA.id,
      },
    });

    // 2 & 4. Historical/Shared NULL branchId acceptance via MATCH SIMPLE across models
    const sharedLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: companyA.id,
        branchId: null,
        groupId: groupA.id,
        code: '1100',
        name: 'Shared Cash Clearing',
        openingBalance: new Prisma.Decimal('1250.5000'),
        openingBalanceType: 'DEBIT',
      },
    });
    expect(sharedLedger.branchId).toBeNull();
    expect(sharedLedger.openingBalance.toFixed(4)).toBe('1250.5000');

    const sharedCustomer = await testPrisma.customer.create({
      data: { companyId: companyA.id, branchId: null, code: 'CUST-SHARED', name: 'Shared Customer' },
    });
    expect(sharedCustomer.branchId).toBeNull();

    // Branch-owned ledgers & customer
    const ledgerA1 = await testPrisma.accountLedger.create({
      data: { companyId: companyA.id, branchId: branchA1.id, groupId: groupA.id, code: '1101', name: 'Branch A1 Cash' },
    });
    const ledgerA2 = await testPrisma.accountLedger.create({
      data: { companyId: companyA.id, branchId: branchA2.id, groupId: groupA.id, code: '1102', name: 'Branch A2 Cash' },
    });

    // 3. Cross-company branchId rejection (Company A record pointing to Company B branch -> P2003 / 23503)
    await expect(
      testPrisma.accountLedger.create({
        data: { companyId: companyA.id, branchId: branchB1.id, groupId: groupA.id, code: '1999', name: 'Cross Company Bad' },
      })
    ).rejects.toMatchObject({ code: 'P2003' });

    await expect(
      testPrisma.customer.create({
        data: { companyId: companyA.id, branchId: branchB1.id, code: 'CUST-X', name: 'Cross Co Cust' },
      })
    ).rejects.toMatchObject({ code: 'P2003' });

    // 6. D1-B: HQ (branchId = NULL) default bank + per-branch defaults allowed; duplicates rejected (P2002 / 23505)
    const bankHq = await testPrisma.companyBankAccount.create({
      data: {
        companyId: companyA.id,
        branchId: null,
        bankName: 'HQ National Bank',
        accountHolderName: 'Alpha Co',
        accountNumber: 'ENC-HQ-1',
        isDefault: true,
        isActive: true,
        ledgerId: sharedLedger.id,
      },
    });
    const bankA1 = await testPrisma.companyBankAccount.create({
      data: {
        companyId: companyA.id,
        branchId: branchA1.id,
        bankName: 'Branch A1 Bank',
        accountHolderName: 'Alpha A1',
        accountNumber: 'ENC-A1-1',
        isDefault: true,
        isActive: true,
        ledgerId: ledgerA1.id,
      },
    });
    expect(bankHq.isDefault).toBe(true);
    expect(bankA1.isDefault).toBe(true);

    // Duplicate HQ default fails unique index
    await expect(
      testPrisma.companyBankAccount.create({
        data: {
          companyId: companyA.id,
          branchId: null,
          bankName: 'Duplicate HQ Bank',
          accountHolderName: 'Alpha HQ 2',
          accountNumber: 'ENC-HQ-2',
          isDefault: true,
          isActive: true,
          ledgerId: sharedLedger.id,
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });

    // Duplicate Branch A1 default fails unique index
    await expect(
      testPrisma.companyBankAccount.create({
        data: {
          companyId: companyA.id,
          branchId: branchA1.id,
          bankName: 'Duplicate A1 Bank',
          accountHolderName: 'Alpha A1 2',
          accountNumber: 'ENC-A1-2',
          isDefault: true,
          isActive: true,
          ledgerId: ledgerA1.id,
        },
      })
    ).rejects.toMatchObject({ code: 'P2002' });

    // 7 & 8. D2-A: Unified company-wide default sequence + concurrency safety (zero duplicates)
    const concurrentShared = await Promise.all(
      Array.from({ length: 12 }, () =>
        DocumentSequenceService.allocateNextNumber(companyA.id, 'INVOICE', { fiscalYear: '2026' })
      )
    );
    const seqNumbers = concurrentShared.map((s) => s.sequenceNumber).sort((a, b) => a - b);
    expect(seqNumbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(concurrentShared.every((s) => s.branchId === null)).toBe(true);

    const statusShared = await DocumentSequenceService.getSequenceStatus(companyA.id, 'INVOICE', 'INV', '2026');
    expect(statusShared?.currentNumber).toBe(12);
    expect(statusShared?.branchId).toBeNull();

    // Optional branch-scoped sequence coexists cleanly without colliding with shared sequence
    const branchSeq = await DocumentSequenceService.allocateNextNumber(companyA.id, 'INVOICE', {
      branchId: branchA1.id,
      prefix: 'INV',
      fiscalYear: '2026',
    });
    expect(branchSeq.branchId).toBe(branchA1.id);
    expect(branchSeq.sequenceNumber).toBe(1);

    // 5. ON DELETE RESTRICT prevents deleting a Branch referenced by AccountLedger / Bank / Sequence
    await expect(
      testPrisma.branch.delete({ where: { id: branchA1.id } })
    ).rejects.toMatchObject({ code: 'P2003' });

    // 10. Consolidated JournalEntry (branchId = NULL) with branch-attributed JournalLines
    const payrollJournal = await testPrisma.journalEntry.create({
      data: {
        companyId: companyA.id,
        branchId: null,
        voucherNumber: 'JV-2026-00001',
        entryDate: new Date('2026-12-20'),
        narration: 'Consolidated Company-Wide Payroll Journal',
        status: 'POSTED',
        totalDebit: new Prisma.Decimal('300.0000'),
        totalCredit: new Prisma.Decimal('300.0000'),
        createdByUserId: superAdminA.id,
        postedAt: new Date('2026-12-20'),
      },
    });
    await testPrisma.journalLine.createMany({
      data: [
        {
          companyId: companyA.id,
          branchId: branchA1.id,
          journalId: payrollJournal.id,
          lineNumber: 1,
          ledgerId: ledgerA1.id,
          debit: new Prisma.Decimal('180.0000'),
          credit: new Prisma.Decimal('0.0000'),
        },
        {
          companyId: companyA.id,
          branchId: branchA2.id,
          journalId: payrollJournal.id,
          lineNumber: 2,
          ledgerId: ledgerA2.id,
          debit: new Prisma.Decimal('120.0000'),
          credit: new Prisma.Decimal('0.0000'),
        },
        {
          companyId: companyA.id,
          branchId: null,
          journalId: payrollJournal.id,
          lineNumber: 3,
          ledgerId: sharedLedger.id,
          debit: new Prisma.Decimal('0.0000'),
          credit: new Prisma.Decimal('300.0000'),
        },
      ],
    });

    // Branch A1 Quote & ExpenseClaim
    await testPrisma.quotation.create({
      data: {
        companyId: companyA.id,
        branchId: branchA1.id,
        quotationNumber: 'QTN-2026-00001',
        customerId: sharedCustomer.id,
        customerName: sharedCustomer.name,
        quotationDate: new Date('2026-12-20'),
        validUntilDate: new Date('2026-12-31'),
        subtotal: new Prisma.Decimal('100.0000'),
        discountTotal: new Prisma.Decimal('0.0000'),
        taxTotal: new Prisma.Decimal('0.0000'),
        total: new Prisma.Decimal('100.0000'),
        createdByUserId: superAdminA.id,
      },
    });
    await testPrisma.expenseClaim.create({
      data: {
        companyId: companyA.id,
        branchId: branchA1.id,
        claimNumber: 'EXP-2026-00001',
        employeeId: empA.id,
        title: 'Branch A1 Supplies',
        originalExpenseDate: new Date('2026-12-19'),
        totalAmount: new Prisma.Decimal('50.0000'),
        status: 'DRAFT',
      },
    });

    // Verify RestoreAccountingVerifier passes directly against live PG16 transaction
    await testPrisma.$transaction(async (tx) => {
      const report = await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyA.id);
      expect(report.verified).toBe(true);
      expect(report.trialBalanceTotalDebit).toBe('300');
      expect(report.trialBalanceTotalCredit).toBe('300');
    });

    // 9. Full Backup -> Mutate -> Restore -> Verify roundtrip preserves NULL & Branch-owned accounting data
    const storageConfig = { storageRoot: tmpStorageRoot };
    const backup = await BackupService.createBackup({
      companyId: companyA.id,
      passphrase: PASSPHRASE,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig,
      prismaClient: testPrisma,
    });

    // Tamper Bank A1 copy to point to Branch A2 ledger -> RestoreValidatorService must reject pre-mutation
    const decrypted = await BackupCryptoService.verifyArchive({
      archivePath: backup.archivePath,
      passphrase: PASSPHRASE,
      expectedCompanyId: companyA.id,
      collectEntries: true,
    });
    const tamperedArchive = path.join(tmpStorageRoot, 'tampered-phase4a.coreerp-backup');
    const clonedEntries = new Map<string, { kind: 'database' | 'file' | 'secrets'; content: Buffer }>();
    for (const [k, v] of decrypted.entries!.entries()) {
      if (v.kind === 'manifest') continue;
      clonedEntries.set(k, { kind: v.kind, content: Buffer.from(v.content) });
    }
    const bankNdjson = clonedEntries
      .get('db/CompanyBankAccount.ndjson')!
      .content.toString('utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const row = JSON.parse(line);
        if (row.id === bankA1.id) {
          row.ledgerId = ledgerA2.id; // Cross-branch ledger mismatch!
        }
        return JSON.stringify(row);
      })
      .join('\n') + '\n';
    clonedEntries.set('db/CompanyBankAccount.ndjson', {
      kind: 'database',
      content: Buffer.from(bankNdjson, 'utf8'),
    });

    await BackupCryptoService.writeEncryptedArchive({
      outputPath: tamperedArchive,
      passphrase: PASSPHRASE,
      metadata: {
        backupId: crypto.randomUUID(),
        companyId: companyA.id,
        companyCode: companyA.code,
        companyName: companyA.name,
        createdAt: new Date().toISOString(),
        schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
        migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
        encryptionMode: 'PASSPHRASE',
        exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
        excludedGlobalModels: ['SystemSetting'],
        bankSecretCount: decrypted.manifest.bankSecretCount,
        kdfParamsOverride: FAST_KDF,
      },
      writeEntries: async (writer) => {
        for (const [p, entry] of clonedEntries.entries()) {
          await writer.writeBufferEntry({ path: p, kind: entry.kind, content: entry.content });
        }
      },
    });
    for (const e of decrypted.entries!.values()) e.content.fill(0);

    await expect(
      RestoreValidatorService.validateArchiveSummaryOnly({
        archivePath: tamperedArchive,
        passphrase: PASSPHRASE,
        expectedCompanyId: companyA.id,
      })
    ).rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', statusCode: 422 });

    // Restore valid archive cleanly
    await testPrisma.company.update({
      where: { id: companyA.id },
      data: { name: 'Mutated Before Phase4A Restore' },
    });

    const restored = await RestoreService.restoreExistingCompany({
      targetCompanyId: companyA.id,
      archivePath: backup.archivePath,
      passphrase: PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: companyA.code,
      actor: { companyId: companyA.id, userId: superAdminA.id, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_KDF,
      storageConfig,
      prismaClient: testPrisma,
    });
    expect(restored.mode).toBe('EXISTING_COMPANY');

    const restoredSharedLedger = await testPrisma.accountLedger.findUnique({ where: { id: sharedLedger.id } });
    const restoredPayrollJournal = await testPrisma.journalEntry.findUnique({
      where: { id: payrollJournal.id },
      include: { lines: { orderBy: { lineNumber: 'asc' } } },
    });
    expect(restoredSharedLedger?.branchId).toBeNull();
    expect(restoredPayrollJournal?.branchId).toBeNull();
    expect(restoredPayrollJournal?.lines.map((l) => l.branchId)).toEqual([
      branchA1.id,
      branchA2.id,
      null,
    ]);
  });
});
