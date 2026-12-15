import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

interface SharedEmployee {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  dateOfJoining: Date;
  status: string;
  shiftId: string | null;
  dailyWorkingHours: number | null;
  monthlyLeaveAllowance: number | null;
  userId: string | null;
  ledgerId: string | null;
  department: { id: string; name: string } | null;
}

interface SharedSalaryRevision {
  id: string;
  companyId: string;
  employeeId: string;
  fixedSalary: Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  revisionReason: string;
  notes: string | null;
  createdByUserId: string;
  createdAt: Date;
}

interface SharedExpenseClaim {
  id: string;
  companyId: string;
  claimNumber: string;
  employeeId: string;
  title: string;
  description: string | null;
  originalExpenseDate: Date;
  currency: string;
  totalAmount: Decimal;
  status: string;
  managerId: string | null;
  managerApprovedAt: Date | null;
  managerApprovedById: string | null;
  accountsApprovedAt: Date | null;
  accountsApprovedById: string | null;
  payableLedgerId: string | null;
  journalEntryId: string | null;
  paidAt: Date | null;
  paidById: string | null;
  paymentJournalEntryId: string | null;
  paymentReference: string | null;
  paymentMethod: string | null;
  bankAccountId: string | null;
  bankLedgerId: string | null;
  rejectionReason: string | null;
  returnReason: string | null;
  lines: Array<{
    id: string;
    claimId: string;
    companyId: string;
    category: string;
    description: string;
    expenseDate: Date;
    amount: Decimal;
    merchant: string | null;
    expenseLedgerId: string | null;
    attachmentId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
  events: Array<{
    id: string;
    claimId: string;
    companyId: string;
    action: string;
    fromStatus: string | null;
    toStatus: string;
    actorUserId: string;
    notes: string | null;
    createdAt: Date;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

interface SharedPayrollPeriod {
  id: string;
  companyId: string;
  month: number;
  year: number;
  name: string;
  startDate: Date;
  endDate: Date;
  status: string;
  processedAt: Date | null;
  accountsApprovedAt: Date | null;
  accountsApprovedByUserId: string | null;
  accountsApprovalNotes: string | null;
  adminApprovedAt: Date | null;
  adminApprovedByUserId: string | null;
  postedAt: Date | null;
  createdByUserId: string;
  createdByUser: { fullName: string };
  createdAt: Date;
  updatedAt: Date;
}

interface SharedPayslip {
  id: string;
  companyId: string;
  payrollPeriodId: string;
  employeeId: string;
  basicSalary: Decimal;
  allowances: Decimal;
  overtimePay: Decimal;
  grossSalary: Decimal;
  deductions: Decimal;
  lossOfPayDeduction: Decimal;
  netSalary: Decimal;
  status: string;
  paymentMethod: string | null;
  paymentDate: Date | null;
  ledgerId: string | null;
  journalEntryId: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const toUtcDateOnly = (d: Date | string): Date => {
  const dt = typeof d === 'string' ? new Date(d) : d;
  return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
};

describe('ExpenseClaimService <-> PayrollService Strict Isolation (Shared Mocked Prisma State)', () => {
  const companyId = '33333333-3333-4333-8333-333333333333';

  const submitterUser: AuthUser = {
    id: 'user-emp-iso',
    userId: 'user-emp-iso',
    companyId,
    email: 'ravi@company.test',
    fullName: 'Ravi Submitter',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const managerUser: AuthUser = {
    id: 'user-mgr-iso',
    userId: 'user-mgr-iso',
    companyId,
    email: 'maya@company.test',
    fullName: 'Maya Manager',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const accountsUser: AuthUser = {
    id: 'user-acc-iso',
    userId: 'user-acc-iso',
    companyId,
    email: 'kiran@company.test',
    fullName: 'Kiran Accounts',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const payrollAdminUser: AuthUser = {
    id: 'user-pay-iso',
    userId: 'user-pay-iso',
    companyId,
    email: 'payroll@company.test',
    fullName: 'Priya Payroll',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  let employees: SharedEmployee[];
  let salaryRevisions: SharedSalaryRevision[];
  let expenseClaims: SharedExpenseClaim[];
  let payrollPeriods: SharedPayrollPeriod[];
  let payslips: SharedPayslip[];
  let journals: Array<{ id: string; voucherNumber: string; idempotencyKey?: string; lines: any[] }>;
  let seq: number;

  let salaryRevisionCreateSpy: ReturnType<typeof vi.spyOn>;
  let salaryRevisionUpdateSpy: ReturnType<typeof vi.spyOn>;
  let expenseClaimFindManySpy: ReturnType<typeof vi.spyOn>;
  let expenseClaimFindUniqueSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    seq = 0;
    journals = [];

    employees = [
      {
        id: 'emp-submitter',
        companyId,
        employeeCode: 'EMP-100',
        fullName: 'Ravi Submitter',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        status: 'ACTIVE',
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        userId: submitterUser.id,
        ledgerId: '33333333-3333-4333-8333-333333333410',
        department: { id: 'dept-1', name: 'Engineering' },
      },
      {
        id: 'emp-manager',
        companyId,
        employeeCode: 'EMP-200',
        fullName: 'Maya Manager',
        dateOfJoining: toUtcDateOnly('2025-01-01'),
        status: 'ACTIVE',
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        userId: managerUser.id,
        ledgerId: null,
        department: { id: 'dept-1', name: 'Engineering' },
      },
      {
        id: 'emp-accounts',
        companyId,
        employeeCode: 'EMP-300',
        fullName: 'Kiran Accounts',
        dateOfJoining: toUtcDateOnly('2025-01-01'),
        status: 'ACTIVE',
        shiftId: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        userId: accountsUser.id,
        ledgerId: null,
        department: { id: 'dept-2', name: 'Finance' },
      },
    ];

    salaryRevisions = [
      {
        id: 'sal-ravi-init',
        companyId,
        employeeId: 'emp-submitter',
        fixedSalary: new Decimal('5000.00'),
        effectiveFrom: toUtcDateOnly('2026-01-01'),
        effectiveTo: null,
        revisionReason: 'Initial salary upon joining',
        notes: null,
        createdByUserId: payrollAdminUser.id,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'sal-maya-init',
        companyId,
        employeeId: 'emp-manager',
        fixedSalary: new Decimal('7000.00'),
        effectiveFrom: toUtcDateOnly('2025-01-01'),
        effectiveTo: null,
        revisionReason: 'Initial salary upon joining',
        notes: null,
        createdByUserId: payrollAdminUser.id,
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
      },
      {
        id: 'sal-kiran-init',
        companyId,
        employeeId: 'emp-accounts',
        fixedSalary: new Decimal('6500.00'),
        effectiveFrom: toUtcDateOnly('2025-01-01'),
        effectiveTo: null,
        revisionReason: 'Initial salary upon joining',
        notes: null,
        createdByUserId: payrollAdminUser.id,
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
      },
    ];

    expenseClaims = [];
    payrollPeriods = [];
    payslips = [];

    const ledgers = [
      {
        id: '33333333-3333-4333-8333-333333333401',
        companyId,
        code: '5100',
        name: 'General Operating & Travel Expenses',
        isActive: true,
        openingBalance: new Decimal(0),
        group: { id: 'grp-exp', rootType: 'EXPENSE' },
      },
      {
        id: '33333333-3333-4333-8333-333333333402',
        companyId,
        code: '2110',
        name: 'Employee Reimbursements Payable',
        isActive: true,
        openingBalance: new Decimal(0),
        group: { id: 'grp-liab', rootType: 'LIABILITY' },
      },
      {
        id: '33333333-3333-4333-8333-333333333403',
        companyId,
        code: '1010',
        name: 'Main Operating Bank Account',
        isActive: true,
        openingBalance: new Decimal(0),
        employeeId: null,
        paymentClassification: null,
        group: { id: 'grp-asset', rootType: 'ASSET' },
      },
      {
        id: '33333333-3333-4333-8333-333333333410',
        companyId,
        code: '2115',
        name: 'Ravi Submitter (EMP-100)',
        isActive: true,
        openingBalance: new Decimal(0),
        employeeId: 'emp-submitter',
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { id: 'grp-liab', rootType: 'LIABILITY' },
      },
    ];

    vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => ({
      formattedNumber: `EXP-2026-${String(++seq).padStart(5, '0')}`,
      sequenceNumber: seq,
      prefix: 'EXP',
      fiscalYear: '2026',
    }) as any);
    vi.spyOn(JournalService, 'createJournal').mockImplementation(async (_actor, input) => {
      const j = {
        id: `jrn-${++seq}`,
        voucherNumber: `JV-2026-${String(seq).padStart(5, '0')}`,
        idempotencyKey: input.idempotencyKey,
        lines: input.lines,
        status: 'POSTED',
      };
      journals.push(j);
      return j as any;
    });

    // Fiscal period (OPEN for June 2026)
    vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
      id: 'fp-2026-06',
      companyId,
      periodName: 'Jun 2026',
      startDate: toUtcDateOnly('2026-06-01'),
      endDate: toUtcDateOnly('2026-06-30'),
      status: 'OPEN',
      isLocked: false,
    } as any);

    // Account ledgers
    vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      if (where.id) {
        return ledgers.find((l) => l.id === where.id && l.companyId === where.companyId) ?? null;
      }
      if (where.group?.rootType === 'EXPENSE') {
        return ledgers.find((l) => l.group.rootType === 'EXPENSE') ?? null;
      }
      if (where.group?.rootType === 'ASSET') {
        return ledgers.find((l) => l.group.rootType === 'ASSET') ?? null;
      }
      if (Array.isArray(where.OR)) {
        const wantsLiab = where.OR.some((c: any) => c.group?.rootType === 'LIABILITY');
        if (wantsLiab) return ledgers.find((l) => l.group.rootType === 'LIABILITY') ?? null;
        return ledgers.find((l) => l.group.rootType === 'ASSET') ?? null;
      }
      return ledgers[0];
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      return ledgers.find((l) => l.id === id) ?? null;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return ledgers.filter((l) => {
        if (where.companyId && l.companyId !== where.companyId) return false;
        if (where.isActive !== undefined && l.isActive !== where.isActive) return false;
        if (where.group?.rootType && l.group.rootType !== where.group.rootType) return false;
        return true;
      });
    }) as any);
    vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValue([]);

    vi.spyOn(prisma.journalLine, 'aggregate').mockImplementation((async (args: any) => {
      const ledgerId = args?.where?.ledgerId;
      let debit = new Decimal(0);
      let credit = new Decimal(0);
      for (const j of journals) {
        for (const line of j.lines) {
          if (line.ledgerId === ledgerId) {
            debit = debit.plus(new Decimal(line.debit ?? 0));
            credit = credit.plus(new Decimal(line.credit ?? 0));
          }
        }
      }
      return { _sum: { debit, credit } };
    }) as any);

    // Employee mocks
    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return (
        employees.find(
          (e) =>
            (!where.companyId || e.companyId === where.companyId) &&
            (!where.userId || e.userId === where.userId) &&
            (!where.id || e.id === where.id)
        ) ?? null
      );
    }) as any);

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return employees
        .filter((e) => {
          if (where.companyId && e.companyId !== where.companyId) return false;
          if (where.status && e.status !== where.status) return false;
          if (where.dateOfJoining?.lte && !(e.dateOfJoining.getTime() <= where.dateOfJoining.lte.getTime())) {
            return false;
          }
          return true;
        })
        .map((e) => ({ ...e, ledger: null, shift: null }));
    }) as any);

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const found = employees.find((e) => e.id === args?.where?.id);
      if (!found) return null;
      const revs = salaryRevisions
        .filter((r) => r.employeeId === found.id && r.companyId === found.companyId)
        .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      return {
        ...found,
        shift: null,
        salaryRevisions: revs.map((r) => ({
          fixedSalary: r.fixedSalary,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
        })),
      };
    }) as any);

    // SalaryRevision mocks (track any mutation attempts)
    vi.spyOn(prisma.salaryRevision, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return salaryRevisions
        .filter((r) => {
          if (where.companyId && r.companyId !== where.companyId) return false;
          if (where.employeeId && r.employeeId !== where.employeeId) return false;
          if (where.effectiveFrom?.lte && !(r.effectiveFrom.getTime() <= where.effectiveFrom.lte.getTime())) {
            return false;
          }
          return true;
        })
        .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
    }) as any);
    salaryRevisionCreateSpy = vi.spyOn(prisma.salaryRevision, 'create').mockImplementation((async () => {
      throw new Error('Expense lifecycle must never create SalaryRevision records');
    }) as any);
    salaryRevisionUpdateSpy = vi.spyOn(prisma.salaryRevision, 'update').mockImplementation((async () => {
      throw new Error('Expense lifecycle must never update SalaryRevision records');
    }) as any);

    // ExpenseClaim stateful mocks
    const hydrateClaim = (c: SharedExpenseClaim) => {
      const emp = employees.find((e) => e.id === c.employeeId)!;
      const mgr = c.managerId ? employees.find((e) => e.id === c.managerId) ?? null : null;
      const payableLedger = c.payableLedgerId ? ledgers.find((l) => l.id === c.payableLedgerId) ?? null : null;
      const journalEntry = c.journalEntryId ? journals.find((j) => j.id === c.journalEntryId) ?? null : null;
      const paymentJournalEntry = c.paymentJournalEntryId
        ? journals.find((j) => j.id === c.paymentJournalEntryId) ?? null
        : null;
      return {
        ...c,
        employee: emp,
        manager: mgr,
        payableLedger,
        journalEntry,
        paymentJournalEntry,
        attachments: [],
        lines: c.lines.map((l) => ({
          ...l,
          expenseLedger: l.expenseLedgerId ? ledgers.find((x) => x.id === l.expenseLedgerId) ?? null : null,
          attachment: null,
        })),
        events: c.events.map((ev) => ({
          ...ev,
          actorUser: { id: ev.actorUserId, fullName: 'Actor', email: 'actor@company.test' },
        })),
      };
    };

    vi.spyOn(prisma.expenseClaim, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const id = `77777777-7777-4777-8777-${String(++seq).padStart(12, '0')}`;
      const now = new Date('2026-06-10T10:00:00.000Z');
      const created: SharedExpenseClaim = {
        id,
        companyId: d.companyId,
        claimNumber: d.claimNumber,
        employeeId: d.employeeId,
        title: d.title,
        description: d.description ?? null,
        originalExpenseDate: d.originalExpenseDate,
        currency: d.currency,
        totalAmount: new Decimal(d.totalAmount),
        status: d.status,
        managerId: d.managerId ?? null,
        managerApprovedAt: null,
        managerApprovedById: null,
        accountsApprovedAt: null,
        accountsApprovedById: null,
        payableLedgerId: null,
        journalEntryId: null,
        paidAt: null,
        paidById: null,
        paymentJournalEntryId: null,
        paymentReference: null,
        paymentMethod: null,
        bankAccountId: null,
        bankLedgerId: null,
        rejectionReason: null,
        returnReason: null,
        lines: (d.lines?.create ?? []).map((l: any) => ({
          id: `line-${++seq}`,
          claimId: id,
          companyId: l.companyId,
          category: l.category,
          description: l.description,
          expenseDate: l.expenseDate,
          amount: new Decimal(l.amount),
          merchant: l.merchant ?? null,
          expenseLedgerId: l.expenseLedgerId ?? null,
          attachmentId: l.attachmentId ?? null,
          createdAt: now,
          updatedAt: now,
        })),
        events: [],
        createdAt: now,
        updatedAt: now,
      };
      expenseClaims.push(created);
      return hydrateClaim(created);
    }) as any);

    vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null as any);
    vi.spyOn(prisma.customer, 'findFirst').mockResolvedValue(null as any);

    expenseClaimFindUniqueSpy = vi.spyOn(prisma.expenseClaim, 'findUnique').mockImplementation((async (args: any) => {
      const found = expenseClaims.find((c) => c.id === args?.where?.id);
      return found ? hydrateClaim(found) : null;
    }) as any);

    expenseClaimFindManySpy = vi.spyOn(prisma.expenseClaim, 'findMany').mockImplementation((async () => {
      return expenseClaims.map(hydrateClaim);
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'updateMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      let count = 0;
      for (const c of expenseClaims) {
        if (where.id && c.id !== where.id) continue;
        if (where.companyId && c.companyId !== where.companyId) continue;
        if (where.status && c.status !== where.status) continue;
        Object.assign(c, args.data, { updatedAt: new Date() });
        count++;
      }
      return { count };
    }) as any);

    vi.spyOn(prisma.expenseClaim, 'update').mockImplementation((async (args: any) => {
      const c = expenseClaims.find((x) => x.id === args?.where?.id);
      if (!c) throw new Error('Claim not found');
      Object.assign(c, args.data, { updatedAt: new Date() });
      return hydrateClaim(c);
    }) as any);

    vi.spyOn(prisma.expenseClaimEvent, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const claim = expenseClaims.find((c) => c.id === d.claimId);
      const evt = {
        id: `evt-${++seq}`,
        claimId: d.claimId,
        companyId: d.companyId,
        action: d.action,
        fromStatus: d.fromStatus ?? null,
        toStatus: d.toStatus,
        actorUserId: d.actorUserId,
        notes: d.notes ?? null,
        createdAt: new Date(),
      };
      if (claim) claim.events.push(evt);
      return evt;
    }) as any);

    // Leave / Attendance / WorkPolicy / CompanySetting mocks for PayrollService
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([]);

    // PayrollPeriod & Payslip mocks
    const hydratePeriod = (p: SharedPayrollPeriod) => ({
      ...p,
      accountsApprovedByUser: null,
      adminApprovedByUser: null,
      payslips: payslips
        .filter((ps) => ps.payrollPeriodId === p.id)
        .map((ps) => {
          const emp = employees.find((e) => e.id === ps.employeeId)!;
          return {
            ...ps,
            employee: { id: emp.id, employeeCode: emp.employeeCode, fullName: emp.fullName, ledgerId: emp.ledgerId },
          };
        }),
    });

    vi.spyOn(prisma.payrollPeriod, 'findUnique').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      let found: SharedPayrollPeriod | undefined;
      if (where.id) {
        found = payrollPeriods.find((p) => p.id === where.id);
      } else if (where.companyId_year_month) {
        const k = where.companyId_year_month;
        found = payrollPeriods.find((p) => p.companyId === k.companyId && p.year === k.year && p.month === k.month);
      }
      return found ? hydratePeriod(found) : null;
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const created: SharedPayrollPeriod = {
        id: `55555555-5555-4555-8555-${String(++seq).padStart(12, '0')}`,
        companyId: d.companyId,
        month: d.month,
        year: d.year,
        name: d.name,
        startDate: toUtcDateOnly(d.startDate),
        endDate: toUtcDateOnly(d.endDate),
        status: d.status,
        processedAt: null,
        accountsApprovedAt: null,
        accountsApprovedByUserId: null,
        accountsApprovalNotes: null,
        adminApprovedAt: null,
        adminApprovedByUserId: null,
        postedAt: null,
        createdByUserId: d.createdByUserId,
        createdByUser: { fullName: payrollAdminUser.fullName },
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
        updatedAt: new Date('2026-06-01T00:00:00.000Z'),
      };
      payrollPeriods.push(created);
      return hydratePeriod(created);
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'update').mockImplementation((async (args: any) => {
      const p = payrollPeriods.find((x) => x.id === args.where.id);
      if (!p) throw new Error('PayrollPeriod not found');
      Object.assign(p, args.data, { updatedAt: new Date() });
      return hydratePeriod(p);
    }) as any);

    vi.spyOn(prisma.payslip, 'deleteMany').mockImplementation((async (args: any) => {
      const before = payslips.length;
      payslips = payslips.filter((ps) => ps.payrollPeriodId !== args?.where?.payrollPeriodId);
      return { count: before - payslips.length };
    }) as any);

    vi.spyOn(prisma.payslip, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const created: SharedPayslip = {
        id: `ps-${++seq}`,
        companyId: d.companyId,
        payrollPeriodId: d.payrollPeriodId,
        employeeId: d.employeeId,
        basicSalary: new Decimal(d.basicSalary),
        allowances: new Decimal(d.allowances),
        overtimePay: new Decimal(d.overtimePay),
        grossSalary: new Decimal(d.grossSalary),
        deductions: new Decimal(d.deductions),
        lossOfPayDeduction: new Decimal(d.lossOfPayDeduction),
        netSalary: new Decimal(d.netSalary),
        status: d.status,
        paymentMethod: null,
        paymentDate: null,
        ledgerId: d.ledgerId ?? null,
        journalEntryId: null,
        notes: d.notes ?? null,
        createdAt: new Date('2026-06-30T00:00:00.000Z'),
        updatedAt: new Date('2026-06-30T00:00:00.000Z'),
      };
      payslips.push(created);
      return created;
    }) as any);

    vi.spyOn(prisma.payslip, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return payslips
        .filter((ps) => {
          if (where.payrollPeriodId && ps.payrollPeriodId !== where.payrollPeriodId) return false;
          if (where.companyId && ps.companyId !== where.companyId) return false;
          if (where.employeeId && ps.employeeId !== where.employeeId) return false;
          return true;
        })
        .map((ps) => {
          const emp = employees.find((e) => e.id === ps.employeeId)!;
          const period = payrollPeriods.find((p) => p.id === ps.payrollPeriodId)!;
          return {
            ...ps,
            employee: { employeeCode: emp.employeeCode, fullName: emp.fullName },
            payrollPeriod: { name: period.name, month: period.month, year: period.year },
            ledger: null,
            journalEntry: null,
          };
        });
    }) as any);

    vi.spyOn(prisma as any, '$queryRaw').mockImplementation(async (strings: TemplateStringsArray) => {
      if (Array.isArray(strings) && strings.join('?').includes('pg_try_advisory_xact_lock')) {
        return [{ acquired: true }];
      }
      return [{ id: 'locked' }];
    });
    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(prisma)) as any);
  });

  it('completes full expense lifecycle (create -> submit -> manager approve -> accounts approve -> pay) without affecting payroll payslip allowances, gross, net, or SalaryRevision records', async () => {
    // 1. Create DRAFT employee expense claim ($750.00 total in June 2026)
    const draftClaim = await ExpenseClaimService.createClaim(submitterUser, {
      title: 'June Client Onboarding Trip',
      description: 'Flights and meals for customer rollout',
      originalExpenseDate: '2026-06-10',
      managerId: 'emp-manager',
      lines: [
        {
          category: 'TRAVEL',
          description: 'Round-trip airfare',
          expenseDate: '2026-06-10',
          amount: 500,
          merchant: 'National Air',
        },
        {
          category: 'MEALS',
          description: 'Client working lunch',
          expenseDate: '2026-06-11',
          amount: 250,
          merchant: 'Bistro Central',
        },
      ],
      submitImmediately: false,
    });
    expect(draftClaim.status).toBe('DRAFT');
    expect(draftClaim.totalAmount).toBe(750);

    // 2. Submit the claim
    const submittedClaim = await ExpenseClaimService.submitClaim(submitterUser, draftClaim.id);
    expect(submittedClaim.status).toBe('SUBMITTED');

    // 3. Manager approves the claim
    const managerApproved = await ExpenseClaimService.reviewAsManager(managerUser, draftClaim.id, {
      decision: 'APPROVE',
      reason: 'Verified receipts against client itinerary',
    });
    expect(managerApproved.status).toBe('MANAGER_APPROVED');

    // 4. Admin approves the claim -> routes to Ravi's Employee Main Ledger & transitions to CREDITED_TO_LEDGER
    const creditedClaim = await ExpenseClaimService.reviewAsAccounts(accountsUser, draftClaim.id, {
      decision: 'APPROVE',
    });
    expect(creditedClaim.status).toBe('CREDITED_TO_LEDGER');
    expect(creditedClaim.payableLedgerId).toBe('33333333-3333-4333-8333-333333333410');
    expect(creditedClaim.journalEntryId).toBeTruthy();
    expect(journals).toHaveLength(1);
    expect(journals[0].idempotencyKey).toBe(`EXPENSE_AP:${draftClaim.id}`);

    // 5. Separate reimbursement payout is blocked for CREDITED_TO_LEDGER (settled with monthly salary via Employee Main Ledger)
    await expect(
      ExpenseClaimService.recordPayment(accountsUser, draftClaim.id, {
        paymentDate: '2026-06-18',
        paymentMethod: 'BANK_TRANSFER',
        paymentReference: 'UTR-REIMB-2026-0618',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'EXPENSE_SETTLED_VIA_EMPLOYEE_LEDGER',
    });
    expect(journals).toHaveLength(1);

    // Clear expense query counters before executing payroll to prove PayrollService never queries expense tables
    expenseClaimFindManySpy.mockClear();
    expenseClaimFindUniqueSpy.mockClear();

    // 6. Create and process June 2026 payroll for the exact same company & employee
    const junePeriod = await PayrollService.createPeriod(payrollAdminUser, {
      year: 2026,
      month: 6,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
      name: 'June 2026 Payroll',
    });
    const processedPeriod = await PayrollService.processPeriod(payrollAdminUser, junePeriod.id);
    expect(processedPeriod.status).toBe('PROCESSED');

    // 7-10. Verify Ravi's June 2026 payslip is strictly isolated from the $750.00 expense claim
    const junePayslips = await PayrollService.listPayslips(payrollAdminUser, junePeriod.id, {
      employeeId: 'emp-submitter',
    });
    expect(junePayslips).toHaveLength(1);

    const raviPayslip = junePayslips[0];
    expect(raviPayslip.basicSalary).toBe('5000.00');
    expect(raviPayslip.allowances).toBe('0.00'); // Expense claim never becomes salary allowance
    expect(raviPayslip.overtimePay).toBe('0.00');
    expect(raviPayslip.grossSalary).toBe('5000.00'); // Strictly fixed salary, NOT 5750.00
    expect(raviPayslip.deductions).toBe('0.00');
    expect(raviPayslip.netSalary).toBe('5000.00'); // Neither increased nor reduced by expense claim

    const persistedPayslip = payslips.find((p) => p.employeeId === 'emp-submitter')!;
    expect(persistedPayslip.allowances.equals(new Decimal(0))).toBe(true);
    expect(persistedPayslip.grossSalary.equals(new Decimal('5000'))).toBe(true);
    expect(persistedPayslip.netSalary.equals(new Decimal('5000'))).toBe(true);

    // Payroll processing must perform zero reads on expense claims
    expect(expenseClaimFindManySpy).not.toHaveBeenCalled();
    expect(expenseClaimFindUniqueSpy).not.toHaveBeenCalled();

    // 11. Verify SalaryRevision records are completely untouched by the expense lifecycle
    expect(salaryRevisionCreateSpy).not.toHaveBeenCalled();
    expect(salaryRevisionUpdateSpy).not.toHaveBeenCalled();
    const raviRevisions = salaryRevisions.filter((r) => r.employeeId === 'emp-submitter');
    expect(raviRevisions).toHaveLength(1);
    expect(raviRevisions[0].fixedSalary.equals(new Decimal('5000.00'))).toBe(true);
    expect(raviRevisions[0].effectiveFrom.toISOString().split('T')[0]).toBe('2026-01-01');
    expect(raviRevisions[0].effectiveTo).toBeNull();
  });

  it('keeps payroll payslips unaffected when an employee has a CREDITED_TO_LEDGER claim in the same month and preserves legacy ACCOUNTS_APPROVED payout isolation', async () => {
    const claim = await ExpenseClaimService.createClaim(submitterUser, {
      title: 'Equipment Purchase',
      originalExpenseDate: '2026-06-22',
      managerId: 'emp-manager',
      lines: [
        {
          category: 'OFFICE_SUPPLIES',
          description: 'USB-C Dock',
          expenseDate: '2026-06-22',
          amount: 325.75,
        },
      ],
      submitImmediately: true,
    });
    await ExpenseClaimService.reviewAsManager(managerUser, claim.id, { decision: 'APPROVE' });
    const creditedClaim = await ExpenseClaimService.reviewAsAccounts(accountsUser, claim.id, {
      decision: 'APPROVE',
    });
    expect(creditedClaim.status).toBe('CREDITED_TO_LEDGER');
    expect(creditedClaim.payableLedgerId).toBe('33333333-3333-4333-8333-333333333410');
    expect(creditedClaim.totalAmount).toBe(325.75);

    const junePeriod = await PayrollService.createPeriod(payrollAdminUser, {
      year: 2026,
      month: 6,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    await PayrollService.processPeriod(payrollAdminUser, junePeriod.id);

    const raviPayslips = await PayrollService.listPayslips(payrollAdminUser, junePeriod.id, {
      employeeId: 'emp-submitter',
    });
    expect(raviPayslips).toHaveLength(1);
    expect(raviPayslips[0].basicSalary).toBe('5000.00');
    expect(raviPayslips[0].allowances).toBe('0.00');
    expect(raviPayslips[0].grossSalary).toBe('5000.00');
    expect(raviPayslips[0].deductions).toBe('0.00');
    expect(raviPayslips[0].netSalary).toBe('5000.00');
  });
});
