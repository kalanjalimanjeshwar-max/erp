import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { PayrollCalculationService } from '../../src/server/services/payroll-calculation.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

interface MockEmployee {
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
}

interface MockSalaryRevision {
  id: string;
  companyId: string;
  employeeId: string;
  fixedSalary: Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  revisionReason: string;
  notes: string | null;
  createdByUserId: string;
  createdByUser: { fullName: string };
  createdAt: Date;
}

interface MockPayrollPeriod {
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

interface MockPayslip {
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

/**
 * Helper to normalize a Date to date-only UTC midnight, mirroring PostgreSQL `@db.Date`.
 */
const toUtcDateOnly = (d: Date | string): Date => {
  const dt = typeof d === 'string' ? new Date(d) : d;
  return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
};

describe('PayrollService — Salary Revision, Proration, Historical Protection & Access Isolation', () => {
  const companyA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const companyB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const EXP_LEDGER_ID = '44444444-4444-4444-8444-444444444501';
  const PAY_LEDGER_ID = '44444444-4444-4444-8444-444444444502';

  const payrollAdminA: AuthUser = {
    id: 'user-payroll-admin-a',
    userId: 'user-payroll-admin-a',
    companyId: companyA,
    email: 'payroll@alpha.test',
    fullName: 'Paula Payroll',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const accountsApproverA: AuthUser = {
    id: 'user-accounts-a',
    userId: 'user-accounts-a',
    companyId: companyA,
    email: 'accounts@alpha.test',
    fullName: 'Arthur Accounts',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeUserA1: AuthUser = {
    id: 'user-emp-a1',
    userId: 'user-emp-a1',
    companyId: companyA,
    email: 'emp1@alpha.test',
    fullName: 'Anita Worker',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeUserA2: AuthUser = {
    id: 'user-emp-a2',
    userId: 'user-emp-a2',
    companyId: companyA,
    email: 'emp2@alpha.test',
    fullName: 'Bharat Worker',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const adminB: AuthUser = {
    id: 'user-admin-b',
    userId: 'user-admin-b',
    companyId: companyB,
    email: 'admin@beta.test',
    fullName: 'Beth Beta',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  let employees: MockEmployee[];
  let salaryRevisions: MockSalaryRevision[];
  let periods: MockPayrollPeriod[];
  let payslips: MockPayslip[];
  let companySettings: Map<string, string>;
  let seq: number;

  const seedEmployee = (overrides: Partial<MockEmployee> = {}): MockEmployee => {
    const emp: MockEmployee = {
      id: overrides.id ?? `emp-${++seq}`,
      companyId: overrides.companyId ?? companyA,
      employeeCode: overrides.employeeCode ?? `EMP-${String(seq).padStart(3, '0')}`,
      fullName: overrides.fullName ?? 'Anita Worker',
      dateOfJoining: overrides.dateOfJoining ?? toUtcDateOnly('2026-01-01'),
      status: overrides.status ?? 'ACTIVE',
      shiftId: null,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      userId: overrides.userId ?? employeeUserA1.id,
      ledgerId: overrides.ledgerId ?? null,
    };
    employees.push(emp);
    return emp;
  };

  const seedSalaryRevision = (
    overrides: Omit<Partial<MockSalaryRevision>, 'fixedSalary' | 'effectiveFrom'> & {
      employeeId: string;
      fixedSalary: string | number | Decimal;
      effectiveFrom: string | Date;
    }
  ): MockSalaryRevision => {
    const rev: MockSalaryRevision = {
      id: overrides.id ?? `sal-${++seq}`,
      companyId: overrides.companyId ?? companyA,
      employeeId: overrides.employeeId,
      fixedSalary: new Decimal(overrides.fixedSalary),
      effectiveFrom: toUtcDateOnly(overrides.effectiveFrom),
      effectiveTo: overrides.effectiveTo ? toUtcDateOnly(overrides.effectiveTo) : null,
      revisionReason: overrides.revisionReason ?? 'Initial salary',
      notes: overrides.notes ?? null,
      createdByUserId: overrides.createdByUserId ?? payrollAdminA.id,
      createdByUser: { fullName: payrollAdminA.fullName },
      createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
    };
    salaryRevisions.push(rev);
    return rev;
  };

  const seedPeriod = (overrides: {
    id?: string;
    companyId?: string;
    year: number;
    month: number;
    startDate: string;
    endDate: string;
    name?: string;
    status?: string;
  }): MockPayrollPeriod => {
    const p: MockPayrollPeriod = {
      id: overrides.id ?? `55555555-5555-4555-8555-${String(++seq).padStart(12, '0')}`,
      companyId: overrides.companyId ?? companyA,
      year: overrides.year,
      month: overrides.month,
      name: overrides.name ?? `${overrides.year}-${String(overrides.month).padStart(2, '0')} Payroll`,
      startDate: toUtcDateOnly(overrides.startDate),
      endDate: toUtcDateOnly(overrides.endDate),
      status: overrides.status ?? 'DRAFT',
      processedAt: null,
      accountsApprovedAt: null,
      accountsApprovedByUserId: null,
      accountsApprovalNotes: null,
      adminApprovedAt: null,
      adminApprovedByUserId: null,
      postedAt: null,
      createdByUserId: payrollAdminA.id,
      createdByUser: { fullName: payrollAdminA.fullName },
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    periods.push(p);
    return p;
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    employees = [];
    salaryRevisions = [];
    periods = [];
    payslips = [];
    companySettings = new Map();
    seq = 0;

    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
    vi.spyOn(JournalService, 'createJournal').mockImplementation(async (_actor, input) => ({
      id: `jrn-${++seq}`,
      voucherNumber: `JV-2026-${String(seq).padStart(4, '0')}`,
      status: 'POSTED',
      reference: input.reference,
    }) as any);

    // Company settings mock (PRORATION_POLICY, ledger settings, etc.)
    vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async (args: any) => {
      const ck = args?.where?.companyId_key;
      if (!ck) return null;
      const val = companySettings.get(`${ck.companyId}:${ck.key}`);
      if (val === undefined) return null;
      return { companyId: ck.companyId, key: ck.key, value: val };
    }) as any);

    // Account ledger mocks for postPeriod
    vi.spyOn(prisma.accountLedger, 'findFirst').mockResolvedValue({
      id: 'ldr-default',
      companyId: companyA,
      code: '5010',
      name: 'Salaries Expense',
      isActive: true,
    } as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => ({
      id: args.where.id,
      companyId: companyA,
      code: args.where.id === EXP_LEDGER_ID ? '5010' : '2120',
      name: args.where.id === EXP_LEDGER_ID ? 'Salaries Expense' : 'Salaries Payable',
      isActive: true,
      paymentClassification: null,
      group: { rootType: args.where.id === EXP_LEDGER_ID ? 'EXPENSE' : 'LIABILITY' },
    })) as any);
    vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async (args: any) => {
      const ids: string[] | undefined = args?.where?.id?.in;
      if (!Array.isArray(ids)) return [];
      return ids.map((id) => ({
        id,
        companyId: companyA,
        code: id === EXP_LEDGER_ID ? '5010' : '2120',
        name: id === EXP_LEDGER_ID ? 'Salaries Expense' : 'Salaries Payable',
        isActive: true,
        paymentClassification: null,
        group: { rootType: id === EXP_LEDGER_ID ? 'EXPENSE' : 'LIABILITY' },
      }));
    }) as any);
    vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0 as any);

    // Employee mocks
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
        .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode))
        .map((e) => ({ ...e, ledger: null, shift: null }));
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const found = employees.find(
        (e) =>
          (!where.companyId || e.companyId === where.companyId) &&
          (!where.userId || e.userId === where.userId) &&
          (!where.id || e.id === where.id)
      );
      return found ?? null;
    }) as any);

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const found = employees.find((e) => e.id === args?.where?.id);
      if (!found) return null;
      const salWhere = args?.select?.salaryRevisions?.where;
      const revs = salaryRevisions
        .filter((r) => {
          if (r.employeeId !== found.id || r.companyId !== found.companyId) return false;
          if (salWhere?.effectiveFrom?.lte) {
            if (!(r.effectiveFrom.getTime() <= salWhere.effectiveFrom.lte.getTime())) return false;
          }
          return true;
        })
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

    // SalaryRevision mocks (supports both PayrollService.processPeriod and EmployeeService.createSalaryRevision)
    const matchesSalaryWhere = (r: MockSalaryRevision, where: any): boolean => {
      if (!where) return true;
      if (where.id && r.id !== where.id) return false;
      if (where.companyId && r.companyId !== where.companyId) return false;
      if (where.employeeId && r.employeeId !== where.employeeId) return false;
      if (where.effectiveFrom instanceof Date) {
        if (toUtcDateOnly(r.effectiveFrom).getTime() !== toUtcDateOnly(where.effectiveFrom).getTime()) return false;
      } else if (where.effectiveFrom && typeof where.effectiveFrom === 'object') {
        if (where.effectiveFrom.lt && !(r.effectiveFrom.getTime() < where.effectiveFrom.lt.getTime())) return false;
        if (where.effectiveFrom.lte && !(r.effectiveFrom.getTime() <= where.effectiveFrom.lte.getTime())) return false;
      }
      if (Array.isArray(where.OR)) {
        const ok = where.OR.some((clause: any) => {
          if (clause.effectiveTo === null) return r.effectiveTo === null;
          if (clause.effectiveTo?.gte instanceof Date) {
            return r.effectiveTo !== null && r.effectiveTo.getTime() >= clause.effectiveTo.gte.getTime();
          }
          return false;
        });
        if (!ok) return false;
      }
      return true;
    };

    vi.spyOn(prisma.salaryRevision, 'findMany').mockImplementation((async (args: any) => {
      const filtered = salaryRevisions.filter((r) => matchesSalaryWhere(r, args?.where));
      filtered.sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
      return filtered;
    }) as any);

    vi.spyOn(prisma.salaryRevision, 'findFirst').mockImplementation((async (args: any) => {
      const filtered = salaryRevisions.filter((r) => matchesSalaryWhere(r, args?.where));
      if (args?.orderBy?.effectiveFrom === 'desc') {
        filtered.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      }
      return filtered[0] ?? null;
    }) as any);

    vi.spyOn(prisma.salaryRevision, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const created: MockSalaryRevision = {
        id: `sal-${++seq}`,
        companyId: d.companyId,
        employeeId: d.employeeId,
        fixedSalary: new Decimal(d.fixedSalary),
        effectiveFrom: toUtcDateOnly(d.effectiveFrom),
        effectiveTo: d.effectiveTo ? toUtcDateOnly(d.effectiveTo) : null,
        revisionReason: d.revisionReason ?? 'Salary Revision',
        notes: d.notes ?? null,
        createdByUserId: d.createdByUserId,
        createdByUser: { fullName: payrollAdminA.fullName },
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
      };
      salaryRevisions.push(created);
      return created;
    }) as any);

    vi.spyOn(prisma.salaryRevision, 'update').mockImplementation((async (args: any) => {
      const row = salaryRevisions.find((r) => r.id === args.where.id);
      if (!row) throw new Error('Revision not found');
      if (args.data.effectiveTo !== undefined) {
        row.effectiveTo = args.data.effectiveTo ? toUtcDateOnly(args.data.effectiveTo) : null;
      }
      return row;
    }) as any);

    // Leave / Attendance / WorkPolicy mocks (zero absences/short hours so tests isolate salary & proration)
    vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([]);

    // PayrollPeriod mocks
    const hydratePeriod = (p: MockPayrollPeriod) => ({
      ...p,
      accountsApprovedByUser: p.accountsApprovedByUserId ? { fullName: accountsApproverA.fullName } : null,
      adminApprovedByUser: p.adminApprovedByUserId ? { fullName: payrollAdminA.fullName } : null,
      payslips: payslips
        .filter((ps) => ps.payrollPeriodId === p.id)
        .map((ps) => {
          const emp = employees.find((e) => e.id === ps.employeeId)!;
          return {
            ...ps,
            employee: {
              id: emp.id,
              fullName: emp.fullName,
              employeeCode: emp.employeeCode,
              ledgerId: emp.ledgerId,
              userId: emp.userId,
            },
          };
        }),
    });

    vi.spyOn(prisma.payrollPeriod, 'findUnique').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      let found: MockPayrollPeriod | undefined;
      if (where.id) {
        found = periods.find((p) => p.id === where.id);
      } else if (where.companyId_year_month) {
        const k = where.companyId_year_month;
        found = periods.find((p) => p.companyId === k.companyId && p.year === k.year && p.month === k.month);
      }
      return found ? hydratePeriod(found) : null;
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const created: MockPayrollPeriod = {
        id: `99999999-9999-4999-8999-${String(++seq).padStart(12, '0')}`,
        companyId: d.companyId,
        month: d.month,
        year: d.year,
        name: d.name,
        // Mirror PostgreSQL @db.Date truncation to UTC date-only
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
        createdByUser: { fullName: payrollAdminA.fullName },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      periods.push(created);
      return hydratePeriod(created);
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'update').mockImplementation((async (args: any) => {
      const p = periods.find((x) => x.id === args.where.id);
      if (!p) throw new Error('Period not found');
      Object.assign(p, args.data, { updatedAt: new Date() });
      return hydratePeriod(p);
    }) as any);

    // Payslip mocks
    const hydratePayslip = (ps: MockPayslip) => {
      const emp = employees.find((e) => e.id === ps.employeeId)!;
      const period = periods.find((p) => p.id === ps.payrollPeriodId)!;
      return {
        ...ps,
        employee: { employeeCode: emp.employeeCode, fullName: emp.fullName, userId: emp.userId },
        payrollPeriod: { name: period.name, month: period.month, year: period.year },
        ledger: null,
        journalEntry: ps.journalEntryId ? { voucherNumber: 'JV-2026-POSTED' } : null,
      };
    };

    vi.spyOn(prisma.payslip, 'deleteMany').mockImplementation((async (args: any) => {
      const before = payslips.length;
      payslips = payslips.filter((ps) => ps.payrollPeriodId !== args?.where?.payrollPeriodId);
      return { count: before - payslips.length };
    }) as any);

    vi.spyOn(prisma.payslip, 'create').mockImplementation((async (args: any) => {
      const d = args.data;
      const created: MockPayslip = {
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

    vi.spyOn(prisma.payslip, 'updateMany').mockImplementation((async (args: any) => {
      let count = 0;
      for (const ps of payslips) {
        if (args?.where?.payrollPeriodId && ps.payrollPeriodId !== args.where.payrollPeriodId) continue;
        Object.assign(ps, args.data, { updatedAt: new Date() });
        count++;
      }
      return { count };
    }) as any);

    vi.spyOn(prisma.payslip, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return payslips
        .filter((ps) => {
          if (where.payrollPeriodId && ps.payrollPeriodId !== where.payrollPeriodId) return false;
          if (where.companyId && ps.companyId !== where.companyId) return false;
          if (where.employeeId && ps.employeeId !== where.employeeId) return false;
          if (where.status && ps.status !== where.status) return false;
          return true;
        })
        .map(hydratePayslip);
    }) as any);

    vi.spyOn(prisma.payslip, 'findUnique').mockImplementation((async (args: any) => {
      const ps = payslips.find((x) => x.id === args?.where?.id);
      return ps ? hydratePayslip(ps) : null;
    }) as any);

    vi.spyOn(prisma as any, '$queryRaw').mockImplementation(async (strings: TemplateStringsArray) => {
      if (Array.isArray(strings) && strings.join('?').includes('pg_try_advisory_xact_lock')) {
        return [{ acquired: true }];
      }
      return [{ id: 'locked' }];
    });
    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => cb(prisma)) as any);
  });

  // --------------------------------------------------------------------------
  // 1. Validation guards during PayrollService.processPeriod
  // --------------------------------------------------------------------------
  describe('PayrollService.processPeriod — Salary & Proration Guards', () => {
    it('rejects processing when an active employee has no applicable SalaryRevision (400)', async () => {
      seedEmployee({
        id: 'emp-no-salary',
        employeeCode: 'EMP-NOSAL',
        fullName: 'No Salary Employee',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
      });
      const period = seedPeriod({
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });

      await expect(PayrollService.processPeriod(payrollAdminA, period.id)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/has no active salary revision applicable/i),
      });

      expect(payslips).toHaveLength(0);
    });

    it('rejects mid-month joining when PRORATION_POLICY is not configured to CALENDAR_DAYS (400)', async () => {
      const emp = seedEmployee({
        id: 'emp-mid-join',
        employeeCode: 'EMP-JOIN',
        fullName: 'Mid Month Joiner',
        dateOfJoining: toUtcDateOnly('2026-06-16'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-06-16',
      });
      const period = seedPeriod({
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });

      await expect(PayrollService.processPeriod(payrollAdminA, period.id)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/joined mid-period.*PRORATION_POLICY/i),
      });

      expect(payslips).toHaveLength(0);
    });

    it('rejects mid-month salary revision when PRORATION_POLICY is not configured to CALENDAR_DAYS (400)', async () => {
      const emp = seedEmployee({
        id: 'emp-mid-rev-no-policy',
        employeeCode: 'EMP-MID',
        fullName: 'Mid Month Revision',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: toUtcDateOnly('2026-06-15'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '4500.00',
        effectiveFrom: '2026-06-16',
        effectiveTo: null,
      });
      const period = seedPeriod({
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });

      await expect(PayrollService.processPeriod(payrollAdminA, period.id)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/salary revision effective mid-period.*PRORATION_POLICY/i),
      });

      expect(payslips).toHaveLength(0);
    });
  });

  // --------------------------------------------------------------------------
  // 2. Exact CALENDAR_DAYS Weighted Proration with @db.Date UTC Boundaries
  // --------------------------------------------------------------------------
  describe('PayrollService.processPeriod — CALENDAR_DAYS Weighted Proration', () => {
    it('computes exact weighted basicSalary for mid-month salary revision using date-only UTC boundaries', async () => {
      companySettings.set(`${companyA}:PRORATION_POLICY`, 'CALENDAR_DAYS');

      const emp = seedEmployee({
        id: 'emp-prorate-1',
        employeeCode: 'EMP-PRO1',
        fullName: 'Weighted Salary Employee',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
      });
      // June 2026 has 30 calendar days:
      // June 1..10 (10 days) @ 3000.00 -> 3000 * 10 / 30 = 1000.0000
      // June 11..30 (20 days) @ 4000.00 -> 4000 * 20 / 30 = 2666.666666...
      // Sum rounded to 4dp ROUND_HALF_UP = 3666.6667 -> formatted 2dp = 3666.67
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: toUtcDateOnly('2026-06-10'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '4000.00',
        effectiveFrom: '2026-06-11',
        effectiveTo: null,
      });

      // Verify PayrollService.createPeriod with YYYY-MM-DD produces a DRAFT period whose stored
      // @db.Date boundaries yield exact 30 calendar days in PayrollCalculationService.getCalendarDays
      const createdPeriod = await PayrollService.createPeriod(payrollAdminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June 2026 Payroll',
      });
      expect(createdPeriod.status).toBe('DRAFT');
      expect(createdPeriod.startDate).toBe('2026-06-01');
      expect(createdPeriod.endDate).toBe('2026-06-30');
      expect(
        PayrollCalculationService.getCalendarDays(
          toUtcDateOnly('2026-06-01'),
          toUtcDateOnly('2026-06-30')
        )
      ).toBe(30);

      const processed = await PayrollService.processPeriod(payrollAdminA, createdPeriod.id);
      expect(processed.status).toBe('PROCESSED');
      expect(processed.payslipsCount).toBe(1);

      expect(payslips).toHaveLength(1);
      const ps = payslips[0];
      expect(ps.basicSalary.equals(new Decimal('3666.6667'))).toBe(true);
      expect(ps.allowances.equals(new Decimal(0))).toBe(true);
      expect(ps.overtimePay.equals(new Decimal(0))).toBe(true);
      expect(ps.grossSalary.equals(new Decimal('3666.6667'))).toBe(true);
      expect(ps.deductions.equals(new Decimal(0))).toBe(true);
      expect(ps.netSalary.equals(new Decimal('3666.6667'))).toBe(true);

      const dto = await PayrollService.getPayslipById(payrollAdminA, ps.id);
      expect(dto.basicSalary).toBe('3666.67');
      expect(dto.allowances).toBe('0.00');
      expect(dto.overtimePay).toBe('0.00');
      expect(dto.grossSalary).toBe('3666.67');
      expect(dto.netSalary).toBe('3666.67');
    });

    it('computes exact prorated salary for mid-month joining when PRORATION_POLICY=CALENDAR_DAYS', async () => {
      companySettings.set(`${companyA}:PRORATION_POLICY`, 'CALENDAR_DAYS');

      const emp = seedEmployee({
        id: 'emp-prorate-join',
        employeeCode: 'EMP-PROJOIN',
        fullName: 'Mid Month Prorated Joiner',
        dateOfJoining: toUtcDateOnly('2026-06-16'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-06-16',
        effectiveTo: null,
      });

      const period = seedPeriod({
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });

      await PayrollService.processPeriod(payrollAdminA, period.id);

      // 15 active days (June 16..30) out of 30 calendar days => 3000 * 15 / 30 = 1500.0000
      expect(payslips).toHaveLength(1);
      expect(payslips[0].basicSalary.equals(new Decimal('1500'))).toBe(true);
      expect(payslips[0].grossSalary.equals(new Decimal('1500'))).toBe(true);
      expect(payslips[0].netSalary.equals(new Decimal('1500'))).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // 3. Period Effective-Dating & Historical POSTED Payslip Protection
  // --------------------------------------------------------------------------
  describe('Effective-Dated Periods & POSTED Historical Payslip Immutability', () => {
    it('uses earlier salary before revision, preserves POSTED payslip snapshot after future-effective revision, and applies new salary to future period', async () => {
      const emp = seedEmployee({
        id: 'emp-hist-1',
        employeeCode: 'EMP-HIST',
        fullName: 'Historical Protected Employee',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
      });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      });

      // Step 1: Create, process, approve, and post May 2026 payroll using initial 3000.00 salary
      const mayPeriod = await PayrollService.createPeriod(payrollAdminA, {
        year: 2026,
        month: 5,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
        name: 'May 2026 Payroll',
      });
      await PayrollService.processPeriod(payrollAdminA, mayPeriod.id);

      const mayPayslipsBeforePost = await PayrollService.listPayslips(payrollAdminA, mayPeriod.id);
      expect(mayPayslipsBeforePost).toHaveLength(1);
      expect(mayPayslipsBeforePost[0].basicSalary).toBe('3000.00');
      expect(mayPayslipsBeforePost[0].grossSalary).toBe('3000.00');
      expect(mayPayslipsBeforePost[0].netSalary).toBe('3000.00');

      await PayrollService.approveAccounts(accountsApproverA, mayPeriod.id, 'May reconciled');
      const postedMay = await PayrollService.postPeriod(payrollAdminA, mayPeriod.id, {
        payrollExpenseLedgerId: EXP_LEDGER_ID,
        payrollPayableLedgerId: PAY_LEDGER_ID,
      });
      expect(postedMay.status).toBe('POSTED');

      const mayPayslipId = mayPayslipsBeforePost[0].id;
      const maySnapshotAfterPost = await PayrollService.getPayslipById(payrollAdminA, mayPayslipId);
      expect(maySnapshotAfterPost.status).toBe('APPROVED');
      expect(maySnapshotAfterPost.basicSalary).toBe('3000.00');
      expect(maySnapshotAfterPost.netSalary).toBe('3000.00');

      // Step 2: Create a future-effective salary revision via real EmployeeService.createSalaryRevision (effective 2026-07-01)
      const julyRevision = await EmployeeService.createSalaryRevision(payrollAdminA, emp.id, {
        fixedSalary: '4200.00',
        effectiveFrom: '2026-07-01',
        revisionReason: 'Mid-year merit raise',
      });
      expect(julyRevision.fixedSalary).toBe('4200.00');
      expect(julyRevision.effectiveFrom).toBe('2026-07-01');

      // Step 3: Verify June 2026 (before revision effective date) still uses the earlier 3000.00 salary
      const junePeriod = await PayrollService.createPeriod(payrollAdminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June 2026 Payroll',
      });
      await PayrollService.processPeriod(payrollAdminA, junePeriod.id);
      const junePayslips = await PayrollService.listPayslips(payrollAdminA, junePeriod.id);
      expect(junePayslips).toHaveLength(1);
      expect(junePayslips[0].basicSalary).toBe('3000.00');
      expect(junePayslips[0].grossSalary).toBe('3000.00');
      expect(junePayslips[0].netSalary).toBe('3000.00');

      // Step 4: Verify July 2026 (future period on/after revision) uses the new 4200.00 salary
      const julyPeriod = await PayrollService.createPeriod(payrollAdminA, {
        year: 2026,
        month: 7,
        startDate: '2026-07-01',
        endDate: '2026-07-31',
        name: 'July 2026 Payroll',
      });
      await PayrollService.processPeriod(payrollAdminA, julyPeriod.id);
      const julyPayslips = await PayrollService.listPayslips(payrollAdminA, julyPeriod.id);
      expect(julyPayslips).toHaveLength(1);
      expect(julyPayslips[0].basicSalary).toBe('4200.00');
      expect(julyPayslips[0].grossSalary).toBe('4200.00');
      expect(julyPayslips[0].netSalary).toBe('4200.00');

      // Step 5: Verify already POSTED May 2026 payslip snapshot is completely untouched
      const maySnapshotAfterFutureRevision = await PayrollService.getPayslipById(payrollAdminA, mayPayslipId);
      expect(maySnapshotAfterFutureRevision.basicSalary).toBe('3000.00');
      expect(maySnapshotAfterFutureRevision.grossSalary).toBe('3000.00');
      expect(maySnapshotAfterFutureRevision.netSalary).toBe('3000.00');
      expect(maySnapshotAfterFutureRevision.status).toBe('APPROVED');
      expect(maySnapshotAfterFutureRevision.journalEntryId).toBe(maySnapshotAfterPost.journalEntryId);

      // Step 6: Verify POSTED May period cannot be reprocessed or cancelled
      await expect(PayrollService.processPeriod(payrollAdminA, mayPeriod.id)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Posted payroll period cannot be recalculated or modified/i),
      });
      await expect(PayrollService.cancelPeriod(payrollAdminA, mayPeriod.id)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Posted payroll period cannot be cancelled/i),
      });
    });
  });

  // --------------------------------------------------------------------------
  // 4. Cross-Employee and Cross-Tenant Payslip Access Protection
  // --------------------------------------------------------------------------
  describe('Payslip Access Isolation (Cross-Employee & Cross-Tenant)', () => {
    it('blocks an employee from viewing another employee payslip (403) and blocks cross-tenant access (404)', async () => {
      const emp1 = seedEmployee({
        id: 'emp-iso-1',
        employeeCode: 'EMP-001',
        fullName: 'Anita Worker',
        userId: employeeUserA1.id,
      });
      const emp2 = seedEmployee({
        id: 'emp-iso-2',
        employeeCode: 'EMP-002',
        fullName: 'Bharat Worker',
        userId: employeeUserA2.id,
      });
      seedSalaryRevision({ employeeId: emp1.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
      seedSalaryRevision({ employeeId: emp2.id, fixedSalary: '4000.00', effectiveFrom: '2026-01-01' });

      const period = seedPeriod({
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });
      await PayrollService.processPeriod(payrollAdminA, period.id);

      const emp1Payslip = payslips.find((p) => p.employeeId === emp1.id)!;
      const emp2Payslip = payslips.find((p) => p.employeeId === emp2.id)!;
      expect(emp1Payslip).toBeDefined();
      expect(emp2Payslip).toBeDefined();

      // Owner can view own payslip
      const ownDto = await PayrollService.getPayslipById(employeeUserA1, emp1Payslip.id);
      expect(ownDto.employeeId).toBe(emp1.id);
      expect(ownDto.basicSalary).toBe('3000.00');

      // Employee 2 cannot view Employee 1's payslip -> 403
      await expect(PayrollService.getPayslipById(employeeUserA2, emp1Payslip.id)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringMatching(/only permitted to view their own payslips/i),
      });

      // Employee 2 calling listPayslips with filters.employeeId = emp1.id is strictly locked to own payslip
      const scopedList = await PayrollService.listPayslips(employeeUserA2, period.id, {
        employeeId: emp1.id,
      });
      expect(scopedList).toHaveLength(1);
      expect(scopedList[0].employeeId).toBe(emp2.id);

      // Cross-tenant ADMIN from Company B cannot view Company A's payslip or period payslips -> 404
      await expect(PayrollService.getPayslipById(adminB, emp1Payslip.id)).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringMatching(/Payslip not found in this company/i),
      });
      await expect(PayrollService.listPayslips(adminB, period.id)).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringMatching(/Payroll period not found in this company/i),
      });
    });
  });
});
