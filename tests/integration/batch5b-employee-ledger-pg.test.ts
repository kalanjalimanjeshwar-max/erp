/**
 * CoreERP Batch 5B: Continuous Employee Main Ledger & Expense Claim Routing
 * PostgreSQL 16 Live Integration & Concurrency Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Marks tests as BLOCKED / NOT RUN when integration mode or port 5434 is absent/unreachable.
 * 5. Creates uniquely generated, test-owned fixtures per run and cleans up all owned rows in
 *    explicit foreign-key-safe order.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import type { AuthUser } from '../../src/shared/types.js';
import {
  checkTcpPortReachable,
  disconnectIntegrationClients,
  generateUniqueFixtureIdentifiers,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

describe('PostgreSQL 16 Integration Test: Batch 5B Continuous Employee Main Ledger & Expense Routing', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  let companyId = '';
  let runToken = '';
  let makerUser: AuthUser;
  let checkerUser: AuthUser;
  let submitterUser: AuthUser;
  let assetGroupId = '';
  let liabilityGroupId = '';
  let expenseGroupId = '';
  let bankAccountId = '';
  let bankLedgerId = '';
  let operatingExpenseLedgerId = '';
  let pooledPayrollPayableId = '';

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Batch 5B Employee Main Ledger PostgreSQL 16 integration test',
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
    EncryptionService.init();

    const tokens = generateUniqueFixtureIdentifiers('B5BEMP');
    runToken = tokens.runToken;
    const company = await testPrisma.company.create({
      data: {
        id: tokens.companyId,
        code: tokens.companyCode,
        name: `Batch 5B Test Co ${tokens.runToken}`,
        currency: 'USD',
        timezone: 'UTC',
        fiscalYearStartMonth: 4,
      },
    });
    companyId = company.id;

    const [maker, checker, submitter] = await Promise.all([
      testPrisma.user.create({
        data: {
          companyId,
          email: `b5b-maker-${tokens.runToken}@coreerp.local`,
          fullName: 'Batch5B Maker Admin',
          passwordHash: 'hash',
          role: 'ADMIN',
        },
      }),
      testPrisma.user.create({
        data: {
          companyId,
          email: `b5b-checker-${tokens.runToken}@coreerp.local`,
          fullName: 'Batch5B Checker Admin',
          passwordHash: 'hash',
          role: 'ADMIN',
        },
      }),
      testPrisma.user.create({
        data: {
          companyId,
          email: `b5b-emp-${tokens.runToken}@coreerp.local`,
          fullName: 'Batch5B Employee',
          passwordHash: 'hash',
          role: 'EMPLOYEE',
        },
      }),
    ]);

    makerUser = {
      id: maker.id,
      userId: maker.id,
      companyId,
      email: maker.email,
      fullName: maker.fullName,
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    checkerUser = {
      id: checker.id,
      userId: checker.id,
      companyId,
      email: checker.email,
      fullName: checker.fullName,
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    submitterUser = {
      id: submitter.id,
      userId: submitter.id,
      companyId,
      email: submitter.email,
      fullName: submitter.fullName,
      role: 'EMPLOYEE',
      isActive: true,
      tokenVersion: 1,
    };

    await testPrisma.fiscalPeriod.create({
      data: {
        companyId,
        periodName: 'FY2026-27 Open',
        fiscalYear: 2026,
        periodNumber: 1,
        startDate: new Date('2026-04-01T00:00:00.000Z'),
        endDate: new Date('2027-03-31T00:00:00.000Z'),
        status: 'OPEN',
        isLocked: false,
      },
    });

    const [assetGroup, liabilityGroup, expenseGroup] = await Promise.all([
      testPrisma.accountGroup.create({
        data: { companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
      }),
      testPrisma.accountGroup.create({
        data: { companyId, code: '2000', name: 'Liabilities', rootType: 'LIABILITY' },
      }),
      testPrisma.accountGroup.create({
        data: { companyId, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE' },
      }),
    ]);

    assetGroupId = assetGroup.id;
    liabilityGroupId = liabilityGroup.id;
    expenseGroupId = expenseGroup.id;

    const [bankLedger, opExpLedger, pooledPayable] = await Promise.all([
      testPrisma.accountLedger.create({
        data: {
          companyId,
          groupId: assetGroupId,
          code: '1001',
          name: 'Main Bank GL',
          openingBalance: '100000.0000',
          openingBalanceType: 'DEBIT',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId,
          groupId: expenseGroupId,
          code: '5201',
          name: 'Travel & Operations Expense',
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          paymentClassification: 'OPERATING_EXPENSE',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId,
          groupId: liabilityGroupId,
          code: '2100',
          name: 'Pooled Salaries Payable Control',
          openingBalance: '500.0000',
          openingBalanceType: 'CREDIT',
          paymentClassification: 'EMPLOYEE_PAYABLE',
        },
      }),
    ]);

    bankLedgerId = bankLedger.id;
    operatingExpenseLedgerId = opExpLedger.id;
    pooledPayrollPayableId = pooledPayable.id;

    await testPrisma.companySetting.create({
      data: {
        companyId,
        key: 'PAYROLL_PAYABLE_LEDGER_ID',
        value: pooledPayrollPayableId,
      },
    });

    const bankAcc = await CompanyBankAccountService.createBankAccount(makerUser, {
      bankName: 'Batch5B Operating Bank',
      accountHolderName: company.name,
      accountNumber: '1122334455',
      currency: 'USD',
      isDefault: true,
      ledgerId: bankLedgerId,
    });
    bankAccountId = bankAcc.id;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected && companyId) {
        const db = testPrisma;
        const ownedCleanupErrors = await runOwnedCleanupSteps(
          `batch5b-employee-ledger-pg(${companyId})`,
          [
            {
              label: 'expenseClaimEvent.deleteMany',
              run: () => db.expenseClaimEvent.deleteMany({ where: { companyId } }),
            },
            {
              label: 'expenseClaimLine.deleteMany',
              run: () => db.expenseClaimLine.deleteMany({ where: { companyId } }),
            },
            {
              label: 'expenseClaim.deleteMany',
              run: () => db.expenseClaim.deleteMany({ where: { companyId } }),
            },
            {
              label: 'paymentVoucher.deleteMany',
              run: () => db.paymentVoucher.deleteMany({ where: { companyId } }),
            },
            {
              label: 'employee.deleteMany',
              run: () => db.employee.deleteMany({ where: { companyId } }),
            },
            {
              label: 'journalLine.deleteMany',
              run: () => db.journalLine.deleteMany({ where: { companyId } }),
            },
            {
              label: 'journalEntry.deleteMany',
              run: () => db.journalEntry.deleteMany({ where: { companyId } }),
            },
            {
              label: 'documentNumberSequence.deleteMany',
              run: () => db.documentNumberSequence.deleteMany({ where: { companyId } }),
            },
            {
              label: 'companySetting.deleteMany',
              run: () => db.companySetting.deleteMany({ where: { companyId } }),
            },
            {
              label: 'auditLog.deleteMany',
              run: () => db.auditLog.deleteMany({ where: { companyId } }),
            },
            {
              label: 'companyBankAccount.deleteMany',
              run: () => db.companyBankAccount.deleteMany({ where: { companyId } }),
            },
            {
              label: 'accountLedger.deleteMany',
              run: () => db.accountLedger.deleteMany({ where: { companyId } }),
            },
            {
              label: 'accountGroup.deleteMany',
              run: () => db.accountGroup.deleteMany({ where: { companyId } }),
            },
            {
              label: 'fiscalPeriod.deleteMany',
              run: () => db.fiscalPeriod.deleteMany({ where: { companyId } }),
            },
            {
              label: 'user.deleteMany',
              run: () => db.user.deleteMany({ where: { companyId } }),
            },
            {
              label: 'company.deleteMany',
              run: () => db.company.deleteMany({ where: { id: companyId } }),
            },
          ]
        );
        cleanupErrors.push(...ownedCleanupErrors);
      }
    } finally {
      const disconnectErrors = await disconnectIntegrationClients([
        { label: 'testPrisma', client: testPrisma },
      ]);
      cleanupErrors.push(...disconnectErrors);
      resetPrismaClientForTesting();
    }

    throwIfCleanupErrors(cleanupErrors, 'batch5b-employee-ledger-pg');
  });

  function guardIntegrationReady(ctx: {
    annotate: (msg: string, type?: string) => Promise<unknown>;
    skip: (note?: string) => never;
  }): Promise<PrismaClient> {
    if (blockedReason) {
      console.warn(blockedReason);
      return ctx.annotate(blockedReason, 'blocked').then(() => ctx.skip(blockedReason!));
    }
    if (!isDbConnected || !testPrisma) {
      throw new Error(
        '[INTEGRATION TEST INVARIANT ERROR] Database connection state inconsistent without blockedReason.'
      );
    }
    return Promise.resolve(testPrisma);
  }

  async function createIsolatedEmployeeWithLedger(db: PrismaClient, suffix: string) {
    const ledger = await db.accountLedger.create({
      data: {
        companyId,
        groupId: liabilityGroupId,
        code: `21${suffix}`,
        name: `Employee Main Ledger ${suffix} ${runToken}`,
        openingBalance: '0.0000',
        openingBalanceType: 'CREDIT',
        paymentClassification: 'EMPLOYEE_PAYABLE',
      },
    });
    const employee = await db.employee.create({
      data: {
        companyId,
        employeeCode: `EMP-${suffix}-${runToken.slice(0, 4)}`,
        fullName: `Batch5B Employee ${suffix}`,
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        status: 'ACTIVE',
        ledgerId: ledger.id,
      },
    });
    await db.accountLedger.update({
      where: { id: ledger.id },
      data: { employeeId: employee.id },
    });
    return { employee, ledger };
  }

  it('1. verifies CREDITED_TO_LEDGER enum value, all 5 PaymentVoucher SQL constraints/indexes intact, and negative outstandingBalanceSnapshot persistence', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    const enumRows = await db.$queryRawUnsafe<Array<{ enumlabel: string }>>(
      `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'ExpenseClaimStatus';`
    );
    expect(enumRows.map((r) => r.enumlabel)).toContain('CREDITED_TO_LEDGER');

    const constraints = await db.$queryRawUnsafe<Array<{ conname: string }>>(
      `SELECT conname FROM pg_constraint WHERE conrelid = '"PaymentVoucher"'::regclass AND contype = 'c';`
    );
    const conNames = constraints.map((c) => c.conname);
    expect(conNames).toContain('PaymentVoucher_amount_positive_chk');
    expect(conNames).toContain('PaymentVoucher_settlement_nonneg_chk');
    expect(conNames).toContain('PaymentVoucher_excess_nonneg_chk');

    const indexes = await db.$queryRawUnsafe<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'PaymentVoucher';`
    );
    const idxNames = indexes.map((i) => i.indexname);
    expect(idxNames).toContain('PaymentVoucher_companyId_idempotencyKey_key');
    expect(idxNames).toContain('PaymentVoucher_journalEntryId_unique_not_null');
    expect(idxNames).toContain('PaymentVoucher_reversalJournalEntryId_unique_not_null');

    // Create two consecutive continuous DEBIT salary payments so the second persists a negative outstandingBalanceSnapshot
    const { ledger } = await createIsolatedEmployeeWithLedger(db, '11');

    const pv1 = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-06',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: ledger.id,
      bankAccountId,
      amount: '1200.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Mid-month salary payment 1',
    });
    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pv1.id);
    await PaymentVoucherService.postPaymentVoucher(checkerUser, pv1.id);

    const pv2 = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-07',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: ledger.id,
      bankAccountId,
      amount: '300.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Mid-month salary payment 2 while in DEBIT',
    });
    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pv2.id);
    const posted2 = await PaymentVoucherService.postPaymentVoucher(checkerUser, pv2.id);

    expect(posted2.status).toBe('POSTED');
    expect(posted2.outstandingBalanceSnapshot).toBe('-1200.0000');
    expect(posted2.outstandingBalanceSnapshotType).toBe('DEBIT');
    expect(posted2.settlementAmount).toBe('300.0000');
    expect(posted2.excessAdvanceAmount).toBe('0.0000');
  });

  it('2. serializes concurrent Admin approval on the same MANAGER_APPROVED claim -> single CREDITED_TO_LEDGER and single EXPENSE_AP journal', async (ctx) => {
    const db = await guardIntegrationReady(ctx);
    const { employee, ledger } = await createIsolatedEmployeeWithLedger(db, '22');

    const claim = await db.expenseClaim.create({
      data: {
        companyId,
        claimNumber: `EXP-B5B-RACE-${runToken.slice(0, 6)}`,
        employeeId: employee.id,
        title: 'Concurrent Expense Approval Test',
        originalExpenseDate: new Date('2026-12-05T00:00:00.000Z'),
        currency: 'USD',
        totalAmount: '450.0000',
        status: 'MANAGER_APPROVED',
        managerApprovedById: makerUser.id,
        managerApprovedAt: new Date(),
        lines: {
          create: [
            {
              companyId,
              category: 'TRAVEL',
              description: 'Client travel',
              expenseDate: new Date('2026-12-05T00:00:00.000Z'),
              amount: '450.0000',
              expenseLedgerId: operatingExpenseLedgerId,
            },
          ],
        },
      },
    });

    const results = await Promise.allSettled([
      ExpenseClaimService.reviewAsAccounts(checkerUser, claim.id, { decision: 'APPROVE' }),
      ExpenseClaimService.reviewAsAccounts(checkerUser, claim.id, { decision: 'APPROVE' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const [finalClaim, journals] = await Promise.all([
      db.expenseClaim.findUnique({ where: { id: claim.id } }),
      db.journalEntry.findMany({ where: { companyId, idempotencyKey: `EXPENSE_AP:${claim.id}` } }),
    ]);
    expect(finalClaim?.status).toBe('CREDITED_TO_LEDGER');
    expect(finalClaim?.payableLedgerId).toBe(ledger.id);
    expect(journals).toHaveLength(1);
  });

  it('3. serializes concurrent continuous salary debits + Admin expense approval on the same Employee Main Ledger with exact GL balance', async (ctx) => {
    const db = await guardIntegrationReady(ctx);
    const { employee, ledger } = await createIsolatedEmployeeWithLedger(db, '33');

    const [pvA, pvB, claim] = await Promise.all([
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: ledger.id,
        bankAccountId,
        amount: '1000.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Concurrent salary debit A',
      }),
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: ledger.id,
        bankAccountId,
        amount: '800.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Concurrent salary debit B',
      }),
      db.expenseClaim.create({
        data: {
          companyId,
          claimNumber: `EXP-B5B-CONC-${runToken.slice(0, 6)}`,
          employeeId: employee.id,
          title: 'Concurrent Expense Credit While Debiting',
          originalExpenseDate: new Date('2026-12-06T00:00:00.000Z'),
          currency: 'USD',
          totalAmount: '300.0000',
          status: 'MANAGER_APPROVED',
          managerApprovedById: makerUser.id,
          managerApprovedAt: new Date(),
          lines: {
            create: [
              {
                companyId,
                category: 'MEALS',
                description: 'Client dinner',
                expenseDate: new Date('2026-12-06T00:00:00.000Z'),
                amount: '300.0000',
                expenseLedgerId: operatingExpenseLedgerId,
              },
            ],
          },
        },
      }),
    ]);

    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pvA.id);
    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pvB.id);

    // Execute all three concurrently (2 debits of 1000 + 800, 1 credit of 300 -> exact net -1500.0000 DR)
    const [postA, postB, credited] = await Promise.all([
      PaymentVoucherService.postPaymentVoucher(checkerUser, pvA.id),
      PaymentVoucherService.postPaymentVoucher(checkerUser, pvB.id),
      ExpenseClaimService.reviewAsAccounts(checkerUser, claim.id, { decision: 'APPROVE' }),
    ]);

    expect(postA.status).toBe('POSTED');
    expect(postB.status).toBe('POSTED');
    expect(credited.status).toBe('CREDITED_TO_LEDGER');

    const agg = await db.journalLine.aggregate({
      where: { ledgerId: ledger.id, journal: { companyId, status: 'POSTED' } },
      _sum: { debit: true, credit: true },
    });
    const totalDebit = Number(agg._sum.debit || 0);
    const totalCredit = Number(agg._sum.credit || 0);
    expect(totalDebit).toBeCloseTo(1800, 4);
    expect(totalCredit).toBeCloseTo(300, 4);
    expect(totalCredit - totalDebit).toBeCloseTo(-1500, 4);
  });

  it('4. blocks continuous DEBIT on pooled company-level PAYROLL_PAYABLE_LEDGER_ID under live PostgreSQL 16', async (ctx) => {
    await guardIntegrationReady(ctx);

    // Pooled control ledger has 500.0000 CR opening balance -> paying 900.0000 MUST reject
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: pooledPayrollPayableId,
        bankAccountId,
        amount: '900.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Pooled payroll overpayment attempt',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'POOLED_PAYROLL_DEBIT_NOT_ALLOWED',
    });
  });
});
