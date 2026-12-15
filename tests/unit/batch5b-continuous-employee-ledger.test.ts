import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { EmployeeStatementService } from '../../src/server/services/employee-statement.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

const ADMIN_MAKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ADMIN_CHECKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const SUPER_ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const VICE_ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const EMP_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
const MANAGER_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';

const EMP_ALICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const EMP_BOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const EMP_UNLINKED_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3';

const BANK_ACC_ID = '33333333-3333-4333-8333-333333333301';
const BANK_GL_ID = '44444444-4444-4444-8444-444444444401';
const ALICE_MAIN_LEDGER_ID = '44444444-4444-4444-8444-444444444410';
const BOB_NULL_EMPID_LEDGER_ID = '44444444-4444-4444-8444-444444444411';
const POOLED_PAYROLL_PAYABLE_ID = '44444444-4444-4444-8444-444444444412';
const SHARED_EXP_PAYABLE_ID = '44444444-4444-4444-8444-444444444413';
const EMP_ADVANCE_ASSET_ID = '44444444-4444-4444-8444-444444444414';
const OPERATING_EXPENSE_ID = '44444444-4444-4444-8444-444444444415';
const PAYROLL_EXPENSE_ID = '44444444-4444-4444-8444-444444444416';
const INACTIVE_EMP_LEDGER_ID = '44444444-4444-4444-8444-444444444417';
const FOREIGN_EMP_LEDGER_ID = '44444444-4444-4444-8444-444444444418';
const WRONG_CLASS_LEDGER_ID = '44444444-4444-4444-8444-444444444419';
const ORPHAN_EMPID_LEDGER_ID = '44444444-4444-4444-8444-444444444420';

const FISCAL_PERIOD_ID = '66666666-6666-4666-8666-666666666601';

