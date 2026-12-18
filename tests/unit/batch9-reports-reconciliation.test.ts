import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import { FinancialControlReportService } from '../../src/server/services/financial-control-report.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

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
});
