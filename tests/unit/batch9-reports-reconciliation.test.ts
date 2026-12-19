import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import {
  FinancialControlReportService,
  DIAGNOSTICS_REPEATABLE_READ_TIMEOUT_MS,
} from '../../src/server/services/financial-control-report.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AccountingController } from '../../src/server/controllers/accounting.controller.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser, JournalSourceModule } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: {
      findUnique: vi.fn(),
    },
    accountLedger: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    journalEntry: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    journalLine: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
      aggregate: vi.fn(),
    },
    invoice: {
      findMany: vi.fn(),
    },
    customerReceipt: {
      findMany: vi.fn(),
    },
    paymentVoucher: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    employee: {
      findMany: vi.fn(),
    },
    expenseClaim: {
      findMany: vi.fn(),
    },
    rolePermission: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Batch 9 — Reports, Reconciliation, Integrity Diagnostics & Expense Spend Basis', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const adminActor: AuthUser = {
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId,
    email: 'admin@batch9.test',
    fullName: 'Batch9 Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: companyId,
      currency: 'USD',
      timezone: 'UTC',
    } as any);
    vi.mocked(prisma.rolePermission.findUnique).mockResolvedValue(null);
  });

  // =========================================================================
  // 1. BR-1 & BR-2: Trial Balance, Period-Only P&L, Single-Snapshot Balance Sheet
  // =========================================================================
  describe('BR-1, BR-2 & BR-5: Trial Balance, P&L, Balance Sheet & Multi-Currency Guardrail', () => {
    const ledgers = [
      {
        id: 'ldr-cash',
        companyId,
        code: '1001',
        name: 'Cash',
        currency: 'USD',
        isActive: true,
        openingBalance: new Decimal('10000.0000'),
        openingBalanceType: 'DEBIT',
        group: { id: 'g-a', name: 'Assets', rootType: 'ASSET' },
      },
      {
        id: 'ldr-cap',
        companyId,
        code: '3001',
        name: 'Share Capital',
        currency: 'USD',
        isActive: true,
        openingBalance: new Decimal('10000.0000'),
        openingBalanceType: 'CREDIT',
        group: { id: 'g-e', name: 'Equity', rootType: 'EQUITY' },
      },
      {
        id: 'ldr-rev',
        companyId,
        code: '4001',
        name: 'Sales Revenue',
        currency: 'USD',
        isActive: true,
        openingBalance: new Decimal('0.0000'),
        openingBalanceType: 'CREDIT',
        group: { id: 'g-i', name: 'Income', rootType: 'INCOME' },
      },
      {
        id: 'ldr-exp',
        companyId,
        code: '5001',
        name: 'Rent Expense',
        currency: 'USD',
        isActive: true,
        openingBalance: new Decimal('0.0000'),
        openingBalanceType: 'DEBIT',
        group: { id: 'g-x', name: 'Expense', rootType: 'EXPENSE' },
      },
    ];

    it('computes net Opening, separate Period Dr/Cr, net Closing, independent equilibrium flags, and period-only P&L', async () => {
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue(ledgers as any);

      // Pre-period (Jan): Cash +5000 Dr, Revenue +5000 Cr
      // Period (Feb): Cash +3000 Dr / -1000 Cr, Revenue +3000 Cr, Expense +1000 Dr
      (prisma.journalLine.groupBy as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-cash', _sum: { debit: new Decimal('5000'), credit: new Decimal('0') } },
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('5000') } },
        ] as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-cash', _sum: { debit: new Decimal('3000'), credit: new Decimal('1000') } },
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('3000') } },
          { ledgerId: 'ldr-exp', _sum: { debit: new Decimal('1000'), credit: new Decimal('0') } },
        ] as any);

      const tb = await AccountingReportService.getTrialBalance(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });

      expect(tb.currency).toBe('USD');
      expect(tb.isOpeningBalanced).toBe(true);
      expect(tb.isPeriodBalanced).toBe(true);
      expect(tb.isClosingBalanced).toBe(true);
      expect(tb.isBalanced).toBe(true);
      expect(tb.totalOpeningDebit).toBe('15000.0000');
      expect(tb.totalOpeningCredit).toBe('15000.0000');
      expect(tb.totalPeriodDebit).toBe('4000.0000');
      expect(tb.totalPeriodCredit).toBe('4000.0000');
      expect(tb.totalClosingDebit).toBe('18000.0000');
      expect(tb.totalClosingCredit).toBe('18000.0000');

      const cashRow = tb.rows.find((r) => r.ledgerId === 'ldr-cash')!;
      expect(cashRow.openingDebit).toBe('15000.0000');
      expect(cashRow.openingCredit).toBe('0.0000');
      expect(cashRow.periodDebit).toBe('3000.0000');
      expect(cashRow.periodCredit).toBe('1000.0000');
      expect(cashRow.closingDebit).toBe('17000.0000');
      expect(cashRow.closingCredit).toBe('0.0000');

      // Now run P&L for Feb: MUST exclude Jan revenue (5,000), only report Feb (3,000 - 1,000 = 2,000)
      (prisma.journalLine.groupBy as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-cash', _sum: { debit: new Decimal('5000'), credit: new Decimal('0') } },
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('5000') } },
        ] as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-cash', _sum: { debit: new Decimal('3000'), credit: new Decimal('1000') } },
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('3000') } },
          { ledgerId: 'ldr-exp', _sum: { debit: new Decimal('1000'), credit: new Decimal('0') } },
        ] as any);

      const pnl = await AccountingReportService.getProfitAndLoss(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(pnl.totalIncome).toBe('3000.0000');
      expect(pnl.totalExpense).toBe('1000.0000');
      expect(pnl.netProfit).toBe('2000.0000');
      expect(pnl.isProfitable).toBe(true);

      // Now run Balance Sheet as of Feb 28 inside a single RepeatableRead snapshot
      (prisma.journalLine.groupBy as any)
        .mockResolvedValueOnce([] as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-cash', _sum: { debit: new Decimal('8000'), credit: new Decimal('1000') } },
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('8000') } },
          { ledgerId: 'ldr-exp', _sum: { debit: new Decimal('1000'), credit: new Decimal('0') } },
        ] as any);

      const bs = await AccountingReportService.getBalanceSheet(companyId, {
        asOfDate: '2026-02-28',
      });
      expect(bs.isBalanced).toBe(true);
      expect(bs.totalAssets).toBe('17000.0000');
      expect(bs.currentPeriodProfit).toBe('7000.0000'); // Cumulative unclosed profit (8000 - 1000)
      expect(bs.totalEquity).toBe('17000.0000'); // 10000 Capital + 7000 unclosed profit
      expect(bs.totalLiabilitiesAndEquity).toBe('17000.0000');
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
    });

    it('BR-5: rejects mixed-currency active ledgers with HTTP 422 MIXED_CURRENCY_CONSOLIDATION_UNSUPPORTED', async () => {
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue([
        ...ledgers,
        {
          id: 'ldr-inr-bank',
          companyId,
          code: '1099',
          name: 'India Bank Account',
          currency: 'INR',
          isActive: true,
          openingBalance: new Decimal('5000.0000'),
          openingBalanceType: 'DEBIT',
          group: { id: 'g-a', name: 'Assets', rootType: 'ASSET' },
        },
      ] as any);
      (prisma.journalLine.groupBy as any)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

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

  // =========================================================================
  // 2. Day Book Report
  // =========================================================================
  describe('BR-6: Day Book Report', () => {
    it('returns chronological posted/reversed vouchers with totals and optional sourceModule filter', async () => {
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValue([
        {
          id: 'j-1',
          companyId,
          voucherNumber: 'JV-2026-00001',
          entryDate: new Date('2026-02-10T00:00:00.000Z'),
          status: 'POSTED',
          narration: 'Manual accrual',
          reference: 'REF-1',
          idempotencyKey: null,
          totalDebit: new Decimal('1200.0000'),
          totalCredit: new Decimal('1200.0000'),
          postedAt: new Date('2026-02-10T08:00:00.000Z'),
          createdByUser: { fullName: 'Alice' },
          postedByUser: { fullName: 'Bob' },
          lines: [
            {
              id: 'jl-1',
              lineNumber: 1,
              ledgerId: 'ldr-exp',
              debit: new Decimal('1200.0000'),
              credit: new Decimal('0.0000'),
              description: 'Office rent',
              ledger: { code: '5001', name: 'Rent Expense', group: { rootType: 'EXPENSE' } },
            },
            {
              id: 'jl-2',
              lineNumber: 2,
              ledgerId: 'ldr-cash',
              debit: new Decimal('0.0000'),
              credit: new Decimal('1200.0000'),
              description: 'Cash outflow',
              ledger: { code: '1001', name: 'Cash', group: { rootType: 'ASSET' } },
            },
          ],
        },
        {
          id: 'j-2',
          companyId,
          voucherNumber: 'CV-2026-0001',
          entryDate: new Date('2026-02-12T00:00:00.000Z'),
          status: 'POSTED',
          narration: 'Cash deposit to bank',
          reference: null,
          idempotencyKey: null,
          totalDebit: new Decimal('500.0000'),
          totalCredit: new Decimal('500.0000'),
          postedAt: new Date('2026-02-12T09:00:00.000Z'),
          createdByUser: { fullName: 'Alice' },
          postedByUser: { fullName: 'Bob' },
          lines: [
            {
              id: 'jl-3',
              lineNumber: 1,
              ledgerId: 'ldr-bank',
              debit: new Decimal('500.0000'),
              credit: new Decimal('0.0000'),
              description: null,
              ledger: { code: '1002', name: 'Bank', group: { rootType: 'ASSET' } },
            },
            {
              id: 'jl-4',
              lineNumber: 2,
              ledgerId: 'ldr-cash',
              debit: new Decimal('0.0000'),
              credit: new Decimal('500.0000'),
              description: null,
              ledger: { code: '1001', name: 'Cash', group: { rootType: 'ASSET' } },
            },
          ],
        },
      ] as any);

      const report = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });

      expect(report.entryCount).toBe(2);
      expect(report.lineCount).toBe(4);
      expect(report.totalDebit).toBe('1700.0000');
      expect(report.totalCredit).toBe('1700.0000');
      expect(report.isBalanced).toBe(true);
      expect(report.entries[1].sourceModule).toBe('CONTRA');

      const contraOnly = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        sourceModule: 'CONTRA',
      });
      expect(contraOnly.entryCount).toBe(1);
      expect(contraOnly.entries[0].voucherNumber).toBe('CV-2026-0001');
    });
  });

  // =========================================================================
  // 3. Customer Receivables & Aging Report
  // =========================================================================
  describe('BR-6: Customer Receivables & Aging Report', () => {
    it('classifies invoices into Current, 1-30, 31-60, 61-90, 90+ buckets, deducts unallocated receipts, and reconciles to AR GL', async () => {
      vi.mocked(prisma.invoice.findMany).mockResolvedValue([
        {
          id: 'inv-1',
          companyId,
          invoiceNumber: 'INV-2026-001',
          customerId: 'cust-1',
          customerName: 'Acme Corp',
          customer: { id: 'cust-1', code: 'C001', name: 'Acme Corp' },
          invoiceDate: new Date('2026-02-20T00:00:00.000Z'),
          dueDate: new Date('2026-03-10T00:00:00.000Z'), // CURRENT as of 2026-03-01
          status: 'SENT',
          total: new Decimal('1000.0000'),
          amountPaid: new Decimal('0.0000'),
          balanceDue: new Decimal('1000.0000'),
          currency: 'USD',
          allocations: [],
        },
        {
          id: 'inv-2',
          companyId,
          invoiceNumber: 'INV-2026-002',
          customerId: 'cust-1',
          customerName: 'Acme Corp',
          customer: { id: 'cust-1', code: 'C001', name: 'Acme Corp' },
          invoiceDate: new Date('2025-11-01T00:00:00.000Z'),
          dueDate: new Date('2025-11-15T00:00:00.000Z'), // >90 days overdue as of 2026-03-01
          status: 'OVERDUE',
          total: new Decimal('2000.0000'),
          amountPaid: new Decimal('500.0000'),
          balanceDue: new Decimal('1500.0000'),
          currency: 'USD',
          allocations: [
            {
              allocatedAmount: new Decimal('500.0000'),
              receipt: { status: 'POSTED', receiptDate: new Date('2025-12-01T00:00:00.000Z') },
            },
          ],
        },
      ] as any);

      // Unallocated customer receipt of 300.0000
      vi.mocked(prisma.customerReceipt.findMany).mockResolvedValue([
        {
          id: 'rcpt-unalloc',
          customerId: 'cust-1',
          customer: { id: 'cust-1', code: 'C001', name: 'Acme Corp' },
          amount: new Decimal('300.0000'),
          receiptDate: new Date('2026-02-25T00:00:00.000Z'),
          status: 'POSTED',
          allocations: [],
        },
      ] as any);

      // AR GL Ledger balance = 2,200.0000 (1000 + 1500 - 300 unallocated)
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue([
        {
          id: 'ldr-ar',
          companyId,
          code: '1100',
          name: 'Accounts Receivable',
          openingBalance: new Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
          group: { rootType: 'ASSET', name: 'Trade Debtors' },
        },
      ] as any);
      (prisma.journalLine.groupBy as any).mockResolvedValue([
        { ledgerId: 'ldr-ar', _sum: { debit: new Decimal('3000'), credit: new Decimal('800') } },
      ] as any);

      const report = await FinancialControlReportService.getCustomerReceivablesAging(companyId, {
        asOfDate: '2026-03-01',
      });

      expect(report.customers).toHaveLength(1);
      expect(report.totals.current).toBe('1000.0000');
      expect(report.totals.days90Plus).toBe('1500.0000');
      expect(report.totals.totalOutstanding).toBe('2500.0000');
      expect(report.totals.totalUnallocatedCredits).toBe('300.0000');
      expect(report.totals.totalNetReceivable).toBe('2200.0000');
      expect(report.glReconciliation.arGlBalance).toBe('2200.0000');
      expect(report.glReconciliation.variance).toBe('0.0000');
      expect(report.glReconciliation.isReconciled).toBe(true);
    });
  });

  // =========================================================================
  // 4. Supplier Payables Report & Basis Disclosure
  // =========================================================================
  describe('BR-6: Supplier Payables (GL-Backed) Report', () => {
    it('separates SUPPLIER_PAYABLE/PURCHASE_PAYABLE from VENDOR_ADVANCE and includes explicit disclosure', async () => {
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue([
        {
          id: 'ldr-ap-1',
          companyId,
          code: '2101',
          name: 'Cloud Hosting Vendor Payable',
          currency: 'USD',
          openingBalance: new Decimal('1000.0000'),
          openingBalanceType: 'CREDIT',
          paymentClassification: 'SUPPLIER_PAYABLE',
          group: { name: 'Trade Payables', rootType: 'LIABILITY' },
        },
        {
          id: 'ldr-vadv-1',
          companyId,
          code: '1250',
          name: 'Hardware Vendor Advance',
          currency: 'USD',
          openingBalance: new Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
          paymentClassification: 'VENDOR_ADVANCE',
          group: { name: 'Advances', rootType: 'ASSET' },
        },
      ] as any);

      (prisma.journalLine.groupBy as any).mockResolvedValue([
        {
          ledgerId: 'ldr-ap-1',
          _sum: { debit: new Decimal('200.0000'), credit: new Decimal('1500.0000') },
          _max: { createdAt: new Date('2026-02-20T00:00:00.000Z') },
        },
        {
          ledgerId: 'ldr-vadv-1',
          _sum: { debit: new Decimal('400.0000'), credit: new Decimal('0.0000') },
          _max: { createdAt: new Date('2026-02-22T00:00:00.000Z') },
        },
      ] as any);
      vi.mocked(prisma.journalLine.findMany).mockResolvedValue([
        { ledgerId: 'ldr-ap-1', journal: { entryDate: new Date('2026-02-20T00:00:00.000Z') } },
        { ledgerId: 'ldr-vadv-1', journal: { entryDate: new Date('2026-02-22T00:00:00.000Z') } },
      ] as any);

      const report = await FinancialControlReportService.getSupplierPayables(companyId, {
        asOfDate: '2026-02-28',
      });

      expect(report.basisDisclosure).toMatch(/ledger-balance|invoice-level supplier aging/i);
      expect(report.payableLedgers).toHaveLength(1);
      expect(report.vendorAdvanceLedgers).toHaveLength(1);
      expect(report.totalSupplierPayables).toBe('2300.0000'); // 1000 + 1500 - 200
      expect(report.totalVendorAdvances).toBe('400.0000');
      expect(report.netPayablePosition).toBe('1900.0000');
    });
  });

  // =========================================================================
  // 5. Sales & Output-Tax Summary (Quotation Excluded)
  // =========================================================================
  describe('BR-6: Sales & Output-Tax Summary Report', () => {
    it('aggregates issued Invoice/InvoiceLine tax slabs, excludes Quotations, and reconciles against Revenue & Tax Payable GL', async () => {
      vi.mocked(prisma.invoice.findMany).mockResolvedValue([
        {
          id: 'inv-tax-1',
          invoiceNumber: 'INV-2026-101',
          invoiceDate: new Date('2026-02-15T00:00:00.000Z'),
          customerName: 'Global Tech',
          status: 'SENT',
          currency: 'USD',
          subtotal: new Decimal('1000.0000'),
          discountTotal: new Decimal('0.0000'),
          taxTotal: new Decimal('180.0000'),
          total: new Decimal('1180.0000'),
          taxPayableLedgerId: 'ldr-tax-payable',
          journalEntry: {
            lines: [
              {
                ledgerId: 'ldr-rev',
                debit: new Decimal('0.0000'),
                credit: new Decimal('1000.0000'),
                ledger: { group: { rootType: 'INCOME' } },
              },
              {
                ledgerId: 'ldr-tax-payable',
                debit: new Decimal('0.0000'),
                credit: new Decimal('180.0000'),
                ledger: { group: { rootType: 'LIABILITY' } },
              },
            ],
          },
          lines: [
            {
              quantity: new Decimal('1'),
              unitPrice: new Decimal('1000.0000'),
              discount: new Decimal('0.0000'),
              taxRate: new Decimal('18.00'),
              taxAmount: new Decimal('180.0000'),
              lineTotal: new Decimal('1180.0000'),
            },
          ],
        },
      ] as any);

      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue([
        { id: 'ldr-rev', group: { rootType: 'INCOME' } },
      ] as any);
      (prisma.journalLine.groupBy as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-rev', _sum: { debit: new Decimal('0'), credit: new Decimal('1000') } },
        ] as any)
        .mockResolvedValueOnce([
          { ledgerId: 'ldr-tax-payable', _sum: { debit: new Decimal('0'), credit: new Decimal('180') } },
        ] as any);

      const report = await FinancialControlReportService.getSalesTaxSummary(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });

      expect(report.invoiceCount).toBe(1);
      expect(report.totalTaxableSales).toBe('1000.0000');
      expect(report.totalOutputTax).toBe('180.0000');
      expect(report.totalGrossSales).toBe('1180.0000');
      expect(report.byTaxRate).toHaveLength(1);
      expect(report.byTaxRate[0].taxRate).toBe('18.00');
      expect(report.glReconciliation.isRevenueReconciled).toBe(true);
      expect(report.glReconciliation.isOutputTaxReconciled).toBe(true);
      expect(report.basisNote).toMatch(/Quotation/i);
    });
  });

  // =========================================================================
  // 6. Financial Integrity Diagnostics (Strict Read-Only)
  // =========================================================================
  describe('BR-6: Read-Only Financial Integrity Diagnostics', () => {
    it('flags unbalanced journals and missing employee main ledgers without performing any DB writes', async () => {
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValue([
        {
          id: 'ldr-cash',
          companyId,
          code: '1001',
          name: 'Cash',
          currency: 'USD',
          isActive: true,
          openingBalance: new Decimal('1000.0000'),
          openingBalanceType: 'DEBIT',
          group: { id: 'g-a', name: 'Assets', rootType: 'ASSET' },
        },
        {
          id: 'ldr-cap',
          companyId,
          code: '3001',
          name: 'Capital',
          currency: 'USD',
          isActive: true,
          openingBalance: new Decimal('1000.0000'),
          openingBalanceType: 'CREDIT',
          group: { id: 'g-e', name: 'Equity', rootType: 'EQUITY' },
        },
        {
          id: 'ldr-eur',
          companyId,
          code: '1099',
          name: 'Euro Bank',
          currency: 'EUR',
          isActive: true,
          openingBalance: new Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
          group: { id: 'g-a', name: 'Assets', rootType: 'ASSET' },
        },
      ] as any);
      (prisma.journalLine.groupBy as any).mockResolvedValue([]);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValue([
        {
          id: 'j-bad-1',
          voucherNumber: 'JV-2026-9999',
          status: 'POSTED',
          totalDebit: new Decimal('500.0000'),
          totalCredit: new Decimal('450.0000'),
          lines: [
            { debit: new Decimal('500.0000'), credit: new Decimal('0.0000') },
            { debit: new Decimal('0.0000'), credit: new Decimal('450.0000') },
          ],
        },
      ] as any);
      vi.mocked(prisma.invoice.findMany).mockResolvedValue([]);
      vi.mocked(prisma.customerReceipt.findMany).mockResolvedValue([]);
      vi.mocked(prisma.paymentVoucher.findMany).mockResolvedValue([]);
      vi.mocked(prisma.expenseClaim.findMany).mockResolvedValue([]);
      vi.mocked(prisma.employee.findMany).mockResolvedValue([]);

      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(companyId, {
        asOfDate: '2026-02-28',
      });

      expect(report.readOnlyNotice).toMatch(/read-only/i);
      expect(report.overallStatus).toBe('FAIL');
      const unbalancedCheck = report.checks.find((c) => c.code === 'UNBALANCED_JOURNALS');
      expect(unbalancedCheck?.status).toBe('FAIL');
      expect(unbalancedCheck?.count).toBe(1);
      const currencyCheck = report.checks.find((c) => c.code === 'SINGLE_CURRENCY_CONSOLIDATION');
      expect(currencyCheck?.status).toBe('WARN');
      expect(currencyCheck?.count).toBe(1);
    });
  });

  // =========================================================================
  // 7. BR-8: Expense Summary Spend Basis
  // =========================================================================
  describe('BR-8: Expense Summary Actual Spend vs Pending Spend Basis', () => {
    it('classifies ACCOUNTS_APPROVED/CREDITED_TO_LEDGER/PAID as Actual Spend, SUBMITTED/MANAGER_APPROVED as Pending, and excludes DRAFT/REJECTED/CANCELLED', async () => {
      vi.mocked(prisma.expenseClaim.findMany).mockResolvedValue([
        {
          id: 'ec-draft',
          status: 'DRAFT',
          totalAmount: new Decimal('5000.0000'),
          lines: [{ category: 'TRAVEL', amount: new Decimal('5000.0000') }],
          employee: { departmentId: 'dept-sales', department: { id: 'dept-sales', name: 'Sales' } },
        },
        {
          id: 'ec-rejected',
          status: 'REJECTED',
          totalAmount: new Decimal('3000.0000'),
          lines: [{ category: 'TRAVEL', amount: new Decimal('3000.0000') }],
          employee: { departmentId: 'dept-sales', department: { id: 'dept-sales', name: 'Sales' } },
        },
        {
          id: 'ec-cancelled',
          status: 'CANCELLED',
          totalAmount: new Decimal('2000.0000'),
          lines: [{ category: 'MEALS', amount: new Decimal('2000.0000') }],
          employee: { departmentId: 'dept-sales', department: { id: 'dept-sales', name: 'Sales' } },
        },
        {
          id: 'ec-submitted',
          status: 'SUBMITTED',
          totalAmount: new Decimal('400.0000'),
          lines: [{ category: 'TRAVEL', amount: new Decimal('400.0000') }],
          employee: { departmentId: 'dept-sales', department: { id: 'dept-sales', name: 'Sales' } },
        },
        {
          id: 'ec-mgr',
          status: 'MANAGER_APPROVED',
          totalAmount: new Decimal('250.0000'),
          lines: [{ category: 'MEALS', amount: new Decimal('250.0000') }],
          employee: { departmentId: 'dept-eng', department: { id: 'dept-eng', name: 'Engineering' } },
        },
        {
          id: 'ec-acct',
          status: 'ACCOUNTS_APPROVED',
          totalAmount: new Decimal('1000.0000'),
          lines: [{ category: 'TRAVEL', amount: new Decimal('1000.0000') }],
          employee: { departmentId: 'dept-sales', department: { id: 'dept-sales', name: 'Sales' } },
        },
        {
          id: 'ec-credited',
          status: 'CREDITED_TO_LEDGER',
          totalAmount: new Decimal('600.0000'),
          lines: [{ category: 'MEALS', amount: new Decimal('600.0000') }],
          employee: { departmentId: 'dept-eng', department: { id: 'dept-eng', name: 'Engineering' } },
        },
        {
          id: 'ec-paid',
          status: 'PAID',
          totalAmount: new Decimal('900.0000'),
          lines: [{ category: 'TRAVEL', amount: new Decimal('900.0000') }],
          employee: { departmentId: 'dept-eng', department: { id: 'dept-eng', name: 'Engineering' } },
        },
      ] as any);

      const summary = await ExpenseClaimService.getSummaryReport(adminActor);

      // Actual Spend = 1000 + 600 + 900 = 2500
      expect(summary.actualSpend).toBe(2500);
      // Pending Spend = 400 + 250 = 650
      expect(summary.pendingSpend).toBe(650);
      expect(summary.totalPendingAmount).toBe(650);
      expect(summary.draftCount).toBe(1);
      expect(summary.rejectedCount).toBe(1);
      expect(summary.cancelledCount).toBe(1);

      // Category breakdown excludes DRAFT, REJECTED, CANCELLED
      const travelCat = summary.byCategory.find((c) => c.category === 'TRAVEL')!;
      expect(travelCat.actualAmount).toBe(1900); // 1000 + 900
      expect(travelCat.pendingAmount).toBe(400);
      expect(travelCat.amount).toBe(1900);
      expect(travelCat.count).toBe(2); // only actual spend claims (excludes DRAFT/REJECTED/SUBMITTED)

      // Department breakdown excludes DRAFT, REJECTED, CANCELLED
      const salesDept = summary.byDepartment.find((d) => d.departmentName === 'Sales')!;
      expect(salesDept.actualAmount).toBe(1000);
      expect(salesDept.pendingAmount).toBe(400);
      expect(salesDept.amount).toBe(1000);
    });
  });

  // =========================================================================
  // 8. DEF-06B: Day Book Bounded Pagination, DB Totals & sourceModule Equivalence
  // =========================================================================
  describe('DEF-06B: Day Book Bounded Pagination, Full-Period DB Totals & DB-Level sourceModule Equivalence', () => {
    const ALL_MODULES: JournalSourceModule[] = [
      'CONTRA',
      'PAYMENT_VOUCHER',
      'EXPENSE_CLAIM',
      'INVOICE',
      'RECEIPT',
      'PAYROLL',
      'MANUAL',
    ];

    /**
     * Exact SQL-semantics evaluator for Prisma JournalEntry WHERE clauses generated by
     * `JournalService.buildSourceModuleWhereClause()` (handles NULL-aware `startsWith`,
     * `NOT`, `AND`, `OR`, and relation `{ some: {} }` / `{ none: {} }`).
     */
    const evalWhere = (clause: Record<string, any>, row: Record<string, any>): boolean => {
      for (const [key, cond] of Object.entries(clause)) {
        if (key === 'AND') {
          const list = Array.isArray(cond) ? cond : [cond];
          if (!list.every((sub) => evalWhere(sub, row))) return false;
        } else if (key === 'OR') {
          const list = Array.isArray(cond) ? cond : [cond];
          if (!list.some((sub) => evalWhere(sub, row))) return false;
        } else if (key === 'NOT') {
          const list = Array.isArray(cond) ? cond : [cond];
          if (list.some((sub) => evalWhere(sub, row))) return false;
        } else if (cond === null) {
          if (row[key] !== null && row[key] !== undefined) return false;
        } else if (cond && typeof cond === 'object' && 'startsWith' in cond) {
          // SQL semantics: NULL LIKE 'prefix%' evaluates to UNKNOWN (falsy)
          const val = row[key];
          if (typeof val !== 'string' || !val.startsWith(cond.startsWith)) return false;
        } else if (cond && typeof cond === 'object' && 'some' in cond) {
          const rel = row[key];
          if (!Array.isArray(rel) || rel.length === 0) return false;
        } else if (cond && typeof cond === 'object' && 'none' in cond) {
          const rel = row[key];
          if (Array.isArray(rel) && rel.length > 0) return false;
        } else {
          if (row[key] !== cond) return false;
        }
      }
      return true;
    };

    const makeSyntheticJournal = (overrides: Record<string, any> = {}) => ({
      voucherNumber: 'JV-2026-0001',
      idempotencyKey: null as string | null,
      paymentVouchers: [] as Array<{ id: string }>,
      paymentVoucherReversals: [] as Array<{ id: string }>,
      expenseClaims: [] as Array<{ id: string }>,
      expensePaymentClaims: [] as Array<{ id: string }>,
      invoices: [] as Array<{ id: string }>,
      receipts: [] as Array<{ id: string }>,
      payslips: [] as Array<{ id: string }>,
      ...overrides,
    });

    it('proves buildSourceModuleWhereClause() is mathematically equivalent to deriveSourceModule() across all 7 modules, NULL idempotencyKey, and multi-signal precedence conflicts', () => {
      const testMatrix = [
        // Pure single-module cases (relation-based, prefix-based, and NULL idempotencyKey)
        makeSyntheticJournal({ voucherNumber: 'CV-2026-0001', idempotencyKey: null }),
        makeSyntheticJournal({ paymentVouchers: [{ id: 'pv-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ paymentVoucherReversals: [{ id: 'pvr-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'PV_POST:123' }),
        makeSyntheticJournal({ expenseClaims: [{ id: 'ec-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ expensePaymentClaims: [{ id: 'ecp-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'EXPENSE_AP:123' }),
        makeSyntheticJournal({ idempotencyKey: 'EXPENSE_PAY:123' }),
        makeSyntheticJournal({ invoices: [{ id: 'inv-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'INVOICE_ISSUE:123' }),
        makeSyntheticJournal({ receipts: [{ id: 'rcp-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'RECEIPT:123' }),
        makeSyntheticJournal({ idempotencyKey: 'RECEIPT_ID:123' }),
        makeSyntheticJournal({ payslips: [{ id: 'pay-1' }], idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'PAYROLL-2026-01' }),
        makeSyntheticJournal({ idempotencyKey: null }),
        makeSyntheticJournal({ idempotencyKey: 'CUSTOM-MANUAL-KEY-01' }),
        // Higher-precedence conflict cases: CONTRA > PAYMENT_VOUCHER > EXPENSE_CLAIM > INVOICE > RECEIPT > PAYROLL > MANUAL
        makeSyntheticJournal({ voucherNumber: 'CV-2026-0009', paymentVouchers: [{ id: 'pv-x' }], idempotencyKey: 'PV_POST:x' }),
        makeSyntheticJournal({ paymentVouchers: [{ id: 'pv-x' }], expenseClaims: [{ id: 'ec-x' }], idempotencyKey: 'EXPENSE_AP:x' }),
        makeSyntheticJournal({ expenseClaims: [{ id: 'ec-x' }], invoices: [{ id: 'inv-x' }], idempotencyKey: 'INVOICE_ISSUE:x' }),
        makeSyntheticJournal({ invoices: [{ id: 'inv-x' }], receipts: [{ id: 'rcp-x' }], idempotencyKey: 'RECEIPT:x' }),
        makeSyntheticJournal({ receipts: [{ id: 'rcp-x' }], payslips: [{ id: 'pay-x' }], idempotencyKey: 'PAYROLL-x' }),
        makeSyntheticJournal({ idempotencyKey: 'PV_POST:conflict', invoices: [{ id: 'inv-x' }], payslips: [{ id: 'pay-x' }] }),
      ];

      for (const row of testMatrix) {
        const expected = JournalService.deriveSourceModule(row);
        const matchedModules = ALL_MODULES.filter((mod) =>
          evalWhere(JournalService.buildSourceModuleWhereClause(mod), row)
        );
        expect(matchedModules).toEqual([expected]);
      }

      // Explicitly verify SQL NULL-safe `{ idempotencyKey: null }` clause for every module that excludes prefixes
      for (const mod of ['EXPENSE_CLAIM', 'INVOICE', 'RECEIPT', 'PAYROLL', 'MANUAL'] as JournalSourceModule[]) {
        const clauseJson = JSON.stringify(JournalService.buildSourceModuleWhereClause(mod));
        expect(clauseJson).toContain('"idempotencyKey":null');
      }
    });

    it('applies bounded-by-default pagination (page=1, limit=100), stable ordering, DB-level sourceModule filter, and full-period DB totals independent of page size', async () => {
      vi.mocked(prisma.journalEntry.count).mockResolvedValue(250);
      vi.mocked(prisma.journalLine.aggregate).mockResolvedValue({
        _count: { _all: 540 },
        _sum: {
          debit: new Decimal('125000.0000'),
          credit: new Decimal('125000.0000'),
        },
      } as any);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValue([
        {
          id: 'j-page2-1',
          companyId,
          voucherNumber: 'JV-2026-0051',
          entryDate: new Date('2026-02-15T00:00:00.000Z'),
          status: 'POSTED',
          narration: 'Invoice #51',
          reference: 'INV-51',
          idempotencyKey: 'INVOICE_ISSUE:51',
          postedAt: new Date('2026-02-15T10:00:00.000Z'),
          createdByUser: { fullName: 'Alice' },
          postedByUser: { fullName: 'Bob' },
          invoices: [{ id: 'inv-51' }],
          lines: [
            {
              id: 'jl-51-1',
              lineNumber: 1,
              ledgerId: 'ldr-ar',
              debit: new Decimal('500.0000'),
              credit: new Decimal('0.0000'),
              description: 'AR',
              ledger: { code: '1200', name: 'Accounts Receivable', group: { rootType: 'ASSET' } },
            },
            {
              id: 'jl-51-2',
              lineNumber: 2,
              ledgerId: 'ldr-rev',
              debit: new Decimal('0.0000'),
              credit: new Decimal('500.0000'),
              description: 'Revenue',
              ledger: { code: '4001', name: 'Sales Revenue', group: { rootType: 'INCOME' } },
            },
          ],
        },
      ] as any);

      const page2 = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        sourceModule: 'INVOICE',
        page: 2,
        limit: 50,
      });

      // Verify DB-level query shape (skip/take, stable ordering, DB-level sourceModule WHERE)
      expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 50,
          take: 50,
          orderBy: [{ entryDate: 'asc' }, { voucherNumber: 'asc' }, { id: 'asc' }],
          where: expect.objectContaining({
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
            AND: [JournalService.buildSourceModuleWhereClause('INVOICE')],
          }),
        })
      );
      expect(prisma.journalEntry.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId,
            AND: [JournalService.buildSourceModuleWhereClause('INVOICE')],
          }),
        })
      );
      expect(prisma.journalLine.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId,
            journal: expect.objectContaining({
              companyId,
              AND: [JournalService.buildSourceModuleWhereClause('INVOICE')],
            }),
          }),
        })
      );

      // Only page entries returned, while summary KPIs reflect COMPLETE filtered period
      expect(page2.entries).toHaveLength(1);
      expect(page2.entryCount).toBe(250);
      expect(page2.lineCount).toBe(540);
      expect(page2.totalDebit).toBe('125000.0000');
      expect(page2.totalCredit).toBe('125000.0000');
      expect(page2.isBalanced).toBe(true);
      expect(page2.sourceModule).toBe('INVOICE');
      expect(page2.pagination).toEqual({
        page: 2,
        limit: 50,
        totalEntries: 250,
        totalPages: 5,
        hasMore: true,
      });

      // Final page reports hasMore = false
      const finalPage = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
        sourceModule: 'INVOICE',
        page: 5,
        limit: 50,
      });
      expect(finalPage.pagination).toEqual({
        page: 5,
        limit: 50,
        totalEntries: 250,
        totalPages: 5,
        hasMore: false,
      });

      // Default call (omitting page & limit) uses bounded defaults page=1, limit=100
      vi.mocked(prisma.journalEntry.findMany).mockClear();
      const defaultPage = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 0,
          take: 100,
        })
      );
      expect(defaultPage.pagination).toEqual({
        page: 1,
        limit: 100,
        totalEntries: 250,
        totalPages: 3,
        hasMore: true,
      });
    });

    it('returns clean empty Day Book results with totalPages=0 and hasMore=false without hydrating entries', async () => {
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.journalLine.aggregate).mockResolvedValueOnce({
        _count: { _all: 0 },
        _sum: { debit: null, credit: null },
      } as any);

      const empty = await FinancialControlReportService.getDayBook(companyId, {
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });

      expect(empty.entries).toEqual([]);
      expect(empty.entryCount).toBe(0);
      expect(empty.lineCount).toBe(0);
      expect(empty.totalDebit).toBe('0.0000');
      expect(empty.totalCredit).toBe('0.0000');
      expect(empty.isBalanced).toBe(true);
      expect(empty.pagination).toEqual({
        page: 1,
        limit: 100,
        totalEntries: 0,
        totalPages: 0,
        hasMore: false,
      });
      expect(prisma.journalEntry.findMany).not.toHaveBeenCalled();
    });

    it('rejects invalid page/limit/offset with HTTP 400 INVALID_PAGINATION in both service and AccountingController.getDayBook', async () => {
      for (const bad of [
        { page: 0 },
        { page: -1 },
        { page: 1.5 },
        { limit: 0 },
        { limit: -10 },
        { limit: 1001 },
        { limit: 2.5 },
      ]) {
        await expect(
          FinancialControlReportService.getDayBook(companyId, {
            fromDate: '2026-02-01',
            toDate: '2026-02-28',
            ...bad,
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_PAGINATION',
        });
      }

      const runController = async (query: Record<string, string>) => {
        const status = vi.fn();
        const json = vi.fn();
        const res: any = {
          status: status.mockImplementation(() => res),
          json,
        };
        const next = vi.fn();
        await AccountingController.getDayBook(
          { user: adminActor, query } as any,
          res,
          next
        );
        return { status, json, next };
      };

      for (const badQuery of [
        { page: '0' },
        { page: '-2' },
        { page: 'abc' },
        { page: '1.5' },
        { limit: '0' },
        { limit: '1001' },
        { limit: '10px' },
        { offset: '-1' },
      ]) {
        const { status, json, next } = await runController(badQuery);
        expect(next).not.toHaveBeenCalled();
        expect(status).toHaveBeenCalledWith(400);
        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({ code: 'INVALID_PAGINATION' }),
          })
        );
      }

      // Valid controller request omitting page/limit applies bounded defaults page=1, limit=100
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.journalLine.aggregate).mockResolvedValueOnce({
        _count: { _all: 0 },
        _sum: { debit: null, credit: null },
      } as any);
      const { status, json } = await runController({
        fromDate: '2026-02-01',
        toDate: '2026-02-28',
      });
      expect(status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          pagination: {
            page: 1,
            limit: 100,
            totalEntries: 0,
            totalPages: 0,
            hasMore: false,
          },
        })
      );
    });
  });

  // =========================================================================
  // 9. DEF-06C: Financial Integrity Diagnostics — Shared RepeatableRead Snapshot & SAVEPOINT Recovery
  // =========================================================================
  describe('DEF-06C: Financial Integrity Diagnostics Shared RepeatableRead Snapshot & SAVEPOINT Recovery', () => {
    const createIsolatedTxClient = (options?: { withExecuteRawUnsafe?: boolean }) => {
      const sqlCommands: string[] = [];
      const txClient: any = {
        company: {
          findUnique: vi.fn().mockResolvedValue({
            id: companyId,
            currency: 'USD',
            timezone: 'UTC',
          }),
        },
        journalEntry: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'je-1',
              voucherNumber: 'JV-2026-0001',
              entryDate: new Date('2026-02-10T00:00:00.000Z'),
              totalDebit: new Decimal('250.0000'),
              totalCredit: new Decimal('250.0000'),
            },
          ]),
        },
        journalLine: {
          groupBy: vi.fn().mockImplementation(async (args: any) => {
            if (Array.isArray(args?.by) && args.by.includes('journalId')) {
              return [
                {
                  journalId: 'je-1',
                  _sum: {
                    debit: new Decimal('250.0000'),
                    credit: new Decimal('250.0000'),
                  },
                },
              ];
            }
            if (Array.isArray(args?.by) && args.by.includes('ledgerId')) {
              return [
                {
                  ledgerId: 'ldr-ar',
                  _sum: {
                    debit: new Decimal('250.0000'),
                    credit: new Decimal('0.0000'),
                  },
                },
              ];
            }
            return [];
          }),
          findMany: vi.fn().mockResolvedValue([]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'ldr-ar',
              companyId,
              code: '1100',
              name: 'Accounts Receivable',
              currency: 'USD',
              isActive: true,
              openingBalance: new Decimal('0.0000'),
              openingBalanceType: 'DEBIT',
            },
            {
              id: 'ldr-cash',
              companyId,
              code: '1001',
              name: 'Cash',
              currency: 'USD',
              isActive: true,
              openingBalance: new Decimal('1000.0000'),
              openingBalanceType: 'DEBIT',
            },
            {
              id: 'ldr-cap',
              companyId,
              code: '3001',
              name: 'Capital',
              currency: 'USD',
              isActive: true,
              openingBalance: new Decimal('1000.0000'),
              openingBalanceType: 'CREDIT',
            },
          ]),
        },
        invoice: {
          findMany: vi.fn().mockImplementation(async (args: any) => {
            // Check 3 orphan check filters journalEntryId: null
            if (args?.where?.journalEntryId === null) {
              return [];
            }
            // Check 4 AR aging invoice lookup
            return [
              {
                id: 'inv-1',
                companyId,
                invoiceNumber: 'INV-2026-001',
                customerId: 'cust-1',
                customerName: 'Acme Corp',
                invoiceDate: new Date('2026-02-01T00:00:00.000Z'),
                dueDate: new Date('2026-03-01T00:00:00.000Z'),
                status: 'ISSUED',
                currency: 'USD',
                total: new Decimal('250.0000'),
                amountPaid: new Decimal('0.0000'),
                customer: {
                  id: 'cust-1',
                  code: 'C001',
                  name: 'Acme Corp',
                  receivableLedgerId: 'ldr-ar',
                },
                allocations: [],
              },
            ];
          }),
        },
        customerReceipt: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        paymentVoucher: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        expenseClaim: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        companySetting: {
          findUnique: vi.fn().mockResolvedValue({ value: 'ldr-ar' }),
        },
        customer: {
          findMany: vi.fn().mockResolvedValue([{ receivableLedgerId: 'ldr-ar' }]),
        },
        fiscalPeriod: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'fp-1',
              companyId,
              periodName: 'Feb 2026',
              startDate: new Date('2026-02-01T00:00:00.000Z'),
              endDate: new Date('2026-02-28T00:00:00.000Z'),
            },
          ]),
        },
      };

      if (options?.withExecuteRawUnsafe !== false) {
        txClient.$executeRawUnsafe = vi.fn(async (sql: string) => {
          sqlCommands.push(sql);
          return 0;
        });
      }

      return { txClient, sqlCommands };
    };

    const assertZeroGlobalPrismaDelegatesCalled = () => {
      expect(prisma.company.findUnique).not.toHaveBeenCalled();
      expect(prisma.journalEntry.findMany).not.toHaveBeenCalled();
      expect(prisma.journalLine.groupBy).not.toHaveBeenCalled();
      expect(prisma.journalLine.findMany).not.toHaveBeenCalled();
      expect(prisma.accountLedger.findMany).not.toHaveBeenCalled();
      expect(prisma.invoice.findMany).not.toHaveBeenCalled();
      expect(prisma.customerReceipt.findMany).not.toHaveBeenCalled();
      expect(prisma.paymentVoucher.findMany).not.toHaveBeenCalled();
      expect(prisma.expenseClaim.findMany).not.toHaveBeenCalled();
      expect(prisma.employee.findMany).not.toHaveBeenCalled();
    };

    it('runs all six checks inside exactly one RepeatableRead transaction (15,000 ms timeout) on a single distinct tx client with zero global prisma leaks and SAVEPOINT success lifecycle', async () => {
      const { txClient, sqlCommands } = createIsolatedTxClient({ withExecuteRawUnsafe: true });
      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
        cb(txClient)
      );

      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        companyId,
        { asOfDate: '2026-02-28' }
      );

      // 1 & 2 & 5: Exactly one $transaction call with RepeatableRead + 15,000 ms timeout (no nested tx in Check 4)
      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
      expect((prisma as any).$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
        timeout: DIAGNOSTICS_REPEATABLE_READ_TIMEOUT_MS,
      });
      expect(DIAGNOSTICS_REPEATABLE_READ_TIMEOUT_MS).toBe(15_000);

      // 3: All six checks and preamble executed on the single distinct txClient
      expect(txClient.company.findUnique).toHaveBeenCalled();
      expect(txClient.journalEntry.findMany).toHaveBeenCalledTimes(1);
      expect(txClient.journalLine.groupBy).toHaveBeenCalledTimes(2); // Check 1 + Check 4 AR GL
      expect(txClient.accountLedger.findMany).toHaveBeenCalled(); // Checks 2, 4, 5
      expect(txClient.invoice.findMany).toHaveBeenCalledTimes(2); // Check 3 + Check 4
      expect(txClient.customerReceipt.findMany).toHaveBeenCalledTimes(2); // Check 3 + Check 4
      expect(txClient.paymentVoucher.findMany).toHaveBeenCalledTimes(1); // Check 3
      expect(txClient.expenseClaim.findMany).toHaveBeenCalledTimes(1); // Check 3
      expect(txClient.fiscalPeriod.findMany).toHaveBeenCalledTimes(1); // Check 6

      // 4: Zero global prisma delegate invocations
      assertZeroGlobalPrismaDelegatesCalled();

      // 6: SAVEPOINT success lifecycle around Check 4
      expect(sqlCommands).toEqual([
        'SAVEPOINT sp_diag_ar_reconciliation',
        'RELEASE SAVEPOINT sp_diag_ar_reconciliation',
      ]);

      // 11: Tenant isolation across every queried delegate
      expect(txClient.journalEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ companyId }) })
      );
      expect(txClient.fiscalPeriod.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ companyId }) })
      );
      for (const call of txClient.accountLedger.findMany.mock.calls) {
        expect(call[0]?.where?.companyId).toBe(companyId);
      }
      for (const call of txClient.invoice.findMany.mock.calls) {
        expect(call[0]?.where?.companyId).toBe(companyId);
      }

      // 11: Unchanged response structure and check order
      expect(report.companyId).toBe(companyId);
      expect(report.asOfDate).toBe('2026-02-28');
      expect(report.readOnlyNotice).toBe(
        'Read-only diagnostic report. No financial records were modified or auto-repaired.'
      );
      expect(report.overallStatus).toBe('PASS');
      expect(report.checks.map((c) => c.code)).toEqual([
        'UNBALANCED_JOURNALS',
        'OPENING_BALANCE_EQUILIBRIUM',
        'ORPHANED_SUBLEDGER_POSTINGS',
        'AR_SUBLEDGER_GL_RECONCILIATION',
        'SINGLE_CURRENCY_CONSOLIDATION',
        'FISCAL_PERIOD_OVERLAP',
      ]);
      expect(report.checks.every((c) => c.status === 'PASS')).toBe(true);
    });

    it('recovers from a recoverable Check 4 SQL error via ROLLBACK TO SAVEPOINT + RELEASE SAVEPOINT, returns degraded WARN, and continues Checks 5 and 6 on the same tx client', async () => {
      const { txClient, sqlCommands } = createIsolatedTxClient({ withExecuteRawUnsafe: true });

      // Inject recoverable SQL error ONLY in Check 4's invoice query (Check 3 filters journalEntryId: null)
      txClient.invoice.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.journalEntryId === null) return [];
        const sqlErr: any = new Error('invalid input syntax for type uuid');
        sqlErr.code = '22P02';
        throw sqlErr;
      });

      // Seed anomalies for Check 5 (EUR ledger) and Check 6 (overlapping fiscal periods) to prove both still execute cleanly
      txClient.accountLedger.findMany.mockResolvedValue([
        {
          id: 'ldr-cash',
          companyId,
          code: '1001',
          name: 'Cash',
          currency: 'USD',
          isActive: true,
          openingBalance: new Decimal('1000.0000'),
          openingBalanceType: 'DEBIT',
        },
        {
          id: 'ldr-cap',
          companyId,
          code: '3001',
          name: 'Capital',
          currency: 'USD',
          isActive: true,
          openingBalance: new Decimal('1000.0000'),
          openingBalanceType: 'CREDIT',
        },
        {
          id: 'ldr-eur',
          companyId,
          code: '1099',
          name: 'Euro Bank',
          currency: 'EUR',
          isActive: true,
          openingBalance: new Decimal('0.0000'),
          openingBalanceType: 'DEBIT',
        },
      ]);
      txClient.fiscalPeriod.findMany.mockResolvedValue([
        {
          id: 'fp-1',
          companyId,
          periodName: 'Feb 2026',
          startDate: new Date('2026-02-01T00:00:00.000Z'),
          endDate: new Date('2026-02-28T00:00:00.000Z'),
        },
        {
          id: 'fp-2',
          companyId,
          periodName: 'Feb-Mar Overlap',
          startDate: new Date('2026-02-20T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
        },
      ]);

      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
        cb(txClient)
      );

      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        companyId,
        { asOfDate: '2026-02-28' }
      );

      // Exact SAVEPOINT rollback & release sequence
      expect(sqlCommands).toEqual([
        'SAVEPOINT sp_diag_ar_reconciliation',
        'ROLLBACK TO SAVEPOINT sp_diag_ar_reconciliation',
        'RELEASE SAVEPOINT sp_diag_ar_reconciliation',
      ]);

      // Check 4 preserves exact degraded WARN diagnostic
      const arCheck = report.checks.find((c) => c.code === 'AR_SUBLEDGER_GL_RECONCILIATION');
      expect(arCheck).toEqual({
        code: 'AR_SUBLEDGER_GL_RECONCILIATION',
        title: 'Accounts Receivable Subledger vs. GL Reconciliation',
        status: 'WARN',
        summary: 'Unable to evaluate AR reconciliation due to incomplete AR configuration.',
        count: 1,
        details: [],
      });

      // Checks 5 & 6 continued cleanly on the same txClient
      const currencyCheck = report.checks.find((c) => c.code === 'SINGLE_CURRENCY_CONSOLIDATION');
      expect(currencyCheck?.status).toBe('WARN');
      expect(currencyCheck?.count).toBe(1);

      const periodCheck = report.checks.find((c) => c.code === 'FISCAL_PERIOD_OVERLAP');
      expect(periodCheck?.status).toBe('FAIL');
      expect(periodCheck?.count).toBe(1);
      expect(report.overallStatus).toBe('FAIL');
      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
      assertZeroGlobalPrismaDelegatesCalled();
    });

    it('preserves and rethrows exact original error on retryable (40001/40P01/P2034) and unrecoverable savepoint rollback failures without continuing to Checks 5 and 6', async () => {
      // Case A: Retryable PostgreSQL serialization failure (40001) must NOT run ROLLBACK TO SAVEPOINT
      for (const errCode of ['40001', '40P01', 'P2034']) {
        const { txClient, sqlCommands } = createIsolatedTxClient({ withExecuteRawUnsafe: true });
        const retryableErr: any = new Error(`Simulated PG tx abort ${errCode}`);
        retryableErr.code = errCode;
        txClient.invoice.findMany.mockImplementation(async (args: any) => {
          if (args?.where?.journalEntryId === null) return [];
          throw retryableErr;
        });
        vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
          cb(txClient)
        );

        let caught: unknown;
        try {
          await FinancialControlReportService.getFinancialIntegrityDiagnostics(companyId, {
            asOfDate: '2026-02-28',
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBe(retryableErr);
        expect(sqlCommands).toEqual(['SAVEPOINT sp_diag_ar_reconciliation']);
        expect(txClient.fiscalPeriod.findMany).not.toHaveBeenCalled();
      }

      // Case B: Unrecoverable rollback failure on real PG tx (ROLLBACK TO SAVEPOINT fails -> outer tx dead)
      const { txClient: deadTx, sqlCommands: deadSql } = createIsolatedTxClient({
        withExecuteRawUnsafe: true,
      });
      const originalArError: any = new Error('Original Check 4 query failure');
      originalArError.code = 'XX000';
      deadTx.invoice.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.journalEntryId === null) return [];
        throw originalArError;
      });
      deadTx.$executeRawUnsafe.mockImplementation(async (sql: string) => {
        deadSql.push(sql);
        if (sql.startsWith('ROLLBACK TO SAVEPOINT')) {
          throw new Error('connection terminated unexpectedly');
        }
        return 0;
      });
      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) => cb(deadTx));

      let caughtDead: unknown;
      try {
        await FinancialControlReportService.getFinancialIntegrityDiagnostics(companyId, {
          asOfDate: '2026-02-28',
        });
      } catch (err) {
        caughtDead = err;
      }
      // Preserves exact original Check 4 error and never continues to Check 6 (no secondary 25P02 masking)
      expect(caughtDead).toBe(originalArError);
      expect(deadTx.fiscalPeriod.findMany).not.toHaveBeenCalled();
    });

    it('preserves compatibility with legacy partial Prisma mocks lacking $executeRawUnsafe', async () => {
      const { txClient } = createIsolatedTxClient({ withExecuteRawUnsafe: false });
      expect(txClient.$executeRawUnsafe).toBeUndefined();

      txClient.invoice.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.journalEntryId === null) return [];
        throw new Error('Incomplete AR mock setup');
      });

      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
        cb(txClient)
      );

      const report = await FinancialControlReportService.getFinancialIntegrityDiagnostics(
        companyId,
        { asOfDate: '2026-02-28' }
      );

      const arCheck = report.checks.find((c) => c.code === 'AR_SUBLEDGER_GL_RECONCILIATION');
      expect(arCheck?.status).toBe('WARN');
      expect(arCheck?.summary).toBe(
        'Unable to evaluate AR reconciliation due to incomplete AR configuration.'
      );
      expect(txClient.fiscalPeriod.findMany).toHaveBeenCalledTimes(1);
      expect(report.checks.find((c) => c.code === 'FISCAL_PERIOD_OVERLAP')?.status).toBe('PASS');

      // Even without $executeRawUnsafe, retryable tx-abort errors (40001) still rethrow untouched
      const { txClient: txRetryMock } = createIsolatedTxClient({ withExecuteRawUnsafe: false });
      const serErr: any = new Error('could not serialize access');
      serErr.code = '40001';
      txRetryMock.invoice.findMany.mockImplementation(async (args: any) => {
        if (args?.where?.journalEntryId === null) return [];
        throw serErr;
      });
      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
        cb(txRetryMock)
      );
      await expect(
        FinancialControlReportService.getFinancialIntegrityDiagnostics(companyId, {
          asOfDate: '2026-02-28',
        })
      ).rejects.toBe(serErr);
    });

    it('preserves validateOpeningBalances() 1-arg global compatibility and 2-arg tx-client isolation', async () => {
      const sampleLedgers = [
        {
          id: 'l-1',
          companyId,
          openingBalance: new Decimal('500.0000'),
          openingBalanceType: 'DEBIT',
        },
        {
          id: 'l-2',
          companyId,
          openingBalance: new Decimal('300.0000'),
          openingBalanceType: 'CREDIT',
        },
      ];

      // 1-arg call uses global prisma
      vi.mocked(prisma.accountLedger.findMany).mockResolvedValueOnce(sampleLedgers as any);
      const legacyResult = await AccountingReportService.validateOpeningBalances(companyId);
      expect(prisma.accountLedger.findMany).toHaveBeenCalledWith({ where: { companyId } });
      expect(legacyResult).toEqual({
        isBalanced: false,
        totalOpeningDebit: '500.0000',
        totalOpeningCredit: '300.0000',
        discrepancy: '200.0000',
        unbalancedLedgersCount: 2,
        nonZeroOpeningLedgersCount: 2,
      });

      // 2-arg call uses supplied txClient exclusively (zero global prisma calls)
      vi.mocked(prisma.accountLedger.findMany).mockClear();
      const txOnly: any = {
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'l-1',
              companyId,
              openingBalance: new Decimal('500.0000'),
              openingBalanceType: 'DEBIT',
            },
            {
              id: 'l-2',
              companyId,
              openingBalance: new Decimal('500.0000'),
              openingBalanceType: 'CREDIT',
            },
          ]),
        },
      };
      const txResult = await AccountingReportService.validateOpeningBalances(companyId, txOnly);
      expect(txOnly.accountLedger.findMany).toHaveBeenCalledWith({ where: { companyId } });
      expect(prisma.accountLedger.findMany).not.toHaveBeenCalled();
      expect(txResult).toEqual({
        isBalanced: true,
        totalOpeningDebit: '500.0000',
        totalOpeningCredit: '500.0000',
        discrepancy: '0.0000',
        unbalancedLedgersCount: 0,
        nonZeroOpeningLedgersCount: 2,
      });
    });

    it('keeps standalone getCustomerReceivablesAging() on default RepeatableRead options (without diagnostics 15,000 ms timeout) with unchanged calculations', async () => {
      const { txClient } = createIsolatedTxClient({ withExecuteRawUnsafe: false });
      vi.mocked((prisma as any).$transaction).mockImplementationOnce(async (cb: any) =>
        cb(txClient)
      );

      const arReport = await FinancialControlReportService.getCustomerReceivablesAging(companyId, {
        asOfDate: '2026-02-28',
      });

      // Confirms 15,000 ms timeout applies ONLY to getFinancialIntegrityDiagnostics()
      expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
      expect((prisma as any).$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(arReport.companyId).toBe(companyId);
      expect(arReport.asOfDate).toBe('2026-02-28');
      expect(arReport.totals.current).toBe('250.0000');
      expect(arReport.totals.totalNetReceivable).toBe('250.0000');
      expect(arReport.glReconciliation.isReconciled).toBe(true);
      expect(arReport.glReconciliation.arGlBalance).toBe('250.0000');
      assertZeroGlobalPrismaDelegatesCalled();
    });
  });
});

