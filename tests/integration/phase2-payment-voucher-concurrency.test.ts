/**
 * CoreERP Phase 2: General Payment Voucher PostgreSQL 16 Integration & Concurrency Tests (NEW-7 & RE-AUDIT-7)
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Marks tests as BLOCKED / NOT RUN only when integration mode or port 5434 is absent/unreachable.
 * 5. Creates uniquely generated, test-owned fixtures per run — with isolated per-test ledgers
 *    so every test executes independently in any order or via `.only` — and cleans up all owned
 *    rows in explicit foreign-key-safe order while surfacing any cleanup or disconnect failures.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { CustomerService } from '../../src/server/services/customer.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 2 Payment Voucher Concurrency & Accounting Integrity', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  let companyId = '';
  let runToken = '';
  let makerUser: AuthUser;
  let checkerUser: AuthUser;
  let assetGroupId = '';
  let liabilityGroupId = '';
  let expenseGroupId = '';
  let bankAccountId = '';
  let bankLedgerId = '';
  let vendorAdvanceLedgerId = '';

  beforeAll(async () => {
    // 1. Strictly validate integration mode, unset DATABASE_URL, and dedicated localhost:5434/core_erp_integration_test target
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 2 Payment Voucher PostgreSQL 16 concurrency integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(
        `\n${blockedReason}` +
          '\nTo run live Phase 2 concurrency tests against PostgreSQL 16:' +
          '\n  1. Start container: docker compose --env-file .env.integration-test -f docker-compose.integration-test.yml up -d' +
          '\n  2. Deploy migrations: DATABASE_URL="postgresql://erp_integration_user:<password>@localhost:5434/core_erp_integration_test?schema=public" npx prisma migrate deploy' +
          '\n  3. Run test with COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL set (DATABASE_URL unset)\n'
      );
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

    // 2. Endpoint is reachable: connect and fail closed on any version or database identity mismatch
    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    await testPrisma.$connect();
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    const versionResult = await testPrisma.$queryRawUnsafe<Array<{ version: string }>>(
      'SELECT version();'
    );
    const versionString = versionResult[0]?.version || '';
    if (!/PostgreSQL\s+16\b/i.test(versionString)) {
      throw new Error(
        '[SECURITY FATAL] Integration test requires PostgreSQL major version 16.'
      );
    }

    const dbRows = await testPrisma.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    const actualDbName = dbRows[0]?.db_name;
    if (actualDbName !== INTEGRATION_TEST_DB_NAME) {
      throw new Error(
        `[SECURITY FATAL] Integration client connected to unexpected database "${actualDbName || 'unknown'}". Expected "${INTEGRATION_TEST_DB_NAME}".`
      );
    }

    isDbConnected = true;
    EncryptionService.init();

    // 3. Seed uniquely generated, test-owned tenant fixtures
    const tokens = generateUniqueFixtureIdentifiers('PVCONC');
    runToken = tokens.runToken;
    const company = await testPrisma.company.create({
      data: {
        id: tokens.companyId,
        code: tokens.companyCode,
        name: `PV Concurrency Test Co ${tokens.runToken}`,
        currency: 'USD',
        timezone: 'UTC',
        fiscalYearStartMonth: 4,
      },
    });
    companyId = company.id;

    const [maker, checker] = await Promise.all([
      testPrisma.user.create({
        data: {
          companyId,
          email: `pv-maker-${tokens.runToken}@coreerp.local`,
          fullName: 'PV Maker',
          passwordHash: 'hash',
          role: 'ADMIN',
        },
      }),
      testPrisma.user.create({
        data: {
          companyId,
          email: `pv-checker-${tokens.runToken}@coreerp.local`,
          fullName: 'PV Checker',
          passwordHash: 'hash',
          role: 'ADMIN',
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

    const [bankLedger, advanceLedger] = await Promise.all([
      testPrisma.accountLedger.create({
        data: {
          companyId,
          groupId: assetGroupId,
          code: '1001',
          name: 'Main Bank GL',
          openingBalance: '50000.0000',
          openingBalanceType: 'DEBIT',
        },
      }),
      testPrisma.accountLedger.create({
        data: {
          companyId,
          groupId: assetGroupId,
          code: '1201',
          name: 'Vendor Advance Asset',
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          paymentClassification: 'VENDOR_ADVANCE',
        },
      }),
    ]);

    bankLedgerId = bankLedger.id;
    vendorAdvanceLedgerId = advanceLedger.id;

    const bankAcc = await CompanyBankAccountService.createBankAccount(makerUser, {
      bankName: 'Main Operating Bank',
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
          `phase2-payment-voucher-concurrency(${companyId})`,
          [
            {
              label: 'paymentVoucher.deleteMany',
              run: () => db.paymentVoucher.deleteMany({ where: { companyId } }),
            },
            {
              label: 'payslip.deleteMany',
              run: () => db.payslip.deleteMany({ where: { companyId } }),
            },
            {
              label: 'payrollPeriod.deleteMany',
              run: () => db.payrollPeriod.deleteMany({ where: { companyId } }),
            },
            {
              label: 'customer.deleteMany',
              run: () => db.customer.deleteMany({ where: { companyId } }),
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

    throwIfCleanupErrors(cleanupErrors, 'phase2-payment-voucher-concurrency');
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

  it('serializes concurrent posting attempts on the same APPROVED voucher so at most one JournalEntry is posted', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    // Isolated per-test supplier payable ledger (independent of all other tests)
    const isolatedPayable = await db.accountLedger.create({
      data: {
        companyId,
        groupId: liabilityGroupId,
        code: '2001',
        name: 'Supplier Payable - Single Voucher Race',
        openingBalance: '1000.0000',
        openingBalanceType: 'CREDIT',
        paymentClassification: 'SUPPLIER_PAYABLE',
      },
    });

    const draft = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: isolatedPayable.id,
      bankAccountId,
      amount: '400.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Concurrent post race test',
    });

    await PaymentVoucherService.approvePaymentVoucher(checkerUser, draft.id);

    const results = await Promise.allSettled([
      PaymentVoucherService.postPaymentVoucher(checkerUser, draft.id),
      PaymentVoucherService.postPaymentVoucher(checkerUser, draft.id),
      PaymentVoucherService.postPaymentVoucher(checkerUser, draft.id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);

    const journals = await db.journalEntry.findMany({
      where: { companyId, idempotencyKey: `PV_POST:${draft.id}` },
    });
    expect(journals).toHaveLength(1);
    expect(journals[0].status).toBe('POSTED');
  });

  it('serializes concurrent excess-sensitive postings to an isolated payable ledger and handles reversal atomically', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    // Dedicated isolated payable ledger with exact 600.0000 opening credit balance (RE-AUDIT-7: decoupled from Test 1)
    const isolatedExcessPayable = await db.accountLedger.create({
      data: {
        companyId,
        groupId: liabilityGroupId,
        code: '2002',
        name: 'Supplier Payable - Excess Split Race',
        openingBalance: '600.0000',
        openingBalanceType: 'CREDIT',
        paymentClassification: 'SUPPLIER_PAYABLE',
      },
    });

    const [pvA, pvB] = await Promise.all([
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: isolatedExcessPayable.id,
        advanceLedgerId: vendorAdvanceLedgerId,
        bankAccountId,
        amount: '500.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Concurrent settlement A',
      }),
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: isolatedExcessPayable.id,
        advanceLedgerId: vendorAdvanceLedgerId,
        bankAccountId,
        amount: '500.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Concurrent settlement B',
      }),
    ]);

    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pvA.id);
    await PaymentVoucherService.approvePaymentVoucher(checkerUser, pvB.id);

    const [postedA, postedB] = await Promise.all([
      PaymentVoucherService.postPaymentVoucher(checkerUser, pvA.id),
      PaymentVoucherService.postPaymentVoucher(checkerUser, pvB.id),
    ]);

    // Total payable settled across both concurrent postings must equal 600.0000 and total excess advance must equal 400.0000
    const totalSettled = Number(postedA.settlementAmount) + Number(postedB.settlementAmount);
    const totalExcess = Number(postedA.excessAdvanceAmount) + Number(postedB.excessAdvanceAmount);
    expect(totalSettled).toBeCloseTo(600, 4);
    expect(totalExcess).toBeCloseTo(400, 4);

    // Reversal of postedB restores balance via JournalService.reverseJournal
    const reversedB = await PaymentVoucherService.reversePaymentVoucher(
      checkerUser,
      postedB.id,
      'Reversing duplicate supplier transfer'
    );
    expect(reversedB.status).toBe('REVERSED');
    expect(reversedB.reversalJournalEntryId).toBeTruthy();

    const originalJournal = await JournalService.getJournalById(companyId, postedB.journalEntryId!);
    expect(originalJournal.status).toBe('REVERSED');
  });

  it('NEW-1 live PG16 race: serializes CustomerService.createCustomer (FOR SHARE) vs CompanyBankAccountService.createBankAccount (FOR UPDATE) on the same ASSET ledger', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    const contestedAssetLedger = await db.accountLedger.create({
      data: {
        companyId,
        groupId: assetGroupId,
        code: '1150',
        name: `Contested Asset Ledger ${runToken}`,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
      },
    });

    const results = await Promise.allSettled([
      CustomerService.createCustomer(makerUser, {
        code: `CUST-${runToken.slice(0, 8)}`,
        name: `Race Customer ${runToken}`,
        receivableLedgerId: contestedAssetLedger.id,
      }),
      CompanyBankAccountService.createBankAccount(checkerUser, {
        bankName: `Race Treasury Bank ${runToken}`,
        accountHolderName: 'Race Holder',
        accountNumber: '9988776655',
        currency: 'USD',
        isDefault: false,
        ledgerId: contestedAssetLedger.id,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    // Strictly mutually exclusive: ledger can NEVER be both a Customer AR ledger and a CompanyBankAccount GL
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const [customersOnLedger, banksOnLedger] = await Promise.all([
      db.customer.count({ where: { companyId, receivableLedgerId: contestedAssetLedger.id } }),
      db.companyBankAccount.count({ where: { companyId, ledgerId: contestedAssetLedger.id } }),
    ]);
    expect(customersOnLedger + banksOnLedger).toBe(1);
    expect(customersOnLedger > 0 && banksOnLedger > 0).toBe(false);
  });

  it('NEW-2 live PG16 race: serializes PayrollService.postPeriod vs PayrollService.cancelPeriod on an ACCOUNTS_APPROVED period', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    const [payrollExpLedger, payrollPayLedger, employee] = await Promise.all([
      db.accountLedger.create({
        data: {
          companyId,
          groupId: expenseGroupId,
          code: '5010',
          name: `Salaries & Wages ${runToken}`,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
        },
      }),
      db.accountLedger.create({
        data: {
          companyId,
          groupId: liabilityGroupId,
          code: '2105',
          name: `Salaries Payable ${runToken}`,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
        },
      }),
      db.employee.create({
        data: {
          companyId,
          employeeCode: `EMP-${runToken.slice(0, 8)}`,
          fullName: 'Payroll Race Employee',
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
        },
      }),
    ]);

    const period = await db.payrollPeriod.create({
      data: {
        companyId,
        year: 2026,
        month: 4,
        name: '2026-04 Concurrency Race Payroll',
        startDate: new Date('2026-04-01T00:00:00.000Z'),
        endDate: new Date('2026-04-30T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        processedAt: new Date('2026-05-01T00:00:00.000Z'),
        accountsApprovedAt: new Date('2026-05-02T00:00:00.000Z'),
        accountsApprovedByUserId: makerUser.id,
        createdByUserId: makerUser.id,
      },
    });

    await db.payslip.create({
      data: {
        companyId,
        payrollPeriodId: period.id,
        employeeId: employee.id,
        basicSalary: '5000.0000',
        allowances: '0.0000',
        overtimePay: '0.0000',
        grossSalary: '5000.0000',
        deductions: '0.0000',
        lossOfPayDeduction: '0.0000',
        netSalary: '5000.0000',
        status: 'APPROVED',
      },
    });

    const results = await Promise.allSettled([
      PayrollService.postPeriod(checkerUser, period.id, {
        payrollExpenseLedgerId: payrollExpLedger.id,
        payrollPayableLedgerId: payrollPayLedger.id,
      }),
      PayrollService.cancelPeriod(checkerUser, period.id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const [finalPeriod, payrollJournals] = await Promise.all([
      db.payrollPeriod.findUnique({ where: { id: period.id } }),
      db.journalEntry.findMany({ where: { companyId, idempotencyKey: `PAYROLL-${period.id}` } }),
    ]);

    expect(['POSTED', 'CANCELLED']).toContain(finalPeriod?.status);
    if (finalPeriod?.status === 'POSTED') {
      expect(payrollJournals).toHaveLength(1);
      expect(payrollJournals[0].status).toBe('POSTED');
    } else {
      expect(finalPeriod?.status).toBe('CANCELLED');
      expect(payrollJournals).toHaveLength(0);
    }
  });

  it('NEW-3 live PG16 race: serializes bank account currency update vs APPROVED Payment Voucher posting under CompanyBankAccount FOR UPDATE', async (ctx) => {
    const db = await guardIntegrationReady(ctx);

    const [raceBankLedger, raceExpenseLedger] = await Promise.all([
      db.accountLedger.create({
        data: {
          companyId,
          groupId: assetGroupId,
          code: '1009',
          name: `Currency Race Bank GL ${runToken}`,
          openingBalance: '25000.0000',
          openingBalanceType: 'DEBIT',
        },
      }),
      db.accountLedger.create({
        data: {
          companyId,
          groupId: expenseGroupId,
          code: '5109',
          name: `Office Connectivity Expense ${runToken}`,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          paymentClassification: 'OPERATING_EXPENSE',
        },
      }),
    ]);

    const raceBank = await CompanyBankAccountService.createBankAccount(makerUser, {
      bankName: `Currency Race Bank ${runToken}`,
      accountHolderName: 'Currency Race Holder',
      accountNumber: '5544332211',
      currency: 'USD',
      isDefault: false,
      ledgerId: raceBankLedger.id,
    });

    const voucher = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: raceExpenseLedger.id,
      bankAccountId: raceBank.id,
      amount: '250.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Currency race expense payout',
    });

    await PaymentVoucherService.approvePaymentVoucher(checkerUser, voucher.id);

    const [currencyUpdateResult, postResult] = await Promise.allSettled([
      CompanyBankAccountService.updateBankAccount(makerUser, raceBank.id, { currency: 'EUR' }),
      PaymentVoucherService.postPaymentVoucher(checkerUser, voucher.id),
    ]);

    // Under CompanyBankAccount FOR UPDATE serialization:
    // - If updateBankAccount runs first, it MUST reject with 409 BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS and posting succeeds in USD.
    // - If postPaymentVoucher runs first, posting commits in USD and updateBankAccount may then succeed (0 pending vouchers remain).
    // In NEITHER ordering may a USD voucher be posted against an EUR bank account!
    expect(postResult.status).toBe('fulfilled');

    const [finalBank, finalVoucher, postedJournals] = await Promise.all([
      db.companyBankAccount.findUnique({ where: { id: raceBank.id } }),
      db.paymentVoucher.findUnique({ where: { id: voucher.id } }),
      db.journalEntry.findMany({ where: { companyId, idempotencyKey: `PV_POST:${voucher.id}` } }),
    ]);

    expect(finalVoucher?.status).toBe('POSTED');
    expect(finalVoucher?.currency).toBe('USD');
    expect(postedJournals).toHaveLength(1);

    if (currencyUpdateResult.status === 'rejected') {
      expect((currencyUpdateResult.reason as any)?.statusCode).toBe(409);
      expect((currencyUpdateResult.reason as any)?.code).toBe(
        'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS'
      );
      expect(finalBank?.currency).toBe('USD');
    } else {
      // updateBankAccount ran strictly after postPaymentVoucher committed
      expect(finalBank?.currency).toBe('EUR');
    }
  });
});
