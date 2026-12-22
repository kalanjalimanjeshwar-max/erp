import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { PaymentVoucherController } from '../../src/server/controllers/payment-voucher.controller.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from '../../src/server/services/journal.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { PayrollController } from '../../src/server/controllers/payroll.controller.js';
import { ExpenseClaimController } from '../../src/server/controllers/expense-claim.controller.js';
import { CompanyBankAccountController } from '../../src/server/controllers/company-bank-account.controller.js';
import { AccountingController } from '../../src/server/controllers/accounting.controller.js';
import { errorHandler } from '../../src/server/middleware/error.middleware.js';
import {
  findAutoDiscoveredPayrollExpenseLedger,
  matchesPayrollExpenseAutoDiscoveryName,
} from '../../src/server/accounting/payroll-ledger-guard.js';
import { lockAccountingRowForUpdate } from '../../src/server/db/tx-safety.js';
import { prisma } from '../../src/server/db/client.js';
import type { AuthUser, PaymentVoucherCategory } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const CREATOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const APPROVER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const BANK_ACC_MAPPED_ID = '33333333-3333-4333-8333-333333333331';
const BANK_ACC_UNMAPPED_ID = '33333333-3333-4333-8333-333333333332';
const BANK_GL_ID = '44444444-4444-4444-8444-444444444401';

const EMP_PAYABLE_ID = '44444444-4444-4444-8444-444444444410';
const PAYROLL_EXPENSE_ID = '44444444-4444-4444-8444-444444444411';
const EMP_ADVANCE_ID = '44444444-4444-4444-8444-444444444412';
const SUPPLIER_PAYABLE_ID = '44444444-4444-4444-8444-444444444413';
const VENDOR_ADVANCE_ID = '44444444-4444-4444-8444-444444444414';
const PURCHASE_PAYABLE_ID = '44444444-4444-4444-8444-444444444415';
const PURCHASE_DIRECT_ID = '44444444-4444-4444-8444-444444444416';
const OPERATING_EXPENSE_ID = '44444444-4444-4444-8444-444444444417';
const OTHER_PAYABLE_ID = '44444444-4444-4444-8444-444444444418';
const INCOME_LEDGER_ID = '44444444-4444-4444-8444-444444444419';
const INACTIVE_LEDGER_ID = '44444444-4444-4444-8444-444444444420';
const UNCLASSIFIED_LIABILITY_ID = '44444444-4444-4444-8444-444444444421';
const CUSTOMER_AR_ID = '44444444-4444-4444-8444-444444444422';

const VOUCHER_ID = '55555555-5555-4555-8555-555555555501';
const FISCAL_PERIOD_ID = '66666666-6666-4666-8666-666666666601';
const JOURNAL_ID = '77777777-7777-4777-8777-777777777701';
const REV_JOURNAL_ID = '77777777-7777-4777-8777-777777777702';

const creatorUser: AuthUser = {
  id: CREATOR_ID,
  userId: CREATOR_ID,
  companyId: COMPANY_A,
  email: 'maker@company.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const approverUser: AuthUser = {
  id: APPROVER_ID,
  userId: APPROVER_ID,
  companyId: COMPANY_A,
  email: 'checker@company.test',
  fullName: 'Checker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

function buildLedgerCatalog() {
  return [
    {
      id: BANK_GL_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1001',
      name: 'HDFC Operating Bank',
      currency: 'USD',
      isActive: true,
      openingBalance: '100000.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Bank Accounts', rootType: 'ASSET' as const },
    },
    {
      id: EMP_PAYABLE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2101',
      name: 'Alice Emp Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: 'emp-1',
      employee: { id: 'emp-1', companyId: COMPANY_A, ledgerId: EMP_PAYABLE_ID },
      paymentClassification: 'EMPLOYEE_PAYABLE' as const,
      group: { name: 'Employee Payables', rootType: 'LIABILITY' as const },
    },
    {
      id: PAYROLL_EXPENSE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-exp',
      code: '5001',
      name: 'Salaries & Wages Expense',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Payroll Expenses', rootType: 'EXPENSE' as const },
    },
    {
      id: EMP_ADVANCE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1201',
      name: 'Staff Advance Asset',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'EMPLOYEE_ADVANCE' as const,
      group: { name: 'Current Assets', rootType: 'ASSET' as const },
    },
    {
      id: SUPPLIER_PAYABLE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2201',
      name: 'Acme Supplies Creditor',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: 'SUPPLIER_PAYABLE' as const,
      group: { name: 'Accounts Payable', rootType: 'LIABILITY' as const },
    },
    {
      id: VENDOR_ADVANCE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1205',
      name: 'Vendor Prepayments',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'VENDOR_ADVANCE' as const,
      group: { name: 'Advances & Prepayments', rootType: 'ASSET' as const },
    },
    {
      id: PURCHASE_PAYABLE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2250',
      name: 'Raw Material Purchase Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: 'PURCHASE_PAYABLE' as const,
      group: { name: 'Trade Liabilities', rootType: 'LIABILITY' as const },
    },
    {
      id: PURCHASE_DIRECT_ID,
      companyId: COMPANY_A,
      groupId: 'grp-exp',
      code: '5105',
      name: 'Direct Consumables Purchase',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'PURCHASE_DIRECT' as const,
      group: { name: 'Direct Costs', rootType: 'EXPENSE' as const },
    },
    {
      id: OPERATING_EXPENSE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-exp',
      code: '5201',
      name: 'Office Utilities Expense',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'OPERATING_EXPENSE' as const,
      group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
    },
    {
      id: OTHER_PAYABLE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2301',
      name: 'Statutory Tax Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: 'OTHER_PAYABLE' as const,
      group: { name: 'Statutory Liabilities', rootType: 'LIABILITY' as const },
    },
    {
      id: INCOME_LEDGER_ID,
      companyId: COMPANY_A,
      groupId: 'grp-inc',
      code: '4001',
      name: 'Consulting Revenue',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Revenue', rootType: 'INCOME' as const },
    },
    {
      id: INACTIVE_LEDGER_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2299',
      name: 'Inactive Vendor',
      currency: 'USD',
      isActive: false,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: 'SUPPLIER_PAYABLE' as const,
      group: { name: 'Accounts Payable', rootType: 'LIABILITY' as const },
    },
    {
      // Intentionally named "Supplier Salary Advance Expense" to prove ZERO substring matching!
      id: UNCLASSIFIED_LIABILITY_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2999',
      name: 'Supplier Salary Advance Expense Trap',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Other Liabilities', rootType: 'LIABILITY' as const },
    },
    {
      id: CUSTOMER_AR_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1101',
      name: 'Customer AR Control',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'OTHER_PAYMENT_ELIGIBLE' as const,
      group: { name: 'Accounts Receivable', rootType: 'ASSET' as const },
    },
  ];
}

