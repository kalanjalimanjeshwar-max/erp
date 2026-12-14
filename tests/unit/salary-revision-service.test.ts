import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

interface MockEmployeeRow {
  id: string;
  companyId: string;
  employeeCode: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  photoUrl: string | null;
  dateOfBirth: Date | null;
  dateOfJoining: Date;
  departmentId: string | null;
  designationId: string | null;
  shiftId: string | null;
  dailyWorkingHours: number | null;
  monthlyLeaveAllowance: number | null;
  employmentType: string;
  status: string;
  notes: string | null;
  biometricDeviceId: string | null;
  userId: string | null;
  ledgerId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MockSalaryRevisionRow {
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

describe('EmployeeService — Salary Revision Service & Route Regression Suite', () => {
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';
  const app = createApp();

  const adminA: AuthUser = {
    id: 'user-admin-a',
    userId: 'user-admin-a',
    companyId: companyA,
    email: 'admin@alpha.test',
    fullName: 'Alice Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeA: AuthUser = {
    id: 'user-emp-a',
    userId: 'user-emp-a',
    companyId: companyA,
    email: 'emp@alpha.test',
    fullName: 'Evan Employee',
    role: 'EMPLOYEE',
    isActive: true,
    tokenVersion: 1,
  };

  const adminB: AuthUser = {
    id: 'user-admin-b',
    userId: 'user-admin-b',
    companyId: companyB,
    email: 'admin@beta.test',
    fullName: 'Bob Beta Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  let employees: MockEmployeeRow[];
  let salaryRevisions: MockSalaryRevisionRow[];
  let revSeq: number;
  let empSeq: number;
  let auditLogSpy: ReturnType<typeof vi.spyOn>;
  let createJournalSpy: ReturnType<typeof vi.spyOn>;
  let journalEntryCreateSpy: ReturnType<typeof vi.spyOn>;

  const seedEmployee = (overrides: Partial<MockEmployeeRow> = {}): MockEmployeeRow => {
    const row: MockEmployeeRow = {
      id: overrides.id ?? `emp-${++empSeq}`,
      companyId: overrides.companyId ?? companyA,
      employeeCode: overrides.employeeCode ?? `EMP-${String(empSeq).padStart(3, '0')}`,
      fullName: overrides.fullName ?? 'Priya Sharma',
      email: overrides.email ?? 'priya@alpha.test',
      phone: null,
      address: null,
      photoUrl: null,
      dateOfBirth: null,
      dateOfJoining: overrides.dateOfJoining ?? new Date('2026-01-01T00:00:00.000Z'),
      departmentId: null,
      designationId: null,
      shiftId: null,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      employmentType: 'FULL_TIME',
      status: 'ACTIVE',
      notes: null,
      biometricDeviceId: null,
      userId: overrides.userId ?? null,
      ledgerId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    employees.push(row);
    return row;
  };

  const seedSalaryRevision = (
    overrides: Omit<Partial<MockSalaryRevisionRow>, 'fixedSalary'> & {
      employeeId: string;
      fixedSalary: string | number | Decimal;
      effectiveFrom: Date;
    }
  ): MockSalaryRevisionRow => {
    const row: MockSalaryRevisionRow = {
      id: overrides.id ?? `sal-${++revSeq}`,
      companyId: overrides.companyId ?? companyA,
      employeeId: overrides.employeeId,
      fixedSalary: new Decimal(overrides.fixedSalary),
      effectiveFrom: overrides.effectiveFrom,
      effectiveTo: overrides.effectiveTo ?? null,
      revisionReason: overrides.revisionReason ?? 'Initial salary upon joining',
      notes: overrides.notes ?? null,
      createdByUserId: overrides.createdByUserId ?? adminA.id,
      createdByUser: overrides.createdByUser ?? { fullName: adminA.fullName },
      createdAt: overrides.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
    };
    salaryRevisions.push(row);
    return row;
  };

  const authenticateAs = (user: AuthUser) => {
    vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: user.id,
      email: user.email,
      companyId: user.companyId,
      role: user.role,
      tokenVersion: user.tokenVersion,
      exp: Date.now() + 60_000,
    });
    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(user);
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    employees = [];
    salaryRevisions = [];
    revSeq = 0;
    empSeq = 0;

    auditLogSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    createJournalSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
      id: 'unexpected-journal',
      voucherNumber: 'JV-UNEXPECTED',
    } as any);
    journalEntryCreateSpy = vi.spyOn(prisma.journalEntry, 'create').mockResolvedValue({} as any);

    vi.spyOn(CompanyService, 'getPermittedMonthlyLeaveAllowances').mockResolvedValue([2, 4]);
    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    vi.spyOn(WorkPolicyService, 'createInitialRevisionTx').mockResolvedValue(undefined as any);
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, _mod, _action) => {
      return role !== 'EMPLOYEE';
    });

