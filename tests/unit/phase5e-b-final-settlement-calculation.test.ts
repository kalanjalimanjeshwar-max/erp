import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  FinalSettlementLineType,
  FinalSettlementOutcome,
  FinalSettlementStatus,
} from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { prisma } from '../../src/server/db/client.js';
import { FinalSettlementCalculationService } from '../../src/server/services/final-settlement-calculation.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { UnpaidAbsenceService } from '../../src/server/services/unpaid-absence.service.js';
import { AuthUser } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY_ID = '99999999-9999-4999-8999-999999999999';
const BRANCH_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_ID = '33333333-3333-4333-8333-333333333333';
const EMP_E1_ID = '44444444-4444-4444-8444-444444444441';
const EMP_E2_ID = '44444444-4444-4444-8444-444444444442';
const LEDGER_E1_ID = '55555555-5555-4555-8555-555555555551';
const LEDGER_E2_ID = '55555555-5555-4555-8555-555555555552';
const LEDGER_ADV_E1_ID = '55555555-5555-4555-8555-555555555553';
const LEDGER_ADV_E2_ID = '55555555-5555-4555-8555-555555555555';
const LEDGER_POOLED_ADV_ID = '55555555-5555-4555-8555-555555555554';
const VOUCHER_1_ID = '66666666-6666-4666-8666-666666666661';
const VOUCHER_2_ID = '66666666-6666-4666-8666-666666666662';
const SETTLEMENT_ID = '77777777-7777-4777-8777-777777777771';
const FIXED_CALC_TIME = new Date('2025-07-01T10:00:00.000Z');

const adminActor: AuthUser = {
  id: ADMIN_ID,
  userId: ADMIN_ID,
  companyId: COMPANY_ID,
  email: 'admin@coreerp.local',
  fullName: 'Company Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {} as any,
  allowedBranchIds: [],
  defaultBranchId: null,
  isCompanyWide: true,
};

const employeeActor: AuthUser = {
  ...adminActor,
  id: '88888888-8888-4888-8888-888888888888',
  userId: '88888888-8888-4888-8888-888888888888',
  role: 'EMPLOYEE',
  isCompanyWide: false,
};

const branchManagerActor: AuthUser = {
  ...adminActor,
  id: '88888888-8888-4888-8888-888888888889',
  userId: '88888888-8888-4888-8888-888888888889',
  role: 'BRANCH_ADMIN',
  isCompanyWide: false,
  allowedBranchIds: [BRANCH_ID],
};

function makeEmployee(overrides: Record<string, any> = {}) {
  return {
    id: EMP_E1_ID,
    companyId: COMPANY_ID,
    branchId: BRANCH_ID,
    employeeCode: 'E1-001',
    fullName: 'Alice Resigned',
    status: 'EXITED',
    previousEmployeeId: null,
    dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
    resignationDate: new Date('2025-06-01T00:00:00.000Z'),
    lastWorkingDate: new Date('2025-06-15T00:00:00.000Z'),
    ledgerId: LEDGER_E1_ID,
    company: { id: COMPANY_ID, currency: 'USD' },
    ...overrides,
  };
}

function makeLedger(overrides: Record<string, any> = {}) {
  return {
    id: LEDGER_E1_ID,
    companyId: COMPANY_ID,
    code: 'EMP-E1',
    name: 'Alice Resigned Payable',
    currency: 'USD',
    employeeId: EMP_E1_ID,
    paymentClassification: 'EMPLOYEE_PAYABLE',
    openingBalance: new Decimal('0.0000'),
    openingBalanceType: 'CREDIT',
    isActive: true,
    group: { rootType: 'LIABILITY', name: 'Employee Payables' },
    ...overrides,
  };
}

function makeRevision(overrides: Record<string, any> = {}) {
  return {
    id: 'rev-1',
    companyId: COMPANY_ID,
    employeeId: EMP_E1_ID,
    fixedSalary: new Decimal('3000.0000'),
    allowances: new Decimal('0.0000'),
    effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
    effectiveTo: null,
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeLeaveSummary(overrides: Record<string, any> = {}) {
  return {
    year: 2025,
    month: 6,
    employeeId: EMP_E1_ID,
    employeeName: 'Alice Resigned',
    employeeCode: 'E1-001',
    monthlyLeaveAllowance: 4,
    monthApprovedDays: 0,
    monthlyExcessLeaveDays: 0,
    excessLeaveDeduction: '0.00',
    shortHoursDeduction: '0.00',
    totalSalaryDeductions: '0.00',
    shortTimeHours: 0,
    extraTimeHours: 0,
    incompleteAttendanceCount: 0,
    financialRedacted: false,
    warnings: [],
    ...overrides,
  };
}

function makeUnpaidAbsenceResult(overrides: Record<string, any> = {}) {
  return {
    totalUnpaidDays: new Decimal(0),
    calendarDaysInPeriod: 30,
    breakdown: [],
    clippedLeaveCount: 0,
    ...overrides,
  };
}

interface MockTxOptions {
  employee?: any;
  ledger?: any;
  revisions?: any[];
  journalLines?: any[];
  settlement?: any;
  vouchers?: Record<string, any>;
  priorRecoveries?: any[];
}

function createMockTx(opts: MockTxOptions = {}) {
  const employee = 'employee' in opts ? opts.employee : makeEmployee();
  const ledger = 'ledger' in opts ? opts.ledger : makeLedger();
  const revisions = opts.revisions ?? [makeRevision()];
  const journalLines = opts.journalLines ?? [];
  const vouchers = opts.vouchers ?? {};
  const priorRecoveries = opts.priorRecoveries ?? [];

  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
    employee: {
      findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
        if (!employee) return null;
        if (where.id && where.id !== employee.id) return null;
        if (where.companyId && where.companyId !== employee.companyId) return null;
        return employee;
      }),
    },
    accountLedger: {
      findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
        if (!ledger) return null;
        if (where.id && where.id !== ledger.id) return null;
        if (where.companyId && where.companyId !== ledger.companyId) return null;
        return ledger;
      }),
    },
    salaryRevision: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) => {
        return revisions.filter(
          (r) =>
            (!where.companyId || r.companyId === where.companyId) &&
            (!where.employeeId || r.employeeId === where.employeeId)
        );
      }),
    },
    journalLine: {
      findMany: vi.fn().mockResolvedValue(journalLines),
    },
    finalSettlement: {
      findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
        if (!opts.settlement) return null;
        if (where.id && where.id !== opts.settlement.id) return null;
        if (where.companyId && where.companyId !== opts.settlement.companyId) return null;
        return opts.settlement;
      }),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    paymentVoucher: {
      findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
        const v = vouchers[where.id];
        if (!v) return null;
        if (where.companyId && v.companyId !== where.companyId) return null;
        return v;
      }),
      create: vi.fn(),
      update: vi.fn(),
    },
    finalSettlementAdvanceRecovery: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) => {
        return priorRecoveries.filter((pr) => {
          if (where.companyId && pr.companyId !== where.companyId) return false;
          if (where.paymentVoucherId && pr.paymentVoucherId !== where.paymentVoucherId) return false;
          if (where.advanceLedgerId && pr.advanceLedgerId !== where.advanceLedgerId) return false;
          if (where.finalSettlementId?.not && pr.finalSettlementId === where.finalSettlementId.not) {
            return false;
          }
          if (
            where.finalSettlement?.employeeId &&
            pr.employeeId !== where.finalSettlement.employeeId
          ) {
            return false;
          }
          if (
            where.finalSettlement?.status?.notIn &&
            where.finalSettlement.status.notIn.includes(pr.settlementStatus)
          ) {
            return false;
          }
          return true;
        });
      }),
      create: vi.fn(),
    },
    journalEntry: {
      create: vi.fn(),
      update: vi.fn(),
    },
    employeeRecoveryReceipt: {
      create: vi.fn(),
    },
  };

  return tx;
}