describe('CoreERP Phase 2: General Payment Voucher Service & Hardening', () => {
  let catalog: ReturnType<typeof buildLedgerCatalog>;
  let ledgerById: Map<string, ReturnType<typeof buildLedgerCatalog>[number]>;
  let bankAccountsById: Map<string, any>;
  let payableCreditsByLedgerId: Map<string, { debit: string; credit: string }>;
  let voucherStore: Map<string, any>;
  let rawLockQueries: string[];
  let rawLockCalls: Array<{ sql: string; values: any[] }>;

  const createTxMock = () => ({
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      rawLockQueries.push(sql);
      rawLockCalls.push({ sql, values });
      return [{ id: 'locked' }];
    }),
    companySetting: {
      findMany: vi.fn(async () => [
        { key: 'PAYROLL_EXPENSE_LEDGER_ID', value: PAYROLL_EXPENSE_ID },
      ]),
      findUnique: vi.fn(async () => null),
    },
    companyBankAccount: {
      findMany: vi.fn(async () => [{ ledgerId: BANK_GL_ID }]),
      findFirst: vi.fn(async ({ where }: any) => {
        const acc = bankAccountsById.get(where.id);
        return acc && acc.companyId === where.companyId ? acc : null;
      }),
    },
    customer: {
      findMany: vi.fn(async () => [{ receivableLedgerId: CUSTOMER_AR_ID }]),
    },
    employee: {
      findFirst: vi.fn(async () => null),
    },
    accountLedger: {
      findMany: vi.fn(async ({ where }: any) =>
        catalog.filter(
          (l) =>
            l.companyId === where.companyId &&
            (where.isActive === undefined || l.isActive === where.isActive)
        )
      ),
      findFirst: vi.fn(async ({ where }: any) => {
        const l = ledgerById.get(where.id);
        return l && l.companyId === where.companyId ? l : null;
      }),
    },
    journalLine: {
      aggregate: vi.fn(async ({ where }: any) => {
        const totals = payableCreditsByLedgerId.get(where.ledgerId) || {
          debit: '0.0000',
          credit: '0.0000',
        };
        return { _sum: totals };
      }),
      groupBy: vi.fn(async ({ where }: any) => {
        const ids: string[] = where.ledgerId?.in || [];
        return ids.map((ledgerId) => ({
          ledgerId,
          _sum: payableCreditsByLedgerId.get(ledgerId) || { debit: '0.0000', credit: '0.0000' },
        }));
      }),
    },
    expenseClaim: {
      aggregate: vi.fn(async () => ({ _sum: { totalAmount: null }, _count: { _all: 0 } })),
      groupBy: vi.fn(async () => []),
      findMany: vi.fn(async () => []),
    },
    paymentVoucher: {
      findMany: vi.fn(async () => Array.from(voucherStore.values())),
      findFirst: vi.fn(async ({ where }: any) => {
        for (const v of voucherStore.values()) {
          if (
            v.companyId === where.companyId &&
            where.idempotencyKey &&
            v.idempotencyKey === where.idempotencyKey
          ) {
            return v;
          }
        }
        return null;
      }),
      findUnique: vi.fn(async ({ where }: any) => voucherStore.get(where.id) || null),
      create: vi.fn(async ({ data }: any) => {
        const record = {
          id: VOUCHER_ID,
          ...data,
          paidToLedger: ledgerById.get(data.paidToLedgerId),
          advanceLedger: data.advanceLedgerId ? ledgerById.get(data.advanceLedgerId) : null,
          bankAccount: bankAccountsById.get(data.bankAccountId),
          paymentFromLedger: ledgerById.get(data.paymentFromLedgerId),
          journalEntry: null,
          reversalJournalEntry: null,
          createdByUser: { fullName: 'Maker Admin' },
          approvedByUser: null,
          postedByUser: null,
          reversedByUser: null,
          createdAt: new Date('2026-12-06T00:00:00Z'),
          updatedAt: new Date('2026-12-06T00:00:00Z'),
        };
        voucherStore.set(record.id, record);
        return record;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const current = voucherStore.get(where.id);
        const statusMatches =
          !where.status ||
          (typeof where.status === 'string'
            ? current?.status === where.status
            : Array.isArray(where.status?.in)
              ? where.status.in.includes(current?.status)
              : true);
        if (!current || current.companyId !== where.companyId || !statusMatches) {
          return { count: 0 };
        }
        const updated = {
          ...current,
          ...data,
          paidToLedger: data.paidToLedgerId ? ledgerById.get(data.paidToLedgerId) : current.paidToLedger,
          advanceLedger:
            data.advanceLedgerId !== undefined
              ? data.advanceLedgerId
                ? ledgerById.get(data.advanceLedgerId)
                : null
              : current.advanceLedger,
          bankAccount: data.bankAccountId ? bankAccountsById.get(data.bankAccountId) : current.bankAccount,
          paymentFromLedger: data.paymentFromLedgerId
            ? ledgerById.get(data.paymentFromLedgerId)
            : current.paymentFromLedger,
          approvedByUser:
            data.approvedByUserId === null
              ? null
              : data.approvedByUserId
                ? { fullName: 'Checker Admin' }
                : current.approvedByUser,
          postedByUser: data.postedByUserId ? { fullName: 'Checker Admin' } : current.postedByUser,
          reversedByUser: data.reversedByUserId ? { fullName: 'Checker Admin' } : current.reversedByUser,
          journalEntry: data.journalEntryId
            ? { id: data.journalEntryId, voucherNumber: 'JV-2026-00010', status: 'POSTED' }
            : current.journalEntry,
          reversalJournalEntry: data.reversalJournalEntryId
            ? { id: data.reversalJournalEntryId, voucherNumber: 'JV-2026-00011', status: 'POSTED' }
            : current.reversalJournalEntry,
          updatedAt: new Date('2026-12-06T01:00:00Z'),
        };
        voucherStore.set(where.id, updated);
        return { count: 1 };
      }),
    },
  });

  let txMock: ReturnType<typeof createTxMock>;

  beforeEach(() => {
    vi.restoreAllMocks();
    catalog = buildLedgerCatalog();
    ledgerById = new Map(catalog.map((l) => [l.id, l]));
    bankAccountsById = new Map([
      [
        BANK_ACC_MAPPED_ID,
        {
          id: BANK_ACC_MAPPED_ID,
          companyId: COMPANY_A,
          bankName: 'HDFC Main Operating',
          accountHolderName: 'CoreERP Inc',
          accountNumber: '1234567890',
          currency: 'USD',
          isActive: true,
          ledgerId: BANK_GL_ID,
          ledger: ledgerById.get(BANK_GL_ID),
        },
      ],
      [
        BANK_ACC_UNMAPPED_ID,
        {
          id: BANK_ACC_UNMAPPED_ID,
          companyId: COMPANY_A,
          bankName: 'Legacy Unmapped Bank',
          accountHolderName: 'CoreERP Inc',
          accountNumber: '9999888877',
          currency: 'USD',
          isActive: true,
          ledgerId: null,
          ledger: null,
        },
      ],
    ]);
    payableCreditsByLedgerId = new Map([
      [EMP_PAYABLE_ID, { debit: '0.0000', credit: '5000.0000' }],
      [SUPPLIER_PAYABLE_ID, { debit: '1000.0000', credit: '4000.0000' }], // 3000 net payable
      [PURCHASE_PAYABLE_ID, { debit: '0.0000', credit: '2500.0000' }],
      [OTHER_PAYABLE_ID, { debit: '0.0000', credit: '800.0000' }],
    ]);
    voucherStore = new Map();
    rawLockQueries = [];
    rawLockCalls = [];
    txMock = createTxMock();

    // Wire prisma singleton mocks for standalone queries & transactions
    (prisma as any).$transaction = vi.fn(async (cb: any) => cb(txMock));
    (prisma as any).companySetting = txMock.companySetting;
    (prisma as any).companyBankAccount = txMock.companyBankAccount;
    (prisma as any).customer = txMock.customer;
    (prisma as any).employee = txMock.employee;
    (prisma as any).accountLedger = txMock.accountLedger;
    (prisma as any).journalLine = txMock.journalLine;
    (prisma as any).expenseClaim = txMock.expenseClaim;
    (prisma as any).paymentVoucher = txMock.paymentVoucher;
    (prisma as any).payslip = { findMany: vi.fn(async () => []) };
    (prisma as any).rolePermission = {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    };

    vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
    vi.spyOn(CompanyBankAccountService, 'validateBankLedgerMapping').mockImplementation(
      async (_companyId, ledgerId) => ledgerId || null
    );
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'PV-2026-00001',
      sequenceNumber: 1,
      prefix: 'PV',
      fiscalYear: '2026',
      documentType: 'PAYMENT_VOUCHER' as any,
      companyId: COMPANY_A,
      paddingZeros: 5,
    });
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
  });

  it('1. filters eligible existing active ledgers strictly by explicit classification (zero substring matching)', async () => {
    const cases: Array<{
      category: PaymentVoucherCategory;
      expectedIds: string[];
      expectedSupportsOutstanding: Record<string, boolean>;
    }> = [
      {
        category: 'SALARY_EMPLOYEE',
        expectedIds: [EMP_PAYABLE_ID],
        expectedSupportsOutstanding: { [EMP_PAYABLE_ID]: true },
      },
      {
        category: 'SUPPLIER_VENDOR',
        expectedIds: [SUPPLIER_PAYABLE_ID],
        expectedSupportsOutstanding: { [SUPPLIER_PAYABLE_ID]: true },
      },
      {
        category: 'PURCHASE_ITEM',
        expectedIds: [PURCHASE_PAYABLE_ID, PURCHASE_DIRECT_ID],
        expectedSupportsOutstanding: {
          [PURCHASE_PAYABLE_ID]: true,
          [PURCHASE_DIRECT_ID]: false,
        },
      },
      {
        category: 'EXPENSE_PAYMENT',
        expectedIds: [OPERATING_EXPENSE_ID],
        expectedSupportsOutstanding: { [OPERATING_EXPENSE_ID]: false },
      },
      {
        category: 'EMPLOYEE_ADVANCE',
        expectedIds: [EMP_ADVANCE_ID],
        expectedSupportsOutstanding: { [EMP_ADVANCE_ID]: false },
      },
      {
        category: 'OTHER_LEDGER',
        expectedIds: [OTHER_PAYABLE_ID],
        expectedSupportsOutstanding: { [OTHER_PAYABLE_ID]: true },
      },
    ];

    for (const c of cases) {
      const res = await PaymentVoucherService.getEligibleLedgers(COMPANY_A, c.category);
      const ids = res.ledgers.map((l) => l.id).sort();
      expect(ids).toEqual([...c.expectedIds].sort());
      // Trap unclassified ledger ("Supplier Salary Advance Expense Trap"), inactive, income, bank, AR, payroll expense never appear
      expect(ids).not.toContain(UNCLASSIFIED_LIABILITY_ID);
      expect(ids).not.toContain(INACTIVE_LEDGER_ID);
      expect(ids).not.toContain(INCOME_LEDGER_ID);
      expect(ids).not.toContain(BANK_GL_ID);
      expect(ids).not.toContain(CUSTOMER_AR_ID);
      expect(ids).not.toContain(PAYROLL_EXPENSE_ID);

      for (const l of res.ledgers) {
        expect(l.supportsOutstandingBalance).toBe(c.expectedSupportsOutstanding[l.id]);
        if (!l.supportsOutstandingBalance) {
          expect(l.outstandingBalance).toBeNull();
          expect(l.outstandingBalanceLabel).toBe('Not Applicable');
        }
      }
    }
  });

  it('2. enforces strict 1-to-1 Paid To Ledger and rejects multi-ledger allocations', async () => {
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: SUPPLIER_PAYABLE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Multi ledger attempt',
        allocations: [{ ledgerId: SUPPLIER_PAYABLE_ID, amount: '500' }],
      } as any)
    ).rejects.toMatchObject({ statusCode: 400, code: 'SINGLE_LEDGER_REQUIRED' });
  });

  it('3. blocks unmapped Bank/Cash account without fallback or auto-creation', async () => {
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: SUPPLIER_PAYABLE_ID,
        bankAccountId: BANK_ACC_UNMAPPED_ID,
        amount: '500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Unmapped bank attempt',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'BANK_ACCOUNT_GL_UNMAPPED' });
  });

  it('4. blocks Salary Expense ledger in SALARY_EMPLOYEE and EXPENSE_PAYMENT (prevents double-expensing)', async () => {
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: PAYROLL_EXPENSE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '1000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong salary expense debit',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: PAYROLL_EXPENSE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '1000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Wrong payroll expense direct payment',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });
  });

  it('5. executes full DRAFT -> APPROVED -> POSTED workflow for partial Salary payment (Dr Employee Payable / Cr Bank-Cash) with four-eyes control', async () => {
    const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00010',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '2000.0000',
      totalCredit: '2000.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    // Step 1: Create DRAFT (partial payment 2000 against 5000 outstanding)
    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: EMP_PAYABLE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '2000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-SAL-01',
      narration: 'Partial salary settlement for Nov 2026',
    });

    expect(draft.status).toBe('DRAFT');
    expect(draft.voucherNumber).toBe('PV-2026-00001');
    expect(draft.outstandingBalanceSnapshot).toBe('5000.0000');
    expect(draft.settlementAmount).toBe('2000.0000');
    expect(draft.excessAdvanceAmount).toBe('0.0000');

    // Step 2: Posting DRAFT directly must fail
    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_NOT_APPROVED' });

    // Step 3: Four-eyes control — creator cannot approve own voucher
    await expect(
      PaymentVoucherService.approvePaymentVoucher(creatorUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    // Step 4: Independent approver approves
    const approved = await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
    expect(approved.status).toBe('APPROVED');
    expect(approved.approvedByUserId).toBe(APPROVER_ID);

    // Editing APPROVED voucher must fail
    await expect(
      PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, { narration: 'Tamper' })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Step 5: Post APPROVED voucher
    const posted = await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);
    expect(posted.status).toBe('POSTED');
    expect(posted.journalEntryId).toBe(JOURNAL_ID);

    // Verify JournalService.createJournal received exact Dr Employee Payable / Cr Bank-Cash lines inside tx
    expect(createJournalSpy).toHaveBeenCalledTimes(1);
    const [, journalInput, , passedTx] = createJournalSpy.mock.calls[0];
    expect(passedTx).toBe(txMock);
    expect(journalInput.autoPost).toBe(true);
    expect(journalInput.idempotencyKey).toBe(`PV_POST:${draft.id}`);
    expect(journalInput.lines).toEqual([
      expect.objectContaining({ ledgerId: EMP_PAYABLE_ID, debit: '2000.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '2000.0000' }),
    ]);

    // Verify FOR UPDATE row locks were acquired on PaymentVoucher and AccountLedger
    expect(rawLockQueries.some((q) => q.includes('"PaymentVoucher"') && q.includes('FOR UPDATE'))).toBe(true);
    expect(rawLockQueries.some((q) => q.includes('"AccountLedger"') && q.includes('FOR UPDATE'))).toBe(true);

    // Step 6: Duplicate posting blocked
    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_VOUCHER_ALREADY_POSTED' });

    // Step 7: Posted voucher immutability
    await expect(
      PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, { amount: '1500' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_IMMUTABLE' });
  });

  it('6. handles excess Supplier payment by splitting Dr Supplier Payable + Dr Vendor Advance Asset / Cr Bank-Cash, and blocks silent overpayment', async () => {
    // Supplier outstanding is 3000 (4000 cr - 1000 dr). Attempt 4500 without advanceLedgerId -> blocked!
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: SUPPLIER_PAYABLE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '4500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Overpayment without advance ledger',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'EXCESS_PAYMENT_ADVANCE_LEDGER_REQUIRED' });

    // Provide explicit VENDOR_ADVANCE asset ledger -> succeeds and splits 3000 settlement + 1500 advance
    const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00010',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '4500.0000',
      totalCredit: '4500.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: SUPPLIER_PAYABLE_ID,
      advanceLedgerId: VENDOR_ADVANCE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '4500',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Full settlement plus advance on account',
    });

    expect(draft.settlementAmount).toBe('3000.0000');
    expect(draft.excessAdvanceAmount).toBe('1500.0000');

    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
    await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);

    const [, journalInput] = createJournalSpy.mock.calls[0];
    expect(journalInput.lines).toEqual([
      expect.objectContaining({ ledgerId: SUPPLIER_PAYABLE_ID, debit: '3000.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: VENDOR_ADVANCE_ID, debit: '1500.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '4500.0000' }),
    ]);
  });

  it('7. posts Direct Expense Payment (Dr Expense / Cr Bank-Cash) and Employee Advance (Dr Employee Advance Asset / Cr Bank-Cash)', async () => {
    const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00010',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '350.0000',
      totalCredit: '350.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const expDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '350',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Electricity bill direct payment',
    });
    expect(expDraft.supportsOutstandingBalance).toBe(false);
    expect(expDraft.outstandingBalanceSnapshot).toBeNull();

    await PaymentVoucherService.approvePaymentVoucher(approverUser, expDraft.id);
    await PaymentVoucherService.postPaymentVoucher(approverUser, expDraft.id);

    expect(createJournalSpy.mock.calls[0][1].lines).toEqual([
      expect.objectContaining({ ledgerId: OPERATING_EXPENSE_ID, debit: '350.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '350.0000' }),
    ]);

    // Employee Advance
    voucherStore.clear();
    const advDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: EMP_ADVANCE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '1200',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Travel advance issued to employee',
    });
    expect(advDraft.supportsOutstandingBalance).toBe(false);
    await PaymentVoucherService.approvePaymentVoucher(approverUser, advDraft.id);
    await PaymentVoucherService.postPaymentVoucher(approverUser, advDraft.id);

    expect(createJournalSpy.mock.calls[1][1].lines).toEqual([
      expect.objectContaining({ ledgerId: EMP_ADVANCE_ID, debit: '1200.0000', credit: '0.0000' }),
      expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '1200.0000' }),
    ]);
  });

  it('8. reverses a POSTED voucher via JournalService.reverseJournal atomically and blocks duplicate reversal', async () => {
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00010',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const reverseSpy = vi.spyOn(JournalService, 'reverseJournal').mockResolvedValue({
      original: { id: JOURNAL_ID, status: 'REVERSED' } as any,
      reversal: {
        id: REV_JOURNAL_ID,
        voucherNumber: 'JV-2026-00011',
        status: 'POSTED',
      } as any,
    });

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'PURCHASE_ITEM',
      paidToLedgerId: PURCHASE_DIRECT_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '500',
      paymentMethod: 'CHEQUE',
      narration: 'Consumables purchase',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
    await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);

    const reversed = await PaymentVoucherService.reversePaymentVoucher(
      approverUser,
      draft.id,
      'Duplicate cheque issued'
    );

    expect(reversed.status).toBe('REVERSED');
    expect(reversed.reversalJournalEntryId).toBe(REV_JOURNAL_ID);
    expect(reverseSpy).toHaveBeenCalledWith(
      approverUser,
      JOURNAL_ID,
      expect.stringContaining('Duplicate cheque issued'),
      undefined,
      txMock,
      createTrustedInternalJournalContext('PAYMENT_VOUCHER')
    );

    await expect(
      PaymentVoucherService.reversePaymentVoucher(approverUser, draft.id, 'Second reversal')
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_VOUCHER_ALREADY_REVERSED' });
  });

  it('9. blocks creation/posting in locked or closed FiscalPeriod and enforces idempotency payload verification', async () => {
    // Idempotency replay with identical payload returns existing voucher; changed payload throws 409
    const first = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '250',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Courier charges',
      idempotencyKey: 'idem-pv-001',
    });

    const replay = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '250.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Courier charges',
      idempotencyKey: 'idem-pv-001',
    });
    expect(replay.id).toBe(first.id);

    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: OPERATING_EXPENSE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '999', // Modified payload!
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Courier charges',
        idempotencyKey: 'idem-pv-001',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

    // Closed/locked FiscalPeriod blocks posting
    const lockedErr = Object.assign(new Error('Fiscal period is locked.'), { statusCode: 400 });
    vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockRejectedValue(lockedErr);

    await expect(
      PaymentVoucherService.approvePaymentVoucher(approverUser, first.id)
    ).rejects.toThrow('Fiscal period is locked.');
  });

  it('10. enforces cross-tenant isolation, RBAC defaults, COA paymentClassification compatibility, and fail-closed row locks', async () => {
    const tenantBUser: AuthUser = {
      ...approverUser,
      companyId: COMPANY_B,
    };

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '100',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Tenant A payment',
    });

    // Tenant B cannot read or approve Tenant A's payment voucher
    await expect(
      PaymentVoucherService.getPaymentVoucherById(COMPANY_B, draft.id)
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      PaymentVoucherService.approvePaymentVoucher(tenantBUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 404 });

    // COA paymentClassification rejects rootType mismatch (e.g. EMPLOYEE_ADVANCE on LIABILITY)
    expect(() =>
      CoaService.validatePaymentClassification('LIABILITY', 'EMPLOYEE_ADVANCE')
    ).toThrow(/only permitted for ASSET ledgers/i);
    expect(CoaService.validatePaymentClassification('ASSET', 'EMPLOYEE_ADVANCE')).toBe(
      'EMPLOYEE_ADVANCE'
    );

    // RBAC defaults for PAYMENT_VOUCHER
    (prisma as any).rolePermission = {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    };
    const adminPerms = await PermissionService.getEffectivePermissionsForRole(COMPANY_A, 'ADMIN');
    const empPerms = await PermissionService.getEffectivePermissionsForRole(COMPANY_A, 'EMPLOYEE');
    const vicePerms = await PermissionService.getEffectivePermissionsForRole(COMPANY_A, 'VICE_ADMIN');
    expect(adminPerms.PAYMENT_VOUCHER.CREATE).toBe(true);
    expect(adminPerms.PAYMENT_VOUCHER.APPROVE).toBe(true);
    expect(vicePerms.PAYMENT_VOUCHER.VIEW).toBe(true);
    expect(vicePerms.PAYMENT_VOUCHER.APPROVE).toBe(false);
    expect(empPerms.PAYMENT_VOUCHER.VIEW).toBe(false);

    // Fail-closed row lock rejects invalid UUIDs for PaymentVoucher & AccountLedger
    await expect(
      lockAccountingRowForUpdate(txMock, 'PaymentVoucher', COMPANY_A, 'not-a-uuid')
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_UUID' });
  });

  // ============================================================================
  // Audit Remediation Regression Tests (CRITICAL-1, HIGH-1..4, MEDIUM-1..2, LOW)
  // ============================================================================

  it('11. CRITICAL-1: strictly requires OPERATING_EXPENSE on EXPENSE_PAYMENT and blocks Salaries Expense even without PAYROLL_EXPENSE_LEDGER_ID', async () => {
    // Simulate default company with NO PAYROLL_EXPENSE_LEDGER_ID in CompanySetting
    txMock.companySetting.findMany.mockResolvedValue([]);

    const UNCLASSIFIED_NORMAL_EXP_ID = '44444444-4444-4444-8444-444444444491';
    const unclassifiedNormalExpense = {
      id: UNCLASSIFIED_NORMAL_EXP_ID,
      companyId: COMPANY_A,
      groupId: 'grp-exp',
      code: '5299',
      name: 'Unclassified Misc Office Expense',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
    };
    catalog.push(unclassifiedNormalExpense);
    ledgerById.set(UNCLASSIFIED_NORMAL_EXP_ID, unclassifiedNormalExpense);

    // 1. Eligible ledgers for EXPENSE_PAYMENT must EXCLUDE both Salaries Expense AND unclassified expenses
    const eligible = await PaymentVoucherService.getEligibleLedgers(COMPANY_A, 'EXPENSE_PAYMENT');
    const eligibleIds = eligible.ledgers.map((l) => l.id);
    expect(eligibleIds).toContain(OPERATING_EXPENSE_ID);
    expect(eligibleIds).not.toContain(PAYROLL_EXPENSE_ID);
    expect(eligibleIds).not.toContain(UNCLASSIFIED_NORMAL_EXP_ID);

    // 2. Direct voucher creation targeting Salaries Expense (even with no PAYROLL_EXPENSE_LEDGER_ID) -> 400
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: PAYROLL_EXPENSE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '1000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Attempt direct debit to Salaries Expense',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

    // 3. Direct voucher creation targeting unclassified normal expense -> 400
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: UNCLASSIFIED_NORMAL_EXP_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '250',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Unclassified expense blocked until classified OPERATING_EXPENSE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

    // 4. Even if PAYROLL_EXPENSE_LEDGER_ID is explicitly set AND DB row has OPERATING_EXPENSE, STILL blocked
    txMock.companySetting.findMany.mockResolvedValue([
      { key: 'PAYROLL_EXPENSE_LEDGER_ID', value: PAYROLL_EXPENSE_ID },
    ]);
    (ledgerById.get(PAYROLL_EXPENSE_ID) as any).paymentClassification = 'OPERATING_EXPENSE';
    const eligibleAfterDbForce = await PaymentVoucherService.getEligibleLedgers(
      COMPANY_A,
      'EXPENSE_PAYMENT'
    );
    expect(eligibleAfterDbForce.ledgers.map((l) => l.id)).not.toContain(PAYROLL_EXPENSE_ID);

    // 5. CoaService rejects assigning OPERATING_EXPENSE to Payroll Salary Expense, Bank GL, or Customer AR
    (prisma as any).accountLedger.findUnique = vi.fn(async ({ where }: any) => {
      const l = ledgerById.get(where.id);
      return l ? { ...l, paymentClassification: null } : null;
    });
    (prisma as any).companySetting.findUnique = vi.fn(async () => ({
      value: PAYROLL_EXPENSE_ID,
    }));
    (prisma as any).companyBankAccount.findFirst = vi.fn(async ({ where }: any) =>
      where.ledgerId === BANK_GL_ID ? { id: BANK_ACC_MAPPED_ID, bankName: 'HDFC Main Operating' } : null
    );
    (prisma as any).customer.findFirst = vi.fn(async ({ where }: any) =>
      where.receivableLedgerId === CUSTOMER_AR_ID ? { id: 'cust-1', name: 'Acme Client' } : null
    );

    await expect(
      CoaService.updateLedger(creatorUser, PAYROLL_EXPENSE_ID, {
        paymentClassification: 'OPERATING_EXPENSE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED' });

    await expect(
      CoaService.updateLedger(creatorUser, BANK_GL_ID, {
        paymentClassification: 'OTHER_PAYMENT_ELIGIBLE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'BANK_LEDGER_CLASSIFICATION_FORBIDDEN' });

    await expect(
      CoaService.updateLedger(creatorUser, CUSTOMER_AR_ID, {
        paymentClassification: 'OTHER_PAYMENT_ELIGIBLE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'CUSTOMER_AR_CLASSIFICATION_FORBIDDEN' });
  });

  it('12. HIGH-1: unstrands APPROVED vouchers via returnToDraft (with mandatory re-approval) and cancelPaymentVoucher (blocking POSTED)', async () => {
    const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00050',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '3000.0000',
      totalCredit: '3000.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    // Draft created when Supplier payable outstanding = 3000 (no advanceLedgerId needed)
    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: SUPPLIER_PAYABLE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '3000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Supplier settlement',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);

    // Outstanding drops to 1000 before posting -> posting fails requiring advanceLedgerId
    payableCreditsByLedgerId.set(SUPPLIER_PAYABLE_ID, { debit: '3000.0000', credit: '4000.0000' });
    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 400, code: 'EXCESS_PAYMENT_ADVANCE_LEDGER_REQUIRED' });

    // Return APPROVED voucher to DRAFT -> clears approval and allows editing to attach advanceLedgerId
    const returned = await PaymentVoucherService.returnToDraft(
      approverUser,
      draft.id,
      'Outstanding dropped; attach Vendor Prepayments ledger'
    );
    expect(returned.status).toBe('DRAFT');
    expect(returned.approvedByUserId).toBeNull();

    // Edit DRAFT to attach advanceLedgerId
    const edited = await PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, {
      advanceLedgerId: VENDOR_ADVANCE_ID,
    });
    expect(edited.advanceLedgerId).toBe(VENDOR_ADVANCE_ID);

    // Creator STILL cannot self-approve after return-to-draft (four-eyes preserved)
    await expect(
      PaymentVoucherService.approvePaymentVoucher(creatorUser, draft.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    // Independent approver re-approves and posts successfully with 1000 settlement + 2000 advance
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
    const posted = await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);
    expect(posted.status).toBe('POSTED');
    expect(posted.settlementAmount).toBe('1000.0000');
    expect(posted.excessAdvanceAmount).toBe('2000.0000');
    expect(createJournalSpy).toHaveBeenCalledTimes(1);

    // Posted vouchers CANNOT be cancelled or returned to draft
    await expect(
      PaymentVoucherService.cancelPaymentVoucher(approverUser, posted.id, 'Cannot cancel posted')
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_IMMUTABLE' });
    await expect(
      PaymentVoucherService.returnToDraft(approverUser, posted.id, 'Cannot return posted')
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_IMMUTABLE' });

    // Cancel an APPROVED voucher -> transitions to CANCELLED and blocks edit/approve/post
    voucherStore.clear();
    const draft2 = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '400',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Approved voucher to cancel',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft2.id);

    const cancelled = await PaymentVoucherService.cancelPaymentVoucher(
      approverUser,
      draft2.id,
      'Vendor cancelled invoice'
    );
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.reversalReason).toBe('Vendor cancelled invoice');

    await expect(
      PaymentVoucherService.updatePaymentVoucher(creatorUser, cancelled.id, { narration: 'Edit' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_STATUS_TRANSITION' });
    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, cancelled.id)
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_VOUCHER_NOT_APPROVED' });
    await expect(
      PaymentVoucherService.cancelPaymentVoucher(approverUser, cancelled.id, 'Double cancel')
    ).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_VOUCHER_ALREADY_CANCELLED' });
  });

  it('13. HIGH-2: blocks Payment Voucher from paying open ACCOUNTS_APPROVED Expense Claim payables while allowing non-claim salary balance', async () => {
    // Employee Payable GL has 5000 credit balance; 1000 of it belongs to 2 open ACCOUNTS_APPROVED Expense Claims
    txMock.expenseClaim.aggregate.mockResolvedValue({
      _sum: { totalAmount: '1000.0000' },
      _count: { _all: 2 },
    });
    txMock.expenseClaim.groupBy.mockResolvedValue([
      { payableLedgerId: EMP_PAYABLE_ID, _sum: { totalAmount: '1000.0000' } },
    ]);

    // getEligibleLedgers subtracts reserved 1000 -> shows available non-claim payable balance = 4000
    const eligible = await PaymentVoucherService.getEligibleLedgers(COMPANY_A, 'SALARY_EMPLOYEE');
    const empRow = eligible.ledgers.find((l) => l.id === EMP_PAYABLE_ID)!;
    expect(empRow.outstandingBalance).toBe('4000.0000');
    expect(empRow.reservedExpenseClaimAmount).toBe('1000.0000');

    // Attempting to pay 4500 via Payment Voucher encroaches on reserved Expense Claim -> 409
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: EMP_PAYABLE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '4500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Would overlap with approved Expense Claims',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'EXPENSE_CLAIM_PAYABLE_RESERVED' });

    // Paying 4000 (the non-claim salary payable balance) succeeds cleanly
    const validSalary = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: EMP_PAYABLE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '4000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Non-claim salary payout',
    });
    expect(validSalary.settlementAmount).toBe('4000.0000');
    expect(validSalary.excessAdvanceAmount).toBe('0.0000');

    // ExpenseClaimService.recordPayment acquires AccountLedger + CompanyBankAccount locks
    // and rejects with 409 INSUFFICIENT_PAYABLE_BALANCE if payable GL balance is insufficient
    const CLAIM_ID = '88888888-8888-4888-8888-888888888801';
    (prisma as any).expenseClaim = {
      ...txMock.expenseClaim,
      findUnique: vi.fn(async () => ({
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-00500',
        employeeId: 'emp-1',
        status: 'ACCOUNTS_APPROVED',
        totalAmount: '1000.0000',
        payableLedgerId: EMP_PAYABLE_ID,
        employee: { id: 'emp-1', userId: 'other-employee-user', fullName: 'Alice' },
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => ({})),
    };
    (prisma as any).fiscalPeriod = {
      findFirst: vi.fn(async () => ({ id: FISCAL_PERIOD_ID, status: 'OPEN', isLocked: false })),
    };

    // Simulate depleted payable balance (only 200 remaining vs 1000 claim)
    payableCreditsByLedgerId.set(EMP_PAYABLE_ID, { debit: '4800.0000', credit: '5000.0000' });
    rawLockQueries = [];

    await expect(
      ExpenseClaimService.recordPayment(approverUser, CLAIM_ID, {
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: BANK_ACC_MAPPED_ID,
        paymentDate: '2026-12-06',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'INSUFFICIENT_PAYABLE_BALANCE' });

    // Confirm lock ordering in ExpenseClaimService matches PaymentVoucherService: AccountLedger -> CompanyBankAccount
    expect(rawLockQueries.some((q) => q.includes('FROM "AccountLedger"'))).toBe(true);
    expect(rawLockQueries.some((q) => q.includes('FROM "CompanyBankAccount"'))).toBe(true);
    const ledgerIdx = rawLockQueries.findIndex((q) => q.includes('FROM "AccountLedger"'));
    const bankIdx = rawLockQueries.findIndex((q) => q.includes('FROM "CompanyBankAccount"'));
    expect(ledgerIdx).toBeLessThan(bankIdx);
  });

  it('14. HIGH-3: locks CompanyBankAccount during postPaymentVoucher, returns 409 on deleteBankAccount in-use, and blocks COA mutations with pending vouchers', async () => {
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00060',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '1000.0000',
      totalCredit: '1000.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: EMP_PAYABLE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '1000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Lock order check',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);

    rawLockQueries = [];
    await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);

    // Deterministic lock order: PaymentVoucher -> AccountLedger -> CompanyBankAccount
    const pvIdx = rawLockQueries.findIndex((q) => q.includes('FROM "PaymentVoucher"'));
    const ledgerIdx = rawLockQueries.findIndex((q) => q.includes('FROM "AccountLedger"'));
    const bankIdx = rawLockQueries.findIndex((q) => q.includes('FROM "CompanyBankAccount"'));
    expect(pvIdx).toBeGreaterThanOrEqual(0);
    expect(ledgerIdx).toBeGreaterThan(pvIdx);
    expect(bankIdx).toBeGreaterThan(ledgerIdx);

    // CompanyBankAccountService.deleteBankAccount returns 409 BANK_ACCOUNT_IN_USE when referenced
    (prisma as any).companyBankAccount.findUnique = vi.fn(async () => ({
      id: BANK_ACC_MAPPED_ID,
      companyId: COMPANY_A,
      bankName: 'HDFC Main Operating',
      isDefault: false,
    }));
    (prisma as any).paymentVoucher.count = vi.fn(async () => 2);

    await expect(
      CompanyBankAccountService.deleteBankAccount(creatorUser, BANK_ACC_MAPPED_ID)
    ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_ACCOUNT_IN_USE' });

    // CoaService.updateLedger rejects classification changes while DRAFT/APPROVED Payment Vouchers reference ledger
    (prisma as any).accountLedger.findUnique = vi.fn(async () => ({
      ...ledgerById.get(SUPPLIER_PAYABLE_ID),
    }));
    (prisma as any).companySetting.findUnique = vi.fn(async () => null);
    (prisma as any).companyBankAccount.findFirst = vi.fn(async () => null);
    (prisma as any).customer.findFirst = vi.fn(async () => null);
    (prisma as any).paymentVoucher.count = vi.fn(async () => 1);

    await expect(
      CoaService.updateLedger(creatorUser, SUPPLIER_PAYABLE_ID, {
        paymentClassification: null,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_IN_USE_BY_PENDING_PAYMENT_VOUCHERS' });
  });

  it('15. HIGH-4: validates UUIDs and status/category enums on GET /payment-vouchers and /:id returning 400', async () => {
    await expect(
      PaymentVoucherService.getPaymentVoucherById(COMPANY_A, 'not-a-valid-uuid')
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_VOUCHER_ID' });

    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, {
        status: 'INVALID_STATUS' as any,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_PAYMENT_STATUS' });

    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, {
        category: 'BOGUS_CATEGORY' as any,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_PAYMENT_CATEGORY' });

    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, {
        paidToLedgerId: 'bad-ledger-id',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_LEDGER_ID' });

    await expect(
      PaymentVoucherService.listPaymentVouchers(COMPANY_A, {
        bankAccountId: 'bad-bank-id',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_BANK_ACCOUNT_ID' });

    // Controller forwards 400 to next(err)
    const next = vi.fn();
    await PaymentVoucherController.list(
      { user: creatorUser, query: { status: 'BOGUS' } } as any,
      { status: vi.fn().mockReturnThis(), json: vi.fn() } as any,
      next
    );
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, code: 'INVALID_PAYMENT_STATUS' })
    );
  });

  it('16. MEDIUM-1 & MEDIUM-2 & LOW-1: auto-clears stale advanceLedgerId on category switch, preserves historical display after reclassification, and passes tx to getBaseCurrency', async () => {
    const baseCurrencySpy = vi
      .spyOn(CompanyService, 'getBaseCurrency')
      .mockResolvedValue('USD');

    // Create Supplier draft with excess advanceLedgerId attached
    bankAccountsById.get(BANK_ACC_MAPPED_ID).currency = '';
    (ledgerById.get(SUPPLIER_PAYABLE_ID) as any).currency = '';

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: SUPPLIER_PAYABLE_ID,
      advanceLedgerId: VENDOR_ADVANCE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '4000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Supplier payment with excess',
    });
    expect(draft.advanceLedgerId).toBe(VENDOR_ADVANCE_ID);
    // LOW-1: getBaseCurrency called with active tx client
    expect(baseCurrencySpy).toHaveBeenCalledWith(COMPANY_A, txMock);

    // MEDIUM-1: PATCH switching category to EXPENSE_PAYMENT without resending advanceLedgerId auto-clears it
    const updated = await PaymentVoucherService.updatePaymentVoucher(creatorUser, draft.id, {
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      amount: '400',
    });
    expect(updated.category).toBe('EXPENSE_PAYMENT');
    expect(updated.advanceLedgerId).toBeNull();
    expect(updated.supportsOutstandingBalance).toBe(false);

    // MEDIUM-2: Historical POSTED voucher preserves supportsOutstandingBalance from snapshot even if ledger is later reclassified
    voucherStore.clear();
    bankAccountsById.get(BANK_ACC_MAPPED_ID).currency = 'USD';
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00070',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const purchasePayableDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'PURCHASE_ITEM',
      paidToLedgerId: PURCHASE_PAYABLE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '500',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Purchase payable settlement',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, purchasePayableDraft.id);
    await PaymentVoucherService.postPaymentVoucher(approverUser, purchasePayableDraft.id);

    // Simulate COA reclassification later changing PURCHASE_PAYABLE -> OTHER_PAYMENT_ELIGIBLE
    (ledgerById.get(PURCHASE_PAYABLE_ID) as any).paymentClassification = 'OTHER_PAYMENT_ELIGIBLE';

    const historical = await PaymentVoucherService.getPaymentVoucherById(
      COMPANY_A,
      purchasePayableDraft.id
    );
    expect(historical.status).toBe('POSTED');
    expect(historical.supportsOutstandingBalance).toBe(true);
    expect(historical.outstandingBalanceSnapshot).toBe('2500.0000');
  });

  it('17. FINDING-1: protects compound payroll ledger names (StaffSalaries, PayrollExpenses, MonthlyWages, DirectWages) while allowing legitimate Payroll Software Subscription / Processing Fees', async () => {
    // No explicit PAYROLL_EXPENSE_LEDGER_ID configured -> tests shared auto-discovery consistency
    (txMock.companySetting as any).findMany = vi.fn(async () => []);
    (txMock.companySetting as any).findUnique = vi.fn(async () => null);
    (prisma as any).companySetting = txMock.companySetting;

    const compoundNames = ['StaffSalaries', 'PayrollExpenses', 'MonthlyWages', 'DirectWages'];
    for (let i = 0; i < compoundNames.length; i++) {
      const id = `44444444-4444-4444-8444-44444444450${i}`;
      const ledger = {
        id,
        companyId: COMPANY_A,
        groupId: 'grp-exp',
        code: `510${i}`,
        name: compoundNames[i],
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT' as const,
        employeeId: null,
        paymentClassification: 'OPERATING_EXPENSE' as const,
        group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
      };
      ledgerById.set(id, ledger as any);

      // PaymentVoucherService blocks direct EXPENSE_PAYMENT even if somehow classified OPERATING_EXPENSE
      await expect(
        PaymentVoucherService.createPaymentVoucher(creatorUser, {
          voucherDate: '2026-12-06',
          category: 'EXPENSE_PAYMENT',
          paidToLedgerId: id,
          bankAccountId: BANK_ACC_MAPPED_ID,
          amount: '1000',
          paymentMethod: 'BANK_TRANSFER',
          narration: `Blocked compound payroll name ${compoundNames[i]}`,
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

      // CoaService blocks assigning OPERATING_EXPENSE classification
      (txMock.accountLedger as any).findUnique = vi.fn(async () => ({
        ...ledger,
        paymentClassification: null,
      }));
      await expect(
        CoaService.updateLedger(creatorUser, id, { paymentClassification: 'OPERATING_EXPENSE' })
      ).rejects.toMatchObject({ statusCode: 400, code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED' });
    }

    // Legitimate vendor/software/service operating expenses MUST NOT be false-positively blocked
    const legitimateNames = [
      'Payroll Software Subscription',
      'Payroll Processing Fees',
      'Payroll Outsourcing Fees',
      'Salary Survey Expense',
    ];
    for (let i = 0; i < legitimateNames.length; i++) {
      const id = `44444444-4444-4444-8444-44444444460${i}`;
      const ledger = {
        id,
        companyId: COMPANY_A,
        groupId: 'grp-exp',
        code: `520${i}`,
        name: legitimateNames[i],
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT' as const,
        employeeId: null,
        paymentClassification: null as any,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
      };
      ledgerById.set(id, ledger as any);

      // Payroll auto-discovery skips legitimate vendor service/software expenses
      const discovered = await findAutoDiscoveredPayrollExpenseLedger(COMPANY_A, {
        accountLedger: {
          findMany: vi.fn(async () => [ledger]),
        },
      });
      expect(discovered).toBeNull();

      // CoaService ALLOWS classifying as OPERATING_EXPENSE
      (txMock.accountLedger as any).findUnique = vi.fn(async () => ledger);
      (txMock.accountLedger as any).update = vi.fn(async ({ data }: any) => ({
        ...ledger,
        ...data,
      }));
      (txMock.companyBankAccount as any).findFirst = vi.fn(async () => null);
      (txMock.customer as any).findFirst = vi.fn(async () => null);
      (txMock.paymentVoucher as any).count = vi.fn(async () => 0);

      const updated = await CoaService.updateLedger(creatorUser, id, {
        paymentClassification: 'OPERATING_EXPENSE',
      });
      expect(updated.paymentClassification).toBe('OPERATING_EXPENSE');

      // PaymentVoucherService ALLOWS EXPENSE_PAYMENT once classified OPERATING_EXPENSE
      ledger.paymentClassification = 'OPERATING_EXPENSE';
      (txMock.companyBankAccount as any).findFirst = vi.fn(async ({ where }: any) => {
        const acc = bankAccountsById.get(where.id);
        return acc && acc.companyId === where.companyId ? acc : null;
      });
      voucherStore.clear();
      const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: id,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '250',
        paymentMethod: 'BANK_TRANSFER',
        narration: `Vendor payment for ${legitimateNames[i]}`,
      });
      expect(draft.paidToLedgerId).toBe(id);
      expect(draft.status).toBe('DRAFT');
    }
  });

  it('18. FINDING-1: protects custom-named ledgers used via per-run payroll overrides / posted payroll journals and blocks PayrollService.postPeriod against OPERATING_EXPENSE ledgers', async () => {
    const CUSTOM_STAFF_COMP_ID = '44444444-4444-4444-8444-444444444701';
    const PAYROLL_JOURNAL_ID = '77777777-7777-4777-8777-777777777799';
    const staffCompLedger = {
      id: CUSTOM_STAFF_COMP_ID,
      companyId: COMPANY_A,
      groupId: 'grp-exp',
      code: '5301',
      name: 'Staff Compensation', // zero payroll keywords!
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'OPERATING_EXPENSE' as const,
      group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
    };
    ledgerById.set(CUSTOM_STAFF_COMP_ID, staffCompLedger as any);

    // Simulate posted payroll journal referencing CUSTOM_STAFF_COMP_ID (from a prior per-run override)
    (txMock.companySetting as any).findMany = vi.fn(async () => []);
    (txMock.companySetting as any).findUnique = vi.fn(async () => null);
    (txMock as any).payslip = {
      findMany: vi.fn(async () => [{ journalEntryId: PAYROLL_JOURNAL_ID }]),
    };
    (prisma as any).payslip = (txMock as any).payslip;
    (txMock.journalLine as any).findMany = vi.fn(async () => [
      { ledgerId: CUSTOM_STAFF_COMP_ID },
    ]);
    (txMock.journalLine as any).findFirst = vi.fn(async ({ where }: any) =>
      where.ledgerId === CUSTOM_STAFF_COMP_ID ? { id: 'jl-1', ledgerId: CUSTOM_STAFF_COMP_ID } : null
    );

    // 1. PaymentVoucherService blocks EXPENSE_PAYMENT against the historical override ledger
    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'EXPENSE_PAYMENT',
        paidToLedgerId: CUSTOM_STAFF_COMP_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '3000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Should be blocked by posted payroll history',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

    // 2. CoaService blocks assigning OPERATING_EXPENSE to a ledger with posted payroll debit history
    (txMock.accountLedger as any).findUnique = vi.fn(async () => ({
      ...staffCompLedger,
      paymentClassification: null,
    }));
    await expect(
      CoaService.updateLedger(creatorUser, CUSTOM_STAFF_COMP_ID, {
        paymentClassification: 'OPERATING_EXPENSE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED' });

    // 3. Bidirectional guard: PayrollService.postPeriod() rejects debiting an OPERATING_EXPENSE-classified ledger
    const PERIOD_ID = '99999999-9999-4999-8999-999999999901';
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    (prisma as any).company = {
      findUnique: vi.fn(async () => ({ id: COMPANY_A, timezone: 'UTC' })),
    };
    (prisma as any).payrollPeriod = {
      findUnique: vi.fn(async () => ({
        id: PERIOD_ID,
        companyId: COMPANY_A,
        name: 'November 2025',
        year: 2025,
        month: 11,
        startDate: new Date('2025-11-01T00:00:00Z'),
        endDate: new Date('2025-11-30T00:00:00Z'),
        status: 'ACCOUNTS_APPROVED',
        accountsApprovedByUserId: CREATOR_ID,
        payslips: [
          {
            id: 'ps-1',
            grossSalary: '5000.0000',
            netSalary: '5000.0000',
            deductions: '0.0000',
            employee: {
              id: 'emp-1',
              fullName: 'Alice',
              employeeCode: 'E001',
              ledgerId: EMP_PAYABLE_ID,
            },
          },
        ],
      })),
    };
    (txMock.accountLedger as any).findUnique = vi.fn(async ({ where }: any) => {
      if (where.id === OPERATING_EXPENSE_ID) return ledgerById.get(OPERATING_EXPENSE_ID);
      if (where.id === EMP_PAYABLE_ID) return ledgerById.get(EMP_PAYABLE_ID);
      return null;
    });

    await expect(
      PayrollService.postPeriod(approverUser, PERIOD_ID, {
        payrollExpenseLedgerId: OPERATING_EXPENSE_ID,
        payrollPayableLedgerId: EMP_PAYABLE_ID,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'PAYROLL_EXPENSE_CLASSIFICATION_CONFLICT',
    });
  });

  it('19. FINDING-2A & 2B: reviewAsAccounts locks AccountLedger; SALARY_EMPLOYEE rejects advanceLedgerId while respecting legacy claim reservations, and SUPPLIER_VENDOR excess splits to VENDOR_ADVANCE', async () => {
    // Part A1: Legacy ACCOUNTS_APPROVED claim reservation still blocks overlapping SALARY_EMPLOYEE payout (409)
    // and SALARY_EMPLOYEE rejects advanceLedgerId (400 ADVANCE_LEDGER_NOT_APPLICABLE — decoupled from EMPLOYEE_ADVANCE)
    payableCreditsByLedgerId.set(EMP_PAYABLE_ID, { debit: '0.0000', credit: '5000.0000' });
    (txMock.expenseClaim as any).aggregate = vi.fn(async ({ where }: any) => {
      if (
        (where.payableLedgerId === EMP_PAYABLE_ID || where.payableLedgerId === SUPPLIER_PAYABLE_ID) &&
        where.status === 'ACCOUNTS_APPROVED'
      ) {
        return { _sum: { totalAmount: '1000.0000' }, _count: { _all: 1 } };
      }
      return { _sum: { totalAmount: null }, _count: { _all: 0 } };
    });

    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: EMP_PAYABLE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '4500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Overlaps reserved legacy expense claim',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'EXPENSE_CLAIM_PAYABLE_RESERVED' });

    await expect(
      PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: EMP_PAYABLE_ID,
        advanceLedgerId: EMP_ADVANCE_ID,
        bankAccountId: BANK_ACC_MAPPED_ID,
        amount: '4500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Deprecated advance ledger on SALARY_EMPLOYEE',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'ADVANCE_LEDGER_NOT_APPLICABLE' });

    // Part A2: Non-salary payable (SUPPLIER_VENDOR) with 5,000 GL payable, 1,000 reserved, 4,000 available,
    // and explicit VENDOR_ADVANCE_ID caps payable at 4,000 and routes 500 to Vendor Advance
    payableCreditsByLedgerId.set(SUPPLIER_PAYABLE_ID, { debit: '0.0000', credit: '5000.0000' });

    const createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00080',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '4500.0000',
      totalCredit: '4500.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    const draft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: SUPPLIER_PAYABLE_ID,
      advanceLedgerId: VENDOR_ADVANCE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '4500',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Supplier settlement plus advance while 1000 claim is reserved',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, draft.id);
    const posted = await PaymentVoucherService.postPaymentVoucher(approverUser, draft.id);

    expect(posted.status).toBe('POSTED');
    expect(posted.outstandingBalanceSnapshot).toBe('4000.0000');
    expect(posted.settlementAmount).toBe('4000.0000');
    expect(posted.excessAdvanceAmount).toBe('500.0000');
    expect(createJournalSpy).toHaveBeenCalledWith(
      approverUser,
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ ledgerId: SUPPLIER_PAYABLE_ID, debit: '4000.0000', credit: '0.0000' }),
          expect.objectContaining({ ledgerId: VENDOR_ADVANCE_ID, debit: '500.0000', credit: '0.0000' }),
          expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '4500.0000' }),
        ]),
      }),
      undefined,
      txMock,
      expect.objectContaining({ source: 'PAYMENT_VOUCHER', allowPayrollExpenseDebit: false })
    );

    // Part B: Defect 2A — ExpenseClaimService.reviewAsAccounts acquires AccountLedger FOR UPDATE
    const CLAIM_REVIEW_ID = '88888888-8888-4888-8888-888888888811';
    const claimRecord = {
      id: CLAIM_REVIEW_ID,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-00511',
      title: 'Client travel',
      employeeId: 'emp-1',
      status: 'MANAGER_APPROVED',
      originalExpenseDate: new Date('2026-12-01T00:00:00Z'),
      totalAmount: '1000.0000',
      payableLedgerId: EMP_PAYABLE_ID,
      employee: { id: 'emp-1', userId: 'other-emp-user', fullName: 'Alice', ledgerId: EMP_PAYABLE_ID },
      lines: [
        {
          id: 'line-1',
          category: 'TRAVEL',
          description: 'Flight',
          amount: '1000.0000',
          expenseLedgerId: OPERATING_EXPENSE_ID,
        },
      ],
    };
    (txMock as any).expenseClaimEvent = { create: vi.fn(async () => ({})) };
    (txMock.expenseClaim as any).updateMany = vi.fn(async () => ({ count: 1 }));
    (txMock.expenseClaim as any).update = vi.fn(async () => ({}));
    (prisma as any).rolePermission = { findUnique: vi.fn(async () => null) };
    (prisma as any).expenseClaim = {
      ...txMock.expenseClaim,
      findUnique: vi.fn(async () => claimRecord),
    };
    (prisma as any).employee = { findFirst: vi.fn(async () => null) };
    (prisma as any).fiscalPeriod = {
      findFirst: vi.fn(async () => ({ id: FISCAL_PERIOD_ID, status: 'OPEN', isLocked: false })),
    };
    (prisma as any).accountLedger = {
      ...txMock.accountLedger,
      findUnique: vi.fn(async ({ where }: any) => ledgerById.get(where.id) || null),
    };
    vi.spyOn(ExpenseClaimService, 'getOrCreateDefaultLedgers').mockResolvedValue({
      expenseLedger: ledgerById.get(OPERATING_EXPENSE_ID) as any,
      payableLedger: ledgerById.get(EMP_PAYABLE_ID) as any,
    });
    vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValue({
      id: CLAIM_REVIEW_ID,
      status: 'CREDITED_TO_LEDGER',
    } as any);

    rawLockQueries = [];
    rawLockCalls = [];
    await ExpenseClaimService.reviewAsAccounts(approverUser, CLAIM_REVIEW_ID, {
      decision: 'APPROVE',
      payableLedgerId: EMP_PAYABLE_ID,
      expenseLedgerId: OPERATING_EXPENSE_ID,
    });

    expect(
      rawLockCalls.some(
        (c) => c.sql.includes('FROM "AccountLedger"') && c.values.includes(EMP_PAYABLE_ID)
      )
    ).toBe(true);
  });

  it('20. FINDING-3A & 2C: ExpenseClaimService.recordPayment re-fetches BankAccount under lock (rejects concurrent deactivation & uses remapped GL) and controller preserves INSUFFICIENT_PAYABLE_BALANCE', async () => {
    const CLAIM_PAY_ID = '88888888-8888-4888-8888-888888888822';
    const NEW_BANK_GL_ID = '44444444-4444-4444-8444-444444444499';
    ledgerById.set(NEW_BANK_GL_ID, {
      id: NEW_BANK_GL_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1009',
      name: 'ICICI New Operating Bank',
      currency: 'USD',
      isActive: true,
      openingBalance: '50000.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Bank Accounts', rootType: 'ASSET' as const },
    } as any);

    const claimRecord = {
      id: CLAIM_PAY_ID,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-00522',
      employeeId: 'emp-1',
      status: 'ACCOUNTS_APPROVED',
      totalAmount: '500.0000',
      payableLedgerId: EMP_PAYABLE_ID,
      employee: { id: 'emp-1', userId: 'other-emp-user', fullName: 'Alice' },
    };

    (txMock as any).expenseClaimEvent = { create: vi.fn(async () => ({})) };
    (txMock.expenseClaim as any).updateMany = vi.fn(async () => ({ count: 1 }));
    (txMock.expenseClaim as any).update = vi.fn(async () => ({}));
    (prisma as any).expenseClaim = {
      ...txMock.expenseClaim,
      findUnique: vi.fn(async () => claimRecord),
    };
    (prisma as any).employee = { findFirst: vi.fn(async () => null) };
    (prisma as any).fiscalPeriod = {
      findFirst: vi.fn(async () => ({ id: FISCAL_PERIOD_ID, status: 'OPEN', isLocked: false })),
    };

    // Case 1: Bank account deactivated before/while acquiring CompanyBankAccount FOR UPDATE -> rejected with 400 BANK_ACCOUNT_INACTIVE
    const validateSpy = vi
      .spyOn(CompanyBankAccountService, 'validateBankLedgerMapping')
      .mockImplementation(async (_cid, lid) => lid || null);
    bankAccountsById.get(BANK_ACC_MAPPED_ID).isActive = false;

    await expect(
      ExpenseClaimService.recordPayment(approverUser, CLAIM_PAY_ID, {
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: BANK_ACC_MAPPED_ID,
        paymentDate: '2026-12-06',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'BANK_ACCOUNT_INACTIVE' });

    // Case 2: Bank account remapped to NEW_BANK_GL_ID before lock -> uses freshly locked NEW_BANK_GL_ID & passes tx client
    bankAccountsById.get(BANK_ACC_MAPPED_ID).isActive = true;
    bankAccountsById.get(BANK_ACC_MAPPED_ID).ledgerId = NEW_BANK_GL_ID;
    const journalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00088',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Reimbursement',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });
    vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValue({
      id: CLAIM_PAY_ID,
      status: 'PAID',
    } as any);

    await ExpenseClaimService.recordPayment(approverUser, CLAIM_PAY_ID, {
      paymentMethod: 'BANK_TRANSFER',
      bankAccountId: BANK_ACC_MAPPED_ID,
      paymentDate: '2026-12-06',
    });

    expect(validateSpy).toHaveBeenCalledWith(COMPANY_A, NEW_BANK_GL_ID, txMock);
    expect(journalSpy).toHaveBeenCalledWith(
      approverUser,
      expect.objectContaining({
        lines: expect.arrayContaining([
          expect.objectContaining({ ledgerId: EMP_PAYABLE_ID, debit: '500.0000', credit: '0.0000' }),
          expect.objectContaining({ ledgerId: NEW_BANK_GL_ID, debit: '0.0000', credit: '500.0000' }),
        ]),
      }),
      undefined,
      txMock,
      expect.objectContaining({ source: 'EXPENSE_CLAIM', allowPayrollExpenseDebit: false })
    );

    // Case 3: Defect 2C — ExpenseClaimController.recordPayment preserves INSUFFICIENT_PAYABLE_BALANCE
    payableCreditsByLedgerId.set(EMP_PAYABLE_ID, { debit: '4900.0000', credit: '5000.0000' }); // only 100 left vs 500 claim
    const statusMock = vi.fn().mockReturnThis();
    const jsonMock = vi.fn();
    await ExpenseClaimController.recordPayment(
      {
        user: approverUser,
        params: { id: CLAIM_PAY_ID },
        body: {
          paymentMethod: 'BANK_TRANSFER',
          bankAccountId: BANK_ACC_MAPPED_ID,
          paymentDate: '2026-12-06',
        },
      } as any,
      { status: statusMock, json: jsonMock } as any
    );

    expect(statusMock).toHaveBeenCalledWith(409);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'INSUFFICIENT_PAYABLE_BALANCE',
        }),
      })
    );
  });

  it('21. FINDING-3B: postPaymentVoucher locks AccountLedger for non-payable categories, uses canonical sorted UUID order for multi-ledger locks, and rejects stale deactivated/reclassified paidToLedger', async () => {
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00091',
      entryDate: '2026-12-06',
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Posted',
      status: 'POSTED',
      totalDebit: '400.0000',
      totalCredit: '400.0000',
      createdAt: '2026-12-06T00:00:00Z',
      lines: [],
    });

    // 1. Non-payable category (EXPENSE_PAYMENT) MUST lock PaymentVoucher -> AccountLedger -> CompanyBankAccount
    const expenseDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '400',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Office rent direct payment',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, expenseDraft.id);

    rawLockCalls = [];
    await PaymentVoucherService.postPaymentVoucher(approverUser, expenseDraft.id);

    const pvIdx = rawLockCalls.findIndex((c) => c.sql.includes('FROM "PaymentVoucher"'));
    const bankGlIdx = rawLockCalls.findIndex(
      (c) => c.sql.includes('FROM "AccountLedger"') && c.values.includes(BANK_GL_ID)
    );
    const expLedgerIdx = rawLockCalls.findIndex(
      (c) => c.sql.includes('FROM "AccountLedger"') && c.values.includes(OPERATING_EXPENSE_ID)
    );
    const bankIdx = rawLockCalls.findIndex((c) => c.sql.includes('FROM "CompanyBankAccount"'));
    expect(pvIdx).toBe(0);
    expect(bankGlIdx).toBe(1);
    expect(expLedgerIdx).toBe(2);
    expect(bankIdx).toBe(3);

    // 2. Canonical sorted UUID ordering when paidToLedgerId > advanceLedgerId
    //    SUPPLIER_PAYABLE_ID (...4413) and EMP_ADVANCE_ID (...4412) -> test with VENDOR_ADVANCE_ID (...4414) vs SUPPLIER_PAYABLE_ID (...4413),
    //    AND reverse UUID pair where advanceLedgerId sorts BEFORE paidToLedgerId!
    const EARLY_ADVANCE_ID = '44444444-4444-4444-8444-444444444405'; // < SUPPLIER_PAYABLE_ID (...4413)
    ledgerById.set(EARLY_ADVANCE_ID, {
      id: EARLY_ADVANCE_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1205',
      name: 'Early UUID Vendor Advance',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: 'VENDOR_ADVANCE' as const,
      group: { name: 'Advances', rootType: 'ASSET' as const },
    } as any);

    voucherStore.clear();
    const multiDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: SUPPLIER_PAYABLE_ID, // ...4413
      advanceLedgerId: EARLY_ADVANCE_ID, // ...4405 (lexicographically smaller!)
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '4000', // > 3000 outstanding
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Sorted multi-ledger lock test',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, multiDraft.id);

    rawLockCalls = [];
    await PaymentVoucherService.postPaymentVoucher(approverUser, multiDraft.id);

    const ledgerLocks = rawLockCalls
      .filter((c) => c.sql.includes('FROM "AccountLedger"'))
      .map((c) => c.values[0]);
    expect(ledgerLocks).toEqual([BANK_GL_ID, EARLY_ADVANCE_ID, SUPPLIER_PAYABLE_ID]);
    const lastLedgerIdx = rawLockCalls.findIndex(
      (c) => c.sql.includes('FROM "AccountLedger"') && c.values[0] === SUPPLIER_PAYABLE_ID
    );
    const multiBankIdx = rawLockCalls.findIndex((c) => c.sql.includes('FROM "CompanyBankAccount"'));
    expect(multiBankIdx).toBeGreaterThan(lastLedgerIdx);

    // 3. Stale paidToLedger check: voucher has active paidToLedger cached on relation,
    //    but fresh locked tx.accountLedger.findFirst returns isActive = false -> MUST reject!
    voucherStore.clear();
    const staleDraft = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-12-06',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '200',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Concurrent COA deactivation test',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, staleDraft.id);

    // Snapshot stale active relation on voucherStore while mutating live ledger store to inactive
    const stored = voucherStore.get(staleDraft.id);
    stored.paidToLedger = { ...ledgerById.get(OPERATING_EXPENSE_ID), isActive: true };
    ledgerById.set(OPERATING_EXPENSE_ID, {
      ...ledgerById.get(OPERATING_EXPENSE_ID)!,
      isActive: false,
    });

    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, staleDraft.id)
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });
  });

  it('22. FINDING-3C & 4.5: COA updateLedger/toggleLedgerStatus lock AccountLedger and check paymentFromLedgerId, BankAccount update re-reads under lock, and controllers/errorHandler validate UUIDs', async () => {
    // 1. CoaService.toggleLedgerStatus(false) locks AccountLedger and blocks when referenced as paymentFromLedgerId
    const countSpy = vi.fn(async ({ where }: any) => {
      // Assert paymentFromLedgerId is included in pending voucher OR check
      expect(where.OR).toEqual(
        expect.arrayContaining([
          { paidToLedgerId: BANK_GL_ID },
          { advanceLedgerId: BANK_GL_ID },
          { paymentFromLedgerId: BANK_GL_ID },
        ])
      );
      return 1;
    });
    (txMock.accountLedger as any).findUnique = vi.fn(async () => ledgerById.get(BANK_GL_ID));
    (txMock.paymentVoucher as any).count = countSpy;

    rawLockCalls = [];
    await expect(
      CoaService.toggleLedgerStatus(creatorUser, BANK_GL_ID, false)
    ).rejects.toMatchObject({ statusCode: 409, code: 'LEDGER_IN_USE_BY_PENDING_PAYMENT_VOUCHERS' });
    expect(
      rawLockCalls.some(
        (c) => c.sql.includes('FROM "AccountLedger"') && c.values.includes(BANK_GL_ID)
      )
    ).toBe(true);
    expect(countSpy).toHaveBeenCalledTimes(1);

    // 2. CompanyBankAccountService.updateBankAccount locks CompanyBankAccount, re-reads locked row,
    //    validates ledger inside tx, and blocks unmapping GL while pending vouchers reference it
    const bankAcc = {
      ...bankAccountsById.get(BANK_ACC_MAPPED_ID),
      isDefault: false,
    };
    (txMock.companyBankAccount as any).findUnique = vi.fn(async () => bankAcc);
    (txMock.paymentVoucher as any).count = vi.fn(async () => 1);
    (prisma as any).companyBankAccount = txMock.companyBankAccount;

    rawLockCalls = [];
    await expect(
      CompanyBankAccountService.updateBankAccount(creatorUser, BANK_ACC_MAPPED_ID, {
        ledgerId: null,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS' });
    expect(
      rawLockCalls.some(
        (c) => c.sql.includes('FROM "CompanyBankAccount"') && c.values.includes(BANK_ACC_MAPPED_ID)
      )
    ).toBe(true);

    // 3. Adjacent controller UUID validation & errorHandler P2023/22P02 mapping -> HTTP 400
    const nextBank = vi.fn();
    await CompanyBankAccountController.update(
      { user: creatorUser, params: { id: 'not-a-uuid' }, body: { bankName: 'X' } } as any,
      { status: vi.fn().mockReturnThis(), json: vi.fn() } as any,
      nextBank
    );
    expect(nextBank).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, code: 'INVALID_BANK_ACCOUNT_ID' })
    );

    const statusCoa = vi.fn().mockReturnThis();
    const jsonCoa = vi.fn();
    await AccountingController.toggleLedgerStatus(
      { user: creatorUser, params: { id: 'bad-ledger-uuid' }, body: { isActive: false } } as any,
      { status: statusCoa, json: jsonCoa } as any,
      vi.fn()
    );
    expect(statusCoa).toHaveBeenCalledWith(400);
    expect(jsonCoa).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INVALID_LEDGER_ID' }),
      })
    );

    const statusErr = vi.fn().mockReturnThis();
    const jsonErr = vi.fn();
    errorHandler(
      { code: 'P2010', meta: { code: '22P02' }, message: 'invalid input syntax for type uuid' },
      {} as any,
      { status: statusErr, json: jsonErr } as any,
      vi.fn()
    );
    expect(statusErr).toHaveBeenCalledWith(400);
    expect(jsonErr).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'INVALID_IDENTIFIER' }),
      })
    );
  });

  // ============================================================================
  // FINAL SOURCE-LEVEL REMEDIATION TESTS (HIGH-1..4, MEDIUM-1..3)
  // ============================================================================

  it('HIGH-1A & HIGH-1B: blocks L1->L2 bank GL remap with pending DRAFT/APPROVED vouchers, locks AccountLedger before CompanyBankAccount, and blocks classified or customer-AR bank mappings', async () => {
    const BANK_GL_2_ID = '44444444-4444-4444-8444-444444444402';
    const NON_KEYWORD_AR_ID = '44444444-4444-4444-8444-444444444499';

    ledgerById.set(BANK_GL_2_ID, {
      id: BANK_GL_2_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1002',
      name: 'ICICI Operating Bank',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Bank Accounts', rootType: 'ASSET' as const },
    });
    ledgerById.set(NON_KEYWORD_AR_ID, {
      id: NON_KEYWORD_AR_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1155',
      name: 'Acme Holdings Corp',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Current Assets', rootType: 'ASSET' as const },
    });

    // Restore real validateBankLedgerMapping (beforeEach stubs it for voucher creation tests)
    vi.mocked(CompanyBankAccountService.validateBankLedgerMapping).mockRestore();

    // 1. Classified ASSET ledger (EMPLOYEE_ADVANCE) cannot be mapped to CompanyBankAccount
    await expect(
      CompanyBankAccountService.validateBankLedgerMapping(COMPANY_A, EMP_ADVANCE_ID, txMock)
    ).rejects.toMatchObject({ statusCode: 400, code: 'BANK_LEDGER_CLASSIFICATION_CONFLICT' });

    // 2. Customer.receivableLedgerId without keyword in name is rejected
    (txMock as any).customer = {
      findFirst: vi.fn(async ({ where }: any) =>
        where.receivableLedgerId === NON_KEYWORD_AR_ID
          ? { id: 'cust-1', name: 'Acme Holdings Corp' }
          : null
      ),
    };
    await expect(
      CompanyBankAccountService.validateBankLedgerMapping(COMPANY_A, NON_KEYWORD_AR_ID, txMock)
    ).rejects.toMatchObject({ statusCode: 400, code: 'CUSTOMER_AR_BANK_MAPPING_FORBIDDEN' });

    // 3. updateBankAccount blocks L1 -> L2 remap when DRAFT/APPROVED Payment Vouchers reference the bank account
    //    AND acquires AccountLedger lock BEFORE CompanyBankAccount lock
    (txMock as any).customer = { findFirst: vi.fn(async () => null) };
    (txMock.companyBankAccount as any).findUnique = vi.fn(async () => ({
      ...bankAccountsById.get(BANK_ACC_MAPPED_ID),
      isDefault: false,
      ledgerId: BANK_GL_ID,
    }));
    (txMock.companyBankAccount as any).findMany = vi.fn(async () => []);
    (txMock.paymentVoucher as any).count = vi.fn(async () => 2);
    (prisma as any).companyBankAccount = txMock.companyBankAccount;

    rawLockCalls = [];
    await expect(
      CompanyBankAccountService.updateBankAccount(creatorUser, BANK_ACC_MAPPED_ID, {
        ledgerId: BANK_GL_2_ID,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS' });

    const ledgerLockIdx = rawLockCalls.findIndex(
      (c) => c.sql.includes('FROM "AccountLedger"') && c.values.includes(BANK_GL_2_ID)
    );
    const bankLockIdx = rawLockCalls.findIndex(
      (c) => c.sql.includes('FROM "CompanyBankAccount"') && c.values.includes(BANK_ACC_MAPPED_ID)
    );
    expect(ledgerLockIdx).toBeGreaterThanOrEqual(0);
    expect(bankLockIdx).toBeGreaterThan(ledgerLockIdx);
  });

  it('HIGH-1C: postPaymentVoucher locks paymentFromLedgerId in sorted order before CompanyBankAccount and rejects BANK_ACCOUNT_GL_CHANGED_AFTER_APPROVAL', async () => {
    const BANK_GL_2_ID = '44444444-4444-4444-8444-444444444402';
    const created = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
      voucherDate: '2026-04-15',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: OPERATING_EXPENSE_ID,
      bankAccountId: BANK_ACC_MAPPED_ID,
      amount: '500.0000',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Office rent',
      idempotencyKey: 'pv-high1c-001',
    });
    await PaymentVoucherService.approvePaymentVoucher(approverUser, created.id);

    // Simulate bank account GL changed after approval (e.g., direct DB or prior change)
    const bankRecord = bankAccountsById.get(BANK_ACC_MAPPED_ID);
    bankRecord.ledgerId = BANK_GL_2_ID;

    rawLockCalls = [];
    await expect(
      PaymentVoucherService.postPaymentVoucher(approverUser, created.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_ACCOUNT_GL_CHANGED_AFTER_APPROVAL' });

    // Verify AccountLedger locks (including paymentFromLedgerId) happened in sorted order BEFORE CompanyBankAccount
    const ledgerLockCalls = rawLockCalls
      .filter((c) => c.sql.includes('FROM "AccountLedger"'))
      .map((c) => c.values[0]);
    const expectedSorted = [BANK_GL_ID, OPERATING_EXPENSE_ID].sort();
    expect(ledgerLockCalls).toEqual(expectedSorted);

    const lastLedgerLockIdx = rawLockCalls.reduce(
      (last, c, idx) => (c.sql.includes('FROM "AccountLedger"') ? idx : last),
      -1
    );
    const bankLockIdx = rawLockCalls.findIndex((c) =>
      c.sql.includes('FROM "CompanyBankAccount"')
    );
    expect(bankLockIdx).toBeGreaterThan(lastLedgerLockIdx);
  });

  it('HIGH-2A, HIGH-2B, HIGH-2C: PayrollService.postPeriod locks all ledgers in sorted order, rechecks paymentVoucher usage and payable rootType under lock, and PayrollController preserves error codes and validates UUIDs', async () => {
    const PERIOD_ID = '88888888-8888-4888-8888-888888888801';
    const PAYABLE_GL_ID = '44444444-4444-4444-8444-444444444480';
    const DEDUCTIONS_GL_ID = '44444444-4444-4444-8444-444444444481';

    ledgerById.set(PAYABLE_GL_ID, {
      id: PAYABLE_GL_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2199',
      name: 'Payroll Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Current Liabilities', rootType: 'LIABILITY' as const },
    });
    ledgerById.set(DEDUCTIONS_GL_ID, {
      id: DEDUCTIONS_GL_ID,
      companyId: COMPANY_A,
      groupId: 'grp-liab',
      code: '2198',
      name: 'Statutory Deductions Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Current Liabilities', rootType: 'LIABILITY' as const },
    });

    vi.spyOn(PayrollService, 'resolveAccountMappings').mockResolvedValue({
      expenseLedgerId: PAYROLL_EXPENSE_ID,
      payableLedgerId: PAYABLE_GL_ID,
      deductionsLedgerId: DEDUCTIONS_GL_ID,
    });

    const periodRecord = {
      id: PERIOD_ID,
      companyId: COMPANY_A,
      name: 'April 2026',
      month: 4,
      year: 2026,
      startDate: new Date('2026-04-01'),
      endDate: new Date('2026-04-30'),
      status: 'ACCOUNTS_APPROVED',
      accountsApprovedByUserId: CREATOR_ID,
      payslips: [
        {
          id: '99999999-9999-4999-8999-999999999901',
          employeeId: 'emp-1',
          ledgerId: EMP_PAYABLE_ID,
          grossSalary: '5000.0000',
          deductions: '500.0000',
          lossOfPayDeduction: '0.0000',
          netSalary: '4500.0000',
          employee: { id: 'emp-1', fullName: 'Alice', ledgerId: EMP_PAYABLE_ID },
        },
      ],
    };

    const lockedIds: string[] = [];
    const payrollTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "PayrollPeriod"')) {
          return [{ id: PERIOD_ID, status: 'ACCOUNTS_APPROVED' }];
        }
        if (sql.includes('FROM "AccountLedger"')) {
          lockedIds.push(String(values[0]));
          return [{ id: values[0] }];
        }
        return [];
      }),
      payrollPeriod: {
        findFirst: vi.fn(async () => periodRecord),
        findUnique: vi.fn(async () => periodRecord),
        update: vi.fn(async () => periodRecord),
      },
      accountLedger: {
        findFirst: vi.fn(async ({ where }: any) => ledgerById.get(where.id) || null),
        findMany: vi.fn(async ({ where }: any) => {
          if (Array.isArray(where?.id?.in)) {
            return where.id.in.map((id: string) => ledgerById.get(id)).filter(Boolean);
          }
          return [ledgerById.get(EMP_PAYABLE_ID)];
        }),
      },
      paymentVoucher: {
        count: vi.fn(async () => 1), // Simulate existing PaymentVoucher using PAYROLL_EXPENSE_ID
      },
    };
    (prisma as any).$transaction = vi.fn(async (cb: any) => cb(payrollTx));
    (prisma as any).payrollPeriod = payrollTx.payrollPeriod;
    (prisma as any).accountLedger = payrollTx.accountLedger;
    (prisma as any).fiscalPeriod = {
      findFirst: vi.fn(async () => ({ id: FISCAL_PERIOD_ID, isClosed: false, isLocked: false })),
    };

    // 1. Blocked when PaymentVoucher references expenseLedgerId under lock
    await expect(PayrollService.postPeriod(approverUser, PERIOD_ID)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER',
    });

    // All referenced ledgers were locked in strictly sorted canonical UUID order
    const expectedSorted = [
      EMP_PAYABLE_ID,
      PAYROLL_EXPENSE_ID,
      PAYABLE_GL_ID,
      DEDUCTIONS_GL_ID,
    ].sort();
    expect(lockedIds).toEqual(expectedSorted);

    // 2. Blocked when an employee payable ledger is mutated to non-LIABILITY under lock
    payrollTx.paymentVoucher.count = vi.fn(async () => 0);
    ledgerById.set(EMP_PAYABLE_ID, {
      ...ledgerById.get(EMP_PAYABLE_ID)!,
      group: { name: 'Operating Expenses', rootType: 'EXPENSE' as const },
    } as any);
    await expect(PayrollService.postPeriod(approverUser, PERIOD_ID)).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_PAYROLL_PAYABLE_LEDGER',
    });

    // 3. PayrollController validates UUIDs -> 400 INVALID_IDENTIFIER, preserves service .code, and delegates 5xx to next(err)
    const statusBad = vi.fn().mockReturnThis();
    const jsonBad = vi.fn();
    await PayrollController.postPeriod(
      { user: approverUser, params: { id: 'not-a-uuid' } } as any,
      { status: statusBad, json: jsonBad } as any,
      vi.fn()
    );
    expect(statusBad).toHaveBeenCalledWith(400);
    expect(jsonBad).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_IDENTIFIER' }) })
    );

    vi.spyOn(PayrollService, 'postPeriod').mockRejectedValueOnce(
      Object.assign(new Error('Expense ledger conflict'), {
        statusCode: 409,
        code: 'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER',
      })
    );
    const statusConflict = vi.fn().mockReturnThis();
    const jsonConflict = vi.fn();
    await PayrollController.postPeriod(
      { user: approverUser, params: { id: PERIOD_ID } } as any,
      { status: statusConflict, json: jsonConflict } as any,
      vi.fn()
    );
    expect(statusConflict).toHaveBeenCalledWith(409);
    expect(jsonConflict).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER' }),
      })
    );

    const dbErr = Object.assign(new Error('invalid input syntax for type uuid'), { code: 'P2023' });
    vi.spyOn(PayrollService, 'postPeriod').mockRejectedValueOnce(dbErr);
    const nextSpy = vi.fn();
    await PayrollController.postPeriod(
      { user: approverUser, params: { id: PERIOD_ID } } as any,
      { status: vi.fn().mockReturnThis(), json: vi.fn() } as any,
      nextSpy
    );
    expect(nextSpy).toHaveBeenCalledWith(dbErr);
  });

  it('HIGH-3: protects departmental salary/wage ledgers while excluding genuine payroll software/vendor/processing/outsourcing/tax-filing ledgers', () => {
    const protectedDepartmentNames = [
      'Software Engineering Salaries',
      'Field Services Wages',
      'Customer Service Salaries',
      'Support Team Wages',
      'Maintenance Staff Wages',
      'Audit Department Salaries',
      'Compliance Staff Payroll',
      'Platform Engineering Salaries',
      'Training Department Wages',
      'Salaries - Software Engineering',
      'WAGES: FIELD SERVICES',
    ];
    for (const name of protectedDepartmentNames) {
      expect(matchesPayrollExpenseAutoDiscoveryName(name), `Expected "${name}" to be protected`).toBe(true);
    }

    const excludedVendorServiceNames = [
      'Payroll Software Subscription',
      'Payroll Processing Fees',
      'HR Consulting & Payroll Outsourcing',
      'Payroll Tax Filing Service',
      'ADP Payroll Provider Charges',
      'Salary Survey Subscription',
      'Payroll Audit Consulting Fees',
      'Payroll Compliance Software',
      'Payroll Support Retainer',
      'Payroll System Maintenance',
    ];
    for (const name of excludedVendorServiceNames) {
      expect(matchesPayrollExpenseAutoDiscoveryName(name), `Expected "${name}" to be excluded`).toBe(false);
    }
  });

  it('HIGH-4: blocks direct JournalService.reverseJournal for subledger-owned journals (PV, ExpenseClaim, Invoice, Receipt, Payslip) while permitting manual and internal txClient reversals', async () => {
    const MANUAL_J_ID = '77777777-7777-4777-8777-777777777710';
    const PV_J_ID = '77777777-7777-4777-8777-777777777711';
    const EXP_J_ID = '77777777-7777-4777-8777-777777777712';
    const INV_J_ID = '77777777-7777-4777-8777-777777777713';
    const RCP_J_ID = '77777777-7777-4777-8777-777777777714';
    const PAY_J_ID = '77777777-7777-4777-8777-777777777715';

    const makeJournal = (id: string, idempotencyKey: string | null = null) => ({
      id,
      companyId: COMPANY_A,
      voucherNumber: 'JV-2026-00010',
      entryDate: new Date('2026-04-15'),
      fiscalPeriodId: FISCAL_PERIOD_ID,
      narration: 'Sample journal',
      reference: 'REF-1',
      status: 'POSTED',
      totalDebit: '100.0000',
      totalCredit: '100.0000',
      idempotencyKey,
      reversalOfId: null,
      fiscalPeriod: { id: FISCAL_PERIOD_ID, isClosed: false, isLocked: false },
      lines: [
        {
          id: 'jl-orig-1',
          lineNumber: 1,
          ledgerId: OPERATING_EXPENSE_ID,
          debit: '100.0000',
          credit: '0.0000',
          description: 'Dr',
          ledger: { code: '5001', name: 'Office Rent Expense' },
        },
        {
          id: 'jl-orig-2',
          lineNumber: 2,
          ledgerId: BANK_GL_ID,
          debit: '0.0000',
          credit: '100.0000',
          description: 'Cr',
          ledger: { code: '1001', name: 'HDFC Operating Bank' },
        },
      ],
    });

    const ownershipCases = [
      { id: PV_J_ID, key: 'PV_POST:v1', owner: 'paymentVoucher' },
      { id: EXP_J_ID, key: 'EXPENSE_AP:c1', owner: 'expenseClaim' },
      { id: INV_J_ID, key: null, owner: 'invoice' },
      { id: RCP_J_ID, key: null, owner: 'customerReceipt' },
      { id: PAY_J_ID, key: 'PAYROLL-p1', owner: 'payslip' },
    ];

    for (const c of ownershipCases) {
      const subTx = {
        $queryRaw: vi.fn(async () => [{ id: c.id }]),
        journalEntry: {
          findFirst: vi.fn(async () => makeJournal(c.id, c.key)),
          findUnique: vi.fn(async () => makeJournal(c.id, c.key)),
        },
        paymentVoucher: {
          findFirst: vi.fn(async () =>
            c.owner === 'paymentVoucher' ? { id: VOUCHER_ID, voucherNumber: 'PV-2026-00001' } : null
          ),
        },
        expenseClaim: {
          findFirst: vi.fn(async () =>
            c.owner === 'expenseClaim' ? { id: 'claim-1', claimNumber: 'EXP-001' } : null
          ),
        },
        invoice: {
          findFirst: vi.fn(async () =>
            c.owner === 'invoice' ? { id: 'inv-1', invoiceNumber: 'INV-001' } : null
          ),
        },
        customerReceipt: {
          findFirst: vi.fn(async () =>
            c.owner === 'customerReceipt' ? { id: 'rcp-1', receiptNumber: 'RCP-001' } : null
          ),
        },
        payslip: {
          findFirst: vi.fn(async () =>
            c.owner === 'payslip' ? { id: 'ps-1', payrollPeriodId: 'pp-1' } : null
          ),
        },
      };
      (prisma as any).$transaction = vi.fn(async (cb: any) => cb(subTx));

      await expect(
        JournalService.reverseJournal(approverUser, c.id, 'Bypass attempt')
      ).rejects.toMatchObject({ statusCode: 409, code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN' });
    }

    // Standalone manual journal succeeds when no subledger owns it
    let createdReversalRecord: any = null;
    const manualTx = {
      $queryRaw: vi.fn(async () => [{ id: MANUAL_J_ID }]),
      company: { findUnique: vi.fn(async () => ({ fiscalYearStartMonth: 4 })) },
      journalEntry: {
        findFirst: vi.fn(async ({ where }: any) => {
          if (where?.id === REV_JOURNAL_ID && createdReversalRecord) {
            return createdReversalRecord;
          }
          return { ...makeJournal(MANUAL_J_ID, null), createdAt: new Date() };
        }),
        findUnique: vi.fn(async ({ where }: any) => {
          if (where?.id === REV_JOURNAL_ID && createdReversalRecord) {
            return createdReversalRecord;
          }
          return { ...makeJournal(MANUAL_J_ID, null), createdAt: new Date() };
        }),
        create: vi.fn(async ({ data }: any) => {
          createdReversalRecord = {
            id: REV_JOURNAL_ID,
            ...data,
            createdAt: new Date(),
            lines: data.lines.create.map((l: any, idx: number) => ({
              id: `rev-line-${idx + 1}`,
              ...l,
              ledger: { name: 'Ledger', code: '1000' },
            })),
          };
          return createdReversalRecord;
        }),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      paymentVoucher: { findFirst: vi.fn(async () => null) },
      expenseClaim: { findFirst: vi.fn(async () => null) },
      invoice: { findFirst: vi.fn(async () => null) },
      customerReceipt: { findFirst: vi.fn(async () => null) },
      payslip: { findFirst: vi.fn(async () => null) },
    };
    (prisma as any).$transaction = vi.fn(async (cb: any) => cb(manualTx));
    const rev = await JournalService.reverseJournal(approverUser, MANUAL_J_ID, 'Manual correction');
    expect(rev.reversal.id).toBe(REV_JOURNAL_ID);
  });

  it('MEDIUM-1: deleteBankAccount, deactivateBankAccount, and setDefaultAccount lock CompanyBankAccount rows transactionally and block pending voucher/default mutations', async () => {
    const BANK_ACC_2_ID = '33333333-3333-4333-8333-333333333339';
    const bank1 = { ...bankAccountsById.get(BANK_ACC_MAPPED_ID), isDefault: true, isActive: true };
    const bank2 = { ...bankAccountsById.get(BANK_ACC_MAPPED_ID), id: BANK_ACC_2_ID, isDefault: false, isActive: true };

    // 1. deactivateBankAccount blocks deactivation while DRAFT/APPROVED Payment Vouchers reference it
    (txMock.companyBankAccount as any).findUnique = vi.fn(async () => bank2);
    (txMock.paymentVoucher as any).count = vi.fn(async () => 1);
    rawLockCalls = [];
    await expect(
      CompanyBankAccountService.deactivateBankAccount(creatorUser, BANK_ACC_2_ID)
    ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS' });
    expect(
      rawLockCalls.some(
        (c) => c.sql.includes('FROM "CompanyBankAccount"') && c.values.includes(BANK_ACC_2_ID)
      )
    ).toBe(true);

    // 2. deleteBankAccount locks CompanyBankAccount and blocks deleting default account under lock
    (txMock.companyBankAccount as any).findUnique = vi.fn(async () => bank1);
    rawLockCalls = [];
    await expect(
      CompanyBankAccountService.deleteBankAccount(creatorUser, BANK_ACC_MAPPED_ID)
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(
      rawLockCalls.some(
        (c) => c.sql.includes('FROM "CompanyBankAccount"') && c.values.includes(BANK_ACC_MAPPED_ID)
      )
    ).toBe(true);

    // 3. setDefaultAccount locks current defaults and target in strictly sorted canonical UUID order
    (txMock.companyBankAccount as any).findUnique = vi.fn(async () => bank2);
    (txMock.companyBankAccount as any).findMany = vi.fn(async () => [{ id: BANK_ACC_MAPPED_ID }]);
    (txMock.companyBankAccount as any).updateMany = vi.fn(async () => ({ count: 1 }));
    (txMock.companyBankAccount as any).update = vi.fn(async () => ({
      ...bank2,
      isDefault: true,
      ledger: { id: BANK_GL_ID, code: '1001', name: 'HDFC Operating Bank' },
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    rawLockCalls = [];
    const promoted = await CompanyBankAccountService.setDefaultAccount(creatorUser, BANK_ACC_2_ID);
    expect(promoted.isDefault).toBe(true);
    const bankLocks = rawLockCalls
      .filter((c) => c.sql.includes('FROM "CompanyBankAccount"'))
      .map((c) => c.values[0]);
    expect(bankLocks).toEqual([BANK_ACC_MAPPED_ID, BANK_ACC_2_ID].sort());
  });

  it('MEDIUM-2 & MEDIUM-3: ExpenseClaimService locks expense+payable ledgers, blocks Payroll Expense, locks AccountLedger before CompanyBankAccount with concurrent remap retry; controllers enforce UUIDs in NODE_ENV=test', async () => {
    const CLAIM_ID = '99999999-9999-4999-8999-999999999910';

    // 1. ExpenseClaimController validates UUIDs -> 400 INVALID_IDENTIFIER, preserves .code, delegates 5xx to next(err)
    const statusExpBad = vi.fn().mockReturnThis();
    const jsonExpBad = vi.fn();
    await ExpenseClaimController.accountsReview(
      { user: approverUser, params: { id: 'bad-id' }, body: { decision: 'APPROVE' } } as any,
      { status: statusExpBad, json: jsonExpBad } as any,
      vi.fn()
    );
    expect(statusExpBad).toHaveBeenCalledWith(400);
    expect(jsonExpBad).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_IDENTIFIER' }) })
    );

    vi.spyOn(ExpenseClaimService, 'reviewAsAccounts').mockRejectedValueOnce(
      Object.assign(new Error('Payroll salary protected'), {
        statusCode: 400,
        code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
      })
    );
    const statusExpCode = vi.fn().mockReturnThis();
    const jsonExpCode = vi.fn();
    await ExpenseClaimController.accountsReview(
      { user: approverUser, params: { id: CLAIM_ID }, body: { decision: 'APPROVE' } } as any,
      { status: statusExpCode, json: jsonExpCode } as any,
      vi.fn()
    );
    expect(statusExpCode).toHaveBeenCalledWith(400);
    expect(jsonExpCode).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED' }),
      })
    );

    const expDbErr = Object.assign(new Error('db failure'), { code: 'P2023' });
    vi.spyOn(ExpenseClaimService, 'recordPayment').mockRejectedValueOnce(expDbErr);
    const nextExp = vi.fn();
    await ExpenseClaimController.recordPayment(
      { user: approverUser, params: { id: CLAIM_ID }, body: {} } as any,
      { status: vi.fn().mockReturnThis(), json: vi.fn() } as any,
      nextExp
    );
    expect(nextExp).toHaveBeenCalledWith(expDbErr);

    // 2. ExpenseClaimService.recordPayment locks [payableLedgerId, bankLedgerId] in sorted order BEFORE CompanyBankAccount
    //    and retries cleanly if bankAccount.ledgerId changes between peek and lock
    const BANK_GL_2_ID = '44444444-4444-4444-8444-444444444402';
    ledgerById.set(BANK_GL_2_ID, {
      id: BANK_GL_2_ID,
      companyId: COMPANY_A,
      groupId: 'grp-asset',
      code: '1002',
      name: 'ICICI Operating Bank',
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT' as const,
      employeeId: null,
      paymentClassification: null,
      group: { name: 'Bank Accounts', rootType: 'ASSET' as const },
    });

    (prisma as any).expenseClaim = {
      findUnique: vi.fn(async () => ({
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0001',
        status: 'ACCOUNTS_APPROVED',
        employeeId: 'emp-other',
        payableLedgerId: EMP_PAYABLE_ID,
        totalAmount: '250.0000',
        employee: { id: 'emp-other', userId: 'other-user', fullName: 'Bob' },
      })),
    };
    vi.spyOn(ExpenseClaimService as any, 'getEmployeeForUser').mockResolvedValue(null);
    vi.spyOn(ExpenseClaimService as any, 'verifyFiscalPeriodOpen').mockResolvedValue({
      id: FISCAL_PERIOD_ID,
    });
    vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValue({
      id: CLAIM_ID,
      status: 'PAID',
    } as any);
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: JOURNAL_ID,
      voucherNumber: 'JV-2026-00099',
    } as any);

    let attempt = 0;
    const attemptLocks: string[][] = [];
    (prisma as any).$transaction = vi.fn(async (cb: any) => {
      attempt++;
      const currentAttemptLocks: string[] = [];
      attemptLocks.push(currentAttemptLocks);
      let bankFindCount = 0;
      const expPayTx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
          const sql = strings.join(' ');
          if (sql.includes('FROM "AccountLedger"')) currentAttemptLocks.push(`LEDGER:${values[0]}`);
          if (sql.includes('FROM "CompanyBankAccount"')) currentAttemptLocks.push(`BANK:${values[0]}`);
          return [{ id: values[0] }];
        }),
        companyBankAccount: {
          findFirst: vi.fn(async () => {
            bankFindCount++;
            // Attempt 1: peek returns BANK_GL_ID, locked row returns BANK_GL_2_ID -> triggers retryable P2034
            // Attempt 2: both peek and locked row return BANK_GL_2_ID -> succeeds
            const effectiveLedgerId = attempt === 1 && bankFindCount === 1 ? BANK_GL_ID : BANK_GL_2_ID;
            return {
              id: BANK_ACC_MAPPED_ID,
              companyId: COMPANY_A,
              bankName: 'HDFC Bank',
              isActive: true,
              ledgerId: effectiveLedgerId,
              ledger: ledgerById.get(effectiveLedgerId),
            };
          }),
        },
        accountLedger: {
          findFirst: vi.fn(async ({ where }: any) => ledgerById.get(where.id) || null),
        },
        customer: { findFirst: vi.fn(async () => null) },
        journalLine: {
          aggregate: vi.fn(async () => ({ _sum: { debit: '0.0000', credit: '1000.0000' } })),
        },
        expenseClaim: {
          updateMany: vi.fn(async () => ({ count: 1 })),
          update: vi.fn(async () => ({})),
        },
        expenseClaimEvent: { create: vi.fn(async () => ({})) },
      };
      return cb(expPayTx);
    });

    await ExpenseClaimService.recordPayment(approverUser, CLAIM_ID, {
      paymentMethod: 'BANK_TRANSFER',
      bankAccountId: BANK_ACC_MAPPED_ID,
      paymentDate: '2026-04-16',
    });
    expect(attempt).toBe(2);
    // Attempt 2 locked both AccountLedgers in sorted order BEFORE CompanyBankAccount
    expect(attemptLocks[1]).toEqual([
      ...[EMP_PAYABLE_ID, BANK_GL_2_ID].sort().map((id) => `LEDGER:${id}`),
      `BANK:${BANK_ACC_MAPPED_ID}`,
    ]);

    // 3. MEDIUM-3: AccountingController rejects malformed UUIDs even in NODE_ENV=test
    const statusSuggest = vi.fn().mockReturnThis();
    const jsonSuggest = vi.fn();
    await AccountingController.suggestLedgerCode(
      { user: creatorUser, query: { groupId: 'not-a-uuid' } } as any,
      { status: statusSuggest, json: jsonSuggest } as any,
      vi.fn()
    );
    expect(statusSuggest).toHaveBeenCalledWith(400);
    expect(jsonSuggest).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_GROUP_ID' }) })
    );

    const statusUpdate = vi.fn().mockReturnThis();
    const jsonUpdate = vi.fn();
    await AccountingController.updateLedger(
      { user: creatorUser, params: { id: 'not-a-uuid' }, body: { name: 'X' } } as any,
      { status: statusUpdate, json: jsonUpdate } as any,
      vi.fn()
    );
    expect(statusUpdate).toHaveBeenCalledWith(400);
    expect(jsonUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_LEDGER_ID' }) })
    );
  });

  it('MEDIUM-2C: ExpenseClaimService.reviewAsAccounts locks payable and expense ledgers in sorted order and blocks protected Payroll Salary Expense ledgers under lock', async () => {
    const CLAIM_ID = '99999999-9999-4999-8999-999999999911';
    const claimRecord = {
      id: CLAIM_ID,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-0002',
      title: 'Team expense',
      status: 'MANAGER_APPROVED',
      employeeId: 'emp-1',
      originalExpenseDate: new Date('2026-04-10'),
      totalAmount: '300.0000',
      employee: { id: 'emp-1', userId: 'other-user', fullName: 'Alice', ledgerId: EMP_PAYABLE_ID },
      lines: [
        {
          id: 'line-1',
          category: 'OTHER',
          description: 'Software Engineering Salaries charge',
          amount: '300.0000',
          expenseLedgerId: PAYROLL_EXPENSE_ID,
        },
      ],
    };

    (prisma as any).rolePermission = { findUnique: vi.fn(async () => null) };
    (prisma as any).expenseClaim = {
      findUnique: vi.fn(async () => claimRecord),
    };
    (prisma as any).accountLedger = {
      findFirst: vi.fn(async ({ where }: any) => ledgerById.get(where.id) || null),
    };
    vi.spyOn(ExpenseClaimService as any, 'getEmployeeForUser').mockResolvedValue(null);
    vi.spyOn(ExpenseClaimService as any, 'verifyFiscalPeriodOpen').mockResolvedValue({
      id: FISCAL_PERIOD_ID,
    });
    vi.spyOn(ExpenseClaimService, 'getOrCreateDefaultLedgers').mockResolvedValue({
      payableLedger: ledgerById.get(EMP_PAYABLE_ID),
      expenseLedger: ledgerById.get(OPERATING_EXPENSE_ID),
    } as any);

    const lockedOrder: string[] = [];
    const approveTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
        if (strings.join(' ').includes('FROM "AccountLedger"')) {
          lockedOrder.push(String(values[0]));
        }
        return [{ id: values[0] }];
      }),
      accountLedger: {
        findFirst: vi.fn(async ({ where }: any) => ledgerById.get(where.id) || null),
      },
      companySetting: { findUnique: vi.fn(async () => null) },
      journalLine: { findFirst: vi.fn(async () => null) },
      payslip: { findMany: vi.fn(async () => []) },
    };
    (prisma as any).$transaction = vi.fn(async (cb: any) => cb(approveTx));

    await expect(
      ExpenseClaimService.reviewAsAccounts(approverUser, CLAIM_ID, { decision: 'APPROVE' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED' });

    expect(lockedOrder).toEqual([EMP_PAYABLE_ID, PAYROLL_EXPENSE_ID].sort());
  });
});