    // Stateful Prisma mocks for employee & salaryRevision
    const buildEmployeeWithIncludes = (emp: MockEmployeeRow) => {
      const revs = salaryRevisions
        .filter((r) => r.employeeId === emp.id && r.companyId === emp.companyId)
        .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      return {
        ...emp,
        department: null,
        designation: null,
        shift: null,
        user: null,
        ledger: null,
        salaryRevisions: revs.slice(0, 1).map((r) => ({ fixedSalary: r.fixedSalary })),
        _count: { salaryRevisions: revs.length },
      };
    };

    const employeeFindUnique = vi.fn(async (args: any) => {
      const where = args?.where ?? {};
      let found: MockEmployeeRow | undefined;
      if (where.id) {
        found = employees.find((e) => e.id === where.id);
      } else if (where.companyId_employeeCode) {
        const { companyId, employeeCode } = where.companyId_employeeCode;
        found = employees.find((e) => e.companyId === companyId && e.employeeCode === employeeCode);
      } else if (where.userId) {
        found = employees.find((e) => e.userId === where.userId);
      }
      if (!found) return null;
      return args?.include ? buildEmployeeWithIncludes(found) : found;
    });

    const employeeCreate = vi.fn(async (args: any) => {
      const d = args.data;
      const created: MockEmployeeRow = {
        id: `emp-${++empSeq}`,
        companyId: d.companyId,
        employeeCode: d.employeeCode,
        fullName: d.fullName,
        email: d.email ?? null,
        phone: d.phone ?? null,
        address: d.address ?? null,
        photoUrl: d.photoUrl ?? null,
        dateOfBirth: d.dateOfBirth ?? null,
        dateOfJoining: d.dateOfJoining,
        departmentId: d.departmentId ?? null,
        designationId: d.designationId ?? null,
        shiftId: d.shiftId ?? null,
        dailyWorkingHours: d.dailyWorkingHours ?? null,
        monthlyLeaveAllowance: d.monthlyLeaveAllowance ?? null,
        employmentType: d.employmentType ?? 'FULL_TIME',
        status: d.status ?? 'ACTIVE',
        notes: d.notes ?? null,
        biometricDeviceId: d.biometricDeviceId ?? null,
        userId: null,
        ledgerId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      employees.push(created);
      return created;
    });

    const matchesSalaryWhere = (r: MockSalaryRevisionRow, where: any): boolean => {
      if (!where) return true;
      if (where.id && r.id !== where.id) return false;
      if (where.companyId && r.companyId !== where.companyId) return false;
      if (where.employeeId && r.employeeId !== where.employeeId) return false;
      if (where.effectiveFrom instanceof Date) {
        if (r.effectiveFrom.getTime() !== where.effectiveFrom.getTime()) return false;
      } else if (where.effectiveFrom && typeof where.effectiveFrom === 'object') {
        if (where.effectiveFrom.lt && !(r.effectiveFrom.getTime() < where.effectiveFrom.lt.getTime())) return false;
        if (where.effectiveFrom.lte && !(r.effectiveFrom.getTime() <= where.effectiveFrom.lte.getTime())) return false;
        if (where.effectiveFrom.gt && !(r.effectiveFrom.getTime() > where.effectiveFrom.gt.getTime())) return false;
        if (where.effectiveFrom.gte && !(r.effectiveFrom.getTime() >= where.effectiveFrom.gte.getTime())) return false;
      }
      if (Array.isArray(where.OR)) {
        const anyMatched = where.OR.some((clause: any) => {
          if (clause.effectiveTo === null) return r.effectiveTo === null;
          if (clause.effectiveTo?.gte instanceof Date) {
            return r.effectiveTo !== null && r.effectiveTo.getTime() >= clause.effectiveTo.gte.getTime();
          }
          return false;
        });
        if (!anyMatched) return false;
      }
      return true;
    };

    const salaryFindFirst = vi.fn(async (args: any) => {
      let filtered = salaryRevisions.filter((r) => matchesSalaryWhere(r, args?.where));
      if (args?.orderBy?.effectiveFrom === 'desc') {
        filtered = [...filtered].sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      } else if (args?.orderBy?.effectiveFrom === 'asc') {
        filtered = [...filtered].sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
      }
      return filtered[0] ?? null;
    });

    const salaryFindMany = vi.fn(async (args: any) => {
      const filtered = salaryRevisions.filter((r) => matchesSalaryWhere(r, args?.where));
      if (args?.orderBy?.effectiveFrom === 'desc') {
        filtered.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
      }
      return filtered;
    });

    const salaryCreate = vi.fn(async (args: any) => {
      const d = args.data;
      const created: MockSalaryRevisionRow = {
        id: `sal-${++revSeq}`,
        companyId: d.companyId,
        employeeId: d.employeeId,
        fixedSalary: new Decimal(d.fixedSalary),
        effectiveFrom: d.effectiveFrom,
        effectiveTo: d.effectiveTo ?? null,
        revisionReason: d.revisionReason ?? 'Salary Revision',
        notes: d.notes ?? null,
        createdByUserId: d.createdByUserId,
        createdByUser: { fullName: adminA.fullName },
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
      };
      salaryRevisions.push(created);
      return created;
    });

    const salaryUpdate = vi.fn(async (args: any) => {
      const row = salaryRevisions.find((r) => r.id === args.where.id);
      if (!row) throw new Error('SalaryRevision not found in mock store');
      if (args.data.effectiveTo !== undefined) {
        row.effectiveTo = args.data.effectiveTo;
      }
      return row;
    });

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation(employeeFindUnique as any);
    vi.spyOn(prisma.employee, 'create').mockImplementation(employeeCreate as any);
    vi.spyOn(prisma.employee, 'updateMany').mockImplementation((async (args: any) => {
      const emp = employees.find((e) => e.id === args?.where?.id && e.companyId === args?.where?.companyId);
      if (!emp) return { count: 0 };
      if (args?.data?.ledgerId !== undefined) emp.ledgerId = args.data.ledgerId;
      return { count: 1 };
    }) as any);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ id: companyA, currency: 'INR', timezone: 'UTC' } as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.accountGroup, 'count').mockResolvedValue(1);
    vi.spyOn(prisma.accountGroup, 'findMany').mockResolvedValue([
      { id: 'grp-emp-a', companyId: companyA, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY', isSystem: true },
    ] as any);
    vi.spyOn(prisma.accountLedger, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.accountLedger, 'create').mockImplementation((async ({ data }: any) => ({
      id: `ledger-${data.employeeId}`,
      ...data,
    })) as any);
    vi.spyOn(prisma, '$executeRawUnsafe').mockResolvedValue(0 as any);
    vi.spyOn(prisma.salaryRevision, 'findFirst').mockImplementation(salaryFindFirst as any);
    vi.spyOn(prisma.salaryRevision, 'findMany').mockImplementation(salaryFindMany as any);
    vi.spyOn(prisma.salaryRevision, 'create').mockImplementation(salaryCreate as any);
    vi.spyOn(prisma.salaryRevision, 'update').mockImplementation(salaryUpdate as any);

    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      return cb(prisma);
    }) as any);
  });

  // --------------------------------------------------------------------------
  // 1. Initial salary creation during employee registration
  // --------------------------------------------------------------------------
  describe('Initial Salary Registration via EmployeeService.createEmployee', () => {
    it('creates initial SalaryRevision using dateOfJoining as effectiveFrom, effectiveTo=null, exact fixedSalary, and zero accounting journals', async () => {
      const created = await EmployeeService.createEmployee(
        adminA,
        {
          employeeCode: 'EMP-101',
          fullName: 'Meera Nair',
          dateOfJoining: '2026-02-01',
          initialSalary: '4500.50',
          monthlyLeaveAllowance: 4,
        },
        'corr-emp-create-1'
      );

      expect(created.employeeCode).toBe('EMP-101');
      expect(created.currentSalary).toBe('4500.50');
      expect(created.salaryRevisionsCount).toBe(1);

      expect(salaryRevisions).toHaveLength(1);
      const initialRev = salaryRevisions[0];
      expect(initialRev.companyId).toBe(companyA);
      expect(initialRev.employeeId).toBe(created.id);
      expect(initialRev.effectiveFrom.toISOString().split('T')[0]).toBe('2026-02-01');
      expect(initialRev.effectiveTo).toBeNull();
      expect(initialRev.fixedSalary.equals(new Decimal('4500.50'))).toBe(true);
      expect(initialRev.revisionReason).toBe('Initial salary upon joining');

      // Critical accounting rule: registering an employee and initial salary creates ZERO journal entries
      expect(createJournalSpy).not.toHaveBeenCalled();
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();
    });

    it('rejects negative initialSalary during employee registration with 400', async () => {
      await expect(
        EmployeeService.createEmployee(adminA, {
          employeeCode: 'EMP-NEG',
          fullName: 'Negative Salary Candidate',
          dateOfJoining: '2026-02-01',
          initialSalary: '-100.00',
          monthlyLeaveAllowance: 4,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Initial salary cannot be negative/i),
      });

      expect(salaryRevisions).toHaveLength(0);
      expect(createJournalSpy).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // 2. Subsequent Salary Revisions via EmployeeService.createSalaryRevision
  // --------------------------------------------------------------------------
  describe('Subsequent Salary Revisions via EmployeeService.createSalaryRevision', () => {
    it('closes previous open revision at the preceding day, creates new revision, writes audit log, and creates no journal entries', async () => {
      const emp = seedEmployee({
        id: 'emp-rev-1',
        employeeCode: 'EMP-201',
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
      });
      const initialRev = seedSalaryRevision({
        id: 'sal-init-1',
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: null,
      });

      const created = await EmployeeService.createSalaryRevision(
        adminA,
        emp.id,
        {
          fixedSalary: '3750.25',
          effectiveFrom: '2026-07-01',
          revisionReason: 'Annual Increment',
          notes: 'FY2026 performance review',
        },
        'corr-sal-rev-1'
      );

      // New revision assertions
      expect(created.employeeId).toBe(emp.id);
      expect(created.companyId).toBe(companyA);
      expect(created.fixedSalary).toBe('3750.25');
      expect(created.effectiveFrom).toBe('2026-07-01');
      expect(created.effectiveTo).toBeNull();
      expect(created.revisionReason).toBe('Annual Increment');
      expect(created.notes).toBe('FY2026 performance review');

      // Previous open revision must be preserved and closed cleanly at 2026-06-30
      expect(salaryRevisions).toHaveLength(2);
      expect(initialRev.fixedSalary.equals(new Decimal('3000.00'))).toBe(true);
      expect(initialRev.effectiveFrom.toISOString().split('T')[0]).toBe('2026-01-01');
      expect(initialRev.effectiveTo?.toISOString().split('T')[0]).toBe('2026-06-30');

      // Audit log written
      expect(auditLogSpy).toHaveBeenCalledTimes(1);
      expect(auditLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: companyA,
          userId: adminA.id,
          action: 'SALARY_REVISION_CREATE',
          entity: 'SalaryRevision',
          entityId: created.id,
          correlationId: 'corr-sal-rev-1',
          details: expect.objectContaining({
            employeeId: emp.id,
            fixedSalary: '3750.25',
            effectiveFrom: '2026-07-01',
          }),
        })
      );

      // Zero accounting journals created during salary revision
      expect(createJournalSpy).not.toHaveBeenCalled();
      expect(journalEntryCreateSpy).not.toHaveBeenCalled();

      // Historical list returns both revisions ordered newest-first
      const history = await EmployeeService.listSalaryRevisions(companyA, emp.id);
      expect(history).toHaveLength(2);
      expect(history[0].effectiveFrom).toBe('2026-07-01');
      expect(history[0].fixedSalary).toBe('3750.25');
      expect(history[1].effectiveFrom).toBe('2026-01-01');
      expect(history[1].effectiveTo).toBe('2026-06-30');
      expect(history[1].fixedSalary).toBe('3000.00');
    });

    it('rejects negative fixedSalary with 400', async () => {
      const emp = seedEmployee({ id: 'emp-val-1' });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '-0.01',
          effectiveFrom: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Fixed monthly salary cannot be negative/i),
      });
    });

    it('rejects missing or invalid effectiveFrom date with 400', async () => {
      const emp = seedEmployee({ id: 'emp-val-2' });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '3500.00',
          effectiveFrom: '',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Effective date is required/i),
      });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '3500.00',
          effectiveFrom: 'not-a-valid-date',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Invalid effective date format/i),
      });
    });

    it('rejects effectiveFrom earlier than employee dateOfJoining with 400', async () => {
      const emp = seedEmployee({
        id: 'emp-val-3',
        dateOfJoining: new Date('2026-03-15T00:00:00.000Z'),
      });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '4000.00',
          effectiveFrom: '2026-03-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/cannot be earlier than employee date of joining/i),
      });
    });

    it('rejects effectiveTo equal to or earlier than effectiveFrom with 400', async () => {
      const emp = seedEmployee({ id: 'emp-val-4' });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '4000.00',
          effectiveFrom: '2026-06-01',
          effectiveTo: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Effective-to date must be strictly after effective-from date/i),
      });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '4000.00',
          effectiveFrom: '2026-06-15',
          effectiveTo: '2026-06-10',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/Effective-to date must be strictly after effective-from date/i),
      });
    });

    it('rejects duplicate effectiveFrom for the same employee with 409', async () => {
      const emp = seedEmployee({ id: 'emp-val-5' });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      });

      await expect(
        EmployeeService.createSalaryRevision(adminA, emp.id, {
          fixedSalary: '3200.00',
          effectiveFrom: '2026-01-01',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/salary revision already exists with effective date/i),
      });

      expect(salaryRevisions).toHaveLength(1);
    });

    it('rejects cross-tenant employee access on createSalaryRevision and listSalaryRevisions with 404', async () => {
      const empInCompanyA = seedEmployee({
        id: 'emp-tenant-a',
        companyId: companyA,
      });
      seedSalaryRevision({
        companyId: companyA,
        employeeId: empInCompanyA.id,
        fixedSalary: '5000.00',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      });

      await expect(
        EmployeeService.createSalaryRevision(adminB, empInCompanyA.id, {
          fixedSalary: '9000.00',
          effectiveFrom: '2026-06-01',
        })
      ).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringMatching(/Employee not found in this company/i),
      });

      await expect(
        EmployeeService.listSalaryRevisions(companyB, empInCompanyA.id)
      ).rejects.toMatchObject({
        statusCode: 404,
        message: expect.stringMatching(/Employee not found in this company/i),
      });

      expect(salaryRevisions).toHaveLength(1);
    });
  });

  // --------------------------------------------------------------------------
  // 3. Express API Route & Immutability Verification
  // --------------------------------------------------------------------------
  describe('Express API Route Enforcement & Append-Only Surface', () => {
    it('enforces authentication (401), blocks EMPLOYEE role (403), and allows authorized ADMIN (201) on POST /api/employees/:id/salaries', async () => {
      const emp = seedEmployee({ id: 'emp-api-1' });
      seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      });

      // Unauthenticated request -> 401
      const unauthRes = await request(app)
        .post(`/api/employees/${emp.id}/salaries`)
        .send({ fixedSalary: '3500.00', effectiveFrom: '2026-08-01' });
      expect(unauthRes.status).toBe(401);

      // EMPLOYEE role -> 403
      authenticateAs(employeeA);
      const empRes = await request(app)
        .post(`/api/employees/${emp.id}/salaries`)
        .set('Authorization', 'Bearer valid-emp-token')
        .send({ fixedSalary: '3500.00', effectiveFrom: '2026-08-01' });
      expect(empRes.status).toBe(403);

      // Authorized ADMIN -> 201
      authenticateAs(adminA);
      const adminRes = await request(app)
        .post(`/api/employees/${emp.id}/salaries`)
        .set('Authorization', 'Bearer valid-admin-token')
        .send({
          fixedSalary: '3500.00',
          effectiveFrom: '2026-08-01',
          revisionReason: 'Promotion',
        });
      expect(adminRes.status).toBe(201);
      expect(adminRes.body.fixedSalary).toBe('3500.00');
      expect(adminRes.body.effectiveFrom).toBe('2026-08-01');
      expect(adminRes.body.effectiveTo).toBeNull();
    });

    it('exposes no salary revision update or delete API endpoints (returns 404)', async () => {
      const emp = seedEmployee({ id: 'emp-api-2' });
      const rev = seedSalaryRevision({
        employeeId: emp.id,
        fixedSalary: '3000.00',
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      });

      authenticateAs(adminA);

      const patchItem = await request(app)
        .patch(`/api/employees/${emp.id}/salaries/${rev.id}`)
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ fixedSalary: '9999.00' });
      expect(patchItem.status).toBe(404);

      const putItem = await request(app)
        .put(`/api/employees/${emp.id}/salaries/${rev.id}`)
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ fixedSalary: '9999.00' });
      expect(putItem.status).toBe(404);

      const deleteItem = await request(app)
        .delete(`/api/employees/${emp.id}/salaries/${rev.id}`)
        .set('Authorization', 'Bearer valid-admin-token');
      expect(deleteItem.status).toBe(404);

      const patchCollection = await request(app)
        .patch(`/api/employees/${emp.id}/salaries`)
        .set('Authorization', 'Bearer valid-admin-token')
        .send({ fixedSalary: '9999.00' });
      expect(patchCollection.status).toBe(404);

      const deleteCollection = await request(app)
        .delete(`/api/employees/${emp.id}/salaries`)
        .set('Authorization', 'Bearer valid-admin-token');
      expect(deleteCollection.status).toBe(404);

      // Existing revision untouched
      expect(rev.fixedSalary.equals(new Decimal('3000.00'))).toBe(true);
    });
  });
});
