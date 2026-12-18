import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  prisma,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { FinancialControlReportService } from '../../src/server/services/financial-control-report.service.js';
import type { AuthUser } from '../../src/shared/types.js';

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
});
