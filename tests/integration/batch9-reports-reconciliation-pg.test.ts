import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  createPrismaClient,
  getPrismaClient,
  prisma,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { FinancialControlReportService } from '../../src/server/services/financial-control-report.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import {
  ReportExportService,
  MAX_PDF_REPORT_EXPORT_ROWS,
  REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
  computeTabularPdfPageCount,
} from '../../src/server/services/report-export.service.js';
import type { AuthUser, JournalSourceModule } from '../../src/shared/types.js';

/**
 * Real PostgreSQL 16 Integration Test Suite:
 * Batch 9 — Reports & Financial Reconciliation (BR-1, BR-2, BR-5, BR-6)
 *
 * Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting
 * localhost:5434/core_erp_integration_test. Skips cleanly when PostgreSQL 16 is unavailable.
 */
describe('PostgreSQL 16 Integration Test: Batch 9 Reports & Reconciliation', () => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim().replace(/^["']|["']$/g, '');
  const isIntegrationMode = process.env.COREERP_INTEGRATION_TEST_MODE === 'true';
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  const createdCompanyIds = new Set<string>();

  const checkPortReachable = (
    host: string,
    port: number,
    timeoutMs = 1000
  ): Promise<{ reachable: boolean; code?: string }> => {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const finish = (result: { reachable: boolean; code?: string }) => {
        if (!settled) {
          settled = true;
          socket.destroy();
          resolve(result);
        }
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish({ reachable: true }));
      socket.once('timeout', () => finish({ reachable: false, code: 'TIMEOUT' }));
      socket.once('error', (err: NodeJS.ErrnoException) =>
        finish({ reachable: false, code: err.code || 'SOCKET_ERROR' })
      );
      socket.connect(port, host);
    });
  };

  const cleanupCompany = async (client: PrismaClient, companyId: string): Promise<string[]> => {
    const steps: Array<{ label: string; run: () => Promise<unknown> }> = [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'receiptAllocation', run: () => client.receiptAllocation.deleteMany({ where: { companyId } }) },
      { label: 'customerReceipt', run: () => client.customerReceipt.deleteMany({ where: { companyId } }) },
      { label: 'invoiceLine', run: () => client.invoiceLine.deleteMany({ where: { invoice: { companyId } } }) },
      { label: 'invoice', run: () => client.invoice.deleteMany({ where: { companyId } }) },
      { label: 'customer', run: () => client.customer.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      { label: 'accountGroup', run: () => client.accountGroup.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ];
    const errors: string[] = [];
    for (const s of steps) {
      try {
        await s.run();
      } catch (err) {
        errors.push(`companyId=${companyId} step=${s.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return errors;
  };

  const assertDatabaseSafety = async (ctx: {
    annotate: (message: string, type?: string) => Promise<unknown>;
    skip: (note?: string) => never;
  }): Promise<PrismaClient> => {
    if (blockedReason) {
      await ctx.annotate(blockedReason, 'blocked');
      ctx.skip(blockedReason);
    }
    if (!isDbConnected || !testPrisma) {
      throw new Error('[INTEGRATION TEST INVARIANT ERROR] Database connection inconsistent.');
    }
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
    expect(getPrismaClient()).toBe(testPrisma);
    const consistency = verifyDatabaseUrlConsistency(testDbUrl!, prisma);
    expect(consistency.consistent).toBe(true);
    return testPrisma;
  };

  beforeAll(async () => {
    if (!isIntegrationMode || !testDbUrl) {
      blockedReason =
        '[BLOCKED / NOT RUN] Batch 9 Reports PG16 integration suite requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL targeting localhost:5434/core_erp_integration_test.';
      return;
    }
    const parsed = new URL(testDbUrl);
    if (
      (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') ||
      (parsed.hostname.toLowerCase() !== 'localhost' && parsed.hostname !== '127.0.0.1') ||
      parsed.port !== '5434' ||
      parsed.pathname.replace(/^\//, '').split('?')[0] !== 'core_erp_integration_test'
    ) {
      throw new Error('[SECURITY FATAL] Unapproved TEST_DATABASE_URL target.');
    }
    const probe = await checkPortReachable(parsed.hostname, 5434);
    if (!probe.reachable) {
      blockedReason = `[BLOCKED / NOT RUN] PostgreSQL 16 unreachable at ${parsed.hostname}:5434 (${probe.code || 'UNREACHABLE'}).`;
      return;
    }
    testPrisma = configureIntegrationPrismaClient(testDbUrl);
    await testPrisma.$connect();
    const versionRows = await testPrisma.$queryRaw<Array<{ version: string }>>`SELECT version() AS version`;
    if (!/PostgreSQL 16\b/.test(versionRows[0]?.version || '')) {
      throw new Error(`Expected PostgreSQL 16, got ${versionRows[0]?.version || 'unknown'}`);
    }
    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected) {
        for (const cid of createdCompanyIds) {
          cleanupErrors.push(...(await cleanupCompany(testPrisma, cid)));
        }
      }
    } finally {
      if (testPrisma) {
        await testPrisma.$disconnect().catch(() => {});
      }
      resetPrismaClientForTesting();
    }
    if (cleanupErrors.length > 0) {
      throw new Error(`Cleanup errors:\n${cleanupErrors.join('\n')}`);
    }
  });

  it('verifies BR-1, BR-2, BR-5 (HTTP 422 mixed currency), Day Book, Supplier Payables, and Read-Only Financial Integrity Diagnostics on PG16', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `B9R-${companyId.slice(0, 8)}`,
        name: 'Batch 9 PG Reports Co',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.user.create({
      data: {
        id: userId,
        companyId,
        email: `b9r-${userId.slice(0, 8)}@coreerp.local`,
        fullName: 'B9 Super Admin',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });

    const grpAsset = crypto.randomUUID();
    const grpLiab = crypto.randomUUID();
    const grpEq = crypto.randomUUID();
    const grpInc = crypto.randomUUID();
    const grpExp = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
        { id: grpLiab, companyId, code: '2000', name: 'Liabilities', rootType: 'LIABILITY' },
        { id: grpEq, companyId, code: '3000', name: 'Equity', rootType: 'EQUITY' },
        { id: grpInc, companyId, code: '4000', name: 'Income', rootType: 'INCOME' },
        { id: grpExp, companyId, code: '5000', name: 'Expense', rootType: 'EXPENSE' },
      ],
    });

    const cashId = crypto.randomUUID();
    const capId = crypto.randomUUID();
    const revId = crypto.randomUUID();
    const expId = crypto.randomUUID();
    const supId = crypto.randomUUID();
    const vadvId = crypto.randomUUID();

    await client.accountLedger.createMany({
      data: [
        { id: cashId, companyId, groupId: grpAsset, code: '1001', name: 'Cash', currency: 'USD', openingBalance: '10000.0000', openingBalanceType: 'DEBIT' },
        { id: capId, companyId, groupId: grpEq, code: '3001', name: 'Capital', currency: 'USD', openingBalance: '10000.0000', openingBalanceType: 'CREDIT' },
        { id: revId, companyId, groupId: grpInc, code: '4001', name: 'Revenue', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'CREDIT' },
        { id: expId, companyId, groupId: grpExp, code: '5001', name: 'Rent', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'DEBIT' },
        { id: supId, companyId, groupId: grpLiab, code: '2101', name: 'Acme Supplier Payable', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'CREDIT', paymentClassification: 'SUPPLIER_PAYABLE' },
        { id: vadvId, companyId, groupId: grpAsset, code: '1251', name: 'Acme Vendor Advance', currency: 'USD', openingBalance: '0.0000', openingBalanceType: 'DEBIT', paymentClassification: 'VENDOR_ADVANCE' },
      ],
    });

    const actor: AuthUser = {
      id: userId,
      userId,
      companyId,
      email: `b9r-${userId.slice(0, 8)}@coreerp.local`,
      fullName: 'B9 Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    // Jan revenue 3000, Feb revenue 2000, Feb supplier bill expense 750, Feb vendor advance 250
    await JournalService.createJournal(actor, {
      entryDate: '2026-01-15',
      narration: 'Jan revenue',
      autoPost: true,
      lines: [
        { ledgerId: cashId, debit: '3000.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '3000.0000' },
      ],
    });
    await JournalService.createJournal(actor, {
      entryDate: '2026-02-10',
      narration: 'Feb revenue',
      autoPost: true,
      lines: [
        { ledgerId: cashId, debit: '2000.0000', credit: '0.0000' },
        { ledgerId: revId, debit: '0.0000', credit: '2000.0000' },
      ],
    });
    await JournalService.createJournal(actor, {
      entryDate: '2026-02-12',
      narration: 'Feb supplier accrual',
      autoPost: true,
      lines: [
        { ledgerId: expId, debit: '750.0000', credit: '0.0000' },
        { ledgerId: supId, debit: '0.0000', credit: '750.0000' },
      ],
    });
    await JournalService.createJournal(actor, {
      entryDate: '2026-02-14',
      narration: 'Feb vendor advance',
      autoPost: true,
      lines: [
        { ledgerId: vadvId, debit: '250.0000', credit: '0.0000' },
        { ledgerId: cashId, debit: '0.0000', credit: '250.0000' },
      ],
    });

    // BR-1: Feb P&L = 2000 - 750 = 1250; Feb BS cumulative profit = 3000 + 1250 = 4250
    const pnl = await AccountingReportService.getProfitAndLoss(companyId, {
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
    });
    expect(pnl.totalIncome).toBe('2000.0000');
    expect(pnl.totalExpense).toBe('750.0000');
    expect(pnl.netProfit).toBe('1250.0000');

    const bs = await AccountingReportService.getBalanceSheet(companyId, { asOfDate: '2026-02-28' });
    expect(bs.isBalanced).toBe(true);
    expect(bs.currentPeriodProfit).toBe('4250.0000');

    // BR-6: Day Book, Supplier Payables, Financial Integrity Diagnostics
    const dayBook = await FinancialControlReportService.getDayBook(companyId, {
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
    });
    expect(dayBook.entryCount).toBe(3);
    expect(dayBook.isBalanced).toBe(true);

    const supReport = await FinancialControlReportService.getSupplierPayables(companyId, {
      asOfDate: '2026-02-28',
    });
    expect(supReport.totalSupplierPayables).toBe('750.0000');
    expect(supReport.totalVendorAdvances).toBe('250.0000');
    expect(supReport.netPayablePosition).toBe('500.0000');

    const integrity = await FinancialControlReportService.getFinancialIntegrityDiagnostics(companyId, {
      asOfDate: '2026-02-28',
    });
    expect(integrity.overallStatus).toBe('PASS');

    // BR-5: Adding a EUR ledger with non-zero balance triggers HTTP 422 on consolidated reports
    await client.accountLedger.create({
      data: {
        id: crypto.randomUUID(),
        companyId,
        groupId: grpAsset,
        code: '1099',
        name: 'EUR Foreign Cash',
        currency: 'EUR',
        openingBalance: '500.0000',
        openingBalanceType: 'DEBIT',
      },
    });
    await expect(
      AccountingReportService.getTrialBalance(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      })
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'MIXED_CURRENCY_CONSOLIDATION_UNSUPPORTED',
    });
  });

  // =========================================================================
  // DEF-06B PG16: Day Book Multi-Module DB Filtering, Pagination & Export Parity
  // =========================================================================
  it('DEF-06B PG16: enforces DB-level sourceModule equivalence across all 7 modules, inclusive boundaries, tenant isolation, stable multi-page traversal, and chunked export parity', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);

    const seedTenant = async (label: string) => {
      const companyId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const short = companyId.slice(0, 8);
      createdCompanyIds.add(companyId);

      await client.company.create({
        data: {
          id: companyId,
          code: `D6B-${short}`,
          name: `DEF-06B ${label}`,
          currency: 'USD',
          timezone: 'UTC',
        },
      });
      await client.user.create({
        data: {
          id: userId,
          companyId,
          email: `sa-${short}@def06b.local`,
          fullName: `DEF-06B Admin ${label}`,
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'SUPER_ADMIN',
          isActive: true,
        },
      });

      const grpAsset = crypto.randomUUID();
      const grpIncome = crypto.randomUUID();
      await client.accountGroup.createMany({
        data: [
          { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
          { id: grpIncome, companyId, code: '4000', name: 'Income', rootType: 'INCOME' },
        ],
      });

      const cashId = crypto.randomUUID();
      const revId = crypto.randomUUID();
      await client.accountLedger.createMany({
        data: [
          {
            id: cashId,
            companyId,
            groupId: grpAsset,
            code: '1001',
            name: 'Cash',
            currency: 'USD',
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
          },
          {
            id: revId,
            companyId,
            groupId: grpIncome,
            code: '4001',
            name: 'Revenue',
            currency: 'USD',
            openingBalance: '0.0000',
            openingBalanceType: 'CREDIT',
          },
        ],
      });

      const actor: AuthUser = {
        id: userId,
        userId,
        companyId,
        email: `sa-${short}@def06b.local`,
        fullName: `DEF-06B Admin ${label}`,
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      };
      return { companyId, userId, cashId, revId, actor };
    };

    const tenantA = await seedTenant('TenantA');
    const tenantB = await seedTenant('TenantB');

    const createJournalWithLines = async (
      t: Awaited<ReturnType<typeof seedTenant>>,
      params: {
        voucherNumber: string;
        entryDate: string;
        amount: string;
        status?: 'DRAFT' | 'POSTED' | 'REVERSED';
        idempotencyKey?: string | null;
        narration?: string;
      }
    ) => {
      return client.journalEntry.create({
        data: {
          companyId: t.companyId,
          voucherNumber: params.voucherNumber,
          entryDate: new Date(`${params.entryDate}T00:00:00.000Z`),
          narration: params.narration ?? `Entry ${params.voucherNumber}`,
          status: params.status ?? 'POSTED',
          idempotencyKey: params.idempotencyKey ?? null,
          totalDebit: params.amount,
          totalCredit: params.amount,
          postedAt: (params.status ?? 'POSTED') === 'DRAFT' ? null : new Date(`${params.entryDate}T12:00:00.000Z`),
          postedByUserId: (params.status ?? 'POSTED') === 'DRAFT' ? null : t.userId,
          createdByUserId: t.userId,
          lines: {
            create: [
              {
                companyId: t.companyId,
                ledgerId: t.cashId,
                lineNumber: 1,
                debit: params.amount,
                credit: '0.0000',
                description: `Dr ${params.voucherNumber}`,
              },
              {
                companyId: t.companyId,
                ledgerId: t.revId,
                lineNumber: 2,
                debit: '0.0000',
                credit: params.amount,
                description: `Cr ${params.voucherNumber}`,
              },
            ],
          },
        },
      });
    };

    // Seed 29 effective journals in Tenant A across [2026-03-01 .. 2026-03-31] covering ALL 7 modules:
    //  - 4 CONTRA (including 1 CV- entry that ALSO links to an Invoice to prove CONTRA > INVOICE precedence)
    //  - 4 PAYMENT_VOUCHER (via PV_POST: prefix)
    //  - 4 EXPENSE_CLAIM (2 EXPENSE_AP: + 2 EXPENSE_PAY:)
    //  - 4 INVOICE (2 INVOICE_ISSUE: + 2 linked Invoice rows)
    //  - 4 RECEIPT (2 RECEIPT:/RECEIPT_ID: + 2 linked CustomerReceipt rows)
    //  - 4 PAYROLL (via PAYROLL- prefix)
    //  - 5 MANUAL (3 with idempotencyKey=NULL + 1 with custom key + 1 REVERSED)
    // Plus 1 DRAFT inside range & 2 POSTED outside range (2026-02-28 and 2026-04-01).
    const customerA = await client.customer.create({
      data: {
        companyId: tenantA.companyId,
        code: 'CUST-06B',
        name: 'DEF-06B Customer',
        currency: 'USD',
      },
    });

    const specs: Array<{
      voucherNumber: string;
      entryDate: string;
      amount: string;
      status?: 'DRAFT' | 'POSTED' | 'REVERSED';
      idempotencyKey?: string | null;
      linkInvoice?: boolean;
      linkReceipt?: boolean;
    }> = [
      // Boundary startDate (2026-03-01)
      { voucherNumber: 'CV-2026-0001', entryDate: '2026-03-01', amount: '100.0000', linkInvoice: true }, // CONTRA > INVOICE
      { voucherNumber: 'CV-2026-0002', entryDate: '2026-03-02', amount: '110.0000' },
      { voucherNumber: 'CV-2026-0003', entryDate: '2026-03-03', amount: '120.0000' },
      { voucherNumber: 'CV-2026-0004', entryDate: '2026-03-04', amount: '130.0000' },
      { voucherNumber: 'JV-2026-0005', entryDate: '2026-03-05', amount: '140.0000', idempotencyKey: 'PV_POST:1' },
      { voucherNumber: 'JV-2026-0006', entryDate: '2026-03-06', amount: '150.0000', idempotencyKey: 'PV_POST:2' },
      { voucherNumber: 'JV-2026-0007', entryDate: '2026-03-07', amount: '160.0000', idempotencyKey: 'PV_POST:3' },
      { voucherNumber: 'JV-2026-0008', entryDate: '2026-03-08', amount: '170.0000', idempotencyKey: 'PV_POST:4' },
      { voucherNumber: 'JV-2026-0009', entryDate: '2026-03-09', amount: '180.0000', idempotencyKey: 'EXPENSE_AP:1' },
      { voucherNumber: 'JV-2026-0010', entryDate: '2026-03-10', amount: '190.0000', idempotencyKey: 'EXPENSE_PAY:2' },
      { voucherNumber: 'JV-2026-0011', entryDate: '2026-03-10', amount: '200.0000', idempotencyKey: 'EXPENSE_AP:3' },
      { voucherNumber: 'JV-2026-0012', entryDate: '2026-03-10', amount: '210.0000', idempotencyKey: 'EXPENSE_PAY:4' },
      { voucherNumber: 'JV-2026-0013', entryDate: '2026-03-13', amount: '220.0000', idempotencyKey: 'INVOICE_ISSUE:1' },
      { voucherNumber: 'JV-2026-0014', entryDate: '2026-03-14', amount: '230.0000', idempotencyKey: 'INVOICE_ISSUE:2' },
      { voucherNumber: 'JV-2026-0015', entryDate: '2026-03-15', amount: '240.0000', linkInvoice: true },
      { voucherNumber: 'JV-2026-0016', entryDate: '2026-03-16', amount: '250.0000', linkInvoice: true },
      { voucherNumber: 'JV-2026-0017', entryDate: '2026-03-17', amount: '260.0000', idempotencyKey: 'RECEIPT:1' },
      { voucherNumber: 'JV-2026-0018', entryDate: '2026-03-18', amount: '270.0000', idempotencyKey: 'RECEIPT_ID:2' },
      { voucherNumber: 'JV-2026-0019', entryDate: '2026-03-19', amount: '280.0000', linkReceipt: true },
      { voucherNumber: 'JV-2026-0020', entryDate: '2026-03-20', amount: '290.0000', linkReceipt: true },
      { voucherNumber: 'JV-2026-0021', entryDate: '2026-03-21', amount: '300.0000', idempotencyKey: 'PAYROLL-1' },
      { voucherNumber: 'JV-2026-0022', entryDate: '2026-03-22', amount: '310.0000', idempotencyKey: 'PAYROLL-2' },
      { voucherNumber: 'JV-2026-0023', entryDate: '2026-03-23', amount: '320.0000', idempotencyKey: 'PAYROLL-3' },
      { voucherNumber: 'JV-2026-0024', entryDate: '2026-03-24', amount: '330.0000', idempotencyKey: 'PAYROLL-4' },
      { voucherNumber: 'JV-2026-0025', entryDate: '2026-03-25', amount: '340.0000', idempotencyKey: null },
      { voucherNumber: 'JV-2026-0026', entryDate: '2026-03-26', amount: '350.0000', idempotencyKey: null },
      { voucherNumber: 'JV-2026-0027', entryDate: '2026-03-27', amount: '360.0000', idempotencyKey: 'CUSTOM-MANUAL-KEY' },
      { voucherNumber: 'JV-2026-0028', entryDate: '2026-03-28', amount: '370.0000', idempotencyKey: null, status: 'REVERSED' },
      // Boundary endDate (2026-03-31)
      { voucherNumber: 'JV-2026-0029', entryDate: '2026-03-31', amount: '380.0000', idempotencyKey: null },
    ];

    let invSeq = 1;
    let rcpSeq = 1;
    for (const s of specs) {
      const je = await createJournalWithLines(tenantA, s);
      if (s.linkInvoice) {
        await client.invoice.create({
          data: {
            companyId: tenantA.companyId,
            customerId: customerA.id,
            customerName: customerA.name,
            invoiceNumber: `INV-06B-${invSeq++}`,
            invoiceDate: new Date(`${s.entryDate}T00:00:00.000Z`),
            dueDate: new Date(`${s.entryDate}T00:00:00.000Z`),
            currency: 'USD',
            subtotal: s.amount,
            taxTotal: '0.0000',
            total: s.amount,
            balanceDue: s.amount,
            status: 'ISSUED',
            journalEntryId: je.id,
            createdByUserId: tenantA.userId,
          },
        });
      }
      if (s.linkReceipt) {
        await client.customerReceipt.create({
          data: {
            companyId: tenantA.companyId,
            customerId: customerA.id,
            receiptNumber: `RCP-06B-${rcpSeq++}`,
            receiptDate: new Date(`${s.entryDate}T00:00:00.000Z`),
            amount: s.amount,
            paymentMethod: 'CASH',
            receivingLedgerId: tenantA.cashId,
            receivableLedgerId: tenantA.revId,
            status: 'POSTED',
            journalEntryId: je.id,
            createdByUserId: tenantA.userId,
          },
        });
      }
    }

    // Out-of-range & non-effective records in Tenant A (MUST be excluded)
    await createJournalWithLines(tenantA, {
      voucherNumber: 'JV-2026-BEFORE',
      entryDate: '2026-02-28',
      amount: '999.0000',
    });
    await createJournalWithLines(tenantA, {
      voucherNumber: 'JV-2026-AFTER',
      entryDate: '2026-04-01',
      amount: '999.0000',
    });
    await createJournalWithLines(tenantA, {
      voucherNumber: 'JV-2026-DRAFT',
      entryDate: '2026-03-15',
      amount: '999.0000',
      status: 'DRAFT',
    });

    // Tenant B records in identical date range (MUST remain strictly isolated)
    await createJournalWithLines(tenantB, {
      voucherNumber: 'JV-B-0001',
      entryDate: '2026-03-15',
      amount: '5555.0000',
      idempotencyKey: null,
    });
    await createJournalWithLines(tenantB, {
      voucherNumber: 'CV-B-0001',
      entryDate: '2026-03-15',
      amount: '6666.0000',
    });

    // 1. Full baseline check (29 entries, 58 lines, exact boundaries & tenant isolation)
    const full = await FinancialControlReportService.getDayBook(tenantA.companyId, {
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      page: 1,
      limit: 100,
    });
    expect(full.entryCount).toBe(29);
    expect(full.lineCount).toBe(58);
    expect(full.entries).toHaveLength(29);
    expect(full.isBalanced).toBe(true);
    expect(full.totalDebit).toBe('6960.0000');
    expect(full.totalCredit).toBe('6960.0000');
    expect(full.entries.some((e) => e.voucherNumber.includes('BEFORE') || e.voucherNumber.includes('AFTER') || e.voucherNumber.includes('DRAFT') || e.voucherNumber.startsWith('JV-B-') || e.voucherNumber.startsWith('CV-B-'))).toBe(false);

    // 2. 100% equivalence across ALL 7 sourceModule DB filters vs deriveSourceModule()
    const allModules: JournalSourceModule[] = [
      'CONTRA',
      'PAYMENT_VOUCHER',
      'EXPENSE_CLAIM',
      'INVOICE',
      'RECEIPT',
      'PAYROLL',
      'MANUAL',
    ];
    let sumModuleEntries = 0;
    for (const mod of allModules) {
      const filtered = await FinancialControlReportService.getDayBook(tenantA.companyId, {
        fromDate: '2026-03-01',
        toDate: '2026-03-31',
        sourceModule: mod,
        page: 1,
        limit: 100,
      });
      const expectedEntries = full.entries.filter((e) => e.sourceModule === mod);
      expect(filtered.entryCount).toBe(expectedEntries.length);
      expect(filtered.entries.map((e) => e.journalId)).toEqual(expectedEntries.map((e) => e.journalId));
      expect(filtered.lineCount).toBe(expectedEntries.reduce((acc, e) => acc + e.lines.length, 0));
      sumModuleEntries += filtered.entryCount;
    }
    // Partition property: sum across all 7 disjoint modules equals total entryCount (29)
    expect(sumModuleEntries).toBe(29);

    // 3. Multi-page traversal (limit = 7 -> 5 pages: 7, 7, 7, 7, 1) with zero gaps/duplicates & stable order
    const collectedIds: string[] = [];
    const collectedOrderKeys: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const pg = await FinancialControlReportService.getDayBook(tenantA.companyId, {
        fromDate: '2026-03-01',
        toDate: '2026-03-31',
        page,
        limit: 7,
      });
      // Full-period KPIs remain identical on every page
      expect(pg.entryCount).toBe(29);
      expect(pg.lineCount).toBe(58);
      expect(pg.totalDebit).toBe('6960.0000');
      expect(pg.totalCredit).toBe('6960.0000');
      expect(pg.isBalanced).toBe(true);
      expect(pg.pagination).toEqual({
        page,
        limit: 7,
        totalEntries: 29,
        totalPages: 5,
        hasMore: page < 5,
      });
      expect(pg.entries).toHaveLength(page < 5 ? 7 : 1);
      for (const e of pg.entries) {
        collectedIds.push(e.journalId);
        collectedOrderKeys.push(`${e.entryDate}|${e.voucherNumber}|${e.journalId}`);
      }
    }
    expect(new Set(collectedIds).size).toBe(29);
    expect(collectedIds).toEqual(full.entries.map((e) => e.journalId));
    expect(collectedOrderKeys).toEqual([...collectedOrderKeys].sort());

    // 4. Chunked export parity & pre-hydration 413 cap enforcement on real PostgreSQL 16
    const chunkedExport = await FinancialControlReportService.getDayBookForExport(
      tenantA.companyId,
      { fromDate: '2026-03-01', toDate: '2026-03-31' },
      { chunkSize: 8, maxRows: 50_000 }
    );
    expect(chunkedExport.entryCount).toBe(29);
    expect(chunkedExport.lineCount).toBe(58);
    expect(chunkedExport.entries.map((e) => e.journalId)).toEqual(full.entries.map((e) => e.journalId));
    expect(chunkedExport.totalDebit).toBe('6960.0000');

    // Pre-hydration 413 cap: maxRows = 57 rejects 58-line export without calling journalEntry.findMany
    const findManySpy = vi.spyOn(client.journalEntry, 'findMany');
    try {
      await expect(
        FinancialControlReportService.getDayBookForExport(
          tenantA.companyId,
          { fromDate: '2026-03-01', toDate: '2026-03-31' },
          { maxRows: 57 }
        )
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
      expect(findManySpy).not.toHaveBeenCalled();
    } finally {
      findManySpy.mockRestore();
    }

    // Complete CSV, XLSX, and PDF exports via ReportExportService match all 58 lines
    const csvExp = await ReportExportService.exportReport(tenantA.actor, 'day-book', {
      format: 'csv',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
    });
    expect(csvExp.rowCount).toBe(58);
    expect(csvExp.buffer.toString('utf8')).toContain('6960.0000');

    const xlsxExp = await ReportExportService.exportReport(tenantA.actor, 'day-book', {
      format: 'xlsx',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
    });
    expect(xlsxExp.rowCount).toBe(58);
    expect(xlsxExp.buffer[0]).toBe(0x50);

    const pdfExp = await ReportExportService.exportReport(tenantA.actor, 'day-book', {
      format: 'pdf',
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
    });
    expect(pdfExp.rowCount).toBe(58);
    expect(pdfExp.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });

  // =========================================================================
  // DEF-06C PG16: Shared RepeatableRead Snapshot Consistency & SAVEPOINT Recovery
  // =========================================================================
  it('DEF-06C PG16: executes all six diagnostic checks inside one RepeatableRead snapshot immune to concurrent writes on an independent connection with strict tenant isolation', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);

    const seedBalancedTenant = async (label: string) => {
      const companyId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const short = companyId.slice(0, 8);
      createdCompanyIds.add(companyId);

      await client.company.create({
        data: {
          id: companyId,
          code: `D6C-${short}`,
          name: `DEF-06C ${label}`,
          currency: 'USD',
          timezone: 'UTC',
        },
      });
      await client.user.create({
        data: {
          id: userId,
          companyId,
          email: `sa-${short}@def06c.local`,
          passwordHash: 'not-used-in-service-test',
          fullName: `DEF-06C Admin ${label}`,
          role: 'SUPER_ADMIN',
          isActive: true,
        },
      });

      const grpAsset = crypto.randomUUID();
      const grpEquity = crypto.randomUUID();
      const grpIncome = crypto.randomUUID();
      await client.accountGroup.createMany({
        data: [
          { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
          { id: grpEquity, companyId, code: '3000', name: 'Equity', rootType: 'EQUITY' },
          { id: grpIncome, companyId, code: '4000', name: 'Income', rootType: 'INCOME' },
        ],
      });

      const cashId = crypto.randomUUID();
      const arId = crypto.randomUUID();
      const capId = crypto.randomUUID();
      const revId = crypto.randomUUID();
      await client.accountLedger.createMany({
        data: [
          {
            id: cashId,
            companyId,
            groupId: grpAsset,
            code: '1001',
            name: 'Cash',
            currency: 'USD',
            openingBalance: '1000.0000',
            openingBalanceType: 'DEBIT',
          },
          {
            id: arId,
            companyId,
            groupId: grpAsset,
            code: '1100',
            name: 'Accounts Receivable',
            currency: 'USD',
            openingBalance: '0.0000',
            openingBalanceType: 'DEBIT',
          },
          {
            id: capId,
            companyId,
            groupId: grpEquity,
            code: '3001',
            name: 'Capital',
            currency: 'USD',
            openingBalance: '1000.0000',
            openingBalanceType: 'CREDIT',
          },
          {
            id: revId,
            companyId,
            groupId: grpIncome,
            code: '4001',
            name: 'Sales Revenue',
            currency: 'USD',
            openingBalance: '0.0000',
            openingBalanceType: 'CREDIT',
          },
        ],
      });

      await client.companySetting.create({
        data: {
          companyId,
          key: 'DEFAULT_RECEIVABLES_LEDGER_ID',
          value: arId,
        },
      });

      const customer = await client.customer.create({
        data: {
          companyId,
          code: `CUST-${short}`,
          name: `Customer ${label}`,
          currency: 'USD',
          receivableLedgerId: arId,
        },
      });

      // Seed 1 balanced AR invoice + linked GL journal (AR subledger = 250.0000 == AR GL = 250.0000)
      const invJournal = await client.journalEntry.create({
        data: {
          companyId,
          voucherNumber: `JV-06C-${short}-1`,
          entryDate: new Date('2026-03-10T00:00:00.000Z'),
          narration: 'Initial reconciled AR invoice',
          status: 'POSTED',
          totalDebit: '250.0000',
          totalCredit: '250.0000',
          postedAt: new Date('2026-03-10T12:00:00.000Z'),
          postedByUserId: userId,
          createdByUserId: userId,
          lines: {
            create: [
              {
                companyId,
                ledgerId: arId,
                lineNumber: 1,
                debit: '250.0000',
                credit: '0.0000',
                description: 'Dr AR',
              },
              {
                companyId,
                ledgerId: revId,
                lineNumber: 2,
                debit: '0.0000',
                credit: '250.0000',
                description: 'Cr Revenue',
              },
            ],
          },
        },
      });

      await client.invoice.create({
        data: {
          companyId,
          customerId: customer.id,
          customerName: customer.name,
          invoiceNumber: `INV-06C-${short}-1`,
          invoiceDate: new Date('2026-03-10T00:00:00.000Z'),
          dueDate: new Date('2026-04-10T00:00:00.000Z'),
          currency: 'USD',
          subtotal: '250.0000',
          taxTotal: '0.0000',
          total: '250.0000',
          balanceDue: '250.0000',
          status: 'ISSUED',
          journalEntryId: invJournal.id,
          createdByUserId: userId,
        },
      });

      // Seed 1 clean non-overlapping FiscalPeriod
      await client.fiscalPeriod.create({
        data: {
          companyId,
          periodName: 'Mar 2026',
          fiscalYear: 2026,
          periodNumber: 3,
          startDate: new Date('2026-03-01T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
          status: 'OPEN',
        },
      });

      return { companyId, userId, grpAsset, cashId, arId, revId, customer };
    };

    const tenantA = await seedBalancedTenant('TenantA');
    const tenantB = await seedBalancedTenant('TenantB');
    const concurrentWriter = createPrismaClient(testDbUrl!);

    // Pause diagnostics AFTER Check 1 acquires the PostgreSQL 16 RepeatableRead snapshot,
    // immediately before Check 2 executes, and commit concurrent anomalies on an independent connection.
    const originalValidateOpeningBalances =
      AccountingReportService.validateOpeningBalances.bind(AccountingReportService);
    let concurrentWritesCommitted = false;
    let receivedTxClientDifferentFromGlobal = false;

    const validateSpy = vi
      .spyOn(AccountingReportService, 'validateOpeningBalances')
      .mockImplementation(async (cid, db) => {
        if (cid === tenantA.companyId && !concurrentWritesCommitted) {
          receivedTxClientDifferentFromGlobal = Boolean(db && db !== prisma);

          // Commit concurrent anomalies across Checks 1, 2, 3, 4, 5, 6 on independent PG16 connection
          await concurrentWriter.journalEntry.create({
            data: {
              companyId: tenantA.companyId,
              voucherNumber: 'JV-06C-CONCURRENT-UNBAL',
              entryDate: new Date('2026-03-15T00:00:00.000Z'),
              narration: 'Concurrent unbalanced journal committed mid-diagnostics',
              status: 'POSTED',
              totalDebit: '900.0000',
              totalCredit: '800.0000',
              postedAt: new Date('2026-03-15T12:00:00.000Z'),
              postedByUserId: tenantA.userId,
              createdByUserId: tenantA.userId,
              lines: {
                create: [
                  {
                    companyId: tenantA.companyId,
                    ledgerId: tenantA.cashId,
                    lineNumber: 1,
                    debit: '900.0000',
                    credit: '0.0000',
                    description: 'Dr Cash',
                  },
                  {
                    companyId: tenantA.companyId,
                    ledgerId: tenantA.revId,
                    lineNumber: 2,
                    debit: '0.0000',
                    credit: '800.0000',
                    description: 'Cr Rev',
                  },
                ],
              },
            },
          });

          // Check 2 anomaly: unbalance Cash opening balance
          await concurrentWriter.accountLedger.update({
            where: { id: tenantA.cashId },
            data: { openingBalance: '1500.0000' },
          });

          // Check 3 + Check 4 anomalies: orphaned issued invoice & orphaned posted receipt
          await concurrentWriter.invoice.create({
            data: {
              companyId: tenantA.companyId,
              customerId: tenantA.customer.id,
              customerName: tenantA.customer.name,
              invoiceNumber: 'INV-06C-ORPHAN-MID',
              invoiceDate: new Date('2026-03-15T00:00:00.000Z'),
              dueDate: new Date('2026-04-15T00:00:00.000Z'),
              currency: 'USD',
              subtotal: '400.0000',
              taxTotal: '0.0000',
              total: '400.0000',
              balanceDue: '400.0000',
              status: 'ISSUED',
              journalEntryId: null,
              createdByUserId: tenantA.userId,
            },
          });

          await concurrentWriter.customerReceipt.create({
            data: {
              companyId: tenantA.companyId,
              customerId: tenantA.customer.id,
              receiptNumber: 'RCP-06C-ORPHAN-MID',
              receiptDate: new Date('2026-03-16T00:00:00.000Z'),
              amount: '150.0000',
              paymentMethod: 'CASH',
              receivingLedgerId: tenantA.cashId,
              receivableLedgerId: tenantA.arId,
              status: 'POSTED',
              journalEntryId: null,
              createdByUserId: tenantA.userId,
            },
          });

          // Check 5 anomaly: active foreign-currency ledger
          await concurrentWriter.accountLedger.create({
            data: {
              companyId: tenantA.companyId,
              groupId: tenantA.grpAsset,
              code: '1099',
              name: 'EUR Foreign Cash',
              currency: 'EUR',
              isActive: true,
              openingBalance: '0.0000',
              openingBalanceType: 'DEBIT',
            },
          });

          // Check 6 anomaly: overlapping fiscal period
          await concurrentWriter.fiscalPeriod.create({
            data: {
              companyId: tenantA.companyId,
              periodName: 'Mar-Apr Overlap 2026',
              fiscalYear: 2026,
              periodNumber: 4,
              startDate: new Date('2026-03-15T00:00:00.000Z'),
              endDate: new Date('2026-04-15T00:00:00.000Z'),
              status: 'OPEN',
            },
          });

          concurrentWritesCommitted = true;
        }
        return originalValidateOpeningBalances(cid, db);
      });

    try {
      const snapshotReport = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        tenantA.companyId,
        { asOfDate: '2026-03-31' }
      );

      expect(concurrentWritesCommitted).toBe(true);
      expect(receivedTxClientDifferentFromGlobal).toBe(true);

      // Every single check in the in-flight diagnostics MUST observe the pre-commit MVCC snapshot
      expect(snapshotReport.overallStatus).toBe('PASS');
      for (const code of [
        'UNBALANCED_JOURNALS',
        'OPENING_BALANCE_EQUILIBRIUM',
        'ORPHANED_SUBLEDGER_POSTINGS',
        'AR_SUBLEDGER_GL_RECONCILIATION',
        'SINGLE_CURRENCY_CONSOLIDATION',
        'FISCAL_PERIOD_OVERLAP',
      ]) {
        const chk = snapshotReport.checks.find((c) => c.code === code);
        expect(chk?.status).toBe('PASS');
        expect(chk?.count).toBe(0);
      }

      // A subsequent fresh diagnostics call on Tenant A sees all newly committed anomalies
      const postCommitReport = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        tenantA.companyId,
        { asOfDate: '2026-03-31' }
      );
      expect(postCommitReport.overallStatus).toBe('FAIL');
      expect(postCommitReport.checks.find((c) => c.code === 'UNBALANCED_JOURNALS')).toMatchObject({
        status: 'FAIL',
        count: 1,
      });
      expect(
        postCommitReport.checks.find((c) => c.code === 'OPENING_BALANCE_EQUILIBRIUM')
      ).toMatchObject({
        status: 'FAIL',
        count: 1,
      });
      expect(
        postCommitReport.checks.find((c) => c.code === 'ORPHANED_SUBLEDGER_POSTINGS')
      ).toMatchObject({
        status: 'FAIL',
        count: 2,
      });
      expect(
        postCommitReport.checks.find((c) => c.code === 'AR_SUBLEDGER_GL_RECONCILIATION')
      ).toMatchObject({
        status: 'WARN',
        count: 1,
      });
      expect(
        postCommitReport.checks.find((c) => c.code === 'SINGLE_CURRENCY_CONSOLIDATION')
      ).toMatchObject({
        status: 'WARN',
        count: 1,
      });
      expect(postCommitReport.checks.find((c) => c.code === 'FISCAL_PERIOD_OVERLAP')).toMatchObject(
        {
          status: 'FAIL',
          count: 1,
        }
      );

      // Strict tenant isolation: Tenant B remains completely unaffected by Tenant A's anomalies
      const tenantBReport = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        tenantB.companyId,
        { asOfDate: '2026-03-31' }
      );
      expect(tenantBReport.overallStatus).toBe('PASS');
      expect(tenantBReport.checks.every((c) => c.status === 'PASS' && c.count === 0)).toBe(true);
    } finally {
      validateSpy.mockRestore();
      await concurrentWriter.$disconnect();
    }
  });

  it('DEF-06C PG16: recovers from a genuine PostgreSQL statement error inside Check 4 via SAVEPOINT without 25P02 so Checks 5 and 6 succeed on the same RepeatableRead transaction', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);

    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const short = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `D6CS-${short}`,
        name: 'DEF-06C Savepoint Tenant',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.user.create({
      data: {
        id: userId,
        companyId,
        email: `sa-${short}@def06csp.local`,
        passwordHash: 'not-used-in-service-test',
        fullName: 'DEF-06C Savepoint Admin',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });

    const grpAsset = crypto.randomUUID();
    const grpEquity = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
        { id: grpEquity, companyId, code: '3000', name: 'Equity', rootType: 'EQUITY' },
      ],
    });

    await client.accountLedger.createMany({
      data: [
        {
          companyId,
          groupId: grpAsset,
          code: '1001',
          name: 'Cash',
          currency: 'USD',
          isActive: true,
          openingBalance: '500.0000',
          openingBalanceType: 'DEBIT',
        },
        {
          companyId,
          groupId: grpEquity,
          code: '3001',
          name: 'Capital',
          currency: 'USD',
          isActive: true,
          openingBalance: '500.0000',
          openingBalanceType: 'CREDIT',
        },
        // Check 5 anomaly: EUR ledger to prove Check 5 executes real PG16 SQL after Check 4 rollback
        {
          companyId,
          groupId: grpAsset,
          code: '1099',
          name: 'EUR Bank Account',
          currency: 'EUR',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
        },
      ],
    });

    // Check 6 anomaly: overlapping fiscal periods to prove Check 6 executes real PG16 SQL after Check 4 rollback
    await client.fiscalPeriod.createMany({
      data: [
        {
          companyId,
          periodName: 'Mar 2026',
          fiscalYear: 2026,
          periodNumber: 3,
          startDate: new Date('2026-03-01T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
          status: 'OPEN',
        },
        {
          companyId,
          periodName: 'Overlap Mar-Apr 2026',
          fiscalYear: 2026,
          periodNumber: 4,
          startDate: new Date('2026-03-20T00:00:00.000Z'),
          endDate: new Date('2026-04-30T00:00:00.000Z'),
          status: 'OPEN',
        },
      ],
    });

    // Induce a genuine PostgreSQL 16 SQLSTATE 22P02 error INSIDE Check 4's active SAVEPOINT
    const arHelperSpy = vi
      .spyOn(FinancialControlReportService as any, 'computeCustomerReceivablesAging')
      .mockImplementationOnce(async (txDb: any) => {
        await txDb.$queryRawUnsafe(`SELECT 'not-a-valid-uuid'::uuid`);
        throw new Error('Expected PostgreSQL 16 to reject invalid uuid syntax');
      });

    try {
      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        companyId,
        { asOfDate: '2026-03-31' }
      );

      // Must NOT fail with PostgreSQL 25P02; Checks 1-3 PASS, Check 4 WARN, Check 5 WARN, Check 6 FAIL
      expect(report.overallStatus).toBe('FAIL');
      expect(report.checks.find((c) => c.code === 'UNBALANCED_JOURNALS')?.status).toBe('PASS');
      expect(report.checks.find((c) => c.code === 'OPENING_BALANCE_EQUILIBRIUM')?.status).toBe(
        'PASS'
      );
      expect(report.checks.find((c) => c.code === 'ORPHANED_SUBLEDGER_POSTINGS')?.status).toBe(
        'PASS'
      );
      expect(report.checks.find((c) => c.code === 'AR_SUBLEDGER_GL_RECONCILIATION')).toEqual({
        code: 'AR_SUBLEDGER_GL_RECONCILIATION',
        title: 'Accounts Receivable Subledger vs. GL Reconciliation',
        status: 'WARN',
        summary: 'Unable to evaluate AR reconciliation due to incomplete AR configuration.',
        count: 1,
        details: [],
      });
      expect(report.checks.find((c) => c.code === 'SINGLE_CURRENCY_CONSOLIDATION')).toMatchObject({
        status: 'WARN',
        count: 1,
      });
      expect(report.checks.find((c) => c.code === 'FISCAL_PERIOD_OVERLAP')).toMatchObject({
        status: 'FAIL',
        count: 1,
      });
    } finally {
      arHelperSpy.mockRestore();
    }
  });

  // =========================================================================
  // DEF-06D PG16: PDF-Only 5,000-Row Pre-Hydration Cap & Inline Pagination
  // =========================================================================
  it('DEF-06D PG16: enforces 5,000-row PDF cap pre-hydration for Day Book and Audit Trail while allowing >5,000-row CSV/XLSX and rendering exact multi-page PDF <=5,000 rows', async (ctx) => {
    const client = await assertDatabaseSafety(ctx);

    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const short = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `D6D-${short}`,
        name: 'DEF-06D PDF Export Tenant',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.user.create({
      data: {
        id: userId,
        companyId,
        email: `sa-${short}@def06d.local`,
        passwordHash: 'not-used-in-service-test',
        fullName: 'DEF-06D Admin',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });

    const grpAsset = crypto.randomUUID();
    const grpIncome = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: grpAsset, companyId, code: '1000', name: 'Assets', rootType: 'ASSET' },
        { id: grpIncome, companyId, code: '4000', name: 'Income', rootType: 'INCOME' },
      ],
    });

    const cashId = crypto.randomUUID();
    const revId = crypto.randomUUID();
    await client.accountLedger.createMany({
      data: [
        {
          id: cashId,
          companyId,
          groupId: grpAsset,
          code: '1001',
          name: 'Cash',
          currency: 'USD',
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
        },
        {
          id: revId,
          companyId,
          groupId: grpIncome,
          code: '4001',
          name: 'Revenue',
          currency: 'USD',
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
        },
      ],
    });

    const actor: AuthUser = {
      id: userId,
      userId,
      companyId,
      email: `sa-${short}@def06d.local`,
      fullName: 'DEF-06D Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    // Bulk-seed 25 balanced journals × 202 lines = 5,050 Day Book lines across 2026-04-01..2026-04-25
    // (Day 1 alone has 202 lines for multi-page <= 5,000-row PDF verification)
    const JOURNAL_COUNT = 25;
    const PAIRS_PER_JOURNAL = 101; // 202 lines per journal => 5,050 total lines (> 5,000)
    const journalRows: Array<{
      id: string;
      companyId: string;
      voucherNumber: string;
      entryDate: Date;
      narration: string;
      status: 'POSTED';
      totalDebit: string;
      totalCredit: string;
      postedAt: Date;
      postedByUserId: string;
      createdByUserId: string;
    }> = [];
    const lineRows: Array<{
      companyId: string;
      journalId: string;
      ledgerId: string;
      lineNumber: number;
      debit: string;
      credit: string;
      description: string;
    }> = [];

    for (let j = 1; j <= JOURNAL_COUNT; j++) {
      const journalId = crypto.randomUUID();
      const dayStr = `2026-04-${String(j).padStart(2, '0')}`;
      journalRows.push({
        id: journalId,
        companyId,
        voucherNumber: `JV-06D-${String(j).padStart(4, '0')}`,
        entryDate: new Date(`${dayStr}T00:00:00.000Z`),
        narration: `DEF-06D Bulk Entry ${j}`,
        status: 'POSTED',
        totalDebit: `${PAIRS_PER_JOURNAL}.0000`,
        totalCredit: `${PAIRS_PER_JOURNAL}.0000`,
        postedAt: new Date(`${dayStr}T12:00:00.000Z`),
        postedByUserId: userId,
        createdByUserId: userId,
      });
      for (let p = 0; p < PAIRS_PER_JOURNAL; p++) {
        lineRows.push(
          {
            companyId,
            journalId,
            ledgerId: cashId,
            lineNumber: p * 2 + 1,
            debit: '1.0000',
            credit: '0.0000',
            description: `Dr ${j}-${p + 1}`,
          },
          {
            companyId,
            journalId,
            ledgerId: revId,
            lineNumber: p * 2 + 2,
            debit: '0.0000',
            credit: '1.0000',
            description: `Cr ${j}-${p + 1}`,
          }
        );
      }
    }

    await client.journalEntry.createMany({ data: journalRows });
    // Insert lines in two fast createMany batches
    await client.journalLine.createMany({ data: lineRows.slice(0, 2500) });
    await client.journalLine.createMany({ data: lineRows.slice(2500) });

    // Bulk-seed 5,001 AuditLog records for the same tenant
    const AUDIT_COUNT = MAX_PDF_REPORT_EXPORT_ROWS + 1; // 5,001
    const auditRows = Array.from({ length: AUDIT_COUNT }, (_, i) => ({
      companyId,
      userId,
      action: 'DEF06D_BULK_AUDIT',
      entity: 'JournalEntry',
      entityId: `ent-${i + 1}`,
      severity: 'INFO' as const,
      details: `DEF-06D audit row ${i + 1}`,
    }));
    await client.auditLog.createMany({ data: auditRows.slice(0, 2500) });
    await client.auditLog.createMany({ data: auditRows.slice(2500) });

    // 1. Day Book PDF rejects 5,050 lines with HTTP 413 BEFORE calling journalEntry.findMany
    const jeFindManySpy = vi.spyOn(client.journalEntry, 'findMany');
    try {
      await expect(
        ReportExportService.exportReport(actor, 'day-book', {
          format: 'pdf',
          fromDate: '2026-04-01',
          toDate: '2026-04-30',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
      expect(jeFindManySpy).not.toHaveBeenCalled();
    } finally {
      jeFindManySpy.mockRestore();
    }

    // 2. Day Book CSV succeeds with all 5,050 rows
    const dayBookCsv = await ReportExportService.exportReport(actor, 'day-book', {
      format: 'csv',
      fromDate: '2026-04-01',
      toDate: '2026-04-30',
    });
    expect(dayBookCsv.rowCount).toBe(5_050);
    expect(dayBookCsv.contentType).toContain('text/csv');

    // 3. Day Book XLSX succeeds with all 5,050 rows
    const dayBookXlsx = await ReportExportService.exportReport(actor, 'day-book', {
      format: 'xlsx',
      fromDate: '2026-04-01',
      toDate: '2026-04-30',
    });
    expect(dayBookXlsx.rowCount).toBe(5_050);
    expect(dayBookXlsx.buffer[0]).toBe(0x50);
    expect(dayBookXlsx.buffer[1]).toBe(0x4b);

    // 4. Audit Trail PDF rejects 5,001 records immediately after the single limit:1 count probe
    const auditQuerySpy = vi.spyOn(AuditService, 'queryCompanyAuditLogs');
    try {
      await expect(
        ReportExportService.exportReport(actor, 'audit-trail', {
          format: 'pdf',
          action: 'DEF06D_BULK_AUDIT',
        })
      ).rejects.toMatchObject({
        statusCode: 413,
        code: REPORT_EXPORT_LIMIT_EXCEEDED_CODE,
      });
      expect(auditQuerySpy).toHaveBeenCalledTimes(1);
      expect(auditQuerySpy).toHaveBeenCalledWith(
        companyId,
        expect.objectContaining({ limit: 1, offset: 0 })
      );
    } finally {
      auditQuerySpy.mockRestore();
    }

    // 5. Audit Trail CSV succeeds with all 5,001 rows
    const auditCsv = await ReportExportService.exportReport(actor, 'audit-trail', {
      format: 'csv',
      action: 'DEF06D_BULK_AUDIT',
    });
    expect(auditCsv.rowCount).toBe(5_001);
    expect(auditCsv.contentType).toContain('text/csv');

    // 6. Valid multi-page PDF at or below 5,000 rows (Day 1: 202 lines + 1 summary row -> exact 8 pages)
    const multiPagePdf = await ReportExportService.exportReport(actor, 'day-book', {
      format: 'pdf',
      fromDate: '2026-04-01',
      toDate: '2026-04-01',
    });
    expect(multiPagePdf.rowCount).toBe(202);
    expect(multiPagePdf.contentType).toBe('application/pdf');
    expect(multiPagePdf.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    const pageCountMatch = multiPagePdf.buffer
      .toString('latin1')
      .match(/\/Type\s+\/Pages[\s\S]*?\/Count\s+(\d+)/);
    expect(pageCountMatch).not.toBeNull();
    const expectedPages = computeTabularPdfPageCount(202, 1, {
      bottomLimit: 595.28 - 36 - 28,
    });
    expect(Number(pageCountMatch![1])).toBe(expectedPages);
  });
});

