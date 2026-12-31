/**
 * CoreERP Phase 5E-B2: EmployeeAdvanceAllocation Backup & Restore
 * PostgreSQL 16 Live Integration Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost|127.0.0.1:5434/core_erp_integration_test
 *    with DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Fails closed inside integration mode and explicitly calls ctx.skip() outside it
 *    via assertIntegrationDbReady() so blocked runs can never report as false PASS.
 * 5. Creates uniquely identified, test-owned companies (Company A target + Company B decoy)
 *    with zero global database wipes. Cleans up strictly owned rows in FK-safe reverse order
 *    and deletes only this test's temporary storage directory.
 * 6. Execute serially via `npm run test:integration -- tests/integration/phase5e-b2-advance-allocation-backup-restore-pg.test.ts`
 *    (the runner enforces `--no-file-parallelism` to prevent interference with phase11c/phase11d).
 *
 * Intentionally Omitted Coverage:
 * - Live `RestoreService.restoreFreshInstallation()` execution is intentionally omitted
 *   from this suite because fresh-install recovery requires an empty database, and executing
 *   a global wipe inside the shared `core_erp_integration_test` database would violate strict
 *   fixture isolation. Track fresh-install PG16 allocation recovery as a separate pending test
 *   against a dedicated ephemeral/empty PostgreSQL 16 database.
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
import { BackupCryptoService } from '../../src/server/security/backup-crypto.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import {
  BACKUP_COMPANY_MODELS,
  CURRENT_BACKUP_MIGRATION_COUNT,
  CURRENT_BACKUP_SCHEMA_VERSION,
  EXCLUDED_GLOBAL_MODELS,
  serializeDecimalCanonical,
} from '../../src/server/services/backup-schema-registry.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import {
  RestoreValidationError,
  RestoreValidatorService,
} from '../../src/server/services/restore-validator.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import {
  assertIntegrationDbReady,
  assertPgConstraintRejection,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

const FAST_TEST_KDF = { N: 1024, r: 8, p: 1, keyLen: 32 };
const BACKUP_PASSPHRASE = 'PG16-Phase5EB2-Allocation-Passphrase-2026!';
const TEST_PASSWORD_HASH = '$2b$10$dummyhashfortestingonly1234567890123456789012345678901';

const BASE_DATE = new Date('2026-12-15T00:00:00.000Z');
const PERIOD_START_DATE = new Date('2026-12-01T00:00:00.000Z');
const JOINING_DATE = new Date('2025-01-10T00:00:00.000Z');
const APPROVED_AT = new Date('2026-12-16T09:00:00.000Z');
const RELEASED_AT = new Date('2026-12-17T10:30:00.000Z');
const VOIDED_AT = new Date('2026-12-18T11:45:00.000Z');
const POSTED_AT = new Date('2026-12-15T12:00:00.000Z');

interface NdjsonRow extends Record<string, unknown> {
  id: string;
}

function parseNdjsonRows(content: Buffer): NdjsonRow[] {
  const text = content.toString('utf8').trim();
  if (!text) return [];
  return text.split('\n').map((line) => JSON.parse(line) as NdjsonRow);
}

function serializeNdjsonRows(rows: Record<string, unknown>[]): Buffer {
  if (rows.length === 0) return Buffer.alloc(0);
  return Buffer.from(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

describe('PostgreSQL 16 Integration Test: Phase 5E-B2 EmployeeAdvanceAllocation Backup & Restore', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  let tmpStorageRoot = '';

  const originalEnv = {
    BANK_ENCRYPTION_KEY: process.env.BANK_ENCRYPTION_KEY,
    BANK_ACTIVE_KEY_ID: process.env.BANK_ACTIVE_KEY_ID,
    BANK_HISTORICAL_KEYS: process.env.BANK_HISTORICAL_KEYS,
    SESSION_SECRET: process.env.SESSION_SECRET,
  };

  // Owned tenant & fixture identifiers (tracked strictly for scoped cleanup)
  let companyAId = '';
  let companyACode = '';
  let companyAName = '';
  let companyBId = '';

  let makerUserAId = '';
  let checkerUserAId = '';
  let posterUserAId = '';
  let makerUserBId = '';

  let advanceLedgerAId = '';
  let advanceLedgerBId = '';
  let bankLedgerAId = '';
  let expenseLedgerAId = '';

  let emp1AId = '';
  let emp2AId = '';
  let empBId = '';

  let pv1AId = '';
  let pv2AId = '';
  let pv3AId = '';
  let pvBId = '';
  let pvl1AId = '';
  let pvl2AId = '';

  let fs1AId = '';
  let fs2AId = '';

  let allocRecoveredId = '';
  let allocPartialId = '';
  let allocApprovedId = '';
  let allocDraftId = '';
  let allocReleasedId = '';
  let allocVoidedId = '';
  let allocBId = '';

  let recLinkedRecoveredId = '';
  let recLinkedPartialId = '';
  let recLegacyNullId = '';

  // Cached archive path produced by the real BackupService export (lazily created for order independence)
  let baselineArchivePath = '';

  async function ensureBaselineBackupArchive(): Promise<string> {
    if (baselineArchivePath && fs.existsSync(baselineArchivePath)) {
      return baselineArchivePath;
    }
    const backupRes = await BackupService.createBackup({
      companyId: companyAId,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: companyAId, userId: checkerUserAId, role: 'SUPER_ADMIN' },
      kdfParamsOverride: FAST_TEST_KDF,
      storageConfig: { storageRoot: tmpStorageRoot },
      prismaClient: testPrisma!,
    });
    expect(fs.existsSync(backupRes.archivePath)).toBe(true);
    baselineArchivePath = backupRes.archivePath;
    return baselineArchivePath;
  }

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 5E-B2 EmployeeAdvanceAllocation Backup/Restore PostgreSQL 16 integration test',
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
    tmpStorageRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'coreerp-p5eb2-pg16-'));

    process.env.BANK_ENCRYPTION_KEY = '5'.repeat(64);
    process.env.BANK_ACTIVE_KEY_ID = 'p5eb2k1';
    process.env.BANK_HISTORICAL_KEYS = '{}';
    if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
      process.env.SESSION_SECRET = 'phase5eb2_integration_session_secret_0123456789abcdef';
    }
    EncryptionService.resetKeyRingForTesting();

    const tokA = generateUniqueFixtureIdentifiers('P5EB2A');
    const tokB = generateUniqueFixtureIdentifiers('P5EB2B');

    // ------------------------------------------------------------------
    // Company A (isolated target) & Company B (decoy + cross-tenant FK)
    // ------------------------------------------------------------------
    // Pre-assign owned IDs before Promise.all so afterAll cleans up either company on partial failure
    companyAId = tokA.companyId;
    companyACode = tokA.companyCode;
    companyAName = `Phase5EB2 Alpha ${tokA.runToken}`;
    companyBId = tokB.companyId;

    const [companyA, companyB] = await Promise.all([
      testPrisma.company.create({
        data: {
          id: companyAId,
          code: companyACode,
          name: companyAName,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 1,
          isConfigured: true,
        },
      }),
      testPrisma.company.create({
        data: {
          id: companyBId,
          code: tokB.companyCode,
          name: `Phase5EB2 Beta ${tokB.runToken}`,
          currency: 'USD',
          timezone: 'UTC',
          fiscalYearStartMonth: 1,
          isConfigured: true,
        },
      }),
    ]);
    companyAId = companyA.id;
    companyACode = companyA.code;
    companyAName = companyA.name;
    companyBId = companyB.id;

    // Maker, Checker, and Poster MUST be three distinct users (three-person SoD CHECK enforcement)
    const [makerUserA, checkerUserA, posterUserA, makerUserB] = await Promise.all([
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `maker-${tokA.runToken}@p5eb2.local`,
          fullName: 'Phase5EB2 Maker Admin',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `checker-${tokA.runToken}@p5eb2.local`,
          fullName: 'Phase5EB2 Checker SuperAdmin',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 2,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyAId,
          email: `poster-${tokA.runToken}@p5eb2.local`,
          fullName: 'Phase5EB2 Poster SuperAdmin',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 3,
        },
      }),
      testPrisma.user.create({
        data: {
          companyId: companyBId,
          email: `maker-${tokB.runToken}@p5eb2.local`,
          fullName: 'Phase5EB2 Beta Admin',
          passwordHash: TEST_PASSWORD_HASH,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      }),
    ]);
    makerUserAId = makerUserA.id;
    checkerUserAId = checkerUserA.id;
    posterUserAId = posterUserA.id;
    makerUserBId = makerUserB.id;

    // Account groups & ledgers (Company A)
    const [assetGroupA, expenseGroupA, assetGroupB] = await Promise.all([
      testPrisma.accountGroup.create({
        data: {
          companyId: companyAId,
          code: '1000',
          name: 'Assets',
          rootType: 'ASSET',
          isSystem: true,
        },
      }),
      testPrisma.accountGroup.create({
        data: {
          companyId: companyAId,
          code: '5000',
          name: 'Expenses',
          rootType: 'EXPENSE',
          isSystem: true,
        },
      }),
      testPrisma.accountGroup.create({
        data: {
          companyId: companyBId,
          code: '1000',
          name: 'Assets',
          rootType: 'ASSET',
          isSystem: true,
        },
      }),
    ]);

    const [bankLedgerA, advanceLedgerA, expenseLedgerA, bankLedgerB, advanceLedgerB] =
      await Promise.all([
        testPrisma.accountLedger.create({
          data: {
            companyId: companyAId,
            groupId: assetGroupA.id,
            code: '1101',
            name: 'Operating Bank',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
          },
        }),
        testPrisma.accountLedger.create({
          data: {
            companyId: companyAId,
            groupId: assetGroupA.id,
            code: '1201',
            name: 'Pooled Employee Advance',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            paymentClassification: 'EMPLOYEE_ADVANCE',
          },
        }),
        testPrisma.accountLedger.create({
          data: {
            companyId: companyAId,
            groupId: expenseGroupA.id,
            code: '5101',
            name: 'Salary & F&F Expense',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
          },
        }),
        testPrisma.accountLedger.create({
          data: {
            companyId: companyBId,
            groupId: assetGroupB.id,
            code: '1101',
            name: 'Beta Bank',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
          },
        }),
        testPrisma.accountLedger.create({
          data: {
            companyId: companyBId,
            groupId: assetGroupB.id,
            code: '1201',
            name: 'Beta Pooled Advance',
            currency: 'USD',
            openingBalance: new Prisma.Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            paymentClassification: 'EMPLOYEE_ADVANCE',
          },
        }),
      ]);
    bankLedgerAId = bankLedgerA.id;
    advanceLedgerAId = advanceLedgerA.id;
    expenseLedgerAId = expenseLedgerA.id;
    advanceLedgerBId = advanceLedgerB.id;

    // Employees (E1, E2 in Company A; decoy employee in Company B)
    const [emp1A, emp2A, empB] = await Promise.all([
      testPrisma.employee.create({
        data: {
          companyId: companyAId,
          employeeCode: `E1-${tokA.runToken.slice(0, 8)}`,
          fullName: 'Alice Employee',
          dateOfJoining: JOINING_DATE,
          employmentType: 'FULL_TIME',
          status: 'EXITED',
          lastWorkingDate: BASE_DATE,
        },
      }),
      testPrisma.employee.create({
        data: {
          companyId: companyAId,
          employeeCode: `E2-${tokA.runToken.slice(0, 8)}`,
          fullName: 'Bob Employee',
          dateOfJoining: JOINING_DATE,
          employmentType: 'FULL_TIME',
          status: 'EXITED',
          lastWorkingDate: BASE_DATE,
        },
      }),
      testPrisma.employee.create({
        data: {
          companyId: companyBId,
          employeeCode: `EB-${tokB.runToken.slice(0, 8)}`,
          fullName: 'Beta Employee',
          dateOfJoining: JOINING_DATE,
          employmentType: 'FULL_TIME',
          status: 'ACTIVE',
        },
      }),
    ]);
    emp1AId = emp1A.id;
    emp2AId = emp2A.id;
    empBId = empB.id;

    // Balanced POSTED JournalEntries for vouchers and settlements
    const createBalancedJournal = async (params: {
      companyId: string;
      voucherNumber: string;
      narration: string;
      amount: string;
      debitLedgerId: string;
      creditLedgerId: string;
      createdByUserId: string;
      postedByUserId: string;
    }) => {
      const decAmount = new Prisma.Decimal(params.amount);
      const je = await testPrisma.journalEntry.create({
        data: {
          companyId: params.companyId,
          voucherNumber: params.voucherNumber,
          entryDate: BASE_DATE,
          narration: params.narration,
          status: 'POSTED',
          totalDebit: decAmount,
          totalCredit: decAmount,
          postedAt: POSTED_AT,
          createdByUserId: params.createdByUserId,
          postedByUserId: params.postedByUserId,
        },
      });
      await testPrisma.journalLine.createMany({
        data: [
          {
            journalId: je.id,
            companyId: params.companyId,
            ledgerId: params.debitLedgerId,
            lineNumber: 1,
            debit: decAmount,
            credit: new Prisma.Decimal('0.0000'),
          },
          {
            journalId: je.id,
            companyId: params.companyId,
            ledgerId: params.creditLedgerId,
            lineNumber: 2,
            debit: new Prisma.Decimal('0.0000'),
            credit: decAmount,
          },
        ],
      });
      return je;
    };

    const jePv1A = await createBalancedJournal({
      companyId: companyAId,
      voucherNumber: 'JV-2026-0001',
      narration: 'Pooled advance PV 1 (multi-line)',
      amount: '1000.0000',
      debitLedgerId: advanceLedgerAId,
      creditLedgerId: bankLedgerAId,
      createdByUserId: makerUserAId,
      postedByUserId: checkerUserAId,
    });
    const jePv2A = await createBalancedJournal({
      companyId: companyAId,
      voucherNumber: 'JV-2026-0002',
      narration: 'Pooled advance PV 2 (header-only)',
      amount: '800.0000',
      debitLedgerId: advanceLedgerAId,
      creditLedgerId: bankLedgerAId,
      createdByUserId: makerUserAId,
      postedByUserId: checkerUserAId,
    });
    const jePv3A = await createBalancedJournal({
      companyId: companyAId,
      voucherNumber: 'JV-2026-0003',
      narration: 'Pooled advance PV 3 (legacy unlinked recovery)',
      amount: '500.0000',
      debitLedgerId: advanceLedgerAId,
      creditLedgerId: bankLedgerAId,
      createdByUserId: makerUserAId,
      postedByUserId: checkerUserAId,
    });
    const jeFs1A = await createBalancedJournal({
      companyId: companyAId,
      voucherNumber: 'JV-2026-0004',
      narration: 'F&F settlement 1 advance recovery posting',
      amount: '550.0000',
      debitLedgerId: expenseLedgerAId,
      creditLedgerId: advanceLedgerAId,
      createdByUserId: makerUserAId,
      postedByUserId: checkerUserAId,
    });
    const jeFs2A = await createBalancedJournal({
      companyId: companyAId,
      voucherNumber: 'JV-2026-0005',
      narration: 'F&F settlement 2 partial recovery posting',
      amount: '125.5000',
      debitLedgerId: expenseLedgerAId,
      creditLedgerId: advanceLedgerAId,
      createdByUserId: makerUserAId,
      postedByUserId: checkerUserAId,
    });
    const jePvB = await createBalancedJournal({
      companyId: companyBId,
      voucherNumber: 'JV-2026-B001',
      narration: 'Beta decoy pooled advance',
      amount: '300.0000',
      debitLedgerId: advanceLedgerBId,
      creditLedgerId: bankLedgerB.id,
      createdByUserId: makerUserBId,
      postedByUserId: makerUserBId,
    });

    // Pooled EMPLOYEE_ADVANCE PaymentVouchers + PaymentVoucherLines (lines sum exactly to pv1A.amount)
    const pv1A = await testPrisma.paymentVoucher.create({
      data: {
        companyId: companyAId,
        voucherNumber: 'PV-2026-0001',
        voucherDate: BASE_DATE,
        category: 'EMPLOYEE_ADVANCE',
        paidToLedgerId: advanceLedgerAId,
        advanceLedgerId: advanceLedgerAId,
        bankAccountId: null,
        paymentFromLedgerId: bankLedgerAId,
        currency: 'USD',
        amount: new Prisma.Decimal('1000.0000'),
        paymentMethod: 'CASH',
        narration: 'Pooled advance multi-line voucher',
        status: 'POSTED',
        journalEntryId: jePv1A.id,
        createdByUserId: makerUserAId,
        approvedByUserId: makerUserAId,
        approvedAt: APPROVED_AT,
        postedByUserId: checkerUserAId,
        postedAt: POSTED_AT,
      },
    });
    pv1AId = pv1A.id;

    const [pvl1A, pvl2A] = await Promise.all([
      testPrisma.paymentVoucherLine.create({
        data: {
          companyId: companyAId,
          paymentVoucherId: pv1AId,
          lineNumber: 1,
          ledgerId: advanceLedgerAId,
          advanceLedgerId: advanceLedgerAId,
          amount: new Prisma.Decimal('600.0000'),
          description: 'Advance pool tranche 1',
        },
      }),
      testPrisma.paymentVoucherLine.create({
        data: {
          companyId: companyAId,
          paymentVoucherId: pv1AId,
          lineNumber: 2,
          ledgerId: advanceLedgerAId,
          advanceLedgerId: advanceLedgerAId,
          amount: new Prisma.Decimal('400.0000'),
          description: 'Advance pool tranche 2',
        },
      }),
    ]);
    pvl1AId = pvl1A.id;
    pvl2AId = pvl2A.id;

    const [pv2A, pv3A, pvB] = await Promise.all([
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyAId,
          voucherNumber: 'PV-2026-0002',
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          paidToLedgerId: advanceLedgerAId,
          advanceLedgerId: advanceLedgerAId,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerAId,
          currency: 'USD',
          amount: new Prisma.Decimal('800.0000'),
          paymentMethod: 'CASH',
          narration: 'Pooled advance header-only voucher',
          status: 'POSTED',
          journalEntryId: jePv2A.id,
          createdByUserId: makerUserAId,
          approvedByUserId: makerUserAId,
          approvedAt: APPROVED_AT,
          postedByUserId: checkerUserAId,
          postedAt: POSTED_AT,
        },
      }),
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyAId,
          voucherNumber: 'PV-2026-0003',
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          paidToLedgerId: advanceLedgerAId,
          advanceLedgerId: advanceLedgerAId,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerAId,
          currency: 'USD',
          amount: new Prisma.Decimal('500.0000'),
          paymentMethod: 'CASH',
          narration: 'Pooled advance legacy recovery voucher',
          status: 'POSTED',
          journalEntryId: jePv3A.id,
          createdByUserId: makerUserAId,
          approvedByUserId: makerUserAId,
          approvedAt: APPROVED_AT,
          postedByUserId: checkerUserAId,
          postedAt: POSTED_AT,
        },
      }),
      testPrisma.paymentVoucher.create({
        data: {
          companyId: companyBId,
          voucherNumber: 'PV-2026-B001',
          voucherDate: BASE_DATE,
          category: 'EMPLOYEE_ADVANCE',
          paidToLedgerId: advanceLedgerBId,
          advanceLedgerId: advanceLedgerBId,
          bankAccountId: null,
          paymentFromLedgerId: bankLedgerB.id,
          currency: 'USD',
          amount: new Prisma.Decimal('300.0000'),
          paymentMethod: 'CASH',
          narration: 'Beta decoy advance voucher',
          status: 'POSTED',
          journalEntryId: jePvB.id,
          createdByUserId: makerUserBId,
          approvedByUserId: makerUserBId,
          approvedAt: APPROVED_AT,
          postedByUserId: makerUserBId,
          postedAt: POSTED_AT,
        },
      }),
    ]);
    pv2AId = pv2A.id;
    pv3AId = pv3A.id;
    pvBId = pvB.id;

    // FinalSettlements (strict three-person SoD: createdByUserId !== accountsApprovedByUserId !== postedByUserId)
    const [fs1A, fs2A] = await Promise.all([
      testPrisma.finalSettlement.create({
        data: {
          companyId: companyAId,
          settlementNumber: 'FNF-2026-0001',
          employeeId: emp1AId,
          status: 'POSTED',
          outcome: 'PAYABLE',
          currency: 'USD',
          periodStartDate: PERIOD_START_DATE,
          lastWorkingDate: BASE_DATE,
          settlementDate: BASE_DATE,
          postingDate: BASE_DATE,
          grossEarnings: new Prisma.Decimal('1000.0000'),
          totalDeductions: new Prisma.Decimal('0.0000'),
          advanceRecoveryTotal: new Prisma.Decimal('550.0000'),
          netSettlementAmount: new Prisma.Decimal('450.0000'),
          netPayableAmount: new Prisma.Decimal('450.0000'),
          settledPaidAmount: new Prisma.Decimal('0.0000'),
          recoverableInitialAmount: new Prisma.Decimal('0.0000'),
          recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
          recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
          recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
          journalEntryId: jeFs1A.id,
          createdByUserId: makerUserAId,
          accountsApprovedByUserId: checkerUserAId,
          accountsApprovedAt: APPROVED_AT,
          postedByUserId: posterUserAId,
          postedAt: POSTED_AT,
        },
      }),
      testPrisma.finalSettlement.create({
        data: {
          companyId: companyAId,
          settlementNumber: 'FNF-2026-0002',
          employeeId: emp2AId,
          status: 'POSTED',
          outcome: 'PAYABLE',
          currency: 'USD',
          periodStartDate: PERIOD_START_DATE,
          lastWorkingDate: BASE_DATE,
          settlementDate: BASE_DATE,
          postingDate: BASE_DATE,
          grossEarnings: new Prisma.Decimal('500.0000'),
          totalDeductions: new Prisma.Decimal('0.0000'),
          advanceRecoveryTotal: new Prisma.Decimal('125.5000'),
          netSettlementAmount: new Prisma.Decimal('374.5000'),
          netPayableAmount: new Prisma.Decimal('374.5000'),
          settledPaidAmount: new Prisma.Decimal('0.0000'),
          recoverableInitialAmount: new Prisma.Decimal('0.0000'),
          recoverableCollectedAmount: new Prisma.Decimal('0.0000'),
          recoverableWrittenOffAmount: new Prisma.Decimal('0.0000'),
          recoverableRemainingAmount: new Prisma.Decimal('0.0000'),
          journalEntryId: jeFs2A.id,
          createdByUserId: makerUserAId,
          accountsApprovedByUserId: checkerUserAId,
          accountsApprovedAt: APPROVED_AT,
          postedByUserId: posterUserAId,
          postedAt: POSTED_AT,
        },
      }),
    ]);
    fs1AId = fs1A.id;
    fs2AId = fs2A.id;

    // All 6 EmployeeAdvanceAllocation lifecycle statuses (within voucher/line capacities)
    const allocRecovered = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp1AId,
        paymentVoucherId: pv1AId,
        paymentVoucherLineId: pvl1AId,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('350.0000'),
        recoveredAmount: new Prisma.Decimal('350.0000'),
        remainingAmount: new Prisma.Decimal('0.0000'),
        status: 'RECOVERED',
        notes: 'Fully recovered line-level allocation',
        createdByUserId: makerUserAId,
        approvedByUserId: checkerUserAId,
        approvedAt: APPROVED_AT,
      },
    });
    const allocPartial = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp2AId,
        paymentVoucherId: pv1AId,
        paymentVoucherLineId: pvl2AId,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('300.0000'),
        recoveredAmount: new Prisma.Decimal('125.5000'),
        remainingAmount: new Prisma.Decimal('174.5000'),
        status: 'PARTIALLY_RECOVERED',
        notes: 'Partially recovered line-level allocation',
        createdByUserId: makerUserAId,
        approvedByUserId: checkerUserAId,
        approvedAt: APPROVED_AT,
      },
    });
    const allocApproved = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp1AId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('400.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('400.0000'),
        status: 'APPROVED',
        notes: 'Approved header-level allocation',
        createdByUserId: makerUserAId,
        approvedByUserId: checkerUserAId,
        approvedAt: APPROVED_AT,
      },
    });
    const allocDraft = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp2AId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('200.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('200.0000'),
        status: 'DRAFT',
        notes: 'Draft header-level allocation',
        createdByUserId: makerUserAId,
      },
    });
    const allocReleased = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp1AId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('150.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('150.0000'),
        status: 'RELEASED',
        notes: 'Released allocation excluded from active partial unique index',
        createdByUserId: makerUserAId,
        releasedByUserId: checkerUserAId,
        releasedAt: RELEASED_AT,
        releaseReason: 'Employee withdrew advance allocation request',
      },
    });
    const allocVoided = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp2AId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('100.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('100.0000'),
        status: 'VOIDED',
        notes: 'Voided allocation verifying nullable voidedByUserId preservation',
        createdByUserId: makerUserAId,
        voidedByUserId: null,
        voidedAt: VOIDED_AT,
        voidReason: 'Superseded prior to approval',
      },
    });
    const allocB = await testPrisma.employeeAdvanceAllocation.create({
      data: {
        companyId: companyBId,
        employeeId: empBId,
        paymentVoucherId: pvBId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerBId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('100.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('100.0000'),
        status: 'DRAFT',
        notes: 'Beta decoy allocation must not leak into Alpha backup',
        createdByUserId: makerUserBId,
      },
    });

    allocRecoveredId = allocRecovered.id;
    allocPartialId = allocPartial.id;
    allocApprovedId = allocApproved.id;
    allocDraftId = allocDraft.id;
    allocReleasedId = allocReleased.id;
    allocVoidedId = allocVoided.id;
    allocBId = allocB.id;

    // Two linked recoveries + one legacy NULL-linked recovery
    const [recLinkedRecovered, recLinkedPartial, recLegacyNull] = await Promise.all([
      testPrisma.finalSettlementAdvanceRecovery.create({
        data: {
          companyId: companyAId,
          finalSettlementId: fs1AId,
          paymentVoucherId: pv1AId,
          advanceLedgerId: advanceLedgerAId,
          advanceAllocationId: allocRecoveredId,
          voucherAmountSnapshot: new Prisma.Decimal('1000.0000'),
          recoveryAmount: new Prisma.Decimal('350.0000'),
          notes: 'Exact full recovery linked to RECOVERED allocation',
        },
      }),
      testPrisma.finalSettlementAdvanceRecovery.create({
        data: {
          companyId: companyAId,
          finalSettlementId: fs2AId,
          paymentVoucherId: pv1AId,
          advanceLedgerId: advanceLedgerAId,
          advanceAllocationId: allocPartialId,
          voucherAmountSnapshot: new Prisma.Decimal('1000.0000'),
          recoveryAmount: new Prisma.Decimal('125.5000'),
          notes: 'Partial recovery linked to PARTIALLY_RECOVERED allocation',
        },
      }),
      testPrisma.finalSettlementAdvanceRecovery.create({
        data: {
          companyId: companyAId,
          finalSettlementId: fs1AId,
          paymentVoucherId: pv3AId,
          advanceLedgerId: advanceLedgerAId,
          advanceAllocationId: null,
          voucherAmountSnapshot: new Prisma.Decimal('500.0000'),
          recoveryAmount: new Prisma.Decimal('200.0000'),
          notes: 'Legacy unlinked recovery with NULL advanceAllocationId',
        },
      }),
    ]);
    recLinkedRecoveredId = recLinkedRecovered.id;
    recLinkedPartialId = recLinkedPartial.id;
    recLegacyNullId = recLegacyNull.id;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];

    if (isDbConnected && testPrisma) {
      const ownedCompanyIds = [companyAId, companyBId].filter(Boolean);
      const ownedErrors = await runOwnedCleanupSteps(
        `phase5e-b2-advance-allocation-backup-restore-pg(${ownedCompanyIds.join(',')})`,
        [
          {
            label: 'FinalSettlementAdvanceRecovery',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.finalSettlementAdvanceRecovery.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'EmployeeAdvanceAllocation',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.employeeAdvanceAllocation.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'FinalSettlement',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.finalSettlement.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'PaymentVoucherLine',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.paymentVoucherLine.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'PaymentVoucher',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.paymentVoucher.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'JournalLine',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.journalLine.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'JournalEntry',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.journalEntry.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'Employee',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.employee.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'AccountLedger',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.accountLedger.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'AccountGroup',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.accountGroup.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'AuditLog + CompanySetting',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.auditLog.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
                await testPrisma!.companySetting.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'User',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.user.deleteMany({
                  where: { companyId: { in: ownedCompanyIds } },
                });
              }
            },
          },
          {
            label: 'Company',
            run: async () => {
              if (ownedCompanyIds.length > 0) {
                await testPrisma!.company.deleteMany({
                  where: { id: { in: ownedCompanyIds } },
                });
              }
            },
          },
        ]
      );
      cleanupErrors.push(...ownedErrors);
    }

    if (tmpStorageRoot) {
      await fs.promises.rm(tmpStorageRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    EncryptionService.resetKeyRingForTesting();

    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
    resetPrismaClientForTesting();
    throwIfCleanupErrors(cleanupErrors);
  });

  it('exports EmployeeAdvanceAllocation and linked/legacy recoveries in an encrypted archive with strict tenant isolation', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    const archivePath = await ensureBaselineBackupArchive();

    const verified = await BackupCryptoService.verifyArchive({
      archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: companyAId,
      collectEntries: true,
    });

    try {
      expect(verified.valid).toBe(true);
      expect(verified.manifest.schemaVersion).toBe(CURRENT_BACKUP_SCHEMA_VERSION);
      expect(verified.manifest.migrationCount).toBe(CURRENT_BACKUP_MIGRATION_COUNT);
      expect(verified.manifest.tableCounts.EmployeeAdvanceAllocation).toBe(6);
      expect(verified.manifest.tableCounts.FinalSettlementAdvanceRecovery).toBe(3);

      const allocEntry = verified.entries?.get('db/EmployeeAdvanceAllocation.ndjson');
      expect(allocEntry).toBeDefined();
      const allocRows = parseNdjsonRows(allocEntry!.content);
      expect(allocRows).toHaveLength(6);

      const byId = new Map(allocRows.map((row) => [row.id, row]));
      expect(byId.get(allocRecoveredId)).toMatchObject({
        id: allocRecoveredId,
        companyId: companyAId,
        employeeId: emp1AId,
        paymentVoucherId: pv1AId,
        paymentVoucherLineId: pvl1AId,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: serializeDecimalCanonical(new Prisma.Decimal('350.0000')),
        recoveredAmount: serializeDecimalCanonical(new Prisma.Decimal('350.0000')),
        remainingAmount: serializeDecimalCanonical(new Prisma.Decimal('0.0000')),
        status: 'RECOVERED',
        createdByUserId: makerUserAId,
        approvedByUserId: checkerUserAId,
      });
      expect(byId.get(allocPartialId)).toMatchObject({
        id: allocPartialId,
        companyId: companyAId,
        employeeId: emp2AId,
        paymentVoucherId: pv1AId,
        paymentVoucherLineId: pvl2AId,
        advanceLedgerId: advanceLedgerAId,
        allocatedAmount: serializeDecimalCanonical(new Prisma.Decimal('300.0000')),
        recoveredAmount: serializeDecimalCanonical(new Prisma.Decimal('125.5000')),
        remainingAmount: serializeDecimalCanonical(new Prisma.Decimal('174.5000')),
        status: 'PARTIALLY_RECOVERED',
        createdByUserId: makerUserAId,
        approvedByUserId: checkerUserAId,
      });
      expect(byId.get(allocApprovedId)).toMatchObject({
        id: allocApprovedId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        allocatedAmount: serializeDecimalCanonical(new Prisma.Decimal('400.0000')),
        recoveredAmount: serializeDecimalCanonical(new Prisma.Decimal('0.0000')),
        remainingAmount: serializeDecimalCanonical(new Prisma.Decimal('400.0000')),
        status: 'APPROVED',
        approvedByUserId: checkerUserAId,
      });
      expect(byId.get(allocDraftId)).toMatchObject({
        id: allocDraftId,
        paymentVoucherId: pv2AId,
        paymentVoucherLineId: null,
        allocatedAmount: serializeDecimalCanonical(new Prisma.Decimal('200.0000')),
        recoveredAmount: serializeDecimalCanonical(new Prisma.Decimal('0.0000')),
        remainingAmount: serializeDecimalCanonical(new Prisma.Decimal('200.0000')),
        status: 'DRAFT',
        approvedByUserId: null,
        approvedAt: null,
      });
      expect(byId.get(allocReleasedId)).toMatchObject({
        id: allocReleasedId,
        status: 'RELEASED',
        releasedByUserId: checkerUserAId,
        releaseReason: 'Employee withdrew advance allocation request',
      });
      expect(byId.get(allocVoidedId)).toMatchObject({
        id: allocVoidedId,
        status: 'VOIDED',
        voidedByUserId: null,
        voidReason: 'Superseded prior to approval',
      });

      const recEntry = verified.entries?.get('db/FinalSettlementAdvanceRecovery.ndjson');
      expect(recEntry).toBeDefined();
      const recRows = parseNdjsonRows(recEntry!.content);
      expect(recRows).toHaveLength(3);
      const recById = new Map(recRows.map((row) => [row.id, row]));
      expect(recById.get(recLinkedRecoveredId)).toMatchObject({
        finalSettlementId: fs1AId,
        paymentVoucherId: pv1AId,
        advanceAllocationId: allocRecoveredId,
        recoveryAmount: serializeDecimalCanonical(new Prisma.Decimal('350.0000')),
      });
      expect(recById.get(recLinkedPartialId)).toMatchObject({
        finalSettlementId: fs2AId,
        paymentVoucherId: pv1AId,
        advanceAllocationId: allocPartialId,
        recoveryAmount: serializeDecimalCanonical(new Prisma.Decimal('125.5000')),
      });
      expect(recById.get(recLegacyNullId)).toMatchObject({
        finalSettlementId: fs1AId,
        paymentVoucherId: pv3AId,
        advanceAllocationId: null,
        recoveryAmount: serializeDecimalCanonical(new Prisma.Decimal('200.0000')),
      });

      // Strict tenant isolation: Company B records must never appear anywhere in Company A's archive
      expect(byId.has(allocBId)).toBe(false);
      for (const [entryPath, entryRecord] of verified.entries!.entries()) {
        if (entryPath.startsWith('db/')) {
          const text = entryRecord.content.toString('utf8');
          expect(text).not.toContain(companyBId);
          expect(text).not.toContain(allocBId);
          expect(text).not.toContain(pvBId);
        }
      }
    } finally {
      for (const record of verified.entries?.values() ?? []) {
        record.content.fill(0);
      }
      verified.entries?.clear();
    }
  });

  it('restores Company A via RestoreService.restoreExistingCompany preserving allocations, composite FKs, nullable fields, and Company B isolation', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });
    const archivePath = await ensureBaselineBackupArchive();

    // Mutate Company A live state after baseline export to prove restore genuinely replaces data
    const extraTempAlloc = await testPrisma!.employeeAdvanceAllocation.create({
      data: {
        companyId: companyAId,
        employeeId: emp1AId,
        paymentVoucherId: pv3AId,
        paymentVoucherLineId: null,
        advanceLedgerId: advanceLedgerAId,
        currency: 'USD',
        allocatedAmount: new Prisma.Decimal('50.0000'),
        recoveredAmount: new Prisma.Decimal('0.0000'),
        remainingAmount: new Prisma.Decimal('50.0000'),
        status: 'DRAFT',
        notes: 'Post-backup mutation that must disappear after restore',
        createdByUserId: makerUserAId,
      },
    });
    let restoreSucceeded = false;
    let restoreRes: Awaited<ReturnType<typeof RestoreService.restoreExistingCompany>>;
    try {
      await testPrisma!.employeeAdvanceAllocation.update({
        where: { id: allocDraftId },
        data: { notes: 'Mutated draft note prior to restore' },
      });

      restoreRes = await RestoreService.restoreExistingCompany({
        targetCompanyId: companyAId,
        archivePath,
        passphrase: BACKUP_PASSPHRASE,
        confirmReplaceExisting: true,
        confirmCompanyCode: companyACode,
        actor: { companyId: companyAId, userId: checkerUserAId, role: 'SUPER_ADMIN' },
        kdfParamsOverride: FAST_TEST_KDF,
        storageConfig: { storageRoot: tmpStorageRoot },
        prismaClient: testPrisma!,
      });
      restoreSucceeded = true;
    } finally {
      if (!restoreSucceeded) {
        await testPrisma!.employeeAdvanceAllocation
          .deleteMany({ where: { id: extraTempAlloc.id, companyId: companyAId } })
          .catch(() => undefined);
        await testPrisma!.employeeAdvanceAllocation
          .updateMany({
            where: { id: allocDraftId, companyId: companyAId },
            data: { notes: 'Draft header-level allocation' },
          })
          .catch(() => undefined);
      }
    }

    expect(restoreRes.mode).toBe('EXISTING_COMPANY');
    expect(restoreRes.companyId).toBe(companyAId);
    expect(restoreRes.safetyBackupId).toBeTruthy();
    expect(restoreRes.safetyBackupArchivePath).toBeTruthy();
    expect(fs.existsSync(restoreRes.safetyBackupArchivePath!)).toBe(true);
    expect(restoreRes.accountingVerification.verified).toBe(true);

    // Extra post-backup row removed; exact baseline rows restored
    expect(
      await testPrisma!.employeeAdvanceAllocation.findUnique({ where: { id: extraTempAlloc.id } })
    ).toBeNull();

    const restoredAllocs = await testPrisma!.employeeAdvanceAllocation.findMany({
      where: { companyId: companyAId },
    });
    expect(restoredAllocs).toHaveLength(6);
    const allocMap = new Map(restoredAllocs.map((a) => [a.id, a]));

    const rRecovered = allocMap.get(allocRecoveredId)!;
    expect(rRecovered.companyId).toBe(companyAId);
    expect(rRecovered.employeeId).toBe(emp1AId);
    expect(rRecovered.paymentVoucherId).toBe(pv1AId);
    expect(rRecovered.paymentVoucherLineId).toBe(pvl1AId);
    expect(rRecovered.advanceLedgerId).toBe(advanceLedgerAId);
    expect(rRecovered.allocatedAmount.toFixed(4)).toBe('350.0000');
    expect(rRecovered.recoveredAmount.toFixed(4)).toBe('350.0000');
    expect(rRecovered.remainingAmount.toFixed(4)).toBe('0.0000');
    expect(rRecovered.status).toBe('RECOVERED');
    expect(rRecovered.createdByUserId).toBe(makerUserAId);
    expect(rRecovered.approvedByUserId).toBe(checkerUserAId);
    expect(rRecovered.approvedAt?.toISOString()).toBe(APPROVED_AT.toISOString());

    const rPartial = allocMap.get(allocPartialId)!;
    expect(rPartial.allocatedAmount.toFixed(4)).toBe('300.0000');
    expect(rPartial.recoveredAmount.toFixed(4)).toBe('125.5000');
    expect(rPartial.remainingAmount.toFixed(4)).toBe('174.5000');
    expect(rPartial.status).toBe('PARTIALLY_RECOVERED');
    expect(rPartial.paymentVoucherLineId).toBe(pvl2AId);

    const rApproved = allocMap.get(allocApprovedId)!;
    expect(rApproved.status).toBe('APPROVED');
    expect(rApproved.paymentVoucherLineId).toBeNull();
    expect(rApproved.remainingAmount.toFixed(4)).toBe('400.0000');

    const rDraft = allocMap.get(allocDraftId)!;
    expect(rDraft.status).toBe('DRAFT');
    expect(rDraft.notes).toBe('Draft header-level allocation');
    expect(rDraft.approvedByUserId).toBeNull();

    const rReleased = allocMap.get(allocReleasedId)!;
    expect(rReleased.status).toBe('RELEASED');
    expect(rReleased.releasedByUserId).toBe(checkerUserAId);
    expect(rReleased.releasedAt?.toISOString()).toBe(RELEASED_AT.toISOString());
    expect(rReleased.releaseReason).toBe('Employee withdrew advance allocation request');

    const rVoided = allocMap.get(allocVoidedId)!;
    expect(rVoided.status).toBe('VOIDED');
    expect(rVoided.voidedByUserId).toBeNull();
    expect(rVoided.voidedAt?.toISOString()).toBe(VOIDED_AT.toISOString());
    expect(rVoided.voidReason).toBe('Superseded prior to approval');

    const restoredRecoveries = await testPrisma!.finalSettlementAdvanceRecovery.findMany({
      where: { companyId: companyAId },
    });
    expect(restoredRecoveries).toHaveLength(3);
    const recMap = new Map(restoredRecoveries.map((r) => [r.id, r]));
    expect(recMap.get(recLinkedRecoveredId)?.advanceAllocationId).toBe(allocRecoveredId);
    expect(recMap.get(recLinkedRecoveredId)?.recoveryAmount.toFixed(4)).toBe('350.0000');
    expect(recMap.get(recLinkedPartialId)?.advanceAllocationId).toBe(allocPartialId);
    expect(recMap.get(recLinkedPartialId)?.recoveryAmount.toFixed(4)).toBe('125.5000');
    expect(recMap.get(recLegacyNullId)?.advanceAllocationId).toBeNull();
    expect(recMap.get(recLegacyNullId)?.recoveryAmount.toFixed(4)).toBe('200.0000');

    // Explicit read-only accounting verification pass
    const verifyReport = await testPrisma!.$transaction(async (tx) =>
      RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyAId)
    );
    expect(verifyReport.verified).toBe(true);
    expect(verifyReport.paymentVoucherCount).toBe(3);
    expect(verifyReport.paymentVoucherLineCount).toBe(2);
    expect(verifyReport.finalSettlementCount).toBe(2);
    expect(verifyReport.finalSettlementAdvanceRecoveryCount).toBe(3);
    expect(verifyReport.trialBalanceTotalDebit).toBe('2975.5');
    expect(verifyReport.trialBalanceTotalCredit).toBe('2975.5');

    // Company B decoy records must remain completely untouched
    const betaAlloc = await testPrisma!.employeeAdvanceAllocation.findUnique({
      where: { id: allocBId },
    });
    expect(betaAlloc?.companyId).toBe(companyBId);
    expect(betaAlloc?.allocatedAmount.toFixed(4)).toBe('100.0000');
    expect(betaAlloc?.status).toBe('DRAFT');
  });

  it('enforces PostgreSQL 16 partial unique indexes, CHECK constraints, and cross-company composite FKs', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });

    // 1. Duplicate active header allocation (EmployeeAdvanceAllocation_active_header_key)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv2AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Duplicate active header allocation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_active_header_key',
        expectedPgSqlState: '23505',
        expectedPrismaCode: 'P2002',
        expectedPattern: /EmployeeAdvanceAllocation_active_header_key/i,
      }
    );

    // 2. Duplicate active line allocation (EmployeeAdvanceAllocation_active_line_key)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv1AId,
          paymentVoucherLineId: pvl1AId,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('10.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('10.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Duplicate active line allocation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_active_line_key',
        expectedPgSqlState: '23505',
        expectedPrismaCode: 'P2002',
        expectedPattern: /EmployeeAdvanceAllocation_active_line_key/i,
      }
    );

    // 3. Four-eyes CHECK violation (createdByUserId === approvedByUserId)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'APPROVED',
          createdByUserId: makerUserAId,
          approvedByUserId: makerUserAId,
          approvedAt: APPROVED_AT,
        },
      }),
      {
        label: 'Four-eyes CHECK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_four_eyes_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_four_eyes_chk/i,
      }
    );

    // 4. Remaining math CHECK violation (remainingAmount != allocatedAmount - recoveredAmount)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('40.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Remaining math CHECK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_remaining_math_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_remaining_math_chk/i,
      }
    );

    // 5. Recovered state CHECK violation (RECOVERED with non-zero remainingAmount)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('20.0000'),
          remainingAmount: new Prisma.Decimal('30.0000'),
          status: 'RECOVERED',
          createdByUserId: makerUserAId,
          approvedByUserId: checkerUserAId,
          approvedAt: APPROVED_AT,
        },
      }),
      {
        label: 'Recovered state CHECK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_recovered_state_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_recovered_state_chk/i,
      }
    );

    // 6. Released actor CHECK violation (blank releaseReason)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'RELEASED',
          createdByUserId: makerUserAId,
          releasedByUserId: checkerUserAId,
          releasedAt: RELEASED_AT,
          releaseReason: '   ',
        },
      }),
      {
        label: 'Released actor blank reason CHECK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_released_actor_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_released_actor_chk/i,
      }
    );

    // 7. Voided actor CHECK violation (missing voidReason)
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'VOIDED',
          createdByUserId: makerUserAId,
          voidedAt: VOIDED_AT,
          voidReason: null,
        },
      }),
      {
        label: 'Voided actor missing reason CHECK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_voided_actor_chk',
        expectedPgSqlState: '23514',
        expectedPattern: /EmployeeAdvanceAllocation_voided_actor_chk/i,
      }
    );

    // 8. Cross-company composite FK: Company A allocation -> Company B employee
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: empBId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Cross-company employeeId composite FK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_employeeId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /EmployeeAdvanceAllocation_employeeId_companyId_fkey/i,
      }
    );

    // 9. Cross-company composite FK: Company A allocation -> Company B paymentVoucher
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pvBId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Cross-company paymentVoucherId composite FK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_paymentVoucherId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /EmployeeAdvanceAllocation_paymentVoucherId_companyId_fkey/i,
      }
    );

    // 10. Cross-company composite FK: Company A allocation -> Company B advanceLedger
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerBId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserAId,
        },
      }),
      {
        label: 'Cross-company advanceLedgerId composite FK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_advanceLedgerId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /EmployeeAdvanceAllocation_advanceLedgerId_companyId_fkey/i,
      }
    );

    // 11. Cross-company composite FK: Company A allocation -> Company B createdByUserId
    await assertPgConstraintRejection(
      testPrisma!.employeeAdvanceAllocation.create({
        data: {
          companyId: companyAId,
          employeeId: emp1AId,
          paymentVoucherId: pv3AId,
          paymentVoucherLineId: null,
          advanceLedgerId: advanceLedgerAId,
          currency: 'USD',
          allocatedAmount: new Prisma.Decimal('50.0000'),
          recoveredAmount: new Prisma.Decimal('0.0000'),
          remainingAmount: new Prisma.Decimal('50.0000'),
          status: 'DRAFT',
          createdByUserId: makerUserBId,
        },
      }),
      {
        label: 'Cross-company createdByUserId composite FK violation',
        expectedConstraintName: 'EmployeeAdvanceAllocation_createdByUserId_companyId_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /EmployeeAdvanceAllocation_createdByUserId_companyId_fkey/i,
      }
    );

    // 12. Cross-company composite FK: FinalSettlementAdvanceRecovery -> Company B advanceAllocationId
    await assertPgConstraintRejection(
      testPrisma!.finalSettlementAdvanceRecovery.create({
        data: {
          companyId: companyAId,
          finalSettlementId: fs2AId,
          paymentVoucherId: pv2AId,
          advanceLedgerId: advanceLedgerAId,
          advanceAllocationId: allocBId,
          voucherAmountSnapshot: new Prisma.Decimal('800.0000'),
          recoveryAmount: new Prisma.Decimal('50.0000'),
        },
      }),
      {
        label: 'Cross-company FinalSettlementAdvanceRecovery.advanceAllocationId FK violation',
        expectedConstraintName: 'FinalSettlementAdvanceRecovery_advanceAllocationId_company_fkey',
        expectedPgSqlState: '23503',
        expectedPrismaCode: 'P2003',
        expectedPattern: /FinalSettlementAdvanceRecovery_advanceAllocationId_company_fkey/i,
      }
    );
  });

  it('rejects cross-voucher paymentVoucherLineId ownership and RECOVERED under-recovery via RestoreValidatorService', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });
    const archivePath = await ensureBaselineBackupArchive();

    const verified = await BackupCryptoService.verifyArchive({
      archivePath,
      passphrase: BACKUP_PASSPHRASE,
      expectedCompanyId: companyAId,
      collectEntries: true,
    });

    const repackageTamperedArchive = async (
      overrides: Record<string, Buffer>
    ): Promise<string> => {
      const outputPath = path.join(
        tmpStorageRoot,
        `tampered-p5eb2-${crypto.randomUUID()}.coreerp-backup`
      );
      await BackupCryptoService.writeEncryptedArchive({
        outputPath,
        passphrase: BACKUP_PASSPHRASE,
        metadata: {
          backupId: crypto.randomUUID(),
          companyId: companyAId,
          companyCode: companyACode,
          companyName: companyAName,
          createdAt: new Date().toISOString(),
          schemaVersion: CURRENT_BACKUP_SCHEMA_VERSION,
          migrationCount: CURRENT_BACKUP_MIGRATION_COUNT,
          encryptionMode: 'PASSPHRASE',
          exportedModels: BACKUP_COMPANY_MODELS.map((m) => m.modelName),
          excludedGlobalModels: EXCLUDED_GLOBAL_MODELS.map((m) => m.modelName),
          bankSecretCount: 0,
          kdfParamsOverride: FAST_TEST_KDF,
        },
        writeEntries: async (writer) => {
          for (const descriptor of BACKUP_COMPANY_MODELS) {
            const entryPath = `db/${descriptor.modelName}.ndjson`;
            const baseContent = verified.entries!.get(entryPath)?.content ?? Buffer.alloc(0);
            const content = overrides[entryPath] ?? baseContent;
            await writer.writeBufferEntry({
              path: entryPath,
              kind: 'database',
              content,
              rowCount: parseNdjsonRows(content).length,
            });
          }
          const secretsEntry =
            verified.entries!.get('secrets/bank-secrets.json')?.content ??
            Buffer.from(
              JSON.stringify({ version: 1, companyId: companyAId, secretCount: 0, secrets: {} }),
              'utf8'
            );
          await writer.writeBufferEntry({
            path: 'secrets/bank-secrets.json',
            kind: 'secrets',
            content: secretsEntry,
          });
        },
      });
      return outputPath;
    };

    try {
      const baseAllocs = parseNdjsonRows(
        verified.entries!.get('db/EmployeeAdvanceAllocation.ndjson')!.content
      );
      const baseRecoveries = parseNdjsonRows(
        verified.entries!.get('db/FinalSettlementAdvanceRecovery.ndjson')!.content
      );

      // Case A: Cross-voucher line ownership (allocDraft on pv2A pointing to pvl1A which belongs to pv1A)
      const crossVoucherAllocs = baseAllocs.map((row) =>
        row.id === allocDraftId ? { ...row, paymentVoucherLineId: pvl1AId } : row
      );
      const crossVoucherArchive = await repackageTamperedArchive({
        'db/EmployeeAdvanceAllocation.ndjson': serializeNdjsonRows(crossVoucherAllocs),
      });

      let crossVoucherError: unknown;
      try {
        await RestoreValidatorService.validateAndParseArchive({
          archivePath: crossVoucherArchive,
          passphrase: BACKUP_PASSPHRASE,
          expectedCompanyId: companyAId,
        });
      } catch (err) {
        crossVoucherError = err;
      }
      expect(crossVoucherError).toBeInstanceOf(RestoreValidationError);
      expect((crossVoucherError as RestoreValidationError).code).toBe('INVALID_FIELD_VALUE');
      expect((crossVoucherError as RestoreValidationError).message).toMatch(
        /belongs to PaymentVoucher/i
      );

      // Case B: RECOVERED under-recovery (M-2A exact cumulative equality requirement)
      const underRecoveredRows = baseRecoveries.map((row) =>
        row.id === recLinkedRecoveredId ? { ...row, recoveryAmount: '200.0000' } : row
      );
      const underRecoveredArchive = await repackageTamperedArchive({
        'db/FinalSettlementAdvanceRecovery.ndjson': serializeNdjsonRows(underRecoveredRows),
      });

      let underRecoveryError: unknown;
      try {
        await RestoreValidatorService.validateAndParseArchive({
          archivePath: underRecoveredArchive,
          passphrase: BACKUP_PASSPHRASE,
          expectedCompanyId: companyAId,
        });
      } catch (err) {
        underRecoveryError = err;
      }
      expect(underRecoveryError).toBeInstanceOf(RestoreValidationError);
      expect((underRecoveryError as RestoreValidationError).code).toBe('INVALID_FIELD_VALUE');
      expect((underRecoveryError as RestoreValidationError).message).toMatch(
        /RECOVERED EmployeeAdvanceAllocation.*must equal allocatedAmount/i
      );
    } finally {
      for (const record of verified.entries?.values() ?? []) {
        record.content.fill(0);
      }
      verified.entries?.clear();
    }
  });
});
