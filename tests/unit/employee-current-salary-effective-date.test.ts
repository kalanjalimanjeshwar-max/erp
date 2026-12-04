import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';

interface MockSalaryRevision {
  id: string;
  companyId: string;
  employeeId: string;
  fixedSalary: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  revisionReason: string | null;
  notes: string | null;
  createdByUserId: string;
  createdByUser: { fullName: string };
  createdAt: Date;
}

describe('D-5 Regression: Effective-As-Of-Today currentSalary Selection', () => {
  const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
  const EMP_ID = '22222222-2222-4222-8222-222222222222';
  const EMP_FUTURE_ONLY_ID = '33333333-3333-4333-8333-333333333333';
  const USER_ID = '44444444-4444-4444-8444-444444444444';
  const ADMIN_USER_ID = '55555555-5555-4555-8555-555555555555';

  let companyTimezone = 'UTC';
  let salaryRevisionsStore: MockSalaryRevision[];

  const baseEmployeeRows = [
    {
      id: EMP_ID,
      companyId: COMPANY_ID,
      employeeCode: 'EMP-100',
      fullName: 'Alice Current',
      email: 'alice@company.local',
      phone: null,
      address: null,
      photoUrl: null,
      dateOfBirth: null,
      dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
      departmentId: null,
      designationId: null,
      shiftId: null,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      employmentType: 'FULL_TIME',
      status: 'ACTIVE',
      notes: null,
      biometricDeviceId: null,
      userId: USER_ID,
      ledgerId: null,
      department: null,
      designation: null,
      shift: null,
      user: { email: 'alice@company.local', isActive: true },
      ledger: null,
      createdAt: new Date('2025-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    },
    {
      id: EMP_FUTURE_ONLY_ID,
      companyId: COMPANY_ID,
      employeeCode: 'EMP-200',
      fullName: 'Bob FutureOnly',
      email: 'bob@company.local',
      phone: null,
      address: null,
      photoUrl: null,
      dateOfBirth: null,
      dateOfJoining: new Date('2026-08-01T00:00:00.000Z'),
      departmentId: null,
      designationId: null,
      shiftId: null,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      employmentType: 'FULL_TIME',
      status: 'ACTIVE',
      notes: null,
      biometricDeviceId: null,
      userId: null,
      ledgerId: null,
      department: null,
      designation: null,
      shift: null,
      user: null,
      ledger: null,
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
      updatedAt: new Date('2026-06-01T00:00:00.000Z'),
    },
  ];

  function applySalaryRevisionInclude(employeeId: string, includeSpec: any) {
    const allForEmp = salaryRevisionsStore.filter((r) => r.employeeId === employeeId);
    const lteDate: Date | undefined = includeSpec?.salaryRevisions?.where?.effectiveFrom?.lte;
    const filtered = lteDate
      ? allForEmp.filter((r) => r.effectiveFrom.getTime() <= lteDate.getTime())
      : [...allForEmp];

    filtered.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
    const take = includeSpec?.salaryRevisions?.take ?? filtered.length;

    return {
      salaryRevisions: filtered.slice(0, take).map((r) => ({ fixedSalary: r.fixedSalary })),
      _count: { salaryRevisions: allForEmp.length },
    };
  }

  let findManySpy: any;
  let findUniqueSpy: any;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    companyTimezone = 'UTC';

    salaryRevisionsStore = [
      {
        id: 'rev-1',
        companyId: COMPANY_ID,
        employeeId: EMP_ID,
        fixedSalary: '3000.0000',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: new Date('2026-06-30T00:00:00.000Z'),
        revisionReason: 'Initial Salary',
        notes: null,
        createdByUserId: ADMIN_USER_ID,
        createdByUser: { fullName: 'Admin' },
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'rev-2',
        companyId: COMPANY_ID,
        employeeId: EMP_ID,
        fixedSalary: '5000.0000',
        effectiveFrom: new Date('2026-07-01T00:00:00.000Z'),
        effectiveTo: null,
        revisionReason: 'Scheduled Mid-Year Increment',
        notes: null,
        createdByUserId: ADMIN_USER_ID,
        createdByUser: { fullName: 'Admin' },
        createdAt: new Date('2026-06-15T00:00:00.000Z'),
      },
      {
        id: 'rev-future-only',
        companyId: COMPANY_ID,
        employeeId: EMP_FUTURE_ONLY_ID,
        fixedSalary: '4200.0000',
        effectiveFrom: new Date('2026-08-01T00:00:00.000Z'),
        effectiveTo: null,
        revisionReason: 'Future Joining Package',
        notes: null,
        createdByUserId: ADMIN_USER_ID,
        createdByUser: { fullName: 'Admin' },
        createdAt: new Date('2026-06-15T00:00:00.000Z'),
      },
    ];

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async () => ({
      timezone: companyTimezone,
    })) as any);
    vi.spyOn(BiometricMappingService, 'getMappingsMapForEmployees').mockResolvedValue(new Map());
    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployees').mockResolvedValue(new Map());
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);

    vi.spyOn(prisma.employee, 'count').mockResolvedValue(baseEmployeeRows.length);
    findManySpy = vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      return baseEmployeeRows.map((emp) => ({
        ...emp,
        ...applySalaryRevisionInclude(emp.id, args?.include),
      })) as any;
    }) as any);

    findUniqueSpy = vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const emp = baseEmployeeRows.find(
        (e) =>
          (args?.where?.id && e.id === args.where.id) ||
          (args?.where?.userId && e.userId === args.where.userId)
      );
      if (!emp) return null;
      return {
        ...emp,
        ...applySalaryRevisionInclude(emp.id, args?.include),
      } as any;
    }) as any);

    vi.spyOn(prisma.salaryRevision, 'findMany').mockImplementation((async (args: any) => {
      const targetEmpId = args?.where?.employeeId;
      return salaryRevisionsStore
        .filter((r) => r.employeeId === targetEmpId)
        .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime()) as any;
    }) as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1. returns current salary 3000.00 (not future 5000.00) across listEmployees, getEmployeeById, and getEmployeeForSelf before effective date', async () => {
    vi.setSystemTime(new Date('2026-06-20T12:00:00.000Z'));

    const listRes = await EmployeeService.listEmployees(COMPANY_ID);
    const aliceInList = listRes.items.find((e) => e.id === EMP_ID);
    const bobInList = listRes.items.find((e) => e.id === EMP_FUTURE_ONLY_ID);

    expect(aliceInList?.currentSalary).toBe('3000.00');
    expect(aliceInList?.salaryRevisionsCount).toBe(2);
    // Employee with only a future-dated revision must safely resolve null without inventing a salary
    expect(bobInList?.currentSalary).toBeNull();
    expect(bobInList?.salaryRevisionsCount).toBe(1);

    const byId = await EmployeeService.getEmployeeById(COMPANY_ID, EMP_ID);
    expect(byId.currentSalary).toBe('3000.00');
    expect(byId.salaryRevisionsCount).toBe(2);

    const selfProfile = await EmployeeService.getEmployeeForSelf(COMPANY_ID, USER_ID);
    expect(selfProfile.currentSalary).toBe('3000.00');
    expect(selfProfile.salaryRevisionsCount).toBe(2);

    // Confirm Prisma queries filtered by effectiveFrom <= 2026-06-20T00:00:00.000Z
    const expectedCutoff = new Date('2026-06-20T00:00:00.000Z');
    expect(findManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          salaryRevisions: expect.objectContaining({
            where: { effectiveFrom: { lte: expectedCutoff } },
          }),
        }),
      })
    );
    expect(findUniqueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          salaryRevisions: expect.objectContaining({
            where: { effectiveFrom: { lte: expectedCutoff } },
          }),
        }),
      })
    );
  });

  it('2. resolves currentSalary to 5000.00 on the future revision effective date across all three methods', async () => {
    vi.setSystemTime(new Date('2026-07-01T00:00:01.000Z'));

    const listRes = await EmployeeService.listEmployees(COMPANY_ID);
    expect(listRes.items.find((e) => e.id === EMP_ID)?.currentSalary).toBe('5000.00');

    const byId = await EmployeeService.getEmployeeById(COMPANY_ID, EMP_ID);
    expect(byId.currentSalary).toBe('5000.00');

    const selfProfile = await EmployeeService.getEmployeeForSelf(COMPANY_ID, USER_ID);
    expect(selfProfile.currentSalary).toBe('5000.00');
  });

  it('3. preserves both past/current and future-dated revisions in listSalaryRevisions history', async () => {
    vi.setSystemTime(new Date('2026-06-20T12:00:00.000Z'));

    const history = await EmployeeService.listSalaryRevisions(COMPANY_ID, EMP_ID);
    expect(history).toHaveLength(2);
    expect(history.map((r) => ({ effectiveFrom: r.effectiveFrom, fixedSalary: r.fixedSalary }))).toEqual([
      { effectiveFrom: '2026-07-01', fixedSalary: '5000.00' },
      { effectiveFrom: '2026-01-01', fixedSalary: '3000.00' },
    ]);
  });

  it('4. respects the company-configured timezone across a UTC midnight date boundary', async () => {
    // 2026-06-30T20:00:00.000Z:
    // - In UTC, local calendar date is 2026-06-30 -> currentSalary must be 3000.00
    // - In Asia/Kolkata (UTC+5:30), local calendar date is 2026-07-01 01:30 -> currentSalary must be 5000.00
    vi.setSystemTime(new Date('2026-06-30T20:00:00.000Z'));

    companyTimezone = 'UTC';
    const utcProfile = await EmployeeService.getEmployeeById(COMPANY_ID, EMP_ID);
    expect(utcProfile.currentSalary).toBe('3000.00');

    companyTimezone = 'Asia/Kolkata';
    const istProfile = await EmployeeService.getEmployeeById(COMPANY_ID, EMP_ID);
    expect(istProfile.currentSalary).toBe('5000.00');

    const istSelf = await EmployeeService.getEmployeeForSelf(COMPANY_ID, USER_ID);
    expect(istSelf.currentSalary).toBe('5000.00');

    const istList = await EmployeeService.listEmployees(COMPANY_ID);
    expect(istList.items.find((e) => e.id === EMP_ID)?.currentSalary).toBe('5000.00');
  });
});