const adminMaker: AuthUser = {
  id: ADMIN_MAKER_ID,
  userId: ADMIN_MAKER_ID,
  companyId: COMPANY_A,
  email: 'maker@company.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const adminChecker: AuthUser = {
  id: ADMIN_CHECKER_ID,
  userId: ADMIN_CHECKER_ID,
  companyId: COMPANY_A,
  email: 'checker@company.test',
  fullName: 'Checker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const superAdmin: AuthUser = {
  id: SUPER_ADMIN_ID,
  userId: SUPER_ADMIN_ID,
  companyId: COMPANY_A,
  email: 'super@company.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const viceAdmin: AuthUser = {
  id: VICE_ADMIN_ID,
  userId: VICE_ADMIN_ID,
  companyId: COMPANY_A,
  email: 'vice@company.test',
  fullName: 'Vice Admin',
  role: 'VICE_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const aliceUser: AuthUser = {
  id: EMP_USER_ID,
  userId: EMP_USER_ID,
  companyId: COMPANY_A,
  email: 'alice@company.test',
  fullName: 'Alice Employee',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

interface PostedJournalRecord {
  id: string;
  voucherNumber: string;
  entryDate: string;
  reference?: string;
  narration: string;
  idempotencyKey?: string;
  lines: Array<{ ledgerId: string; debit: string; credit: string; description?: string }>;
}

describe('CoreERP Batch 5B — Continuous Employee Main Ledger Settlement & Expense Routing', () => {
  let seq = 0;
  let journals: PostedJournalRecord[];
  let vouchers: Map<string, any>;
  let claims: Map<string, any>;
  let ledgers: Map<string, any>;
  let employees: Map<string, any>;
  let rolePermissions: Map<string, boolean>;

  const computeLedgerSignedBalance = (ledgerId: string): Decimal => {
    const ledger = ledgers.get(ledgerId);
    let debit = new Decimal(0);
    let credit = new Decimal(0);
    if (ledger) {
      const opening = new Decimal(ledger.openingBalance || 0);
      if (ledger.openingBalanceType === 'DEBIT') debit = debit.plus(opening);
      else credit = credit.plus(opening);
    }
    for (const j of journals) {
      for (const l of j.lines) {
        if (l.ledgerId === ledgerId) {
          debit = debit.plus(new Decimal(l.debit || 0));
          credit = credit.plus(new Decimal(l.credit || 0));
        }
      }
    }
    return credit.minus(debit); // Liability convention: positive = CR (company owes employee), negative = DR (employee owes company)
  };

  const postSyntheticSalaryAccrual = (ledgerId: string, amount: string, entryDate: string, narration: string) => {
    const j: PostedJournalRecord = {
      id: `jrn-sal-${++seq}`,
      voucherNumber: `JV-SAL-${String(seq).padStart(4, '0')}`,
      entryDate,
      reference: `PAY-${entryDate}`,
      narration,
      idempotencyKey: `SYNTH_PAYROLL:${ledgerId}:${entryDate}:${seq}`,
      lines: [
        { ledgerId: PAYROLL_EXPENSE_ID, debit: amount, credit: '0.0000', description: narration },
        { ledgerId, debit: '0.0000', credit: amount, description: narration },
      ],
    };
    journals.push(j);
    return j;
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    seq = 0;
    journals = [];
    vouchers = new Map();
    claims = new Map();
    rolePermissions = new Map();

    employees = new Map([
      [
        EMP_ALICE_ID,
        {
          id: EMP_ALICE_ID,
          companyId: COMPANY_A,
          employeeCode: 'EMP-001',
          fullName: 'Alice Employee',
          userId: EMP_USER_ID,
          ledgerId: ALICE_MAIN_LEDGER_ID,
          status: 'ACTIVE',
          dateOfJoining: new Date('2025-01-01T00:00:00Z'),
          department: { name: 'Engineering' },
          designation: { name: 'Senior Engineer' },
        },
      ],
      [
        EMP_BOB_ID,
        {
          id: EMP_BOB_ID,
          companyId: COMPANY_A,
          employeeCode: 'EMP-002',
          fullName: 'Bob Legacy-Null-EmpId',
          userId: 'user-bob-id',
          ledgerId: BOB_NULL_EMPID_LEDGER_ID,
          status: 'ACTIVE',
          department: { name: 'Operations' },
        },
      ],
      [
        EMP_UNLINKED_ID,
        {
          id: EMP_UNLINKED_ID,
          companyId: COMPANY_A,
          employeeCode: 'EMP-003',
          fullName: 'Unlinked Employee',
          userId: 'user-unlinked-id',
          ledgerId: null,
          status: 'ACTIVE',
          department: { name: 'Sales' },
        },
      ],
    ]);

    ledgers = new Map([
      [
        BANK_GL_ID,
        {
          id: BANK_GL_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1001',
          name: 'Operating Bank GL',
          currency: 'USD',
          isActive: true,
          openingBalance: '100000.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { name: 'Bank Accounts', rootType: 'ASSET' },
        },
      ],
      [
        ALICE_MAIN_LEDGER_ID,
        {
          id: ALICE_MAIN_LEDGER_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2101',
          name: 'Alice Employee (EMP-001)',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: EMP_ALICE_ID,
          employee: { id: EMP_ALICE_ID, companyId: COMPANY_A, ledgerId: ALICE_MAIN_LEDGER_ID },
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
      [
        BOB_NULL_EMPID_LEDGER_ID,
        {
          id: BOB_NULL_EMPID_LEDGER_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2102',
          name: 'Bob Employee (EMP-002)',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: null, // Null-tolerant ownership: Employee.ledgerId === AccountLedger.id while AccountLedger.employeeId is NULL
          employee: { id: EMP_BOB_ID, companyId: COMPANY_A, ledgerId: BOB_NULL_EMPID_LEDGER_ID },
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
      [
        POOLED_PAYROLL_PAYABLE_ID,
        {
          id: POOLED_PAYROLL_PAYABLE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2100',
          name: 'Salaries Payable Control',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: null,
          employee: null,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
      [
        SHARED_EXP_PAYABLE_ID,
        {
          id: SHARED_EXP_PAYABLE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2110',
          name: 'Employee Reimbursements Payable',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { name: 'Current Liabilities', rootType: 'LIABILITY' },
        },
      ],
      [
        EMP_ADVANCE_ASSET_ID,
        {
          id: EMP_ADVANCE_ASSET_ID,
          companyId: COMPANY_A,
          groupId: 'grp-asset',
          code: '1201',
          name: 'Employee General Loan / Advance',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          employee: null,
          paymentClassification: 'EMPLOYEE_ADVANCE',
          group: { name: 'Current Assets', rootType: 'ASSET' },
        },
      ],
      [
        OPERATING_EXPENSE_ID,
        {
          id: OPERATING_EXPENSE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-exp',
          code: '5201',
          name: 'Travel & Operations Expense',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          employee: null,
          paymentClassification: 'OPERATING_EXPENSE',
          group: { name: 'Operating Expenses', rootType: 'EXPENSE' },
        },
      ],
      [
        PAYROLL_EXPENSE_ID,
        {
          id: PAYROLL_EXPENSE_ID,
          companyId: COMPANY_A,
          groupId: 'grp-exp',
          code: '5001',
          name: 'Salaries & Wages Expense',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { name: 'Payroll Expenses', rootType: 'EXPENSE' },
        },
      ],
      [
        INACTIVE_EMP_LEDGER_ID,
        {
          id: INACTIVE_EMP_LEDGER_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2199',
          name: 'Inactive Employee Ledger',
          currency: 'USD',
          isActive: false,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: EMP_ALICE_ID,
          employee: null,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
      [
        FOREIGN_EMP_LEDGER_ID,
        {
          id: FOREIGN_EMP_LEDGER_ID,
          companyId: COMPANY_B,
          groupId: 'grp-b-liab',
          code: '2101',
          name: 'Foreign Co Employee Ledger',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: EMP_ALICE_ID,
          employee: null,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
      [
        WRONG_CLASS_LEDGER_ID,
        {
          id: WRONG_CLASS_LEDGER_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2201',
          name: 'Misclassified Supplier Ledger',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: EMP_ALICE_ID,
          employee: null,
          paymentClassification: 'SUPPLIER_PAYABLE',
          group: { name: 'Accounts Payable', rootType: 'LIABILITY' },
        },
      ],
      [
        ORPHAN_EMPID_LEDGER_ID,
        {
          id: ORPHAN_EMPID_LEDGER_ID,
          companyId: COMPANY_A,
          groupId: 'grp-emp-liab',
          code: '2188',
          name: 'Orphan Employee Ledger',
          currency: 'USD',
          isActive: true,
          openingBalance: '0.0000',
          openingBalanceType: 'CREDIT',
          employeeId: 'emp-deleted-or-mismatched',
          employee: null,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        },
      ],
    ]);

    const bankAccountRecord = {
      id: BANK_ACC_ID,
      companyId: COMPANY_A,
      bankName: 'Main Corporate Bank',
      accountHolderName: 'CoreERP Inc',
      accountNumber: '1234567890',
      currency: 'USD',
      isActive: true,
      ledgerId: BANK_GL_ID,
      ledger: ledgers.get(BANK_GL_ID),
    };

    const hydrateClaim = (c: any) => {
      const emp = employees.get(c.employeeId) || c.employee;
      const empLedger = emp?.ledgerId ? ledgers.get(emp.ledgerId) ?? null : null;
      return {
        ...c,
        employee: emp
          ? {
              ...emp,
              ledger: empLedger
                ? { id: empLedger.id, code: empLedger.code, name: empLedger.name }
                : null,
            }
          : null,
        payableLedger: c.payableLedgerId ? ledgers.get(c.payableLedgerId) ?? null : null,
        journalEntry: c.journalEntryId ? journals.find((j) => j.id === c.journalEntryId) ?? null : null,
        paymentJournalEntry: c.paymentJournalEntryId
          ? journals.find((j) => j.id === c.paymentJournalEntryId) ?? null
          : null,
        attachments: [],
        events: c.events || [],
        lines: c.lines || [],
      };
    };

    const txMock: any = {
      $queryRaw: vi.fn(async () => [{ id: 'locked' }]),
      companySetting: {
        findMany: vi.fn(async () => [
          { key: 'PAYROLL_EXPENSE_LEDGER_ID', value: PAYROLL_EXPENSE_ID },
          { key: 'PAYROLL_PAYABLE_LEDGER_ID', value: POOLED_PAYROLL_PAYABLE_ID },
        ]),
        findUnique: vi.fn(async ({ where }: any) => {
          const key = where?.companyId_key?.key;
          if (key === 'PAYROLL_EXPENSE_LEDGER_ID') return { value: PAYROLL_EXPENSE_ID };
          if (key === 'PAYROLL_PAYABLE_LEDGER_ID') return { value: POOLED_PAYROLL_PAYABLE_ID };
          return null;
        }),
      },
      companyBankAccount: {
        findMany: vi.fn(async () => [{ ledgerId: BANK_GL_ID }]),
        findFirst: vi.fn(async ({ where }: any) =>
          where.id === BANK_ACC_ID && where.companyId === COMPANY_A ? bankAccountRecord : null
        ),
      },
      customer: {
        findMany: vi.fn(async () => []),
      },
      employee: {
        findFirst: vi.fn(async ({ where }: any) => {
          for (const e of employees.values()) {
            if (where.companyId && e.companyId !== where.companyId) continue;
            if (where.userId && e.userId !== where.userId) continue;
            if (where.id && e.id !== where.id) continue;
            return e;
          }
          return null;
        }),
        findUnique: vi.fn(async ({ where }: any) => {
          const e = employees.get(where.id);
          if (!e) return null;
          const empLedger = e.ledgerId ? ledgers.get(e.ledgerId) ?? null : null;
          return {
            ...e,
            ledger: empLedger,
          };
        }),
      },
      accountLedger: {
        findMany: vi.fn(async ({ where }: any) =>
          Array.from(ledgers.values()).filter(
            (l) =>
              l.companyId === where.companyId &&
              (where.isActive === undefined || l.isActive === where.isActive)
          )
        ),
        findFirst: vi.fn(async ({ where }: any) => {
          if (where.id) {
            const l = ledgers.get(where.id);
            if (!l) return null;
            if (where.companyId && l.companyId !== where.companyId) return null;
            return l;
          }
          if (where.group?.rootType === 'EXPENSE') return ledgers.get(OPERATING_EXPENSE_ID);
          if (where.group?.rootType === 'ASSET') return ledgers.get(BANK_GL_ID);
          return null;
        }),
        findUnique: vi.fn(async ({ where }: any) => ledgers.get(where.id) ?? null),
      },
      fiscalPeriod: {
        findFirst: vi.fn(async () => ({
          id: FISCAL_PERIOD_ID,
          periodName: 'FY2026-27',
          status: 'OPEN',
          isLocked: false,
        })),
      },
      payslip: {
        findMany: vi.fn(async () => []),
      },
      journalLine: {
        findFirst: vi.fn(async () => null),
        aggregate: vi.fn(async ({ where }: any) => {
          let debit = new Decimal(0);
          let credit = new Decimal(0);
          for (const j of journals) {
            for (const l of j.lines) {
              if (l.ledgerId === where.ledgerId) {
                debit = debit.plus(new Decimal(l.debit || 0));
                credit = credit.plus(new Decimal(l.credit || 0));
              }
            }
          }
          return { _sum: { debit: debit.toFixed(4), credit: credit.toFixed(4) } };
        }),
        groupBy: vi.fn(async ({ where }: any) => {
          const ids: string[] = where.ledgerId?.in || [];
          return ids.map((ledgerId) => {
            let debit = new Decimal(0);
            let credit = new Decimal(0);
            for (const j of journals) {
              for (const l of j.lines) {
                if (l.ledgerId === ledgerId) {
                  debit = debit.plus(new Decimal(l.debit || 0));
                  credit = credit.plus(new Decimal(l.credit || 0));
                }
              }
            }
            return { ledgerId, _sum: { debit: debit.toFixed(4), credit: credit.toFixed(4) } };
          });
        }),
        findMany: vi.fn(async ({ where }: any) => {
          const entryFilter = where?.journal?.entryDate;
          const wantsPayrollDebitsOnly =
            where?.debit?.gt !== undefined || Array.isArray(where?.journal?.OR);
          const rows: any[] = [];
          let lineIdx = 0;
          for (const j of journals) {
            if (wantsPayrollDebitsOnly) {
              const isPayrollJournal = Boolean(
                j.idempotencyKey?.startsWith('SYNTH_PAYROLL:') ||
                  j.idempotencyKey?.startsWith('PAYROLL_RUN:')
              );
              if (!isPayrollJournal) continue;
            }
            const jDate = new Date(`${j.entryDate}T00:00:00.000Z`);
            if (entryFilter?.lt && !(jDate < entryFilter.lt)) continue;
            if (entryFilter?.gte && !(jDate >= entryFilter.gte)) continue;
            j.lines.forEach((l, idx) => {
              if (where?.ledgerId && l.ledgerId !== where.ledgerId) return;
              if (where?.debit?.gt !== undefined && !(Number(l.debit || 0) > Number(where.debit.gt))) {
                return;
              }
              const isExpenseClaimJournal = Array.from(claims.values()).some(
                (c) => c.journalEntryId === j.id
              );
              const matchedVoucher = Array.from(vouchers.values()).find(
                (v) => v.journalEntryId === j.id
              );
              rows.push({
                id: `jl-${++lineIdx}`,
                lineNumber: idx + 1,
                ledgerId: l.ledgerId,
                debit: l.debit,
                credit: l.credit,
                description: l.description || j.narration,
                journal: {
                  id: j.id,
                  voucherNumber: j.voucherNumber,
                  idempotencyKey: j.idempotencyKey ?? null,
                  entryDate: jDate,
                  narration: j.narration,
                  reference: j.reference ?? null,
                  status: 'POSTED',
                  reversalOfId: null,
                  payslips: j.idempotencyKey?.startsWith('SYNTH_PAYROLL:') ? [{ id: 'ps-1' }] : [],
                  expenseClaims: isExpenseClaimJournal ? [{ id: 'exp-1' }] : [],
                  expensePaymentClaims: [],
                  paymentVouchers: matchedVoucher
                    ? [{ id: matchedVoucher.id, category: matchedVoucher.category }]
                    : [],
                  paymentVoucherReversals: [],
                },
              });
            });
          }
          return rows;
        }),
      },
      expenseClaim: {
        findUnique: vi.fn(async ({ where }: any) => {
          const c = claims.get(where.id);
          return c ? hydrateClaim(c) : null;
        }),
        findMany: vi.fn(async () => Array.from(claims.values()).map(hydrateClaim)),
        aggregate: vi.fn(async ({ where }: any) => {
          let sum = new Decimal(0);
          let count = 0;
          for (const c of claims.values()) {
            if (c.companyId !== where.companyId) continue;
            if (where.payableLedgerId && c.payableLedgerId !== where.payableLedgerId) continue;
            if (where.status && c.status !== where.status) continue;
            sum = sum.plus(new Decimal(c.totalAmount));
            count++;
          }
          return {
            _sum: { totalAmount: count > 0 ? sum.toFixed(4) : null },
            _count: { _all: count },
          };
        }),
        groupBy: vi.fn(async ({ where }: any) => {
          const totals = new Map<string, Decimal>();
          const ids: string[] = where.payableLedgerId?.in || [];
          for (const c of claims.values()) {
            if (c.companyId !== where.companyId) continue;
            if (where.status && c.status !== where.status) continue;
            if (c.payableLedgerId && ids.includes(c.payableLedgerId)) {
              totals.set(
                c.payableLedgerId,
                (totals.get(c.payableLedgerId) || new Decimal(0)).plus(new Decimal(c.totalAmount))
              );
            }
          }
          return Array.from(totals.entries()).map(([payableLedgerId, total]) => ({
            payableLedgerId,
            _sum: { totalAmount: total.toFixed(4) },
          }));
        }),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const c = claims.get(where.id);
          if (!c || c.companyId !== where.companyId) return { count: 0 };
          if (where.status && c.status !== where.status) return { count: 0 };
          Object.assign(c, data, { updatedAt: new Date() });
          return { count: 1 };
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const c = claims.get(where.id);
          if (!c) throw new Error('Claim not found');
          Object.assign(c, data, { updatedAt: new Date() });
          return hydrateClaim(c);
        }),
      },
      expenseClaimEvent: {
        create: vi.fn(async ({ data }: any) => {
          const c = claims.get(data.claimId);
          const ev = { id: `ev-${++seq}`, ...data, createdAt: new Date() };
          if (c) {
            c.events = c.events || [];
            c.events.push(ev);
          }
          return ev;
        }),
      },
      paymentVoucher: {
        findMany: vi.fn(async () => Array.from(vouchers.values())),
        findFirst: vi.fn(async ({ where }: any) => {
          for (const v of vouchers.values()) {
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
        findUnique: vi.fn(async ({ where }: any) => vouchers.get(where.id) || null),
        create: vi.fn(async ({ data }: any) => {
          const id = `55555555-5555-4555-8555-${String(++seq).padStart(12, '0')}`;
          const rec = {
            id,
            ...data,
            paidToLedger: ledgers.get(data.paidToLedgerId),
            advanceLedger: data.advanceLedgerId ? ledgers.get(data.advanceLedgerId) : null,
            bankAccount: bankAccountRecord,
            paymentFromLedger: ledgers.get(data.paymentFromLedgerId),
            createdByUser: { fullName: 'Maker Admin' },
            approvedByUser: null,
            postedByUser: null,
            reversedByUser: null,
            journalEntry: null,
            reversalJournalEntry: null,
            createdAt: new Date('2026-12-10T00:00:00Z'),
            updatedAt: new Date('2026-12-10T00:00:00Z'),
          };
          vouchers.set(id, rec);
          return rec;
        }),
        update: vi.fn(async ({ where, data }: any) => {
          const cur = vouchers.get(where.id);
          const updated = {
            ...cur,
            ...data,
            paidToLedger: data.paidToLedgerId ? ledgers.get(data.paidToLedgerId) : cur.paidToLedger,
            advanceLedger:
              data.advanceLedgerId !== undefined
                ? data.advanceLedgerId
                  ? ledgers.get(data.advanceLedgerId)
                  : null
                : cur.advanceLedger,
            updatedAt: new Date('2026-12-10T01:00:00Z'),
          };
          vouchers.set(where.id, updated);
          return updated;
        }),
        updateMany: vi.fn(async ({ where, data }: any) => {
          const cur = vouchers.get(where.id);
          if (!cur || cur.companyId !== where.companyId) return { count: 0 };
          if (where.status && cur.status !== where.status) return { count: 0 };
          const updated = {
            ...cur,
            ...data,
            journalEntry: data.journalEntryId
              ? journals.find((j) => j.id === data.journalEntryId) ?? cur.journalEntry
              : cur.journalEntry,
            updatedAt: new Date('2026-12-10T01:00:00Z'),
          };
          vouchers.set(where.id, updated);
          return { count: 1 };
        }),
      },
      rolePermission: {
        findUnique: vi.fn(async ({ where }: any) => {
          const k = where?.companyId_role_module_action;
          const mapKey = `${k.role}:${k.module}:${k.action}`;
          if (rolePermissions.has(mapKey)) {
            return { isGranted: rolePermissions.get(mapKey) };
          }
          return null;
        }),
      },
    };

    Object.assign(prisma, {
      ...txMock,
      $transaction: vi.fn(async (cb: any) => cb(txMock)),
    });

    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async (_c, docType) => ({
      formattedNumber: `${docType === 'PAYMENT_VOUCHER' ? 'PV' : 'EXP'}-2026-${String(++seq).padStart(5, '0')}`,
      sequenceNumber: seq,
      prefix: docType === 'PAYMENT_VOUCHER' ? 'PV' : 'EXP',
      fiscalYear: '2026',
    }) as any);

    vi.spyOn(JournalService, 'createJournal').mockImplementation(async (_actor, input) => {
      const created: PostedJournalRecord = {
        id: `jrn-${++seq}`,
        voucherNumber: `JV-2026-${String(seq).padStart(5, '0')}`,
        entryDate: input.entryDate,
        reference: input.reference,
        narration: input.narration,
        idempotencyKey: input.idempotencyKey,
        lines: input.lines.map((l: any) => ({
          ledgerId: l.ledgerId,
          debit: new Decimal(l.debit || 0).toFixed(4),
          credit: new Decimal(l.credit || 0).toFixed(4),
          description: l.description,
        })),
      };
      journals.push(created);
      return {
        ...created,
        companyId: COMPANY_A,
        fiscalPeriodId: FISCAL_PERIOD_ID,
        status: 'POSTED',
        totalDebit: created.lines.reduce((s, l) => s.plus(l.debit), new Decimal(0)).toFixed(4),
        totalCredit: created.lines.reduce((s, l) => s.plus(l.credit), new Decimal(0)).toFixed(4),
        createdAt: new Date().toISOString(),
      } as any;
    });
  });

  const createAndPostSalaryPayment = async (
    ledgerId: string,
    amount: string,
    voucherDate: string,
    narration: string
  ) => {
    const draft = await PaymentVoucherService.createPaymentVoucher(adminMaker, {
      voucherDate,
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: ledgerId,
      bankAccountId: BANK_ACC_ID,
      amount,
      paymentMethod: 'BANK_TRANSFER',
      narration,
    });
    await PaymentVoucherService.approvePaymentVoucher(adminChecker, draft.id);
    return PaymentVoucherService.postPaymentVoucher(adminChecker, draft.id);
  };

  it('1-5. full continuous Employee Main Ledger lifecycle: mid-month debit -> excess DEBIT carry-forward -> expense approval while in DEBIT -> next-month salary accrual offsets DEBIT -> combined settlement without duplicate expense', async () => {
    // 1. Mid-month salary payment on $0 balance: Dr Alice Main Ledger 2,000 / Cr Bank 2,000 (NO EMPLOYEE_ADVANCE!)
    const midMonthPay = await createAndPostSalaryPayment(
      ALICE_MAIN_LEDGER_ID,
      '2000',
      '2026-06-15',
      'Mid-month salary payment'
    );
    expect(midMonthPay.status).toBe('POSTED');
    expect(midMonthPay.settlementAmount).toBe('2000.0000');
    expect(midMonthPay.excessAdvanceAmount).toBe('0.0000');
    expect(midMonthPay.advanceLedgerId).toBeNull();
    expect(midMonthPay.outstandingBalanceSnapshot).toBe('0.0000');
    expect(computeLedgerSignedBalance(ALICE_MAIN_LEDGER_ID).toFixed(4)).toBe('-2000.0000'); // 2,000 DR

    // 2. Excess salary payment while already in DEBIT: pay another 1,500 -> balance becomes 3,500 DR
    const extraPay = await createAndPostSalaryPayment(
      ALICE_MAIN_LEDGER_ID,
      '1500',
      '2026-06-20',
      'Additional mid-month salary payment'
    );
    expect(extraPay.outstandingBalanceSnapshot).toBe('-2000.0000'); // Signed negative DEBIT snapshot!
    expect(extraPay.outstandingBalanceSnapshotType).toBe('DEBIT');
    expect(extraPay.settlementAmount).toBe('1500.0000');
    expect(extraPay.excessAdvanceAmount).toBe('0.0000');
    expect(computeLedgerSignedBalance(ALICE_MAIN_LEDGER_ID).toFixed(4)).toBe('-3500.0000'); // 3,500 DR

    // Verify getEligibleLedgers reports signed DR balance and allowsContinuousDebit=true with empty advanceLedgers
    const eligible = await PaymentVoucherService.getEligibleLedgers(COMPANY_A, 'SALARY_EMPLOYEE');
    const aliceEligible = eligible.ledgers.find((l) => l.id === ALICE_MAIN_LEDGER_ID)!;
    expect(aliceEligible.isEmployeeMainLedger).toBe(true);
    expect(aliceEligible.allowsContinuousDebit).toBe(true);
    expect(aliceEligible.netPayableBalance).toBe('-3500.0000');
    expect(aliceEligible.currentBalanceType).toBe('DEBIT');
    expect(aliceEligible.outstandingBalance).toBe('0.0000'); // non-negative payable clamp
    expect(eligible.advanceLedgers).toEqual([]); // decoupled from EMPLOYEE_ADVANCE

    // 3. Company expense approved by Admin EVEN WHILE Alice has a 3,500 DR balance!
    const expClaimId = '77777777-7777-4777-8777-000000000001';
    claims.set(expClaimId, {
      id: expClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-00001',
      employeeId: EMP_ALICE_ID,
      title: 'Client Site Travel',
      originalExpenseDate: new Date('2026-06-22T00:00:00Z'),
      currency: 'USD',
      totalAmount: '500.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [
        {
          id: 'line-1',
          category: 'TRAVEL',
          description: 'Site travel fuel',
          expenseDate: new Date('2026-06-22T00:00:00Z'),
          amount: '500.0000',
          expenseLedgerId: OPERATING_EXPENSE_ID,
        },
      ],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const creditedClaim = await ExpenseClaimService.reviewAsAccounts(adminChecker, expClaimId, {
      decision: 'APPROVE',
      reason: 'Verified receipts',
    });
    expect(creditedClaim.status).toBe('CREDITED_TO_LEDGER');
    expect(creditedClaim.payableLedgerId).toBe(ALICE_MAIN_LEDGER_ID);
    expect(creditedClaim.isSettledViaEmployeeLedger).toBe(true);
    expect(creditedClaim.canRecordLegacyReimbursement).toBe(false);
    // Balance moves from -3,500 DR to -3,000 DR!
    expect(computeLedgerSignedBalance(ALICE_MAIN_LEDGER_ID).toFixed(4)).toBe('-3000.0000');

    // 4. Separate reimbursement payout MUST be blocked on CREDITED_TO_LEDGER
    await expect(
      ExpenseClaimService.recordPayment(adminChecker, expClaimId, {
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: BANK_ACC_ID,
        paymentDate: '2026-06-25',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'EXPENSE_SETTLED_VIA_EMPLOYEE_LEDGER',
    });

    // 5. Month-end salary accrual (5,000): Dr Salary Expense / Cr Alice Main Ledger -> offsets 3,000 DR -> net 2,000 CR payable!
    postSyntheticSalaryAccrual(ALICE_MAIN_LEDGER_ID, '5000.0000', '2026-06-30', 'June 2026 Salary Accrual');
    expect(computeLedgerSignedBalance(ALICE_MAIN_LEDGER_ID).toFixed(4)).toBe('2000.0000'); // 2,000 CR net payable

    // Verify CREDITED_TO_LEDGER does NOT create any reserved claim block and combined net 2,000 settles cleanly!
    const eligibleAfterAccrual = await PaymentVoucherService.getEligibleLedgers(
      COMPANY_A,
      'SALARY_EMPLOYEE'
    );
    const aliceRow = eligibleAfterAccrual.ledgers.find((l) => l.id === ALICE_MAIN_LEDGER_ID)!;
    expect(aliceRow.reservedExpenseClaimAmount).toBeNull();
    expect(aliceRow.netPayableBalance).toBe('2000.0000');
    expect(aliceRow.currentBalanceType).toBe('CREDIT');

    const finalSettlement = await createAndPostSalaryPayment(
      ALICE_MAIN_LEDGER_ID,
      '2000',
      '2026-06-30',
      'Month-end net salary & expense settlement'
    );
    expect(finalSettlement.status).toBe('POSTED');
    expect(computeLedgerSignedBalance(ALICE_MAIN_LEDGER_ID).toFixed(4)).toBe('0.0000');

    // Verify zero duplicate Salary Expense debits across all journals (only the single 5,000 accrual!)
    const totalSalaryExpenseDebits = journals
      .flatMap((j) => j.lines)
      .filter((l) => l.ledgerId === PAYROLL_EXPENSE_ID)
      .reduce((acc, l) => acc.plus(new Decimal(l.debit)), new Decimal(0));
    expect(totalSalaryExpenseDebits.toFixed(4)).toBe('5000.0000');
  });

  it('6. preserves legacy ACCOUNTS_APPROVED shared-ledger payout (recordPayment -> PAID) and reservation protection', async () => {
    // Seed legacy ACCOUNTS_APPROVED claim on shared company payable ledger with 600 CR balance
    const legacyClaimId = '77777777-7777-4777-8777-000000000002';
    journals.push({
      id: 'jrn-legacy-ap',
      voucherNumber: 'JV-2026-LEGACY',
      entryDate: '2026-05-15',
      narration: 'Legacy expense AP',
      lines: [
        { ledgerId: OPERATING_EXPENSE_ID, debit: '600.0000', credit: '0.0000' },
        { ledgerId: SHARED_EXP_PAYABLE_ID, debit: '0.0000', credit: '600.0000' },
      ],
    });
    claims.set(legacyClaimId, {
      id: legacyClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-LEGACY',
      employeeId: EMP_ALICE_ID,
      title: 'Legacy Pre-Batch5B Claim',
      originalExpenseDate: new Date('2026-05-15T00:00:00Z'),
      currency: 'USD',
      totalAmount: '600.0000',
      status: 'ACCOUNTS_APPROVED',
      payableLedgerId: SHARED_EXP_PAYABLE_ID,
      lines: [],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const paid = await ExpenseClaimService.recordPayment(adminChecker, legacyClaimId, {
      paymentMethod: 'BANK_TRANSFER',
      bankAccountId: BANK_ACC_ID,
      paymentDate: '2026-06-02',
      paymentReference: 'LEGACY-UTR-01',
    });
    expect(paid.status).toBe('PAID');
    expect(paid.paymentJournalEntryId).toBeTruthy();
    expect(computeLedgerSignedBalance(SHARED_EXP_PAYABLE_ID).toFixed(4)).toBe('0.0000');
  });

  it('7. enforces ADMIN/SUPER_ADMIN Accounts Review across APPROVE/REJECT/RETURN, DB DENY overrides, and separate canRecordLegacyPayment', async () => {
    const claimId = '77777777-7777-4777-8777-000000000003';
    claims.set(claimId, {
      id: claimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-RBAC',
      employeeId: EMP_ALICE_ID,
      title: 'RBAC Test Claim',
      originalExpenseDate: new Date('2026-06-10T00:00:00Z'),
      currency: 'USD',
      totalAmount: '150.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [{ id: 'l-1', category: 'MEALS', description: 'Lunch', amount: '150.0000', expenseLedgerId: OPERATING_EXPENSE_ID }],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Grant ACCOUNTING:APPROVE to VICE_ADMIN and EMPLOYEE in DB
    rolePermissions.set('VICE_ADMIN:ACCOUNTING:APPROVE', true);
    rolePermissions.set('EMPLOYEE:ACCOUNTING:APPROVE', true);

    const viceCaps = await ExpenseClaimService.getCapabilities(viceAdmin);
    expect(viceCaps.canAccountsApprove).toBe(false);
    expect(viceCaps.canRecordLegacyPayment).toBe(true);

    for (const nonAdmin of [viceAdmin, aliceUser]) {
      for (const decision of ['APPROVE', 'REJECT', 'RETURN'] as const) {
        await expect(
          ExpenseClaimService.reviewAsAccounts(nonAdmin, claimId, {
            decision,
            reason: decision === 'APPROVE' ? undefined : 'Non-admin attempt',
          })
        ).rejects.toMatchObject({ statusCode: 403, code: 'ADMIN_APPROVAL_REQUIRED' });
      }
    }

    // Explicit DB DENY override on ADMIN
    rolePermissions.set('ADMIN:ACCOUNTING:APPROVE', false);
    const deniedAdminCaps = await ExpenseClaimService.getCapabilities(adminChecker);
    expect(deniedAdminCaps.canAccountsApprove).toBe(false);
    expect(deniedAdminCaps.canRecordLegacyPayment).toBe(false);

    for (const decision of ['APPROVE', 'REJECT', 'RETURN'] as const) {
      await expect(
        ExpenseClaimService.reviewAsAccounts(adminChecker, claimId, {
          decision,
          reason: decision === 'APPROVE' ? undefined : 'Denied admin attempt',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    }

    // SUPER_ADMIN succeeds
    const approvedBySuper = await ExpenseClaimService.reviewAsAccounts(superAdmin, claimId, {
      decision: 'APPROVE',
    });
    expect(approvedBySuper.status).toBe('CREDITED_TO_LEDGER');
  });

  it('8. enforces null-tolerant Employee Main Ledger ownership in both ExpenseClaimService and PaymentVoucherService and rejects invalid/unlinked/mismatched ledgers', async () => {
    // 8A. Bob has Employee.ledgerId === BOB_NULL_EMPID_LEDGER_ID while AccountLedger.employeeId === NULL -> ALLOWED
    const bobClaimId = '77777777-7777-4777-8777-000000000004';
    claims.set(bobClaimId, {
      id: bobClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-BOB1',
      employeeId: EMP_BOB_ID,
      title: 'Null-Tolerant Ownership Claim',
      originalExpenseDate: new Date('2026-06-12T00:00:00Z'),
      currency: 'USD',
      totalAmount: '125.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [{ id: 'l-1', category: 'MEALS', description: 'Dinner', amount: '125.0000', expenseLedgerId: OPERATING_EXPENSE_ID }],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const bobCredited = await ExpenseClaimService.reviewAsAccounts(adminChecker, bobClaimId, {
      decision: 'APPROVE',
    });
    expect(bobCredited.status).toBe('CREDITED_TO_LEDGER');
    expect(bobCredited.payableLedgerId).toBe(BOB_NULL_EMPID_LEDGER_ID);

    // PaymentVoucherService also recognizes Bob's null-tolerant Employee Main Ledger for continuous debit!
    const bobSalaryPay = await createAndPostSalaryPayment(
      BOB_NULL_EMPID_LEDGER_ID,
      '500',
      '2026-06-15',
      'Mid-month salary to Bob (null-tolerant ownership)'
    );
    expect(bobSalaryPay.status).toBe('POSTED');
    expect(computeLedgerSignedBalance(BOB_NULL_EMPID_LEDGER_ID).toFixed(4)).toBe('-375.0000'); // 125 CR - 500 DR

    // 8B. Unlinked employee -> 422 EMPLOYEE_LEDGER_NOT_LINKED
    const unlinkedClaimId = '77777777-7777-4777-8777-000000000005';
    claims.set(unlinkedClaimId, {
      id: unlinkedClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-UNLINKED',
      employeeId: EMP_UNLINKED_ID,
      title: 'Unlinked Claim',
      originalExpenseDate: new Date('2026-06-12T00:00:00Z'),
      currency: 'USD',
      totalAmount: '50.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [{ id: 'l-1', category: 'TRAVEL', description: 'Bus', amount: '50.0000', expenseLedgerId: OPERATING_EXPENSE_ID }],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(
      ExpenseClaimService.reviewAsAccounts(adminChecker, unlinkedClaimId, { decision: 'APPROVE' })
    ).rejects.toMatchObject({ statusCode: 422, code: 'EMPLOYEE_LEDGER_NOT_LINKED' });

    // 8C. Explicit alternate payableLedgerId -> 400 PAYABLE_LEDGER_EMPLOYEE_MISMATCH
    const mismatchClaimId = '77777777-7777-4777-8777-000000000006';
    claims.set(mismatchClaimId, {
      id: mismatchClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-MISMATCH',
      employeeId: EMP_ALICE_ID,
      title: 'Mismatch Attempt',
      originalExpenseDate: new Date('2026-06-12T00:00:00Z'),
      currency: 'USD',
      totalAmount: '75.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [{ id: 'l-1', category: 'TRAVEL', description: 'Taxi', amount: '75.0000', expenseLedgerId: OPERATING_EXPENSE_ID }],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(
      ExpenseClaimService.reviewAsAccounts(adminChecker, mismatchClaimId, {
        decision: 'APPROVE',
        payableLedgerId: SHARED_EXP_PAYABLE_ID,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYABLE_LEDGER_EMPLOYEE_MISMATCH' });

    // 8D. Inactive, cross-company, wrong classification, and pooled control ledger rejected for employee claim
    for (const [badLedgerId, expectedStatus, expectedCode] of [
      [INACTIVE_EMP_LEDGER_ID, 422, 'EMPLOYEE_LEDGER_INACTIVE'],
      [FOREIGN_EMP_LEDGER_ID, 422, 'EMPLOYEE_LEDGER_NOT_LINKED'],
      [WRONG_CLASS_LEDGER_ID, 422, 'INVALID_EMPLOYEE_PAYABLE_LEDGER'],
      [POOLED_PAYROLL_PAYABLE_ID, 400, 'PAYABLE_LEDGER_EMPLOYEE_MISMATCH'],
    ] as const) {
      employees.get(EMP_ALICE_ID)!.ledgerId = badLedgerId;
      await expect(
        ExpenseClaimService.reviewAsAccounts(adminChecker, mismatchClaimId, { decision: 'APPROVE' })
      ).rejects.toMatchObject({ statusCode: expectedStatus, code: expectedCode });
    }
    employees.get(EMP_ALICE_ID)!.ledgerId = ALICE_MAIN_LEDGER_ID;

    // 8E. PaymentVoucherService rejects orphaned AccountLedger.employeeId without matching Employee.ledgerId relation
    await expect(
      PaymentVoucherService.createPaymentVoucher(adminMaker, {
        voucherDate: '2026-06-15',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: ORPHAN_EMPID_LEDGER_ID,
        bankAccountId: BANK_ACC_ID,
        amount: '300',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Orphan employeeId ledger attempt',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });
  });

  it('9. blocks continuous DEBIT on pooled company-level PAYROLL_PAYABLE_LEDGER_ID and blocks advanceLedgerId on SALARY_EMPLOYEE', async () => {
    // Pooled control ledger has 1,000 CR payable -> paying 1,500 MUST reject with 400 POOLED_PAYROLL_DEBIT_NOT_ALLOWED
    postSyntheticSalaryAccrual(POOLED_PAYROLL_PAYABLE_ID, '1000.0000', '2026-06-30', 'Pooled payroll accrual');

    await expect(
      PaymentVoucherService.createPaymentVoucher(adminMaker, {
        voucherDate: '2026-06-30',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: POOLED_PAYROLL_PAYABLE_ID,
        bankAccountId: BANK_ACC_ID,
        amount: '1500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Overpay pooled payroll payable',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'POOLED_PAYROLL_DEBIT_NOT_ALLOWED',
    });

    // Even with advanceLedgerId supplied, SALARY_EMPLOYEE rejects advanceLedgerId completely
    await expect(
      PaymentVoucherService.createPaymentVoucher(adminMaker, {
        voucherDate: '2026-06-30',
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: POOLED_PAYROLL_PAYABLE_ID,
        advanceLedgerId: EMP_ADVANCE_ASSET_ID,
        bankAccountId: BANK_ACC_ID,
        amount: '1500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Legacy split attempt on SALARY_EMPLOYEE',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'ADVANCE_LEDGER_NOT_APPLICABLE',
    });

    // Paying within pooled balance (1,000 <= 1,000) still succeeds
    const validPooledPay = await createAndPostSalaryPayment(
      POOLED_PAYROLL_PAYABLE_ID,
      '1000',
      '2026-06-30',
      'Exact pooled payroll settlement'
    );
    expect(validPooledPay.status).toBe('POSTED');
    expect(computeLedgerSignedBalance(POOLED_PAYROLL_PAYABLE_ID).toFixed(4)).toBe('0.0000');
  });

  it('10-11. retains standalone EMPLOYEE_ADVANCE for genuine non-salary advances and auto-clears stale advanceLedgerId when switching draft to SALARY_EMPLOYEE', async () => {
    // 10. Standalone EMPLOYEE_ADVANCE posts Dr Employee Advance Asset / Cr Bank-Cash
    const advDraft = await PaymentVoucherService.createPaymentVoucher(adminMaker, {
      voucherDate: '2026-06-10',
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: EMP_ADVANCE_ASSET_ID,
      bankAccountId: BANK_ACC_ID,
      amount: '750',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Genuine non-salary relocation loan advance',
    });
    await PaymentVoucherService.approvePaymentVoucher(adminChecker, advDraft.id);
    const advPosted = await PaymentVoucherService.postPaymentVoucher(adminChecker, advDraft.id);
    expect(advPosted.status).toBe('POSTED');
    const advJournal = journals.find((j) => j.id === advPosted.journalEntryId)!;
    expect(advJournal.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ledgerId: EMP_ADVANCE_ASSET_ID, debit: '750.0000', credit: '0.0000' }),
        expect.objectContaining({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '750.0000' }),
      ])
    );

    // 11. Switching a DRAFT voucher with stale advanceLedgerId to SALARY_EMPLOYEE auto-clears advanceLedgerId
    const draftWithStaleAdvanceId = '55555555-5555-4555-8555-999999999999';
    vouchers.set(draftWithStaleAdvanceId, {
      id: draftWithStaleAdvanceId,
      companyId: COMPANY_A,
      voucherNumber: 'PV-2026-99999',
      voucherDate: new Date('2026-06-12T00:00:00Z'),
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: ALICE_MAIN_LEDGER_ID,
      paidToLedger: ledgers.get(ALICE_MAIN_LEDGER_ID),
      advanceLedgerId: EMP_ADVANCE_ASSET_ID,
      advanceLedger: ledgers.get(EMP_ADVANCE_ASSET_ID),
      bankAccountId: BANK_ACC_ID,
      bankAccount: { id: BANK_ACC_ID, bankName: 'Main Corporate Bank', accountNumber: '1234567890' },
      paymentFromLedgerId: BANK_GL_ID,
      paymentFromLedger: ledgers.get(BANK_GL_ID),
      currency: 'USD',
      amount: '1000.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: null,
      narration: 'Original draft',
      status: 'DRAFT',
      createdByUserId: ADMIN_MAKER_ID,
      createdByUser: { fullName: 'Maker Admin' },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const updated = await PaymentVoucherService.updatePaymentVoucher(
      adminMaker,
      draftWithStaleAdvanceId,
      {
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: ALICE_MAIN_LEDGER_ID,
        amount: '1000',
        narration: 'Switched to continuous salary payment',
      }
    );
    expect(updated.category).toBe('SALARY_EMPLOYEE');
    expect(updated.advanceLedgerId).toBeNull();
    expect(updated.excessAdvanceAmount).toBe('0.0000');
  });

  it('12. preserves Batch 5 Employee Account Statement visibility of CREDITED_TO_LEDGER expenses and continuous salary debits', async () => {
    // 1. Continuous mid-month salary debit (3,500 DR)
    await createAndPostSalaryPayment(
      ALICE_MAIN_LEDGER_ID,
      '3500',
      '2026-06-15',
      'Mid-month salary payment'
    );

    // 2. Admin-approved company expense credited while in DEBIT (500 CR -> 3,000 DR)
    const expClaimId = '77777777-7777-4777-8777-000000000012';
    claims.set(expClaimId, {
      id: expClaimId,
      companyId: COMPANY_A,
      claimNumber: 'EXP-2026-00012',
      employeeId: EMP_ALICE_ID,
      title: 'Client Site Visit',
      originalExpenseDate: new Date('2026-06-22T00:00:00Z'),
      currency: 'USD',
      totalAmount: '500.0000',
      status: 'MANAGER_APPROVED',
      managerApprovedById: MANAGER_USER_ID,
      lines: [
        {
          id: 'line-12',
          category: 'TRAVEL',
          description: 'Site travel',
          expenseDate: new Date('2026-06-22T00:00:00Z'),
          amount: '500.0000',
          expenseLedgerId: OPERATING_EXPENSE_ID,
        },
      ],
      events: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const credited = await ExpenseClaimService.reviewAsAccounts(adminChecker, expClaimId, {
      decision: 'APPROVE',
    });
    expect(credited.status).toBe('CREDITED_TO_LEDGER');

    // 3. Month-end salary accrual (5,000 CR -> net 2,000 CR)
    postSyntheticSalaryAccrual(
      ALICE_MAIN_LEDGER_ID,
      '5000.0000',
      '2026-06-30',
      'June 2026 Salary Accrual'
    );

    const statement = await EmployeeStatementService.getEmployeeStatement(
      COMPANY_A,
      EMP_ALICE_ID,
      { fromDate: '2026-06-01', toDate: '2026-06-30' }
    );

    expect(statement.ledger.id).toBe(ALICE_MAIN_LEDGER_ID);
    expect(statement.totalDebit).toBe('3500.0000');
    expect(statement.totalCredit).toBe('5500.0000');
    expect(statement.closingBalance).toBe('2000.0000');
    expect(statement.closingBalanceType).toBe('CREDIT');
    expect(statement.lines).toHaveLength(3);
    expect(statement.lines[0].sourceType).toBe('SALARY_SETTLEMENT');
    expect(statement.lines[0].runningBalance).toBe('3500.0000');
    expect(statement.lines[0].runningBalanceType).toBe('DEBIT');
    expect(statement.lines[1].sourceType).toBe('EXPENSE_CLAIM_ACCRUAL');
    expect(statement.lines[1].reference).toBe('EXP-2026-00012');
    expect(statement.lines[1].runningBalance).toBe('3000.0000');
    expect(statement.lines[1].runningBalanceType).toBe('DEBIT');
    expect(statement.lines[2].sourceType).toBe('SALARY_POSTING');
    expect(statement.lines[2].runningBalance).toBe('2000.0000');
    expect(statement.lines[2].runningBalanceType).toBe('CREDIT');
  });
});