describe('Phase 5E-B: FinalSettlementCalculationService (Unit)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(LeaveService, 'getMonthlyLeaveSummary').mockResolvedValue(makeLeaveSummary() as any);
    vi.spyOn(UnpaidAbsenceService, 'calculateEmployeeUnpaidDays').mockResolvedValue(
      makeUnpaidAbsenceResult()
    );
  });

  // 1. RBAC guards
  it('rejects EMPLOYEE role and branch-scoped non-company-wide actors', async () => {
    const tx = createMockTx();
    await expect(
      FinalSettlementCalculationService.calculate(employeeActor, { employeeId: EMP_E1_ID }, tx)
    ).rejects.toMatchObject({ statusCode: 403, errorCode: 'FORBIDDEN' });

    await expect(
      FinalSettlementCalculationService.calculate(branchManagerActor, { employeeId: EMP_E1_ID }, tx)
    ).rejects.toMatchObject({ statusCode: 403, code: 'COMPANY_WIDE_ROLE_REQUIRED' });
  });

  // 2. Rejects non-EXITED employees
  it('rejects ACTIVE, ON_LEAVE, and SUSPENDED employees', async () => {
    for (const status of ['ACTIVE', 'ON_LEAVE', 'SUSPENDED']) {
      const tx = createMockTx({ employee: makeEmployee({ status }) });
      await expect(
        FinalSettlementCalculationService.calculate(adminActor, { employeeId: EMP_E1_ID }, tx)
      ).rejects.toMatchObject({ statusCode: 400, errorCode: 'EMPLOYEE_NOT_EXITED' });
    }
  });

  // 3. Tenant isolation
  it('rejects employee belonging to another company', async () => {
    const tx = createMockTx({ employee: makeEmployee({ companyId: OTHER_COMPANY_ID }) });
    await expect(
      FinalSettlementCalculationService.calculate(adminActor, { employeeId: EMP_E1_ID }, tx)
    ).rejects.toMatchObject({ statusCode: 404, errorCode: 'EMPLOYEE_NOT_FOUND' });
  });

  // 4. Missing/invalid/inverted employment boundaries
  it('fails closed on missing, malformed, invalid calendar, and inverted employment dates', async () => {
    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ employee: makeEmployee({ lastWorkingDate: null }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'MISSING_EMPLOYMENT_BOUNDARIES' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ employee: makeEmployee({ dateOfJoining: null }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'MISSING_EMPLOYMENT_BOUNDARIES' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ employee: makeEmployee({ lastWorkingDate: '2025-02-29' }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_EMPLOYMENT_DATE' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ employee: makeEmployee({ lastWorkingDate: '2025-02-30' }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_EMPLOYMENT_DATE' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          employee: makeEmployee({
            dateOfJoining: '2025-06-20',
            lastWorkingDate: '2025-06-15',
          }),
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_EMPLOYMENT_BOUNDARIES' });
  });

  // 5. Missing, cross-company, or cross-employee ledger
  it('fails closed when EXITED employee has missing, cross-company, cross-employee, or pooled advance main ledger', async () => {
    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ employee: makeEmployee({ ledgerId: null }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'EMPLOYEE_LEDGER_MISSING' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ ledger: makeLedger({ companyId: OTHER_COMPANY_ID }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'EMPLOYEE_LEDGER_COMPANY_MISMATCH' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({ ledger: makeLedger({ employeeId: EMP_E2_ID }) })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'EMPLOYEE_LEDGER_MISMATCH' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          ledger: makeLedger({ employeeId: null, paymentClassification: 'EMPLOYEE_ADVANCE' }),
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'POOLED_ADVANCE_LEDGER_INVALID' });
  });

  // 6. Full month worked & mid-month resignation proration (30-day month)
  it('computes exact full-month salary and mid-month prorated salary with zero accounting side effects', async () => {
    const fullTx = createMockTx({
      employee: makeEmployee({ lastWorkingDate: new Date('2025-06-30T00:00:00.000Z') }),
      revisions: [makeRevision({ fixedSalary: new Decimal('3000'), allowances: new Decimal('600') })],
    });
    const fullResult = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      fullTx
    );
    expect(fullResult.isFullMonthWorked).toBe(true);
    expect(fullResult.calendarDaysInMonth).toBe(30);
    expect(fullResult.eligibleDays).toBe(30);
    expect(fullResult.formatted.grossEarnings).toBe('3600.00');
    expect(fullResult.formatted.netSettlementAmount).toBe('3600.00');
    expect(fullResult.outcome).toBe('POSITIVE');
    expect(fullResult.dbOutcome).toBe(FinalSettlementOutcome.PAYABLE);
    expect(fullResult.readOnly).toBe(true);
    expect(fullResult.accountingSideEffects).toBe(false);
    expect(fullTx.journalEntry.create).not.toHaveBeenCalled();
    expect(fullTx.paymentVoucher.create).not.toHaveBeenCalled();
    expect(fullTx.finalSettlement.create).not.toHaveBeenCalled();
    expect(fullTx.finalSettlement.update).not.toHaveBeenCalled();
    expect(fullTx.employeeRecoveryReceipt.create).not.toHaveBeenCalled();

    const midTx = createMockTx({
      employee: makeEmployee({ lastWorkingDate: new Date('2025-06-15T00:00:00.000Z') }),
      revisions: [makeRevision({ fixedSalary: new Decimal('3000'), allowances: new Decimal('600') })],
    });
    const midResult = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      midTx
    );
    expect(midResult.isFullMonthWorked).toBe(false);
    expect(midResult.eligibleDays).toBe(15);
    expect(midResult.salaryComponents.formatted.proratedBasicSalary).toBe('1500.00');
    expect(midResult.salaryComponents.formatted.proratedAllowances).toBe('300.00');
    expect(midResult.salaryComponents.formatted.overtimePay).toBe('0.00');
    expect(midResult.formatted.netPayableAmount).toBe('1800.00');
  });

  // 7. Same-month join & exit inclusive boundaries
  it('clips eligibleStartDate to dateOfJoining for same-month join and exit', async () => {
    const tx = createMockTx({
      employee: makeEmployee({
        dateOfJoining: new Date('2025-06-10T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-06-19T00:00:00.000Z'),
      }),
      revisions: [
        makeRevision({
          fixedSalary: new Decimal('3000'),
          effectiveFrom: new Date('2025-06-10T00:00:00.000Z'),
        }),
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.eligibleStartDate).toBe('2025-06-10');
    expect(res.eligibleEndDate).toBe('2025-06-19');
    expect(res.eligibleDays).toBe(10);
    expect(res.salaryComponents.formatted.proratedBasicSalary).toBe('1000.00');
  });

  // 8. 28-day, 29-day leap-year, 30-day, and 31-day calendar months
  it('handles 28-day, 29-day leap-year, 30-day, and 31-day months accurately with ROUND_HALF_UP', async () => {
    const cases = [
      { lwd: '2025-02-14', calDays: 28, eligDays: 14, salary: '2800', expected: '1400.00' },
      { lwd: '2024-02-15', calDays: 29, eligDays: 15, salary: '3000', expected: '1551.72' },
      { lwd: '2025-04-10', calDays: 30, eligDays: 10, salary: '1000', expected: '333.33' },
      { lwd: '2025-01-16', calDays: 31, eligDays: 16, salary: '3100', expected: '1600.00' },
    ];
    for (const c of cases) {
      const tx = createMockTx({
        employee: makeEmployee({
          dateOfJoining: new Date('2024-01-01T00:00:00.000Z'),
          lastWorkingDate: new Date(`${c.lwd}T00:00:00.000Z`),
        }),
        revisions: [
          makeRevision({
            fixedSalary: new Decimal(c.salary),
            effectiveFrom: new Date('2024-01-01T00:00:00.000Z'),
          }),
        ],
      });
      const res = await FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
        tx
      );
      expect(res.calendarDaysInMonth).toBe(c.calDays);
      expect(res.eligibleDays).toBe(c.eligDays);
      expect(res.salaryComponents.formatted.proratedBasicSalary).toBe(c.expected);
    }
  });

  // 9. Multi-interval mid-month salary revisions (open-ended clipped deterministically)
  it('prorates multiple sequential mid-month salary revisions without double counting', async () => {
    const tx = createMockTx({
      employee: makeEmployee({ lastWorkingDate: new Date('2025-06-20T00:00:00.000Z') }),
      revisions: [
        makeRevision({
          id: 'rev-old',
          fixedSalary: new Decimal('3000'),
          allowances: new Decimal('300'),
          effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
          effectiveTo: null,
        }),
        makeRevision({
          id: 'rev-new',
          fixedSalary: new Decimal('6000'),
          allowances: new Decimal('600'),
          effectiveFrom: new Date('2025-06-11T00:00:00.000Z'),
          effectiveTo: null,
        }),
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.sourceSnapshot.salaryIntervals).toHaveLength(2);
    expect(res.sourceSnapshot.salaryIntervals[0].appliedEndDate).toBe('2025-06-10');
    expect(res.sourceSnapshot.salaryIntervals[0].days).toBe(10);
    expect(res.sourceSnapshot.salaryIntervals[1].appliedStartDate).toBe('2025-06-11');
    expect(res.sourceSnapshot.salaryIntervals[1].days).toBe(10);
    expect(res.salaryComponents.formatted.proratedBasicSalary).toBe('3000.00');
    expect(res.salaryComponents.formatted.proratedAllowances).toBe('300.00');
    expect(res.formatted.grossEarnings).toBe('3300.00');
  });

  // 10. Rejects overlapping, duplicate effectiveFrom, uncovered gap, and future-only revisions
  it('rejects overlapping, duplicate effectiveFrom, uncovered gap, and future-only salary revisions', async () => {
    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          revisions: [
            makeRevision({ id: 'r1', effectiveFrom: '2025-01-01', effectiveTo: '2025-06-10' }),
            makeRevision({ id: 'r2', effectiveFrom: '2025-06-10', effectiveTo: null }),
          ],
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'OVERLAPPING_SALARY_REVISIONS' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          revisions: [
            makeRevision({ id: 'r1', effectiveFrom: '2025-06-01' }),
            makeRevision({ id: 'r2', effectiveFrom: '2025-06-01' }),
          ],
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'OVERLAPPING_SALARY_REVISIONS' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          revisions: [
            makeRevision({ id: 'r1', effectiveFrom: '2025-01-01', effectiveTo: '2025-06-05' }),
            makeRevision({ id: 'r2', effectiveFrom: '2025-06-08', effectiveTo: null }),
          ],
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'SALARY_REVISION_GAP' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        { employeeId: EMP_E1_ID },
        createMockTx({
          revisions: [makeRevision({ id: 'r-future', effectiveFrom: '2025-06-16', effectiveTo: null })],
        })
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'MISSING_SALARY_REVISION' });
  });

  // 11. Component-level rounding before summing
  it('rounds each salary component independently to 2dp before summing', async () => {
    const tx = createMockTx({
      employee: makeEmployee({ lastWorkingDate: new Date('2025-06-10T00:00:00.000Z') }),
      revisions: [
        makeRevision({
          fixedSalary: new Decimal('1000.01'),
          allowances: new Decimal('500.01'),
        }),
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.salaryComponents.formatted.proratedBasicSalary).toBe('333.34');
    expect(res.salaryComponents.formatted.proratedAllowances).toBe('166.67');
    expect(res.salaryComponents.formatted.totalProratedSalary).toBe('500.01');
  });

  // 12. Leave & unpaid absence reconciliation with NO double deduction
  it('uses LeaveService deductions once and never double-deducts UnpaidAbsenceService days', async () => {
    vi.spyOn(LeaveService, 'getMonthlyLeaveSummary').mockResolvedValue(
      makeLeaveSummary({
        monthlyExcessLeaveDays: 2,
        excessLeaveDeduction: '200.00',
        shortHoursDeduction: '50.00',
        totalSalaryDeductions: '250.00',
        shortTimeHours: 4,
        extraTimeHours: 3,
      }) as any
    );
    const unpaidSpy = vi
      .spyOn(UnpaidAbsenceService, 'calculateEmployeeUnpaidDays')
      .mockResolvedValue(
        makeUnpaidAbsenceResult({
          totalUnpaidDays: new Decimal('2.5'),
          clippedLeaveCount: 1,
          breakdown: [
            { date: '2025-06-10', units: new Decimal('1'), source: 'LEAVE' },
            { date: '2025-06-11', units: new Decimal('1'), source: 'ATTENDANCE_ABSENT' },
            { date: '2025-06-12', units: new Decimal('0.5'), source: 'ATTENDANCE_HALF_DAY' },
          ],
        })
      );

    const tx = createMockTx();
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );

    expect(unpaidSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        employeeId: EMP_E1_ID,
        companyId: COMPANY_ID,
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-06-15T00:00:00.000Z'),
      })
    );
    expect(res.leaveReconciliation.doubleDeductionPrevented).toBe(true);
    expect(res.unpaidAbsenceVerification.monetaryDeductionApplied).toBe('0.00');
    expect(res.formatted.totalDeductions).toBe('250.00');
    expect(res.formatted.netSettlementAmount).toBe('1250.00');
  });

  // 13. CRITICAL-01 regression: queries ONLY real JournalEntry schema fields + paired reversal nets to ZERO
  it('queries only valid JournalEntry Prisma fields and nets paired REVERSED + POSTED reversal journals to zero', async () => {
    const tx = createMockTx({
      ledger: makeLedger({
        openingBalance: new Decimal('500.0000'),
        openingBalanceType: 'CREDIT',
      }),
      journalLines: [
        {
          id: 'jl-1',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('0.00'),
          credit: new Decimal('300.00'),
          journal: {
            id: 'j-1',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-2025-001',
            idempotencyKey: 'PAYROLL-2025-05-E1',
            entryDate: new Date('2025-05-31T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: null,
            createdAt: new Date('2025-05-31T00:00:00.000Z'),
            payslips: [{ id: 'ps-1' }],
          },
        },
        // Genuine CoreERP reversal pair: original REVERSED credit 100.00 + compensating POSTED debit 100.00 => net 0.00
        {
          id: 'jl-rev-orig',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('0.00'),
          credit: new Decimal('100.00'),
          journal: {
            id: 'j-2',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-2025-002',
            idempotencyKey: null,
            entryDate: new Date('2025-05-15T00:00:00.000Z'),
            status: 'REVERSED',
            reversalOfId: null,
            createdAt: new Date('2025-05-15T00:00:00.000Z'),
            payslips: [],
          },
        },
        {
          id: 'jl-rev-comp',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('100.00'),
          credit: new Decimal('0.00'),
          journal: {
            id: 'j-2-rev',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-2025-003',
            idempotencyKey: 'JOURNAL_REV:j-2',
            entryDate: new Date('2025-05-16T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: 'j-2',
            createdAt: new Date('2025-05-16T00:00:00.000Z'),
            payslips: [],
          },
        },
        {
          id: 'jl-3',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('200.00'),
          credit: new Decimal('0.00'),
          journal: {
            id: 'j-3',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-2025-004',
            idempotencyKey: null,
            entryDate: new Date('2025-06-05T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: null,
            createdAt: new Date('2025-06-05T00:00:00.000Z'),
            payslips: [],
          },
        },
        {
          id: 'jl-draft-ignored',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('0.00'),
          credit: new Decimal('9999.00'),
          journal: {
            id: 'j-4',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-DRAFT',
            idempotencyKey: null,
            entryDate: new Date('2025-06-10T00:00:00.000Z'),
            status: 'DRAFT',
            reversalOfId: null,
            createdAt: new Date('2025-06-10T00:00:00.000Z'),
            payslips: [],
          },
        },
      ],
    });

    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );

    // Regression assertion: nonexistent JournalEntry fields must NEVER be queried
    const queryArg = tx.journalLine.findMany.mock.calls[0][0];
    const journalSelect = queryArg.include.journal.select;
    expect(journalSelect).not.toHaveProperty('postingDate');
    expect(journalSelect).not.toHaveProperty('referenceType');
    expect(journalSelect).not.toHaveProperty('referenceId');
    expect(journalSelect).toHaveProperty('entryDate', true);
    expect(journalSelect).toHaveProperty('idempotencyKey', true);
    expect(journalSelect).toHaveProperty('payslips');
    expect(JSON.stringify(queryArg.orderBy)).not.toContain('postingDate');
    expect(JSON.stringify(queryArg.orderBy)).toContain('entryDate');

    // Opening CREDIT 500 + POSTED credit 300 + (REVERSED credit 100 + POSTED reversal debit 100 = 0) - POSTED debit 200 = +600.00
    expect(res.ledgerSnapshot.formatted.openingBalance).toBe('500.00');
    expect(res.ledgerSnapshot.formatted.totalCredit).toBe('900.00');
    expect(res.ledgerSnapshot.formatted.totalDebit).toBe('300.00');
    expect(res.ledgerSnapshot.formatted.payableBalance).toBe('600.00');
    expect(res.ledgerSnapshot.reversedJournalLineCount).toBe(1);
    expect(res.formatted.grossEarnings).toBe('2100.00'); // 1500 salary + 600 prior payable
    expect(res.formatted.netSettlementAmount).toBe('2100.00');
    expect(
      res.lines.some(
        (l) =>
          l.lineType === FinalSettlementLineType.OTHER_EARNING &&
          l.sourceEntityType === 'ACCOUNT_LEDGER'
      )
    ).toBe(true);
  });

  // 14. Opening DEBIT balance WITH subsequent JournalLine activity
  it('applies opening DEBIT balance combined with subsequent JournalLine debits and credits', async () => {
    const tx = createMockTx({
      ledger: makeLedger({
        openingBalance: new Decimal('400.0000'),
        openingBalanceType: 'DEBIT',
      }),
      journalLines: [
        {
          id: 'jl-sub-debit',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('150.00'),
          credit: new Decimal('0.00'),
          journal: {
            id: 'j-sub-1',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-SUB-1',
            idempotencyKey: null,
            entryDate: new Date('2025-05-10T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: null,
            createdAt: new Date('2025-05-10T00:00:00.000Z'),
            payslips: [],
          },
        },
        {
          id: 'jl-sub-credit',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('0.00'),
          credit: new Decimal('50.00'),
          journal: {
            id: 'j-sub-2',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-SUB-2',
            idempotencyKey: null,
            entryDate: new Date('2025-05-20T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: null,
            createdAt: new Date('2025-05-20T00:00:00.000Z'),
            payslips: [],
          },
        },
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    // Opening DEBIT 400 + debit 150 - credit 50 => payableBalance = -500.00
    expect(res.ledgerSnapshot.formatted.totalDebit).toBe('550.00');
    expect(res.ledgerSnapshot.formatted.totalCredit).toBe('50.00');
    expect(res.ledgerSnapshot.formatted.payableBalance).toBe('-500.00');
    expect(res.formatted.grossEarnings).toBe('1500.00');
    expect(res.formatted.totalDeductions).toBe('500.00');
    expect(res.formatted.netSettlementAmount).toBe('1000.00');
    expect(
      res.lines.some(
        (l) =>
          l.lineType === FinalSettlementLineType.OTHER_DEDUCTION &&
          l.sourceEntityType === 'ACCOUNT_LEDGER'
      )
    ).toBe(true);
  });

  // 15. Rehire isolation (E1 vs E2)
  it('strictly isolates E1 settlement from rehired E2 record and ledger', async () => {
    const tx = createMockTx({
      employee: makeEmployee({
        id: EMP_E2_ID,
        employeeCode: 'E2-001',
        previousEmployeeId: EMP_E1_ID,
        ledgerId: LEDGER_E2_ID,
        dateOfJoining: new Date('2025-06-05T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-06-14T00:00:00.000Z'),
      }),
      ledger: makeLedger({
        id: LEDGER_E2_ID,
        employeeId: EMP_E2_ID,
        name: 'Alice E2 Payable',
      }),
      revisions: [
        makeRevision({ id: 'e1-rev', employeeId: EMP_E1_ID, fixedSalary: new Decimal('9000') }),
        makeRevision({
          id: 'e2-rev',
          employeeId: EMP_E2_ID,
          fixedSalary: new Decimal('3000'),
          effectiveFrom: new Date('2025-06-05T00:00:00.000Z'),
        }),
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E2_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.employeeId).toBe(EMP_E2_ID);
    expect(res.previousEmployeeId).toBe(EMP_E1_ID);
    expect(res.ledgerId).toBe(LEDGER_E2_ID);
    expect(res.eligibleDays).toBe(10);
    expect(res.salaryComponents.formatted.proratedBasicSalary).toBe('1000.00');
  });

  // 16. Pooled EMPLOYEE_ADVANCE ledger voucher rejected; NEVER auto-recovered
  it('rejects pooled EMPLOYEE_ADVANCE vouchers and never auto-recovers unattributed advances', async () => {
    const pooledVoucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-POOL-001',
      voucherDate: new Date('2025-05-10T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('500.0000'),
      paidToLedger: null,
      advanceLedger: {
        id: LEDGER_POOLED_ADV_ID,
        name: 'Pooled Staff Advances',
        employeeId: null,
        paymentClassification: 'EMPLOYEE_ADVANCE',
      },
      lines: [],
    };
    const tx = createMockTx({ vouchers: { [VOUCHER_1_ID]: pooledVoucher } });

    const noSelect = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(noSelect.advanceRecoveries).toHaveLength(0);
    expect(noSelect.formatted.advanceRecoveryTotal).toBe('0.00');

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '250.00' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'POOLED_ADVANCE_NOT_RECOVERABLE' });
  });

  // 17. Selected valid advance voucher + partial prior recovery + bounds & status checks
  it('validates explicit individually-attributed POSTED advance vouchers against remaining recoverable balance', async () => {
    const validVoucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-ADV-001',
      voucherDate: new Date('2025-05-12T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('1000.0000'),
      paidToLedger: null,
      advanceLedger: {
        id: LEDGER_ADV_E1_ID,
        name: 'Alice E1 Advance',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_ADVANCE',
      },
      lines: [],
    };
    const tx = createMockTx({
      vouchers: { [VOUCHER_1_ID]: validVoucher },
      priorRecoveries: [
        {
          companyId: COMPANY_ID,
          paymentVoucherId: VOUCHER_1_ID,
          advanceLedgerId: LEDGER_ADV_E1_ID,
          employeeId: EMP_E1_ID,
          finalSettlementId: 'other-settlement',
          recoveryAmount: new Decimal('400.0000'),
          settlementStatus: FinalSettlementStatus.POSTED,
        },
        {
          companyId: COMPANY_ID,
          paymentVoucherId: VOUCHER_1_ID,
          advanceLedgerId: LEDGER_ADV_E1_ID,
          employeeId: EMP_E1_ID,
          finalSettlementId: 'cancelled-settlement',
          recoveryAmount: new Decimal('300.0000'),
          settlementStatus: FinalSettlementStatus.CANCELLED,
        },
      ],
    });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '600.01' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE' });

    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      {
        employeeId: EMP_E1_ID,
        calculatedAt: FIXED_CALC_TIME,
        selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '600.00' }],
      },
      tx
    );
    expect(res.formatted.advanceRecoveryTotal).toBe('600.00');
    expect(res.advanceRecoveries[0].formatted.alreadyRecoveredAmount).toBe('400.00');
    expect(res.advanceRecoveries[0].formatted.remainingRecoverableAfter).toBe('0.00');
    expect(res.formatted.netSettlementAmount).toBe('900.00');
  });

  // 18. MEDIUM-02 regression: rejects ordinary SALARY_EMPLOYEE & unproven OTHER_LEDGER payouts
  it('rejects ordinary SALARY_EMPLOYEE payouts and unproven non-advance vouchers as advance recovery', async () => {
    const salaryVoucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-SAL-001',
      voucherDate: new Date('2025-05-31T00:00:00.000Z'),
      category: 'SALARY_EMPLOYEE',
      status: 'POSTED',
      amount: new Decimal('1500.0000'),
      paidToLedger: {
        id: LEDGER_E1_ID,
        name: 'Alice E1 Payable',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
      },
      advanceLedger: null,
      lines: [],
    };
    const otherUnprovenVoucher = {
      id: VOUCHER_2_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-OTH-001',
      voucherDate: new Date('2025-05-15T00:00:00.000Z'),
      category: 'OTHER_LEDGER',
      status: 'POSTED',
      amount: new Decimal('500.0000'),
      paidToLedger: {
        id: LEDGER_E1_ID,
        name: 'Alice E1 Payable',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
      },
      advanceLedger: null,
      lines: [],
    };
    const tx = createMockTx({
      vouchers: {
        [VOUCHER_1_ID]: salaryVoucher,
        [VOUCHER_2_ID]: otherUnprovenVoucher,
      },
    });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '200.00' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'SALARY_VOUCHER_NOT_ADVANCE' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_2_ID, recoveryAmount: '200.00' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_INTENT_NOT_PROVEN' });
  });

  // 19. Rejects cross-employee, non-POSTED, duplicate, and zero/negative advance recoveries
  it('rejects cross-employee, DRAFT/REVERSED, duplicate, and zero/negative advance voucher recoveries', async () => {
    const e2Voucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-E2-001',
      voucherDate: new Date('2025-05-12T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('500.0000'),
      paidToLedger: {
        id: LEDGER_E2_ID,
        name: 'E2 Payable',
        employeeId: EMP_E2_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
      },
      advanceLedger: null,
      lines: [],
    };
    const draftVoucher = {
      ...e2Voucher,
      id: VOUCHER_2_ID,
      voucherNumber: 'PV-DRAFT-001',
      status: 'DRAFT',
      paidToLedger: {
        id: LEDGER_ADV_E1_ID,
        name: 'E1 Advance',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_ADVANCE',
      },
    };
    const tx = createMockTx({
      vouchers: { [VOUCHER_1_ID]: e2Voucher, [VOUCHER_2_ID]: draftVoucher },
    });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '100' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_VOUCHER_EMPLOYEE_MISMATCH' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_2_ID, recoveryAmount: '100' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_VOUCHER_NOT_POSTED' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [
            { paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '100' },
            { paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '50' },
          ],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'DUPLICATE_ADVANCE_VOUCHER' });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_2_ID, recoveryAmount: '0' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'INVALID_ADVANCE_RECOVERY_AMOUNT' });
  });

  // 20. Optional policy flags default OFF & fail closed when enabled
  it('defaults optional policy flags to false and fails closed if any is enabled', async () => {
    const tx = createMockTx();
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.policyFlags).toEqual({
      leaveEncashmentEnabled: false,
      noticePayEnabled: false,
      noticeRecoveryEnabled: false,
      gratuityEnabled: false,
      severanceEnabled: false,
    });

    for (const flag of [
      'leaveEncashmentEnabled',
      'noticePayEnabled',
      'noticeRecoveryEnabled',
      'gratuityEnabled',
      'severanceEnabled',
    ] as const) {
      await expect(
        FinalSettlementCalculationService.calculate(
          adminActor,
          { employeeId: EMP_E1_ID, policyFlags: { [flag]: true } },
          tx
        )
      ).rejects.toMatchObject({ statusCode: 400, errorCode: 'OPTIONAL_POLICY_BASIS_MISSING' });
    }
  });

  // 21. ZERO and NEGATIVE (RECOVERABLE) outcomes with zero clamping
  it('computes exact ZERO and NEGATIVE (RECOVERABLE) outcomes without clamping negative balances to zero', async () => {
    const advVoucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-ADV-BIG',
      voucherDate: new Date('2025-05-01T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('2500.0000'),
      paidToLedger: null,
      advanceLedger: {
        id: LEDGER_ADV_E1_ID,
        name: 'Alice E1 Advance',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_ADVANCE',
      },
      lines: [],
    };
    const tx = createMockTx({ vouchers: { [VOUCHER_1_ID]: advVoucher } });

    const zeroRes = await FinalSettlementCalculationService.calculate(
      adminActor,
      {
        employeeId: EMP_E1_ID,
        calculatedAt: FIXED_CALC_TIME,
        selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '1500.00' }],
      },
      tx
    );
    expect(zeroRes.outcome).toBe('ZERO');
    expect(zeroRes.dbOutcome).toBe(FinalSettlementOutcome.ZERO);
    expect(zeroRes.formatted.netSettlementAmount).toBe('0.00');

    const negRes = await FinalSettlementCalculationService.calculate(
      adminActor,
      {
        employeeId: EMP_E1_ID,
        calculatedAt: FIXED_CALC_TIME,
        selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '2100.25' }],
      },
      tx
    );
    expect(negRes.outcome).toBe('NEGATIVE');
    expect(negRes.dbOutcome).toBe(FinalSettlementOutcome.RECOVERABLE);
    expect(negRes.formatted.netSettlementAmount).toBe('-600.25');
    expect(negRes.formatted.netPayableAmount).toBe('0.00');
    expect(negRes.formatted.recoverableInitialAmount).toBe('600.25');
  });

  // 22. Immutability of approved/posted/settled/reversed/cancelled FinalSettlement records
  it('blocks recalculation of immutable FinalSettlement statuses and allows DRAFT/CALCULATED', async () => {
    for (const status of [
      FinalSettlementStatus.ACCOUNTS_APPROVED,
      FinalSettlementStatus.POSTED,
      FinalSettlementStatus.SETTLED,
      FinalSettlementStatus.REVERSED,
      FinalSettlementStatus.CANCELLED,
    ]) {
      const tx = createMockTx({
        settlement: {
          id: SETTLEMENT_ID,
          companyId: COMPANY_ID,
          employeeId: EMP_E1_ID,
          status,
          leaveEncashmentEnabled: false,
          noticePayEnabled: false,
          noticeRecoveryEnabled: false,
          gratuityEnabled: false,
        },
      });
      await expect(
        FinalSettlementCalculationService.calculate(
          adminActor,
          { employeeId: EMP_E1_ID, finalSettlementId: SETTLEMENT_ID },
          tx
        )
      ).rejects.toMatchObject({ statusCode: 409, errorCode: 'FINAL_SETTLEMENT_IMMUTABLE' });
    }

    const draftTx = createMockTx({
      settlement: {
        id: SETTLEMENT_ID,
        companyId: COMPANY_ID,
        employeeId: EMP_E1_ID,
        status: FinalSettlementStatus.DRAFT,
        leaveEncashmentEnabled: false,
        noticePayEnabled: false,
        noticeRecoveryEnabled: false,
        gratuityEnabled: false,
      },
    });
    const okRes = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, finalSettlementId: SETTLEMENT_ID, calculatedAt: FIXED_CALC_TIME },
      draftTx
    );
    expect(okRes.finalSettlementId).toBe(SETTLEMENT_ID);
  });

  // 23. MEDIUM-01 regression: multi-line E1/E2 shared voucher isolates E1 recovery from E2 recovery + voucher-total guard
  it('isolates E1 recovery from E2 recovery on a shared multi-employee voucher and enforces voucher-total guard', async () => {
    const multiLineVoucher = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-MULTI-001',
      voucherDate: new Date('2025-05-15T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('1000.0000'),
      paidToLedger: null,
      advanceLedger: null,
      lines: [
        {
          id: 'l1',
          lineNumber: 1,
          amount: new Decimal('300.0000'),
          ledger: {
            id: LEDGER_ADV_E1_ID,
            name: 'E1 Advance',
            employeeId: EMP_E1_ID,
            paymentClassification: 'EMPLOYEE_ADVANCE',
          },
          advanceLedger: null,
        },
        {
          id: 'l2',
          lineNumber: 2,
          amount: new Decimal('700.0000'),
          ledger: {
            id: LEDGER_ADV_E2_ID,
            name: 'E2 Advance',
            employeeId: EMP_E2_ID,
            paymentClassification: 'EMPLOYEE_ADVANCE',
          },
          advanceLedger: null,
        },
      ],
    };
    const tx = createMockTx({
      vouchers: { [VOUCHER_1_ID]: multiLineVoucher },
      priorRecoveries: [
        // E2 already recovered E2's full 700.00 allocation — must NOT block E1's 300.00!
        {
          companyId: COMPANY_ID,
          paymentVoucherId: VOUCHER_1_ID,
          advanceLedgerId: LEDGER_ADV_E2_ID,
          employeeId: EMP_E2_ID,
          finalSettlementId: 'e2-settlement',
          recoveryAmount: new Decimal('700.0000'),
          settlementStatus: FinalSettlementStatus.POSTED,
        },
      ],
    });

    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '301.00' }],
        },
        tx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE' });

    const ok = await FinalSettlementCalculationService.calculate(
      adminActor,
      {
        employeeId: EMP_E1_ID,
        calculatedAt: FIXED_CALC_TIME,
        selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '300.00' }],
      },
      tx
    );
    expect(ok.advanceRecoveries[0].attributionBasis).toBe('LINE_ALLOCATION');
    expect(ok.advanceRecoveries[0].formatted.employeeAttributedAmount).toBe('300.00');
    expect(ok.advanceRecoveries[0].formatted.alreadyRecoveredAmount).toBe('0.00');
    expect(ok.advanceRecoveries[0].formatted.remainingRecoverableAfter).toBe('0.00');

    // Verify voucher-total guard rejects if total prior recoveries exceed voucher capacity
    const overRecoveredTx = createMockTx({
      vouchers: { [VOUCHER_1_ID]: multiLineVoucher },
      priorRecoveries: [
        {
          companyId: COMPANY_ID,
          paymentVoucherId: VOUCHER_1_ID,
          advanceLedgerId: LEDGER_ADV_E2_ID,
          employeeId: EMP_E2_ID,
          finalSettlementId: 'e2-settlement',
          recoveryAmount: new Decimal('900.0000'),
          settlementStatus: FinalSettlementStatus.POSTED,
        },
      ],
    });
    await expect(
      FinalSettlementCalculationService.calculate(
        adminActor,
        {
          employeeId: EMP_E1_ID,
          selectedAdvanceRecoveries: [{ paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '150.00' }],
        },
        overRecoveredTx
      )
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE' });
  });

  // 24. Determinism across repeated runs
  it('produces identical deterministic output across repeated executions', async () => {
    const revs = [
      makeRevision({
        id: 'rev-b',
        effectiveFrom: new Date('2025-06-11T00:00:00.000Z'),
        fixedSalary: new Decimal('4200'),
      }),
      makeRevision({
        id: 'rev-a',
        effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
        fixedSalary: new Decimal('3100'),
      }),
    ];
    const r1 = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      createMockTx({ revisions: revs })
    );
    const r2 = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      createMockTx({ revisions: [...revs].reverse() })
    );
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });

  // 25. Post-lastWorkingDate ledger warning & resignation-month payroll warning (real schema fields)
  it('emits audit warnings for post-lastWorkingDate ledger entries and resignation-month PAYROLL journals', async () => {
    const tx = createMockTx({
      journalLines: [
        {
          id: 'jl-payroll-key',
          companyId: COMPANY_ID,
          lineNumber: 1,
          debit: new Decimal('0.00'),
          credit: new Decimal('100.00'),
          journal: {
            id: 'j-p',
            companyId: COMPANY_ID,
            voucherNumber: 'JV-PR-01',
            idempotencyKey: 'PAYROLL-2025-06-E1',
            entryDate: new Date('2025-06-25T00:00:00.000Z'),
            status: 'POSTED',
            reversalOfId: null,
            createdAt: new Date('2025-06-25T00:00:00.000Z'),
            payslips: [{ id: 'ps-june' }],
          },
        },
      ],
    });
    const res = await FinalSettlementCalculationService.calculate(
      adminActor,
      { employeeId: EMP_E1_ID, calculatedAt: FIXED_CALC_TIME },
      tx
    );
    expect(res.ledgerSnapshot.postLastWorkingDateJournalLineCount).toBe(1);
    expect(res.warnings.some((w) => w.includes('after lastWorkingDate'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('POSTED PAYROLL journal entry'))).toBe(true);
  });

  // 26. HIGH-01 regression: deadlock-free lock order (PaymentVoucher sorted -> Employee -> AccountLedger)
  it('acquires FOR SHARE locks in canonical order: PaymentVoucher (sorted) -> Employee -> AccountLedger', async () => {
    const voucherA = {
      id: VOUCHER_1_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-A',
      voucherDate: new Date('2025-05-01T00:00:00.000Z'),
      category: 'EMPLOYEE_ADVANCE',
      status: 'POSTED',
      amount: new Decimal('200.0000'),
      paidToLedger: null,
      advanceLedger: {
        id: LEDGER_ADV_E1_ID,
        name: 'E1 Advance',
        employeeId: EMP_E1_ID,
        paymentClassification: 'EMPLOYEE_ADVANCE',
      },
      lines: [],
    };
    const voucherB = {
      ...voucherA,
      id: VOUCHER_2_ID,
      voucherNumber: 'PV-B',
    };
    const lockEvents: string[] = [];
    const tx = createMockTx({
      vouchers: { [VOUCHER_1_ID]: voucherA, [VOUCHER_2_ID]: voucherB },
    });
    tx.$queryRaw = vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join('?');
      lockEvents.push(`${sql.trim()}|${values.join(',')}`);
      return [{ id: 'locked' }];
    });

    await FinalSettlementCalculationService.calculate(
      adminActor,
      {
        employeeId: EMP_E1_ID,
        calculatedAt: FIXED_CALC_TIME,
        selectedAdvanceRecoveries: [
          { paymentVoucherId: VOUCHER_2_ID, recoveryAmount: '100.00' },
          { paymentVoucherId: VOUCHER_1_ID, recoveryAmount: '100.00' },
        ],
      },
      tx
    );

    expect(lockEvents).toHaveLength(4);
    expect(lockEvents[0]).toContain('"PaymentVoucher"');
    expect(lockEvents[0]).toContain(VOUCHER_1_ID);
    expect(lockEvents[1]).toContain('"PaymentVoucher"');
    expect(lockEvents[1]).toContain(VOUCHER_2_ID);
    expect(lockEvents[2]).toContain('"Employee"');
    expect(lockEvents[2]).toContain(EMP_E1_ID);
    expect(lockEvents[3]).toContain('"AccountLedger"');
    expect(lockEvents[3]).toContain(LEDGER_E1_ID);
  });

  // 27. HIGH-01 regression: retries transient PostgreSQL 40P01 and 40001 errors at outer RepeatableRead boundary
  it('retries transient PostgreSQL 40P01 and 40001 errors at the outer RepeatableRead transaction boundary', async () => {
    const tx = createMockTx();
    let attempts = 0;
    const txSpy = vi
      .spyOn(prisma as any, '$transaction')
      .mockImplementation(async (fn: any, options: any) => {
        expect(options).toEqual({ isolationLevel: 'RepeatableRead' });
        attempts += 1;
        if (attempts === 1) {
          const err: any = new Error('deadlock detected');
          err.code = '40P01';
          throw err;
        }
        if (attempts === 2) {
          const err: any = new Error('could not serialize access due to concurrent update');
          err.code = '40001';
          throw err;
        }
        return fn(tx);
      });

    const res = await FinalSettlementCalculationService.calculate(adminActor, {
      employeeId: EMP_E1_ID,
      calculatedAt: FIXED_CALC_TIME,
    });

    expect(txSpy).toHaveBeenCalledTimes(3);
    expect(res.formatted.netSettlementAmount).toBe('1500.00');
  });
});
