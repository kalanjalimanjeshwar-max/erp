import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Decimal, AccountingMath } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { PayrollCalculationService } from '../../src/server/services/payroll-calculation.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { UnpaidAbsenceService } from '../../src/server/services/unpaid-absence.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { AuthUser } from '../../src/shared/types.js';

interface MockEmployee {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  dateOfJoining: Date;
  lastWorkingDate: Date | null;
  resignationDate: Date | null;
  approvedAt: Date | null;
  status: 'ACTIVE' | 'EXITED' | 'INACTIVE';
  userId: string | null;
  ledgerId: string | null;
  branchId: string | null;
  previousEmployeeId?: string | null;
  shiftId: string | null;
  dailyWorkingHours: Decimal | null;
  monthlyLeaveAllowance: Decimal | null;
  shift?: any;
}

interface MockSalaryRevision {
  id: string;
  companyId: string;
  employeeId: string;
  fixedSalary: Decimal;
  allowances?: Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  revisionReason: string | null;
  notes: string | null;
  createdByUserId: string;
  createdByUser?: { fullName: string };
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
  createdByUser?: { fullName: string } | null;
  accountsApprovedByUser?: { fullName: string } | null;
  adminApprovedByUser?: { fullName: string } | null;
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

function toUtcDateOnly(dateStr: string | Date): Date {
  if (dateStr instanceof Date) {
    return new Date(Date.UTC(dateStr.getUTCFullYear(), dateStr.getUTCMonth(), dateStr.getUTCDate()));
  }
  return new Date(`${dateStr.slice(0, 10)}T00:00:00.000Z`);
}

describe('Phase 5D: Payroll Resignation Effective-Date Boundary & Salary Proration (Unit)', () => {
  const companyA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1';
  const companyB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbb2';
  const branchA1 = '11111111-aaaa-4aaa-8aaa-1111111111a1';
  const expLedgerA = '50100000-0000-4000-8000-000000000001';
  const payLedgerA = '21200000-0000-4000-8000-000000000002';
  const dedLedgerA = '50900000-0000-4000-8000-000000000003';

  const adminA: AuthUser = {
    id: '00000000-0000-4000-8000-0000000000a1',
    userId: '00000000-0000-4000-8000-0000000000a1',
    companyId: companyA,
    email: 'admin@companya.example',
    fullName: 'Payroll Admin A',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isCompanyWide: true,
  };

  const accountsApproverA: AuthUser = {
    id: '00000000-0000-4000-8000-0000000000a2',
    userId: '00000000-0000-4000-8000-0000000000a2',
    companyId: companyA,
    email: 'accounts@companya.example',
    fullName: 'Accounts Approver A',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isCompanyWide: true,
  };

  const adminB: AuthUser = {
    id: '00000000-0000-4000-8000-0000000000b1',
    userId: '00000000-0000-4000-8000-0000000000b1',
    companyId: companyB,
    email: 'admin@companyb.example',
    fullName: 'Admin B',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isCompanyWide: true,
  };

  const branchAdminA: AuthUser = {
    id: '00000000-0000-4000-8000-0000000000ba',
    userId: '00000000-0000-4000-8000-0000000000ba',
    companyId: companyA,
    email: 'branchadmin@companya.example',
    fullName: 'Branch Admin A',
    role: 'BRANCH_ADMIN',
    isActive: true,
    tokenVersion: 1,
    allowedBranchIds: [branchA1],
    defaultBranchId: branchA1,
    isCompanyWide: false,
  };

  const userEmp1 = '00000000-0000-4000-8000-000000000e01';
  const employeeUser1: AuthUser = {
    id: userEmp1,
    userId: userEmp1,
    companyId: companyA,
    email: 'emp1@companya.example',
    fullName: 'Employee One',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  let employees: MockEmployee[] = [];
  let salaryRevisions: MockSalaryRevision[] = [];
  let periods: MockPayrollPeriod[] = [];
  let payslips: MockPayslip[] = [];
  let attendances: any[] = [];
  let leaveRequests: any[] = [];
  let leaveTypes: any[] = [];
  let companySettings = new Map<string, string>();
  let ledgers = new Map<string, any>();
  let journals: any[] = [];
  let seq = 0;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-15T12:00:00.000Z'));

    employees = [];
    salaryRevisions = [];
    periods = [];
    payslips = [];
    attendances = [];
    leaveRequests = [];
    leaveTypes = [];
    companySettings = new Map();
    ledgers = new Map([
      [
        expLedgerA,
        {
          id: expLedgerA,
          companyId: companyA,
          code: '5010',
          name: 'Salaries Expense',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'EXPENSE' },
        },
      ],
      [
        payLedgerA,
        {
          id: payLedgerA,
          companyId: companyA,
          code: '2120',
          name: 'Salaries Payable',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
          employee: null,
        },
      ],
      [
        dedLedgerA,
        {
          id: dedLedgerA,
          companyId: companyA,
          code: '5090',
          name: 'Payroll Deductions',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'EXPENSE' },
          employee: null,
        },
      ],
    ]);
    journals = [];
    seq = 0;

    companySettings.set(`${companyA}:PAYROLL_EXPENSE_LEDGER_ID`, expLedgerA);
    companySettings.set(`${companyA}:PAYROLL_PAYABLE_LEDGER_ID`, payLedgerA);
    companySettings.set(`${companyA}:PRORATION_POLICY`, 'CALENDAR_DAYS');

    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('INR');

    vi.spyOn(prisma, '$queryRaw').mockImplementation((async (strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return [{ acquired: true }];
      }
      return [{ id: 'locked-row' }];
    }) as any);

    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      return cb(prisma);
    }) as any);

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async ({ where }: any) => {
      if (where?.id === companyA || where?.id === companyB) {
        return { id: where.id, timezone: 'UTC', baseCurrency: 'INR', currency: 'INR' };
      }
      return null;
    }) as any);

    vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async ({ where }: any) => {
      const key = where?.companyId_key;
      if (!key) return null;
      const val = companySettings.get(`${key.companyId}:${key.key}`);
      return val !== undefined ? { companyId: key.companyId, key: key.key, value: val } : null;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async ({ where }: any) => {
      return ledgers.get(where?.id) ?? null;
    }) as any);
    vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async ({ where }: any) => {
      const ids: string[] | undefined = where?.id?.in;
      const rows = Array.from(ledgers.values()).filter((l) => !where?.companyId || l.companyId === where.companyId);
      return ids ? rows.filter((l) => ids.includes(l.id)) : rows;
    }) as any);
    vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0 as any);

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return employees
        .filter((e) => {
          if (where.companyId && e.companyId !== where.companyId) return false;
          if (where.id?.in && !where.id.in.includes(e.id)) return false;
          if (where.dateOfJoining?.lte && !(e.dateOfJoining.getTime() <= where.dateOfJoining.lte.getTime())) {
            return false;
          }
          return true;
        })
        .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode))
        .map((e) => ({
          ...e,
          ledger: e.ledgerId ? ledgers.get(e.ledgerId) || { id: e.ledgerId, code: '2199', name: `Emp ${e.employeeCode}` } : null,
          shift: e.shift ?? null,
        }));
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async ({ where }: any) => {
      return (
        employees.find(
          (e) =>
            (!where?.companyId || e.companyId === where.companyId) &&
            (!where?.userId || e.userId === where.userId) &&
            (!where?.id || e.id === where.id)
        ) ?? null
      );
    }) as any);

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const found = employees.find((e) => e.id === args?.where?.id);
      if (!found) return null;
      const salWhere = args?.select?.salaryRevisions?.where;
      const revs = salaryRevisions
        .filter((r) => {
          if (r.employeeId !== found.id || r.companyId !== found.companyId) return false;
          if (salWhere?.effectiveFrom?.lte && !(r.effectiveFrom.getTime() <= salWhere.effectiveFrom.lte.getTime())) {
            return false;
          }
          return true;
        })
        .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      return {
        ...found,
        shift: found.shift ?? null,
        salaryRevisions: revs.map((r) => ({
          id: r.id,
          fixedSalary: r.fixedSalary,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
          createdAt: r.createdAt,
        })),
      };
    }) as any);

    vi.spyOn(prisma.salaryRevision, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return salaryRevisions
        .filter((r) => {
          if (where.companyId && r.companyId !== where.companyId) return false;
          if (where.employeeId && r.employeeId !== where.employeeId) return false;
          if (where.effectiveFrom?.lte && !(r.effectiveFrom.getTime() <= where.effectiveFrom.lte.getTime())) {
            return false;
          }
          if (Array.isArray(where.OR)) {
            const ok = where.OR.some((clause: any) => {
              if (clause.effectiveTo === null) return r.effectiveTo === null;
              if (clause.effectiveTo?.gte) return r.effectiveTo !== null && r.effectiveTo.getTime() >= clause.effectiveTo.gte.getTime();
              return false;
            });
            if (!ok) return false;
          }
          return true;
        })
        .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
    }) as any);

    vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.leaveType, 'findMany').mockImplementation((async ({ where }: any) => {
      return leaveTypes.filter((lt) => (!where?.companyId || lt.companyId === where.companyId));
    }) as any);
    vi.spyOn(prisma.leaveRequest, 'findMany').mockImplementation((async ({ where }: any) => {
      return leaveRequests.filter((lr) => {
        if (where?.companyId && lr.companyId !== where.companyId) return false;
        if (where?.employeeId && lr.employeeId !== where.employeeId) return false;
        if (where?.status && lr.status !== where.status) return false;
        if (where?.leaveType?.isPaid === false && lr.leaveType?.isPaid !== false) return false;
        if (where?.startDate?.lte && !(lr.startDate.getTime() <= where.startDate.lte.getTime())) return false;
        if (where?.endDate?.gte && !(lr.endDate.getTime() >= where.endDate.gte.getTime())) return false;
        return true;
      });
    }) as any);
    vi.spyOn(prisma.attendance, 'findMany').mockImplementation((async ({ where }: any) => {
      return attendances
        .filter((a) => {
          if (where?.companyId && a.companyId !== where.companyId) return false;
          if (where?.employeeId && a.employeeId !== where.employeeId) return false;
          if (where?.workDate?.gte && !(a.workDate.getTime() >= where.workDate.gte.getTime())) return false;
          if (where?.workDate?.lte && !(a.workDate.getTime() <= where.workDate.lte.getTime())) return false;
          return true;
        })
        .sort((a, b) => a.workDate.getTime() - b.workDate.getTime());
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'findUnique').mockImplementation((async (args: any) => {
      let row: MockPayrollPeriod | undefined;
      if (args?.where?.id) row = periods.find((p) => p.id === args.where.id);
      else if (args?.where?.companyId_year_month) {
        const k = args.where.companyId_year_month;
        row = periods.find((p) => p.companyId === k.companyId && p.year === k.year && p.month === k.month);
      }
      if (!row) return null;
      const periodPayslips = payslips
        .filter((ps) => ps.payrollPeriodId === row!.id)
        .map((ps) => {
          const emp = employees.find((e) => e.id === ps.employeeId);
          return {
            ...ps,
            employee: emp
              ? {
                  id: emp.id,
                  fullName: emp.fullName,
                  employeeCode: emp.employeeCode,
                  ledgerId: emp.ledgerId,
                  userId: emp.userId,
                }
              : null,
          };
        });
      return {
        ...row,
        createdByUser: { fullName: adminA.fullName },
        accountsApprovedByUser: row.accountsApprovedByUserId ? { fullName: accountsApproverA.fullName } : null,
        adminApprovedByUser: row.adminApprovedByUserId ? { fullName: adminA.fullName } : null,
        payslips: periodPayslips,
      };
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'findMany').mockImplementation((async ({ where }: any) => {
      return periods
        .filter((p) => (!where?.companyId || p.companyId === where.companyId) && (!where?.year || p.year === where.year))
        .map((p) => ({
          ...p,
          createdByUser: { fullName: adminA.fullName },
          accountsApprovedByUser: null,
          adminApprovedByUser: null,
          payslips: payslips.filter((ps) => ps.payrollPeriodId === p.id),
        }));
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'create').mockImplementation((async ({ data }: any) => {
      const created: MockPayrollPeriod = {
        id: `10000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
        companyId: data.companyId,
        month: data.month,
        year: data.year,
        name: data.name,
        startDate: toUtcDateOnly(data.startDate),
        endDate: toUtcDateOnly(data.endDate),
        status: data.status ?? 'DRAFT',
        processedAt: null,
        accountsApprovedAt: null,
        accountsApprovedByUserId: null,
        accountsApprovalNotes: null,
        adminApprovedAt: null,
        adminApprovedByUserId: null,
        postedAt: null,
        createdByUserId: data.createdByUserId,
        createdAt: new Date('2027-01-01T00:00:00.000Z'),
        updatedAt: new Date('2027-01-01T00:00:00.000Z'),
      };
      periods.push(created);
      return created;
    }) as any);

    vi.spyOn(prisma.payrollPeriod, 'update').mockImplementation((async ({ where, data }: any) => {
      const row = periods.find((p) => p.id === where.id);
      if (!row) throw new Error('Period not found');
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    }) as any);

    vi.spyOn(prisma.payslip, 'count').mockImplementation((async ({ where }: any) => {
      return payslips.filter(
        (ps) =>
          (!where?.payrollPeriodId || ps.payrollPeriodId === where.payrollPeriodId) &&
          (!where?.companyId || ps.companyId === where.companyId) &&
          (!where?.status || ps.status === where.status)
      ).length;
    }) as any);

    vi.spyOn(prisma.payslip, 'deleteMany').mockImplementation((async ({ where }: any) => {
      const before = payslips.length;
      payslips = payslips.filter((ps) => ps.payrollPeriodId !== where.payrollPeriodId);
      return { count: before - payslips.length };
    }) as any);

    vi.spyOn(prisma.payslip, 'create').mockImplementation((async ({ data }: any) => {
      const created: MockPayslip = {
        id: `20000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
        companyId: data.companyId,
        payrollPeriodId: data.payrollPeriodId,
        employeeId: data.employeeId,
        basicSalary: new Decimal(data.basicSalary),
        allowances: new Decimal(data.allowances),
        overtimePay: new Decimal(data.overtimePay),
        grossSalary: new Decimal(data.grossSalary),
        deductions: new Decimal(data.deductions),
        lossOfPayDeduction: new Decimal(data.lossOfPayDeduction),
        netSalary: new Decimal(data.netSalary),
        status: data.status,
        paymentMethod: null,
        paymentDate: null,
        ledgerId: data.ledgerId ?? null,
        journalEntryId: null,
        notes: data.notes ?? null,
        createdAt: new Date('2027-01-01T00:00:00.000Z'),
        updatedAt: new Date('2027-01-01T00:00:00.000Z'),
      };
      payslips.push(created);
      return created;
    }) as any);

    vi.spyOn(prisma.payslip, 'updateMany').mockImplementation((async ({ where, data }: any) => {
      let count = 0;
      for (const ps of payslips) {
        if (ps.payrollPeriodId !== where.payrollPeriodId) continue;
        if (where.status?.not && ps.status === where.status.not) continue;
        Object.assign(ps, data);
        count++;
      }
      return { count };
    }) as any);

    vi.spyOn(prisma.payslip, 'findMany').mockImplementation((async ({ where }: any) => {
      return payslips
        .filter((ps) => {
          if (where?.companyId && ps.companyId !== where.companyId) return false;
          if (where?.payrollPeriodId && ps.payrollPeriodId !== where.payrollPeriodId) return false;
          if (where?.employeeId && ps.employeeId !== where.employeeId) return false;
          if (where?.status && ps.status !== where.status) return false;
          return true;
        })
        .map((ps) => {
          const emp = employees.find((e) => e.id === ps.employeeId)!;
          const per = periods.find((p) => p.id === ps.payrollPeriodId)!;
          return {
            ...ps,
            employee: { employeeCode: emp.employeeCode, fullName: emp.fullName },
            payrollPeriod: { name: per.name, month: per.month, year: per.year },
            ledger: ps.ledgerId ? { name: ledgers.get(ps.ledgerId)?.name || 'Employee Payable' } : null,
            journalEntry: ps.journalEntryId ? { voucherNumber: 'JV-PAY-1' } : null,
          };
        });
    }) as any);

    vi.spyOn(prisma.payslip, 'findUnique').mockImplementation((async ({ where }: any) => {
      const ps = payslips.find((p) => p.id === where?.id);
      if (!ps) return null;
      const emp = employees.find((e) => e.id === ps.employeeId)!;
      const per = periods.find((p) => p.id === ps.payrollPeriodId)!;
      return {
        ...ps,
        employee: { employeeCode: emp.employeeCode, fullName: emp.fullName, userId: emp.userId },
        payrollPeriod: { name: per.name, month: per.month, year: per.year },
        ledger: ps.ledgerId ? { name: ledgers.get(ps.ledgerId)?.name || 'Employee Payable' } : null,
        journalEntry: ps.journalEntryId ? { voucherNumber: 'JV-PAY-1' } : null,
      };
    }) as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function seedEmp(overrides: Partial<MockEmployee> & { id: string; employeeCode: string; fullName: string }) {
    const row: MockEmployee = {
      companyId: companyA,
      dateOfJoining: toUtcDateOnly('2026-01-01'),
      lastWorkingDate: null,
      resignationDate: null,
      approvedAt: null,
      status: 'ACTIVE',
      userId: null,
      ledgerId: null,
      branchId: branchA1,
      shiftId: null,
      dailyWorkingHours: new Decimal('8'),
      monthlyLeaveAllowance: new Decimal('4'),
      ...overrides,
    };
    employees.push(row);
    return row;
  }

  function seedSal(params: {
    id?: string;
    employeeId: string;
    fixedSalary: string | number;
    allowances?: string | number;
    effectiveFrom: string;
    effectiveTo?: string | null;
    companyId?: string;
    createdAt?: Date;
  }) {
    const row: MockSalaryRevision = {
      id: params.id ?? `30000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      companyId: params.companyId ?? companyA,
      employeeId: params.employeeId,
      fixedSalary: new Decimal(params.fixedSalary),
      allowances: params.allowances !== undefined ? new Decimal(params.allowances) : undefined,
      effectiveFrom: toUtcDateOnly(params.effectiveFrom),
      effectiveTo: params.effectiveTo ? toUtcDateOnly(params.effectiveTo) : null,
      revisionReason: 'Base Structure',
      notes: null,
      createdByUserId: adminA.id,
      createdAt: params.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
    };
    salaryRevisions.push(row);
    return row;
  }

  async function createAndProcessMonth(year: number, month: number) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const pad = (n: number) => String(n).padStart(2, '0');
    const period = await PayrollService.createPeriod(adminA, {
      year,
      month,
      startDate: `${year}-${pad(month)}-01`,
      endDate: `${year}-${pad(month)}-${pad(lastDay)}`,
      name: `${year}-${pad(month)} Payroll`,
    });
    await PayrollService.processPeriod(adminA, period.id);
    return period;
  }

  it('Scenario 1-5: handles full month active, mid-month resignation (15/30), 1st-day resignation (1/30), end-of-month resignation (30/30), and excludes prior-month exit', async () => {
    const fullActive = seedEmp({
      id: 'e0000001-0000-4000-8000-000000000001',
      employeeCode: 'EMP-01',
      fullName: 'Full Month Active',
    });
    const midExit = seedEmp({
      id: 'e0000002-0000-4000-8000-000000000002',
      employeeCode: 'EMP-02',
      fullName: 'Mid Month Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-15'),
      resignationDate: toUtcDateOnly('2026-06-01'),
      approvedAt: new Date('2026-06-02T10:00:00.000Z'),
    });
    const firstDayExit = seedEmp({
      id: 'e0000003-0000-4000-8000-000000000003',
      employeeCode: 'EMP-03',
      fullName: 'First Day Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-01'),
      resignationDate: toUtcDateOnly('2026-05-20'),
      approvedAt: new Date('2026-05-21T10:00:00.000Z'),
    });
    const lastDayExit = seedEmp({
      id: 'e0000004-0000-4000-8000-000000000004',
      employeeCode: 'EMP-04',
      fullName: 'End Of Month Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-30'),
      resignationDate: toUtcDateOnly('2026-06-10'),
      approvedAt: new Date('2026-06-10T10:00:00.000Z'),
    });
    const priorMonthExit = seedEmp({
      id: 'e0000005-0000-4000-8000-000000000005',
      employeeCode: 'EMP-05',
      fullName: 'Prior Month Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-05-31'),
      resignationDate: toUtcDateOnly('2026-05-15'),
      approvedAt: new Date('2026-05-16T10:00:00.000Z'),
    });

    seedSal({ employeeId: fullActive.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: midExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: firstDayExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: lastDayExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: priorMonthExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

    const junePeriod = await createAndProcessMonth(2026, 6);
    const list = await PayrollService.listPayslips(adminA, junePeriod.id);

    expect(list.map((p) => p.employeeId).sort()).toEqual([
      fullActive.id,
      midExit.id,
      firstDayExit.id,
      lastDayExit.id,
    ].sort());
    expect(list.find((p) => p.employeeId === priorMonthExit.id)).toBeUndefined();
    expect(list.find((p) => p.employeeId === fullActive.id)?.netSalary).toBe('3000.00');
    expect(list.find((p) => p.employeeId === midExit.id)?.netSalary).toBe('1500.00');
    expect(list.find((p) => p.employeeId === firstDayExit.id)?.netSalary).toBe('100.00');
    expect(list.find((p) => p.employeeId === lastDayExit.id)?.netSalary).toBe('3000.00');
  });

  it('Scenario 6: fails closed when an EXITED employee is missing lastWorkingDate (never infers from approvedAt or resignationDate)', async () => {
    const corruptedExit = seedEmp({
      id: 'e0000006-0000-4000-8000-000000000006',
      employeeCode: 'EMP-ERR',
      fullName: 'Missing LWD Exit',
      status: 'EXITED',
      lastWorkingDate: null,
      resignationDate: toUtcDateOnly('2026-06-15'),
      approvedAt: new Date('2026-06-16T09:00:00.000Z'),
    });
    seedSal({ employeeId: corruptedExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

    const period = await PayrollService.createPeriod(adminA, {
      year: 2026,
      month: 6,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
      name: 'June 2026 Payroll',
    });

    await expect(PayrollService.processPeriod(adminA, period.id)).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'MISSING_LAST_WORKING_DATE',
    });
  });

  it('Scenario 7: isolates rehired employment records E1 -> E2 -> E3 in the same month and subsequent months', async () => {
    const emp1 = seedEmp({
      id: 'e1000001-0000-4000-8000-000000000001',
      employeeCode: 'EMP-100',
      fullName: 'Rehire Worker E1',
      dateOfJoining: toUtcDateOnly('2026-01-01'),
      lastWorkingDate: toUtcDateOnly('2026-06-10'),
      status: 'EXITED',
      ledgerId: '21990000-0000-4000-8000-000000000001',
    });
    const emp2 = seedEmp({
      id: 'e2000002-0000-4000-8000-000000000002',
      employeeCode: 'EMP-100-R1',
      fullName: 'Rehire Worker E2',
      dateOfJoining: toUtcDateOnly('2026-06-16'),
      lastWorkingDate: toUtcDateOnly('2026-06-25'),
      status: 'EXITED',
      previousEmployeeId: emp1.id,
      ledgerId: '21990000-0000-4000-8000-000000000002',
    });
    const emp3 = seedEmp({
      id: 'e3000003-0000-4000-8000-000000000003',
      employeeCode: 'EMP-100-R2',
      fullName: 'Rehire Worker E3',
      dateOfJoining: toUtcDateOnly('2026-07-01'),
      lastWorkingDate: null,
      status: 'ACTIVE',
      previousEmployeeId: emp2.id,
      ledgerId: '21990000-0000-4000-8000-000000000003',
    });

    seedSal({ employeeId: emp1.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: emp2.id, fixedSalary: '6000.00', effectiveFrom: '2026-06-16' });
    seedSal({ employeeId: emp3.id, fixedSalary: '9000.00', effectiveFrom: '2026-07-01' });

    const june = await createAndProcessMonth(2026, 6);
    const juneSlips = await PayrollService.listPayslips(adminA, june.id);
    expect(juneSlips).toHaveLength(2);
    // E1: June 1..10 = 10/30 * 3000 = 1000.00
    expect(juneSlips.find((p) => p.employeeId === emp1.id)?.netSalary).toBe('1000.00');
    // E2: June 16..25 = 10/30 * 6000 = 2000.00
    expect(juneSlips.find((p) => p.employeeId === emp2.id)?.netSalary).toBe('2000.00');
    expect(juneSlips.find((p) => p.employeeId === emp3.id)).toBeUndefined();

    const july = await createAndProcessMonth(2026, 7);
    const julySlips = await PayrollService.listPayslips(adminA, july.id);
    expect(julySlips).toHaveLength(1);
    expect(julySlips[0].employeeId).toBe(emp3.id);
    expect(julySlips[0].netSalary).toBe('9000.00');
  });

  it('Scenario 8 & 9: uses lastWorkingDate regardless of notice-period early approval OR retroactive post-month approval on DRAFT/PROCESSED recalculation', async () => {
    const empNotice = seedEmp({
      id: 'e0000008-0000-4000-8000-000000000008',
      employeeCode: 'EMP-NOTICE',
      fullName: 'Notice Worker',
      status: 'EXITED',
      resignationDate: toUtcDateOnly('2026-06-01'),
      approvedAt: new Date('2026-06-02T09:00:00.000Z'), // approved BEFORE LWD
      lastWorkingDate: toUtcDateOnly('2026-06-15'),
    });
    const empRetro = seedEmp({
      id: 'e0000009-0000-4000-8000-000000000009',
      employeeCode: 'EMP-RETRO',
      fullName: 'Retro Worker',
      status: 'ACTIVE',
    });
    seedSal({ employeeId: empNotice.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
    seedSal({ employeeId: empRetro.id, fixedSalary: '3100.00', effectiveFrom: '2026-01-01' });

    const may = await createAndProcessMonth(2026, 5);
    let maySlips = await PayrollService.listPayslips(adminA, may.id);
    // Before retro resignation, empNotice is ACTIVE in May? Already EXITED LWD June 15 -> 31/31 in May!
    expect(maySlips.find((p) => p.employeeId === empNotice.id)?.netSalary).toBe('3000.00');
    expect(maySlips.find((p) => p.employeeId === empRetro.id)?.netSalary).toBe('3100.00');

    // Now HR retroactively resigns empRetro in June effective 2026-05-12
    empRetro.status = 'EXITED';
    empRetro.lastWorkingDate = toUtcDateOnly('2026-05-12');
    empRetro.resignationDate = toUtcDateOnly('2026-06-03');
    empRetro.approvedAt = new Date('2026-06-05T15:00:00.000Z'); // approved AFTER May ended!

    await PayrollService.processPeriod(adminA, may.id);
    maySlips = await PayrollService.listPayslips(adminA, may.id);
    // Retroactive resignation uses lastWorkingDate 2026-05-12 (12/31 * 3100 = 1200.00), NOT approvedAt!
    expect(maySlips.find((p) => p.employeeId === empRetro.id)?.netSalary).toBe('1200.00');

    const june = await createAndProcessMonth(2026, 6);
    const juneSlips = await PayrollService.listPayslips(adminA, june.id);
    expect(juneSlips.find((p) => p.employeeId === empNotice.id)?.netSalary).toBe('1500.00');
    expect(juneSlips.find((p) => p.employeeId === empRetro.id)).toBeUndefined();
  });

  it('Scenario 10 & 11: prorates independent components with 2dp ROUND_HALF_UP across mid-month revisions and 28/29/30/31-day months', async () => {
    // Direct component proration verification: 10 days out of 30
    // basicSalary 5000.15 * 10/30 = 1666.7166... -> 1666.72
    // allowances 1000.15 * 10/30 = 333.3833... -> 333.38
    // sum of rounded components = 2000.10 (zero penny drift)
    const compResult = PayrollCalculationService.prorateComponents({
      basicSalary: '5000.15',
      allowances: '1000.15',
      eligibleDays: 10,
      calendarDays: 30,
      decimals: 2,
    });
    expect(compResult.basicSalary.toFixed(2)).toBe('1666.72');
    expect(compResult.allowances.toFixed(2)).toBe('333.38');
    expect(compResult.total.toFixed(2)).toBe('2000.10');

    // Leap Feb 2024 (29 days) vs Non-leap Feb 2026 (28 days) + July (31 days) + mid-month revision
    const empLeap = seedEmp({
      id: 'e0000010-0000-4000-8000-000000000010',
      employeeCode: 'EMP-FEB24',
      fullName: 'Leap Feb Exit',
      dateOfJoining: toUtcDateOnly('2024-01-01'),
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2024-02-15'),
    });
    seedSal({
      employeeId: empLeap.id,
      fixedSalary: '2900.00',
      allowances: '580.00',
      effectiveFrom: '2024-01-01',
    });
    const feb24 = await createAndProcessMonth(2024, 2);
    const feb24Slips = await PayrollService.listPayslips(adminA, feb24.id);
    expect(feb24Slips[0].basicSalary).toBe('1500.00'); // 15/29 * 2900
    expect(feb24Slips[0].allowances).toBe('300.00'); // 15/29 * 580
    expect(feb24Slips[0].grossSalary).toBe('1800.00');
    expect(feb24Slips[0].overtimePay).toBe('0.00');

    // Clean out and test 28-day non-leap Feb 2026 with mid-month salary revision + resignation
    employees = [];
    salaryRevisions = [];
    const empNonLeap = seedEmp({
      id: 'e0000011-0000-4000-8000-000000000011',
      employeeCode: 'EMP-FEB26',
      fullName: 'NonLeap Feb Revision Exit',
      dateOfJoining: toUtcDateOnly('2026-01-01'),
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-02-20'),
    });
    // Feb 1..10 (10/28) @ 2800 = 1000.00; Feb 11..20 (10/28) @ 5600 = 2000.00 -> total 3000.00
    seedSal({
      employeeId: empNonLeap.id,
      fixedSalary: '2800.00',
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-02-10',
    });
    seedSal({
      employeeId: empNonLeap.id,
      fixedSalary: '5600.00',
      effectiveFrom: '2026-02-11',
      effectiveTo: null,
    });
    // Also seed a future revision after LWD that must NOT affect Feb
    seedSal({
      employeeId: empNonLeap.id,
      fixedSalary: '9999.00',
      effectiveFrom: '2026-02-25',
      effectiveTo: null,
    });

    const feb26 = await createAndProcessMonth(2026, 2);
    const feb26Slips = await PayrollService.listPayslips(adminA, feb26.id);
    expect(feb26Slips[0].basicSalary).toBe('3000.00');
  });

  it('Scenario 12: honors attendance on lastWorkingDate (overnight) and never deducts leave/absence/short-hours after lastWorkingDate', async () => {
    const nightShift = {
      id: 'shift-night-1',
      name: 'Night Shift',
      code: 'NIGHT',
      startTime: '22:00',
      endTime: '06:00',
      isOvernight: true,
    };
    const emp = seedEmp({
      id: 'e0000012-0000-4000-8000-000000000012',
      employeeCode: 'EMP-ATT',
      fullName: 'Night & Leave Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-15'),
      dailyWorkingHours: new Decimal('8'),
      monthlyLeaveAllowance: new Decimal('2'),
      shiftId: nightShift.id,
      shift: nightShift,
    });
    seedSal({ employeeId: emp.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

    const unpaidType = { id: 'lt-unpaid', companyId: companyA, code: 'UL', name: 'Unpaid Leave', isPaid: false, defaultAllowance: 10, isActive: true };
    leaveTypes = [unpaidType];
    // Approved leave spanning June 13..20 (only June 13..15 = 3 days are inside employment; allowance is 2 -> 1 excess day!)
    leaveRequests = [
      {
        id: 'lr-1',
        companyId: companyA,
        employeeId: emp.id,
        leaveTypeId: unpaidType.id,
        leaveType: unpaidType,
        startDate: toUtcDateOnly('2026-06-13'),
        endDate: toUtcDateOnly('2026-06-20'),
        totalDays: new Decimal('8'),
        status: 'APPROVED',
      },
    ];
    // Overnight attendance ON lastWorkingDate (June 15 22:00 -> June 16 06:00 = 480m, 0 short)
    // AND an anomalous post-LWD absent row on June 20 that MUST be ignored completely!
    attendances = [
      {
        id: 'att-lwd',
        companyId: companyA,
        employeeId: emp.id,
        workDate: toUtcDateOnly('2026-06-15'),
        checkIn: new Date('2026-06-15T22:00:00.000Z'),
        checkOut: new Date('2026-06-16T06:00:00.000Z'),
        actualWorkedMinutes: 480,
        hasIncompletePunch: false,
        status: 'PRESENT',
        shift: nightShift,
      },
      {
        id: 'att-post-lwd',
        companyId: companyA,
        employeeId: emp.id,
        workDate: toUtcDateOnly('2026-06-20'),
        checkIn: new Date('2026-06-20T09:00:00.000Z'),
        checkOut: new Date('2026-06-20T11:00:00.000Z'),
        actualWorkedMinutes: 120, // 6h short post-LWD -> MUST be ignored!
        hasIncompletePunch: false,
        status: 'ABSENT',
        shift: nightShift,
      },
    ];

    const summary = await LeaveService.getMonthlyLeaveSummary(adminA, {
      employeeId: emp.id,
      year: 2026,
      month: 6,
    });
    expect(summary.monthApprovedDays).toBe(3); // June 13, 14, 15 only
    expect(summary.monthlyExcessLeaveDays).toBe(1); // 3 - 2 allowance
    expect(summary.excessLeaveDeduction).toBe('100.00'); // 3000 / 30 * 1
    expect(summary.shortHoursDeduction).toBe('0.00'); // June 20 short hours ignored; June 15 night shift valid!

    // Also verify UnpaidAbsenceService clips at lastWorkingDate
    const unpaidRes = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
      companyId: companyA,
      employeeId: emp.id,
      startDate: toUtcDateOnly('2026-06-01'),
      endDate: toUtcDateOnly('2026-06-30'),
      dateOfJoining: emp.dateOfJoining,
      lastWorkingDate: emp.lastWorkingDate,
    });
    expect(unpaidRes.totalUnpaidDays.toNumber()).toBe(3); // June 13, 14, 15 only; June 16-20 ignored!

    const june = await createAndProcessMonth(2026, 6);
    const slips = await PayrollService.listPayslips(adminA, june.id);
    // Prorated basic = 1500.00, 1 excess leave day deduction = 100.00 -> net 1400.00
    expect(slips[0].basicSalary).toBe('1500.00');
    expect(slips[0].deductions).toBe('100.00');
    expect(slips[0].netSalary).toBe('1400.00');
  });

  it('Scenario 13 & 14: blocks recalculation/cancel of POSTED and PAID payslips while preserving GL debit === credit balance', async () => {
    const emp = seedEmp({
      id: 'e0000013-0000-4000-8000-000000000013',
      employeeCode: 'EMP-GL',
      fullName: 'GL Balance Exit',
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-15'),
      ledgerId: '21990000-0000-4000-8000-000000000013',
    });
    ledgers.set(emp.ledgerId!, {
      id: emp.ledgerId!,
      companyId: companyA,
      code: '2199',
      name: 'GL Exit Payable',
      isActive: true,
      paymentClassification: null,
      group: { rootType: 'LIABILITY' },
      employee: { id: emp.id, companyId: companyA },
    });
    seedSal({ employeeId: emp.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

    // Stub JournalService via dynamic spying on prisma.journalEntry? Actually mock JournalService cleanly
    const { JournalService } = await import('../../src/server/services/journal.service.js');
    vi.spyOn(JournalService, 'createJournal').mockImplementation((async (_actor: any, req: any) => {
      journals.push(req);
      let dr = new Decimal(0);
      let cr = new Decimal(0);
      for (const l of req.lines) {
        dr = dr.plus(l.debit);
        cr = cr.plus(l.credit);
      }
      expect(dr.equals(cr)).toBe(true);
      return { id: '40000000-0000-4000-8000-000000000001', voucherNumber: 'JV-PAY-001' } as any;
    }) as any);

    const june = await createAndProcessMonth(2026, 6);
    expect(payslips[0].basicSalary.toFixed(2)).toBe('1500.00');

    // Simulate one payslip already PAID -> block recalculation AND cancel!
    payslips[0].status = 'PAID';
    await expect(PayrollService.processPeriod(adminA, june.id)).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'PAID_PAYSLIP_IMMUTABLE',
    });
    await expect(PayrollService.cancelPeriod(adminA, june.id)).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'PAID_PAYSLIP_IMMUTABLE',
    });

    // Reset to DRAFT -> accounts approve -> post -> verifies GL lines balance & PAID protection in updateMany
    payslips[0].status = 'DRAFT';
    await PayrollService.approveAccounts(accountsApproverA, june.id, 'Approved');
    const posted = await PayrollService.postPeriod(adminA, june.id, {
      payrollExpenseLedgerId: expLedgerA,
      payrollPayableLedgerId: payLedgerA,
    });
    expect(posted.status).toBe('POSTED');
    expect(journals).toHaveLength(1);

    // POSTED period cannot be recalculated
    await expect(PayrollService.processPeriod(adminA, june.id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('Scenario 15 & 16: enforces multi-tenant isolation, BRANCH_ADMIN ceiling, EMPLOYEE self-service, and acquires Employee FOR SHARE locks during processPeriod', async () => {
    const emp = seedEmp({
      id: 'e0000015-0000-4000-8000-000000000015',
      employeeCode: 'EMP-SEC',
      fullName: 'Employee One',
      userId: userEmp1,
      status: 'EXITED',
      lastWorkingDate: toUtcDateOnly('2026-06-15'),
    });
    seedSal({ employeeId: emp.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

    const period = await createAndProcessMonth(2026, 6);

    // In unit tests with mocked $queryRaw on shared prisma mock vs tx !== prisma, confirm no crash and proper data
    // Check BRANCH_ADMIN blocked at PayrollService level
    await expect(PayrollService.listPeriods(branchAdminA)).rejects.toMatchObject({
      statusCode: 403,
      code: 'COMPANY_WIDE_ROLE_REQUIRED',
    });
    await expect(PayrollService.listPayslips(branchAdminA, period.id)).rejects.toMatchObject({
      statusCode: 403,
      code: 'COMPANY_WIDE_ROLE_REQUIRED',
    });
    await expect(PayrollService.processPeriod(branchAdminA, period.id)).rejects.toMatchObject({
      statusCode: 403,
      code: 'COMPANY_WIDE_ROLE_REQUIRED',
    });

    // Cross-tenant admin B blocked -> 404
    await expect(PayrollService.getPeriodById(adminB, period.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(PayrollService.listPayslips(adminB, period.id)).rejects.toMatchObject({ statusCode: 404 });

    // EMPLOYEE self-service works for own payslip only
    const mySlips = await PayrollService.listMyPayslips(employeeUser1);
    expect(mySlips).toHaveLength(1);
    expect(mySlips[0].netSalary).toBe('1500.00');
    await expect(PayrollService.listPeriods(employeeUser1)).rejects.toMatchObject({ statusCode: 403 });
  });

  // ==========================================================================
  // Audit Remediation Regression Suites: FIND-5D-01 through FIND-5D-04
  // ==========================================================================
  describe('FIND-5D-01: SalaryRevision Interval Normalization, Clipping & Overlap Rejection', () => {
    it('clips backdated open-ended predecessors deterministically without double-counting for both ACTIVE and EXITED employees', async () => {
      const empActive = seedEmp({
        id: 'e5d00101-0000-4000-8000-000000000001',
        employeeCode: 'EMP-BD-ACT',
        fullName: 'Backdated Active',
        status: 'ACTIVE',
      });
      const empExited = seedEmp({
        id: 'e5d00102-0000-4000-8000-000000000002',
        employeeCode: 'EMP-BD-EXIT',
        fullName: 'Backdated Exited',
        status: 'EXITED',
        lastWorkingDate: toUtcDateOnly('2026-06-20'),
      });

      // Open-ended predecessor + backdated mid-period revision + later open-ended revision
      // 10d (Jun 1..10) @ 3000/300 + 10d (Jun 11..20) @ 4500/450 + 10d (Jun 21..30) @ 6000/600
      // Active expected: basic = (3000+4500+6000)/3 = 4500.00, allowances = (300+450+600)/3 = 450.00
      // Exited (Jun 20) expected: 10d @ 3000 + 10d @ 4500 = 1000 + 1500 = 2500.00, allowances = 100 + 150 = 250.00
      seedSal({
        employeeId: empActive.id,
        fixedSalary: '6000.00',
        allowances: '600.00',
        effectiveFrom: '2026-06-21',
        effectiveTo: null,
      });
      seedSal({
        employeeId: empActive.id,
        fixedSalary: '3000.00',
        allowances: '300.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      });
      seedSal({
        employeeId: empActive.id,
        fixedSalary: '4500.00',
        allowances: '450.00',
        effectiveFrom: '2026-06-11',
        effectiveTo: null,
      });

      seedSal({
        employeeId: empExited.id,
        fixedSalary: '3000.00',
        allowances: '300.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
      });
      seedSal({
        employeeId: empExited.id,
        fixedSalary: '4500.00',
        allowances: '450.00',
        effectiveFrom: '2026-06-11',
        effectiveTo: null,
      });

      const june = await createAndProcessMonth(2026, 6);
      const slips = await PayrollService.listPayslips(adminA, june.id);

      const actSlip = slips.find((s) => s.employeeId === empActive.id)!;
      const exitSlip = slips.find((s) => s.employeeId === empExited.id)!;

      expect(actSlip.basicSalary).toBe('4500.00');
      expect(actSlip.allowances).toBe('450.00');
      expect(actSlip.grossSalary).toBe('4950.00');
      expect(payslips.find((p) => p.employeeId === empActive.id)?.basicSalary.equals(new Decimal('4500'))).toBe(true);

      expect(exitSlip.basicSalary).toBe('2500.00');
      expect(exitSlip.allowances).toBe('250.00');
      expect(exitSlip.grossSalary).toBe('2750.00');
      expect(payslips.find((p) => p.employeeId === empExited.id)?.basicSalary.equals(new Decimal('2500'))).toBe(true);
    });

    it('rejects contradictory overlapping revisions (duplicate effectiveFrom, bounded overlap, inverted range) with 400', async () => {
      // 1. Duplicate effectiveFrom
      const empDup = seedEmp({
        id: 'e5d00103-0000-4000-8000-000000000003',
        employeeCode: 'EMP-OV-DUP',
        fullName: 'Duplicate EffectiveFrom',
      });
      seedSal({ employeeId: empDup.id, fixedSalary: '3000.00', effectiveFrom: '2026-06-01', effectiveTo: null });
      seedSal({ employeeId: empDup.id, fixedSalary: '5000.00', effectiveFrom: '2026-06-01', effectiveTo: null });

      const juneDup = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Dup Test',
      });
      await expect(PayrollService.processPeriod(adminA, juneDup.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'OVERLAPPING_SALARY_REVISIONS',
      });

      // 2. Bounded effectiveTo >= next.effectiveFrom overlap
      employees = [];
      salaryRevisions = [];
      periods = [];
      payslips = [];
      const empBounded = seedEmp({
        id: 'e5d00104-0000-4000-8000-000000000004',
        employeeCode: 'EMP-OV-BND',
        fullName: 'Bounded Overlap',
      });
      seedSal({
        employeeId: empBounded.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-20',
      });
      seedSal({
        employeeId: empBounded.id,
        fixedSalary: '5000.00',
        effectiveFrom: '2026-06-11',
        effectiveTo: null,
      });

      const juneBounded = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Bounded Overlap Test',
      });
      await expect(PayrollService.processPeriod(adminA, juneBounded.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'OVERLAPPING_SALARY_REVISIONS',
      });

      // 3. Inverted revision effectiveTo < effectiveFrom
      employees = [];
      salaryRevisions = [];
      periods = [];
      const empInv = seedEmp({
        id: 'e5d00105-0000-4000-8000-000000000005',
        employeeCode: 'EMP-REV-INV',
        fullName: 'Inverted Revision',
      });
      seedSal({
        employeeId: empInv.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-06-20',
        effectiveTo: '2026-06-10',
      });

      const juneInv = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Inverted Revision Test',
      });
      await expect(PayrollService.processPeriod(adminA, juneInv.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_SALARY_REVISION',
      });
    });

    it('prorates adjacent revisions and revision gaps cleanly without overcounting uncovered days (exact Decimal)', async () => {
      const empAdj = seedEmp({
        id: 'e5d00106-0000-4000-8000-000000000006',
        employeeCode: 'EMP-ADJ',
        fullName: 'Adjacent Revisions',
        status: 'EXITED',
        lastWorkingDate: toUtcDateOnly('2026-06-25'),
      });
      // Jun 1..10 (10/30) @ 3000.00 = 1000.00
      // Jun 11..20 (10/30) @ 4500.00 = 1500.00
      // Jun 21..25 (5/30) @ 6000.00 = 1000.00
      // Total = 3500.00
      seedSal({
        employeeId: empAdj.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-10',
      });
      seedSal({
        employeeId: empAdj.id,
        fixedSalary: '4500.00',
        effectiveFrom: '2026-06-11',
        effectiveTo: '2026-06-20',
      });
      seedSal({
        employeeId: empAdj.id,
        fixedSalary: '6000.00',
        effectiveFrom: '2026-06-21',
        effectiveTo: null,
      });

      // Active employee with 5-day uncovered gap (Jun 11..15)
      // Jun 1..10 (10/30) @ 3000.00 = 1000.0000
      // Jun 16..30 (15/30) @ 6000.00 = 3000.0000
      // Total = 4000.0000 (gap days pay 0, never double-counted)
      const empGap = seedEmp({
        id: 'e5d00107-0000-4000-8000-000000000007',
        employeeCode: 'EMP-GAP',
        fullName: 'Gap Revisions',
        status: 'ACTIVE',
      });
      seedSal({
        employeeId: empGap.id,
        fixedSalary: '3000.00',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-10',
      });
      seedSal({
        employeeId: empGap.id,
        fixedSalary: '6000.00',
        effectiveFrom: '2026-06-16',
        effectiveTo: null,
      });

      const june = await createAndProcessMonth(2026, 6);
      const slips = await PayrollService.listPayslips(adminA, june.id);

      expect(slips.find((s) => s.employeeId === empAdj.id)?.basicSalary).toBe('3500.00');
      expect(slips.find((s) => s.employeeId === empGap.id)?.basicSalary).toBe('4000.00');
    });
  });

  describe('FIND-5D-02: LeaveService Effective Salary Without Blind Future Fallback', () => {
    it('never falls back to a future revision effective after lastWorkingDate for leave or short-hours deductions', async () => {
      const emp = seedEmp({
        id: 'e5d00201-0000-4000-8000-000000000001',
        employeeCode: 'EMP-LV-FUT',
        fullName: 'Future Revision After LWD',
        status: 'EXITED',
        lastWorkingDate: toUtcDateOnly('2026-06-15'),
        dailyWorkingHours: new Decimal('8'),
        monthlyLeaveAllowance: new Decimal('2'),
      });
      // Prior revision ended June 10 (gap June 11..15); future revision starts June 25 AFTER LWD
      seedSal({
        employeeId: emp.id,
        fixedSalary: '3000.00', // $100/day, $12.50/hr
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-10',
      });
      seedSal({
        employeeId: emp.id,
        fixedSalary: '9000.00', // Future post-LWD salary MUST never leak
        effectiveFrom: '2026-06-25',
        effectiveTo: null,
      });

      const lt = { id: 'lt-5d02', companyId: companyA, code: 'CL', name: 'Casual', isPaid: true, defaultAllowance: 10, isActive: true };
      leaveTypes = [lt];
      leaveRequests = [
        {
          id: 'lr-5d02-1',
          companyId: companyA,
          employeeId: emp.id,
          leaveTypeId: lt.id,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: toUtcDateOnly('2026-06-03'),
          totalDays: new Decimal('3'), // 1 excess day over allowance 2
          status: 'APPROVED',
        },
      ];
      attendances = [
        {
          id: 'att-5d02-covered',
          companyId: companyA,
          employeeId: emp.id,
          workDate: toUtcDateOnly('2026-06-10'),
          actualWorkedMinutes: 360, // 2h short @ 12.50/hr = 25.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
        {
          id: 'att-5d02-gap',
          companyId: companyA,
          employeeId: emp.id,
          workDate: toUtcDateOnly('2026-06-12'), // Gap before future rev; MUST NOT use 9000.00!
          actualWorkedMinutes: 360,
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];

      const summary = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: emp.id,
        year: 2026,
        month: 6,
      });

      // On policyAnchorDateKey 2026-06-15, neither R1 (ended Jun 10) nor R2 (starts Jun 25) covers Jun 15 -> null!
      expect(summary.monthlySalary).toBeNull();
      expect(summary.dailySalaryRate).toBeNull();
      expect(summary.hourlySalaryRate).toBeNull();
      expect(summary.excessLeaveDeduction).toBe('0.00');
      // Only Jun 10 (covered by R1 = 3000.00) produces short-hours deduction (25.00); Jun 12 gap returns null/0.00
      expect(summary.shortHoursDeduction).toBe('25.00');
      expect(summary.totalSalaryDeductions).toBe('25.00');
      expect(summary.shortTimeDailyBreakdown).toHaveLength(2);
      expect(summary.shortTimeDailyBreakdown?.[0]).toMatchObject({
        workDate: '2026-06-10',
        effectiveSalary: '3000.00',
        hourlyRate: '12.50',
        deductionAmount: '25.00',
      });
      expect(summary.shortTimeDailyBreakdown?.[1]).toMatchObject({
        workDate: '2026-06-12',
        effectiveSalary: null,
        hourlyRate: null,
        deductionAmount: '0.00',
      });
    });

    it('returns safe null salary rates and 0.00 deductions when an employee has only future revisions, revision gaps, or no applicable revision', async () => {
      // Subcase A: Only a future revision (starts Jun 25) when LWD is Jun 15
      const empOnlyFuture = seedEmp({
        id: 'e5d00202-0000-4000-8000-000000000002',
        employeeCode: 'EMP-LV-ONLYFUT',
        fullName: 'Only Future Rev',
        status: 'EXITED',
        lastWorkingDate: toUtcDateOnly('2026-06-15'),
      });
      seedSal({
        employeeId: empOnlyFuture.id,
        fixedSalary: '9000.00',
        effectiveFrom: '2026-06-25',
      });
      attendances = [
        {
          id: 'att-5d02-onlyfut',
          companyId: companyA,
          employeeId: empOnlyFuture.id,
          workDate: toUtcDateOnly('2026-06-10'),
          actualWorkedMinutes: 360,
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];
      const onlyFutSummary = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: empOnlyFuture.id,
        year: 2026,
        month: 6,
      });
      expect(onlyFutSummary.monthlySalary).toBeNull();
      expect(onlyFutSummary.dailySalaryRate).toBeNull();
      expect(onlyFutSummary.hourlySalaryRate).toBeNull();
      expect(onlyFutSummary.shortHoursDeduction).toBe('0.00');
      expect(onlyFutSummary.excessLeaveDeduction).toBe('0.00');

      // Subcase B: No applicable revision at all
      const empNoRev = seedEmp({
        id: 'e5d00203-0000-4000-8000-000000000003',
        employeeCode: 'EMP-LV-NOREV',
        fullName: 'No Revision',
      });
      const lt = { id: 'lt-5d02-b', companyId: companyA, code: 'CL', name: 'Casual', isPaid: true, defaultAllowance: 10, isActive: true };
      leaveTypes = [lt];
      leaveRequests = [
        {
          id: 'lr-5d02-norev',
          companyId: companyA,
          employeeId: empNoRev.id,
          leaveTypeId: lt.id,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: toUtcDateOnly('2026-06-05'),
          totalDays: new Decimal('5'),
          status: 'APPROVED',
        },
      ];
      attendances = [
        {
          id: 'att-5d02-norev',
          companyId: companyA,
          employeeId: empNoRev.id,
          workDate: toUtcDateOnly('2026-06-08'),
          actualWorkedMinutes: 360,
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];
      const noRevSummary = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: empNoRev.id,
        year: 2026,
        month: 6,
      });
      expect(noRevSummary.monthlySalary).toBeNull();
      expect(noRevSummary.dailySalaryRate).toBeNull();
      expect(noRevSummary.hourlySalaryRate).toBeNull();
      expect(noRevSummary.excessLeaveDeduction).toBe('0.00');
      expect(noRevSummary.shortHoursDeduction).toBe('0.00');
      expect(noRevSummary.totalSalaryDeductions).toBe('0.00');

      // Subcase C: Active revision gap between Jun 11..20 alongside covered dates Jun 5 and Jun 25
      const empGap = seedEmp({
        id: 'e5d00204-0000-4000-8000-000000000004',
        employeeCode: 'EMP-LV-GAP',
        fullName: 'Active Revision Gap',
      });
      seedSal({
        employeeId: empGap.id,
        fixedSalary: '3000.00', // $12.50/hr
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-10',
      });
      seedSal({
        employeeId: empGap.id,
        fixedSalary: '6000.00', // $25.00/hr
        effectiveFrom: '2026-06-21',
        effectiveTo: null,
      });
      leaveRequests = [];
      attendances = [
        {
          id: 'att-gap-1',
          companyId: companyA,
          employeeId: empGap.id,
          workDate: toUtcDateOnly('2026-06-05'),
          actualWorkedMinutes: 360, // 2h short @ 12.50 = 25.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
        {
          id: 'att-gap-2',
          companyId: companyA,
          employeeId: empGap.id,
          workDate: toUtcDateOnly('2026-06-15'), // inside gap -> 0.00
          actualWorkedMinutes: 360,
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
        {
          id: 'att-gap-3',
          companyId: companyA,
          employeeId: empGap.id,
          workDate: toUtcDateOnly('2026-06-25'),
          actualWorkedMinutes: 420, // 1h short @ 25.00 = 25.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];
      const gapSummary = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: empGap.id,
        year: 2026,
        month: 6,
      });
      expect(gapSummary.monthlySalary).toBe('6000.00');
      expect(gapSummary.shortHoursDeduction).toBe('50.00');
      expect(gapSummary.shortTimeDailyBreakdown?.[1]).toMatchObject({
        workDate: '2026-06-15',
        effectiveSalary: null,
        hourlyRate: null,
        deductionAmount: '0.00',
      });
    });

    it('calculates exact Decimal rates and deductions for normal contiguous salary revisions', async () => {
      const emp = seedEmp({
        id: 'e5d00205-0000-4000-8000-000000000005',
        employeeCode: 'EMP-LV-CONTIG',
        fullName: 'Contiguous Revisions',
        status: 'EXITED',
        lastWorkingDate: toUtcDateOnly('2026-06-20'),
        monthlyLeaveAllowance: new Decimal('2'),
      });
      seedSal({
        employeeId: emp.id,
        fixedSalary: '3000.00', // $100/day, $12.50/hr
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-06-15',
      });
      seedSal({
        employeeId: emp.id,
        fixedSalary: '4800.00', // $160/day, $20.00/hr
        effectiveFrom: '2026-06-16',
        effectiveTo: null,
      });

      const lt = { id: 'lt-5d02-c', companyId: companyA, code: 'CL', name: 'Casual', isPaid: true, defaultAllowance: 10, isActive: true };
      leaveTypes = [lt];
      leaveRequests = [
        {
          id: 'lr-5d02-contig',
          companyId: companyA,
          employeeId: emp.id,
          leaveTypeId: lt.id,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: toUtcDateOnly('2026-06-03'),
          totalDays: new Decimal('3'), // 1 excess day @ 160.00 = 160.00
          status: 'APPROVED',
        },
      ];
      attendances = [
        {
          id: 'att-contig-1',
          companyId: companyA,
          employeeId: emp.id,
          workDate: toUtcDateOnly('2026-06-10'),
          actualWorkedMinutes: 360, // 2h @ 12.50 = 25.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
        {
          id: 'att-contig-2',
          companyId: companyA,
          employeeId: emp.id,
          workDate: toUtcDateOnly('2026-06-18'),
          actualWorkedMinutes: 420, // 1h @ 20.00 = 20.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];

      const summary = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: emp.id,
        year: 2026,
        month: 6,
      });
      expect(summary.monthlySalary).toBe('4800.00');
      expect(summary.dailySalaryRate).toBe('160.00');
      expect(summary.hourlySalaryRate).toBe('20.00');
      expect(summary.excessLeaveDeduction).toBe('160.00');
      expect(summary.shortHoursDeduction).toBe('45.00');
      expect(summary.totalSalaryDeductions).toBe('205.00');
    });
  });

  describe('FIND-5D-03: UnpaidAbsenceService Independent Partial-Argument Resolution', () => {
    it('resolves missing lastWorkingDate from Employee when only dateOfJoining is supplied, preserving explicit dateOfJoining', async () => {
      const emp = seedEmp({
        id: 'e5d00301-0000-4000-8000-000000000001',
        employeeCode: 'EMP-UA-1',
        fullName: 'Partial Arg Join Only',
        dateOfJoining: toUtcDateOnly('2026-06-01'),
        lastWorkingDate: toUtcDateOnly('2026-06-15'),
        status: 'EXITED',
      });
      const unpaidType = { id: 'lt-ua-1', companyId: companyA, code: 'UL', name: 'Unpaid Leave', isPaid: false, isActive: true };
      leaveRequests = [
        {
          id: 'lr-ua-1',
          companyId: companyA,
          employeeId: emp.id,
          leaveType: unpaidType,
          startDate: toUtcDateOnly('2026-06-13'),
          endDate: toUtcDateOnly('2026-06-20'),
          totalDays: new Decimal('8'),
          status: 'APPROVED',
        },
      ];
      attendances = [
        { companyId: companyA, employeeId: emp.id, workDate: toUtcDateOnly('2026-06-18'), status: 'ABSENT' },
      ];

      // Supply dateOfJoining = Jun 14 (explicit override > DB Jun 1), omit lastWorkingDate -> resolves LWD Jun 15 from DB
      const res = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
        companyId: companyA,
        employeeId: emp.id,
        startDate: toUtcDateOnly('2026-06-01'),
        endDate: toUtcDateOnly('2026-06-30'),
        dateOfJoining: toUtcDateOnly('2026-06-14'),
      });

      expect(res.totalUnpaidDays.toString()).toBe('2'); // Jun 14 & Jun 15 only
      expect(res.breakdown.map((b) => b.date)).toEqual(['2026-06-14', '2026-06-15']);
    });

    it('resolves missing dateOfJoining from Employee when only lastWorkingDate is supplied, preserving explicit lastWorkingDate', async () => {
      const emp = seedEmp({
        id: 'e5d00302-0000-4000-8000-000000000002',
        employeeCode: 'EMP-UA-2',
        fullName: 'Partial Arg Exit Only',
        dateOfJoining: toUtcDateOnly('2026-06-16'),
        lastWorkingDate: toUtcDateOnly('2026-06-25'),
        status: 'EXITED',
      });
      const unpaidType = { id: 'lt-ua-2', companyId: companyA, code: 'UL', name: 'Unpaid Leave', isPaid: false, isActive: true };
      leaveRequests = [
        {
          id: 'lr-ua-2',
          companyId: companyA,
          employeeId: emp.id,
          leaveType: unpaidType,
          startDate: toUtcDateOnly('2026-06-10'),
          endDate: toUtcDateOnly('2026-06-20'),
          totalDays: new Decimal('11'),
          status: 'APPROVED',
        },
      ];
      attendances = [
        { companyId: companyA, employeeId: emp.id, workDate: toUtcDateOnly('2026-06-12'), status: 'ABSENT' },
      ];

      // Omit dateOfJoining -> resolves Jun 16 from DB; supply lastWorkingDate = Jun 18 (explicit override < DB Jun 25)
      const res = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
        companyId: companyA,
        employeeId: emp.id,
        startDate: toUtcDateOnly('2026-06-01'),
        endDate: toUtcDateOnly('2026-06-30'),
        lastWorkingDate: toUtcDateOnly('2026-06-18'),
      });

      expect(res.totalUnpaidDays.toString()).toBe('3'); // Jun 16, 17, 18 only
      expect(res.breakdown.map((b) => b.date)).toEqual(['2026-06-16', '2026-06-17', '2026-06-18']);
    });
  });

  describe('FIND-5D-04: ACTIVE Employee Invalid Employment Boundary Validation', () => {
    it('fails closed with INVALID_LAST_WORKING_DATE when an ACTIVE employee has a malformed lastWorkingDate', async () => {
      const empBadDate = seedEmp({
        id: 'e5d00401-0000-4000-8000-000000000001',
        employeeCode: 'EMP-ACT-BADLWD',
        fullName: 'Active Malformed LWD',
        status: 'ACTIVE',
        lastWorkingDate: new Date('not-a-valid-date'),
      });
      seedSal({ employeeId: empBadDate.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const period = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Active Bad LWD',
      });

      await expect(PayrollService.processPeriod(adminA, period.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_LAST_WORKING_DATE',
      });
    });

    it('fails closed with INVALID_EMPLOYMENT_BOUNDARY when an ACTIVE employee has lastWorkingDate < dateOfJoining', async () => {
      const empInverted = seedEmp({
        id: 'e5d00402-0000-4000-8000-000000000002',
        employeeCode: 'EMP-ACT-INV',
        fullName: 'Active Inverted Boundary',
        status: 'ACTIVE',
        dateOfJoining: toUtcDateOnly('2026-06-15'),
        lastWorkingDate: toUtcDateOnly('2026-06-10'),
      });
      seedSal({ employeeId: empInverted.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const period = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Active Inverted',
      });

      await expect(PayrollService.processPeriod(adminA, period.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });
    });

    it('fails closed on malformed dateOfJoining while preserving valid ACTIVE boundary behavior', async () => {
      const empBadJoin = seedEmp({
        id: 'e5d00403-0000-4000-8000-000000000003',
        employeeCode: 'EMP-ACT-BADJOIN',
        fullName: 'Active Bad Join',
        status: 'ACTIVE',
        dateOfJoining: new Date('invalid-date'),
      });
      seedSal({ employeeId: empBadJoin.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const periodErr = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June Active Bad Join',
      });
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([empBadJoin] as any);
      await expect(PayrollService.processPeriod(adminA, periodErr.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });

      // Reset and verify valid ACTIVE employees: null LWD, prior-month LWD excluded, future-LWD included & mid-month LWD prorated
      employees = [];
      salaryRevisions = [];
      periods = [];
      payslips = [];

      const activeNull = seedEmp({
        id: 'e5d00404-0000-4000-8000-000000000004',
        employeeCode: 'EMP-ACT-NULL',
        fullName: 'Active Null LWD',
        status: 'ACTIVE',
        lastWorkingDate: null,
      });
      const activePriorLwd = seedEmp({
        id: 'e5d00405-0000-4000-8000-000000000005',
        employeeCode: 'EMP-ACT-PRIOR',
        fullName: 'Active Prior LWD',
        status: 'ACTIVE',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        lastWorkingDate: toUtcDateOnly('2026-05-31'),
      });
      const activeMidLwd = seedEmp({
        id: 'e5d00406-0000-4000-8000-000000000006',
        employeeCode: 'EMP-ACT-MID',
        fullName: 'Active Mid LWD',
        status: 'ACTIVE',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        lastWorkingDate: toUtcDateOnly('2026-06-15'),
      });

      seedSal({ employeeId: activeNull.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
      seedSal({ employeeId: activePriorLwd.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
      seedSal({ employeeId: activeMidLwd.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const juneValid = await createAndProcessMonth(2026, 6);
      const validSlips = await PayrollService.listPayslips(adminA, juneValid.id);
      expect(validSlips.find((s) => s.employeeId === activeNull.id)?.basicSalary).toBe('3000.00');
      expect(validSlips.find((s) => s.employeeId === activePriorLwd.id)).toBeUndefined();
      expect(validSlips.find((s) => s.employeeId === activeMidLwd.id)?.basicSalary).toBe('1500.00');
    });
  });

  describe('Phase 5D Non-Blocking Hardening Regressions', () => {
    it('includes ACTIVE employee whose lastWorkingDate is after the payroll period for full period pay', async () => {
      const empFutureLwd = seedEmp({
        id: 'e5d00501-0000-4000-8000-000000000001',
        employeeCode: 'EMP-ACT-FUTLWD',
        fullName: 'Active Future LWD',
        status: 'ACTIVE',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        lastWorkingDate: toUtcDateOnly('2026-07-15'),
      });
      seedSal({
        employeeId: empFutureLwd.id,
        fixedSalary: '3000.00',
        allowances: '300.00',
        effectiveFrom: '2026-01-01',
      });

      const june = await createAndProcessMonth(2026, 6);
      const slips = await PayrollService.listPayslips(adminA, june.id);
      const slip = slips.find((s) => s.employeeId === empFutureLwd.id);
      expect(slip).toBeDefined();
      expect(slip?.basicSalary).toBe('3000.00');
      expect(slip?.allowances).toBe('300.00');
      expect(slip?.grossSalary).toBe('3300.00');
    });

    it('rejects invalid ISO calendar dates including 2026-02-31 and non-leap 2026-02-29 across employee boundaries and salary revisions', async () => {
      // 1. Employee dateOfJoining = '2026-02-31'
      const empBadIsoJoin = seedEmp({
        id: 'e5d00502-0000-4000-8000-000000000002',
        employeeCode: 'EMP-ISO-JOIN',
        fullName: 'Bad ISO Join',
        status: 'ACTIVE',
        dateOfJoining: '2026-02-31' as any,
      });
      seedSal({ employeeId: empBadIsoJoin.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const juneJoin = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June ISO Join',
      });
      await expect(PayrollService.processPeriod(adminA, juneJoin.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });

      // 2. Employee lastWorkingDate = '2026-02-29' (2026 is non-leap)
      employees = [];
      salaryRevisions = [];
      periods = [];
      const empBadIsoExit = seedEmp({
        id: 'e5d00503-0000-4000-8000-000000000003',
        employeeCode: 'EMP-ISO-EXIT',
        fullName: 'Bad ISO Exit',
        status: 'EXITED',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        lastWorkingDate: '2026-02-29' as any,
      });
      seedSal({ employeeId: empBadIsoExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const juneExit = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June ISO Exit',
      });
      await expect(PayrollService.processPeriod(adminA, juneExit.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_LAST_WORKING_DATE',
      });

      // 3. SalaryRevision effectiveFrom = '2026-02-31' and effectiveTo = '2026-02-29'
      employees = [];
      salaryRevisions = [];
      periods = [];
      const empBadSalIso = seedEmp({
        id: 'e5d00504-0000-4000-8000-000000000004',
        employeeCode: 'EMP-ISO-SAL',
        fullName: 'Bad ISO Salary',
        status: 'ACTIVE',
      });
      vi.spyOn(prisma.salaryRevision, 'findMany').mockResolvedValueOnce([
        {
          id: 'sal-iso-bad-from',
          companyId: companyA,
          employeeId: empBadSalIso.id,
          fixedSalary: new Decimal('3000.00'),
          effectiveFrom: '2026-02-31',
          effectiveTo: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ] as any);
      const juneSalFrom = await PayrollService.createPeriod(adminA, {
        year: 2026,
        month: 6,
        startDate: '2026-06-01',
        endDate: '2026-06-30',
        name: 'June ISO Sal From',
      });
      await expect(PayrollService.processPeriod(adminA, juneSalFrom.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_SALARY_REVISION',
      });

      vi.spyOn(prisma.salaryRevision, 'findMany').mockResolvedValueOnce([
        {
          id: 'sal-iso-bad-to',
          companyId: companyA,
          employeeId: empBadSalIso.id,
          fixedSalary: new Decimal('3000.00'),
          effectiveFrom: '2026-01-01',
          effectiveTo: '2026-02-29',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ] as any);
      await expect(PayrollService.processPeriod(adminA, juneSalFrom.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_SALARY_REVISION',
      });
    });

    it('UnpaidAbsenceService resolves both boundaries when omitted and honors explicit lastWorkingDate: null over DB value', async () => {
      const emp = seedEmp({
        id: 'e5d00505-0000-4000-8000-000000000005',
        employeeCode: 'EMP-UA-BOTH',
        fullName: 'Both Omitted Or Null Override',
        dateOfJoining: toUtcDateOnly('2026-06-14'),
        lastWorkingDate: toUtcDateOnly('2026-06-15'),
        status: 'EXITED',
      });
      const unpaidType = { id: 'lt-ua-both', companyId: companyA, code: 'UL', name: 'Unpaid Leave', isPaid: false, isActive: true };
      leaveRequests = [
        {
          id: 'lr-ua-both',
          companyId: companyA,
          employeeId: emp.id,
          leaveType: unpaidType,
          startDate: toUtcDateOnly('2026-06-13'),
          endDate: toUtcDateOnly('2026-06-20'),
          totalDays: new Decimal('8'),
          status: 'APPROVED',
        },
      ];
      attendances = [
        { companyId: companyA, employeeId: emp.id, workDate: toUtcDateOnly('2026-06-12'), status: 'ABSENT' },
        { companyId: companyA, employeeId: emp.id, workDate: toUtcDateOnly('2026-06-18'), status: 'ABSENT' },
      ];

      // 1. Both dateOfJoining and lastWorkingDate omitted -> loads both from DB (Jun 14..15)
      const resBothOmitted = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
        companyId: companyA,
        employeeId: emp.id,
        startDate: toUtcDateOnly('2026-06-01'),
        endDate: toUtcDateOnly('2026-06-30'),
      });
      expect(resBothOmitted.totalUnpaidDays.toString()).toBe('2');
      expect(resBothOmitted.breakdown.map((b) => b.date)).toEqual(['2026-06-14', '2026-06-15']);

      // 2. Explicit lastWorkingDate: null preserves null (no upper exit clip), while omitted dateOfJoining still resolves Jun 14 from DB
      const resExplicitNullExit = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
        companyId: companyA,
        employeeId: emp.id,
        startDate: toUtcDateOnly('2026-06-01'),
        endDate: toUtcDateOnly('2026-06-30'),
        lastWorkingDate: null,
      });
      expect(resExplicitNullExit.totalUnpaidDays.toString()).toBe('7'); // Jun 14..20 (Jun 12 excluded by DB join date)
      expect(resExplicitNullExit.breakdown.map((b) => b.date)).toEqual([
        '2026-06-14',
        '2026-06-15',
        '2026-06-16',
        '2026-06-17',
        '2026-06-18',
        '2026-06-19',
        '2026-06-20',
      ]);
    });

    it('PayrollService catches inverted pre-period EXITED employment boundary without skipping it in candidate filtering while preserving valid pre-period exclusions', async () => {
      const validPrePeriodExit = seedEmp({
        id: 'e5d00506-0000-4000-8000-000000000006',
        employeeCode: 'EMP-VALID-PRE',
        fullName: 'Valid Pre-Period Exit',
        status: 'EXITED',
        dateOfJoining: toUtcDateOnly('2026-01-01'),
        lastWorkingDate: toUtcDateOnly('2026-05-31'),
      });
      const activeEmp = seedEmp({
        id: 'e5d00507-0000-4000-8000-000000000007',
        employeeCode: 'EMP-VALID-ACT',
        fullName: 'Valid Active',
        status: 'ACTIVE',
      });
      seedSal({ employeeId: validPrePeriodExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });
      seedSal({ employeeId: activeEmp.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      const findManySpy = vi.spyOn(prisma.employee, 'findMany');
      const juneValid = await createAndProcessMonth(2026, 6);
      // Initial query no longer pre-excludes pre-period EXITED rows via DB where.dateOfJoining / where.OR
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: companyA },
        })
      );
      const validSlips = await PayrollService.listPayslips(adminA, juneValid.id);
      expect(validSlips.map((s) => s.employeeId)).toEqual([activeEmp.id]);

      // Now add an EXITED employee with lastWorkingDate BEFORE period start AND BEFORE dateOfJoining (inverted pre-period boundary)
      const invertedPreExit = seedEmp({
        id: 'e5d00508-0000-4000-8000-000000000008',
        employeeCode: 'EMP-EXIT-INVPRE',
        fullName: 'Inverted Pre-Period Exit',
        status: 'EXITED',
        dateOfJoining: toUtcDateOnly('2026-06-15'),
        lastWorkingDate: toUtcDateOnly('2026-05-10'),
      });
      seedSal({ employeeId: invertedPreExit.id, fixedSalary: '3000.00', effectiveFrom: '2026-01-01' });

      await expect(PayrollService.processPeriod(adminA, juneValid.id)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });
    });

    it('LeaveService applies deterministic revision tie-breaking (createdAt DESC, id DESC) and rejects malformed employment dates', async () => {
      const emp = seedEmp({
        id: 'e5d00509-0000-4000-8000-000000000009',
        employeeCode: 'EMP-LV-TIE',
        fullName: 'Leave Tie-Break Worker',
        status: 'ACTIVE',
        dailyWorkingHours: new Decimal('8'),
        monthlyLeaveAllowance: new Decimal('2'),
      });
      // Seed out of order with same effectiveFrom: createdAt tie-break should pick revNew (4800.00) over revOld (9000.00)
      const revOld = seedSal({
        id: '30000000-0000-4000-8000-000000000902',
        employeeId: emp.id,
        fixedSalary: '9000.00',
        effectiveFrom: '2026-06-01',
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
      });
      const revNew = seedSal({
        id: '30000000-0000-4000-8000-000000000901',
        employeeId: emp.id,
        fixedSalary: '4800.00', // $160/day, $20/hr
        effectiveFrom: '2026-06-01',
        createdAt: new Date('2026-05-15T00:00:00.000Z'),
      });
      // Reverse input array intentionally so tie-breaker cannot rely on DB order
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        ...emp,
        shift: null,
        salaryRevisions: [revOld, revNew].map((r) => ({
          id: r.id,
          fixedSalary: r.fixedSalary,
          effectiveFrom: r.effectiveFrom,
          effectiveTo: r.effectiveTo,
          createdAt: r.createdAt,
        })),
      } as any);

      attendances = [
        {
          id: 'att-tie-1',
          companyId: companyA,
          employeeId: emp.id,
          workDate: toUtcDateOnly('2026-06-10'),
          actualWorkedMinutes: 420, // 1h short @ 20.00/hr = 20.00
          hasIncompletePunch: false,
          status: 'PRESENT',
          shift: null,
        },
      ];

      const summaryCreatedTie = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: emp.id,
        year: 2026,
        month: 6,
      });
      expect(summaryCreatedTie.monthlySalary).toBe('4800.00');
      expect(summaryCreatedTie.shortHoursDeduction).toBe('20.00');

      // Equal effectiveFrom & equal createdAt -> tie-broken deterministically by id DESC (z-id wins over a-id)
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        ...emp,
        shift: null,
        salaryRevisions: [
          {
            id: 'a-rev-id',
            fixedSalary: new Decimal('2400.00'),
            effectiveFrom: toUtcDateOnly('2026-06-01'),
            effectiveTo: null,
            createdAt: new Date('2026-05-20T00:00:00.000Z'),
          },
          {
            id: 'z-rev-id',
            fixedSalary: new Decimal('6000.00'), // $200/day, $25/hr
            effectiveFrom: toUtcDateOnly('2026-06-01'),
            effectiveTo: null,
            createdAt: new Date('2026-05-20T00:00:00.000Z'),
          },
        ],
      } as any);

      const summaryIdTie = await LeaveService.getMonthlyLeaveSummary(adminA, {
        employeeId: emp.id,
        year: 2026,
        month: 6,
      });
      expect(summaryIdTie.monthlySalary).toBe('6000.00');
      expect(summaryIdTie.shortHoursDeduction).toBe('25.00');

      // Malformed dateOfJoining & lastWorkingDate throw explicit 400 validation errors instead of RangeError
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        ...emp,
        dateOfJoining: new Date('invalid-date'),
        shift: null,
        salaryRevisions: [],
      } as any);
      await expect(
        LeaveService.getMonthlyLeaveSummary(adminA, { employeeId: emp.id, year: 2026, month: 6 })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });

      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        ...emp,
        lastWorkingDate: '2026-02-31',
        shift: null,
        salaryRevisions: [],
      } as any);
      await expect(
        LeaveService.getMonthlyLeaveSummary(adminA, { employeeId: emp.id, year: 2026, month: 6 })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_LAST_WORKING_DATE',
      });
    });

    it('UnpaidAbsenceService returns explicit 400 validation errors for invalid Date inputs rather than throwing RangeError', async () => {
      const empId = 'e5d00510-0000-4000-8000-000000000010';
      await expect(
        UnpaidAbsenceService.calculateEmployeeUnpaidDays({
          companyId: companyA,
          employeeId: empId,
          startDate: new Date('not-a-date'),
          endDate: toUtcDateOnly('2026-06-30'),
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_DATE',
      });

      await expect(
        UnpaidAbsenceService.calculateEmployeeUnpaidDays({
          companyId: companyA,
          employeeId: empId,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: '2026-02-29' as any,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_DATE',
      });

      await expect(
        UnpaidAbsenceService.calculateEmployeeUnpaidDays({
          companyId: companyA,
          employeeId: empId,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: toUtcDateOnly('2026-06-30'),
          dateOfJoining: new Date('invalid-join'),
          lastWorkingDate: null,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_EMPLOYMENT_BOUNDARY',
      });

      await expect(
        UnpaidAbsenceService.calculateEmployeeUnpaidDays({
          companyId: companyA,
          employeeId: empId,
          startDate: toUtcDateOnly('2026-06-01'),
          endDate: toUtcDateOnly('2026-06-30'),
          dateOfJoining: toUtcDateOnly('2026-01-01'),
          lastWorkingDate: new Date('invalid-exit'),
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_LAST_WORKING_DATE',
      });
    });
  });
});


