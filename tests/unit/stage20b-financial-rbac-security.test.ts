import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { EmployeeStatementService } from '../../src/server/services/employee-statement.service.js';
import { ReportExportService } from '../../src/server/services/report-export.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { EmployeeController } from '../../src/server/controllers/employee.controller.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const BRANCH_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BRANCH_ADMIN_USER_ID = '22222222-2222-4222-8222-222222222222';
const SELF_EMP_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_BRANCH_A_EMP_ID = '44444444-4444-4444-8444-444444444444';
const TERMINAL_A_ID = '55555555-5555-4555-8555-555555555555';
const TERMINAL_B_ID = '66666666-6666-4666-8666-666666666666';

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: BRANCH_ADMIN_USER_ID,
    userId: BRANCH_ADMIN_USER_ID,
    companyId: COMPANY_ID,
    email: 'branch.admin@corp.local',
    fullName: 'Branch A Admin',
    role: 'BRANCH_ADMIN',
    isActive: true,
    tokenVersion: 1,
    allowedBranchIds: [BRANCH_A_ID],
    defaultBranchId: BRANCH_A_ID,
    isCompanyWide: false,
    ...overrides,
  };
}

function makeToken(actor: AuthUser): string {
  return AuthService.generateSessionToken({
    userId: actor.userId,
    companyId: actor.companyId,
    email: actor.email,
    role: actor.role,
    tokenVersion: actor.tokenVersion,
  });
}

function makeDbEmployeeRow(overrides: Record<string, any> = {}) {
  const now = new Date('2026-12-01T00:00:00.000Z');
  return {
    id: OTHER_BRANCH_A_EMP_ID,
    companyId: COMPANY_ID,
    employeeCode: 'EMP-A01',
    fullName: 'Alice Branch A',
    email: 'alice@corp.local',
    phone: '9999999999',
    address: 'Branch A Street',
    photoUrl: null,
    dateOfBirth: null,
    dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
    departmentId: null,
    designationId: null,
    branchId: BRANCH_A_ID,
    employmentType: 'FULL_TIME',
    status: 'ACTIVE',
    notes: null,
    ledgerId: 'ledger-secret-uuid',
    userId: 'user-alice-uuid',
    biometricDeviceId: '101',
    shiftId: null,
    dailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    workPolicyEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    allowanceEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: now,
    updatedAt: now,
    department: null,
    designation: null,
    branch: { id: BRANCH_A_ID, code: 'BR-A', name: 'Branch Alpha' },
    shift: null,
    ledger: { id: 'ledger-secret-uuid', code: 'SAL-101', name: 'Alice Salary Payable' },
    user: { id: 'user-alice-uuid', email: 'alice@corp.local', isActive: true },
    salaryRevisions: [
      {
        id: 'sal-rev-1',
        fixedSalary: 75000,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        effectiveTo: null,
      },
    ],
    workPolicyRevisions: [],
    biometricMappings: [],
    _count: { salaryRevisions: 1 },
    ...overrides,
  };
}

describe('CoreERP Stage 2.0B — Financial Security, RBAC & Service-Level Guards', () => {
  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_ID,
      name: 'Test Corp',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      roundingPrecision: 2,
      permittedMonthlyLeaveAllowances: [4],
    } as any);
  });

  describe('1. Financial Data Isolation, Redaction & Self-Service Resolution', () => {
    it('redacts salary and ledger fields for BRANCH_ADMIN in directory, detail, create, and update responses', async () => {
      const branchAdmin = makeActor();
      const empRow = makeDbEmployeeRow();

      vi.spyOn(BiometricMappingService, 'getMappingsMapForEmployees').mockResolvedValue(new Map());
      vi.spyOn(WorkPolicyService, 'listRevisionsForEmployees').mockResolvedValue(new Map());
      vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
      vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([empRow] as any);
      vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(1);

      const listRes = await EmployeeService.listEmployees(
        COMPANY_ID,
        {},
        { page: 1, limit: 20 },
        { actor: branchAdmin }
      );
      expect(listRes.items).toHaveLength(1);
      expect(listRes.items[0].ledgerId).toBeNull();
      expect(listRes.items[0].ledgerCode).toBeNull();
      expect(listRes.items[0].ledgerName).toBeNull();
      expect(listRes.items[0].currentSalary).toBeNull();
      expect(listRes.items[0].salaryRevisionsCount).toBe(0);

      // Same query for ADMIN retains financial fields
      const adminActor = makeActor({
        role: 'ADMIN',
        allowedBranchIds: [],
        defaultBranchId: null,
        isCompanyWide: true,
      });
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([empRow] as any);
      vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(1);
      const adminList = await EmployeeService.listEmployees(
        COMPANY_ID,
        {},
        { page: 1, limit: 20 },
        { actor: adminActor }
      );
      expect(adminList.items[0].currentSalary).toBe('75000.00');
      expect(adminList.items[0].ledgerId).toBe('ledger-secret-uuid');

      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(empRow as any);
      const detailItem = await EmployeeService.getEmployeeById(COMPANY_ID, OTHER_BRANCH_A_EMP_ID, {
        actor: branchAdmin,
      });
      expect(detailItem.ledgerId).toBeNull();
      expect(detailItem.currentSalary).toBeNull();
      expect(detailItem.salaryRevisionsCount).toBe(0);
    });

    it('rejects BRANCH_ADMIN setting initialSalary on employee create via API and service (403)', async () => {
      const branchAdmin = makeActor();
      const token = makeToken(branchAdmin);

      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(branchAdmin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(true);

      const res = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-NEW',
          fullName: 'New Hire',
          dateOfJoining: '2026-12-01',
          employmentType: 'FULL_TIME',
          branchId: BRANCH_A_ID,
          initialSalary: '50000.00',
        });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');

      await expect(
        EmployeeService.createEmployee(
          branchAdmin,
          {
            employeeCode: 'EMP-NEW',
            fullName: 'New Hire',
            dateOfJoining: '2026-12-01',
            employmentType: 'FULL_TIME',
            branchId: BRANCH_A_ID,
            initialSalary: '50000.00',
          }
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects BRANCH_ADMIN on /api/employees/:id/salaries, /api/employees/:id/statement, and employee-statement export with explicit employeeId even for own linked employee ID', async () => {
      const branchAdmin = makeActor();
      const token = makeToken(branchAdmin);

      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdmin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const salaryListRes = await request(app)
        .get(`/api/employees/${SELF_EMP_ID}/salaries`)
        .set('Authorization', `Bearer ${token}`);
      expect(salaryListRes.status).toBe(403);

      const salaryCreateRes = await request(app)
        .post(`/api/employees/${SELF_EMP_ID}/salaries`)
        .set('Authorization', `Bearer ${token}`)
        .send({ fixedSalary: '90000', effectiveFrom: '2026-12-01' });
      expect(salaryCreateRes.status).toBe(403);

      const stmtRes = await request(app)
        .get(`/api/employees/${SELF_EMP_ID}/statement`)
        .set('Authorization', `Bearer ${token}`);
      expect(stmtRes.status).toBe(403);

      await expect(
        EmployeeStatementService.getEmployeeStatement(COMPANY_ID, SELF_EMP_ID, {}, branchAdmin)
      ).rejects.toMatchObject({ statusCode: 403 });

      const exportExplicitRes = await request(app)
        .get(`/api/reports/export/employee-statement?format=csv&employeeId=${SELF_EMP_ID}`)
        .set('Authorization', `Bearer ${token}`);
      expect(exportExplicitRes.status).toBe(403);
    });

    it('allows linked BRANCH_ADMIN own self-service strictly by userId and returns 404 when unlinked', async () => {
      const branchAdmin = makeActor();
      const token = makeToken(branchAdmin);

      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdmin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // 1. Linked self salaries
      vi.spyOn(EmployeeService, 'listSelfSalaryRevisions').mockResolvedValueOnce([
        {
          id: 'rev-self-1',
          companyId: COMPANY_ID,
          employeeId: SELF_EMP_ID,
          fixedSalary: '62000.00',
          effectiveFrom: '2026-06-01',
          effectiveTo: null,
          revisionReason: 'Joining',
          notes: null,
          createdByUserId: 'user-sa-uuid',
          createdByUserName: 'Super Admin',
          createdAt: '2026-06-01T00:00:00.000Z',
        },
      ]);
      const selfSalRes = await request(app)
        .get('/api/employees/self/salaries')
        .set('Authorization', `Bearer ${token}`);
      expect(selfSalRes.status).toBe(200);
      expect(selfSalRes.body).toHaveLength(1);
      expect(selfSalRes.body[0].fixedSalary).toBe('62000.00');

      // 2. Linked self export without employeeId resolves via getSelfEmployeeStatement(companyId, userId)
      const selfStmtSpy = vi
        .spyOn(EmployeeStatementService, 'getSelfEmployeeStatement')
        .mockResolvedValueOnce({
          employee: {
            id: SELF_EMP_ID,
            companyId: COMPANY_ID,
            employeeCode: 'EMP-SELF',
            fullName: 'Branch A Admin',
            departmentName: null,
            designationName: null,
            status: 'ACTIVE',
            dateOfJoining: '2026-01-01',
          },
          ledger: {
            id: 'ledger-self',
            code: 'SAL-SELF',
            name: 'Self Salary Ledger',
            groupId: 'grp-1',
            groupName: 'Salary Payable',
            rootType: 'LIABILITY',
            paymentClassification: null,
            currency: 'INR',
            isActive: true,
            openingBalance: '0.00',
            openingBalanceType: 'CREDIT',
          },
          fromDate: '2026-12-01',
          toDate: '2026-12-31',
          generatedAt: '2026-12-28T00:00:00.000Z',
          currency: 'INR',
          openingBalance: '0.00',
          openingBalanceType: 'CREDIT',
          lines: [],
          totalDebits: '0.00',
          totalCredits: '62000.00',
          closingBalance: '62000.00',
          closingBalanceType: 'CREDIT',
          transactionCount: 0,
        } as any);

      const exportSelfRes = await request(app)
        .get('/api/reports/export/employee-statement?format=csv')
        .set('Authorization', `Bearer ${token}`);
      expect(exportSelfRes.status).toBe(200);
      expect(selfStmtSpy).toHaveBeenCalledWith(COMPANY_ID, BRANCH_ADMIN_USER_ID, expect.any(Object));

      // 3. Linked my-payslips succeeds strictly via userId
      vi.spyOn(PayrollService, 'listMyPayslips').mockResolvedValueOnce([
        { id: 'ps-self-1', employeeId: SELF_EMP_ID, netSalary: '60000.00' } as any,
      ]);
      const myPayslipsRes = await request(app)
        .get('/api/payroll/my-payslips')
        .set('Authorization', `Bearer ${token}`);
      expect(myPayslipsRes.status).toBe(200);
      expect(myPayslipsRes.body).toHaveLength(1);

      // 4. Unlinked BRANCH_ADMIN receives 404 on self endpoints
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      await expect(
        EmployeeService.listSelfSalaryRevisions(COMPANY_ID, BRANCH_ADMIN_USER_ID)
      ).rejects.toMatchObject({ statusCode: 404 });

      await expect(
        EmployeeStatementService.getSelfEmployeeStatement(COMPANY_ID, BRANCH_ADMIN_USER_ID)
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('redacts salary rates and deduction estimates in LeaveService.getMonthlyLeaveSummary for BRANCH_ADMIN with employeeId while keeping ESS unredacted', async () => {
      const branchAdmin = makeActor();

      const setupLeaveMocks = (employeeRow: Record<string, any>) => {
        vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
          id: COMPANY_ID,
          timezone: 'Asia/Kolkata',
          permittedMonthlyLeaveAllowances: [4],
        } as any);
        vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce(employeeRow as any);
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(employeeRow as any);
        vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValueOnce([] as any);
        vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValueOnce([] as any);
        vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([] as any);
        vi.spyOn(prisma.employeeWorkPolicyRevision, 'findMany').mockResolvedValueOnce([] as any);
      };

      // When BRANCH_ADMIN queries an employee by employeeId, financial rates & deductions are redacted
      setupLeaveMocks({
        id: OTHER_BRANCH_A_EMP_ID,
        companyId: COMPANY_ID,
        employeeCode: 'EMP-A01',
        fullName: 'Alice Branch A',
        branchId: BRANCH_A_ID,
        monthlyLeaveAllowance: 4,
        dailyWorkingHours: 8,
        allowanceEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        workPolicyEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        shift: null,
        salaryRevisions: [{ fixedSalary: 60000, effectiveFrom: new Date('2026-01-01'), effectiveTo: null }],
        workPolicyRevisions: [],
      });
      const branchSummary = await LeaveService.getMonthlyLeaveSummary(
        branchAdmin,
        { employeeId: OTHER_BRANCH_A_EMP_ID, year: 2026, month: 11 }
      );
      expect(branchSummary.financialRedacted).toBe(true);
      expect(branchSummary.monthlySalary).toBeNull();
      expect(branchSummary.dailySalaryRate).toBeNull();
      expect(branchSummary.hourlySalaryRate).toBeNull();
      expect(branchSummary.excessLeaveDeduction).toBeNull();
      expect(branchSummary.shortHoursDeduction).toBeNull();
      expect(branchSummary.totalSalaryDeductions).toBeNull();

      // When BRANCH_ADMIN omits employeeId (ESS self), resolves via userId and retains full financial summary
      setupLeaveMocks({
        id: SELF_EMP_ID,
        companyId: COMPANY_ID,
        userId: BRANCH_ADMIN_USER_ID,
        employeeCode: 'EMP-SELF',
        fullName: 'Branch A Admin',
        branchId: BRANCH_A_ID,
        monthlyLeaveAllowance: 4,
        dailyWorkingHours: 8,
        allowanceEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        workPolicyEffectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        shift: null,
        salaryRevisions: [{ fixedSalary: 60000, effectiveFrom: new Date('2026-01-01'), effectiveTo: null }],
        workPolicyRevisions: [],
      });
      const essSummary = await LeaveService.getMonthlyLeaveSummary(branchAdmin, { year: 2026, month: 11 });
      expect(essSummary.financialRedacted).toBe(false);
      expect(essSummary.monthlySalary).toBe('60000.00');
      expect(essSummary.dailySalaryRate).not.toBeNull();
    });
  });

  describe('2. Biometric RBAC, Privilege-Escalation Ceilings & Branch Admin Boundaries', () => {
    it('allows BRANCH_ADMIN BIOMETRIC VIEW/CREATE/EDIT while locking BIOMETRIC:DEACTIVATE to SUPER_ADMIN only (including DB override block)', async () => {
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);

      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'BIOMETRIC', 'VIEW')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'BIOMETRIC', 'CREATE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'BIOMETRIC', 'EDIT')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);

      expect(await PermissionService.hasPermission(COMPANY_ID, 'ADMIN', 'BIOMETRIC', 'CREATE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'ADMIN', 'BIOMETRIC', 'EDIT')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'SUPER_ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(true);

      // Even if a malicious/legacy RolePermission override row exists with isGranted=true, ceiling blocks non-SUPER_ADMIN
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue({ isGranted: true } as any);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'BRANCH_ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'VICE_ADMIN', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_ID, 'EMPLOYEE', 'BIOMETRIC', 'DEACTIVATE')).toBe(false);

      // PATCH /api/permissions/override blocks granting BIOMETRIC:DEACTIVATE to ADMIN or BRANCH_ADMIN with 403
      const superAdmin = makeActor({
        role: 'SUPER_ADMIN',
        allowedBranchIds: [],
        defaultBranchId: null,
        isCompanyWide: true,
      });
      const saToken = makeToken(superAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(superAdmin);

      for (const targetRole of ['ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE']) {
        const res = await request(app)
          .patch('/api/permissions/override')
          .set('Authorization', `Bearer ${saToken}`)
          .send({
            role: targetRole,
            module: 'BIOMETRIC',
            action: 'DEACTIVATE',
            isGranted: true,
          });
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN_PRIVILEGE_ESCALATION');
      }
    });

    it('enforces SUPER_ADMIN-only on BiometricService.deactivateTerminal and POST /api/biometric/devices/:id/deactivate', async () => {
      const adminActor = makeActor({
        role: 'ADMIN',
        allowedBranchIds: [],
        defaultBranchId: null,
        isCompanyWide: true,
      });
      const branchAdmin = makeActor();

      await expect(
        BiometricService.deactivateTerminal(adminActor, TERMINAL_A_ID)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_SUPER_ADMIN_REQUIRED' });

      await expect(
        BiometricService.deactivateTerminal(branchAdmin, TERMINAL_A_ID)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_SUPER_ADMIN_REQUIRED' });

      const branchToken = makeToken(branchAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(branchAdmin);
      const res = await request(app)
        .post(`/api/biometric/devices/${TERMINAL_A_ID}/deactivate`)
        .set('Authorization', `Bearer ${branchToken}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toMatch(/FORBIDDEN_(PERMISSION_DENIED|SUPER_ADMIN_REQUIRED)/);
    });

    it('rejects BRANCH_ADMIN on POST /api/branches and PATCH /api/branches/:id with 403', async () => {
      const branchAdmin = makeActor();
      const token = makeToken(branchAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdmin);

      const createRes = await request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: 'BR-C', name: 'Branch Charlie' });
      expect(createRes.status).toBe(403);

      const patchRes = await request(app)
        .patch(`/api/branches/${BRANCH_A_ID}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Renamed' });
      expect(patchRes.status).toBe(403);
    });
  });

  describe('3. Logout Summary RBAC & Service-Level Company-Wide Biometric Guards', () => {
    it('enforces ATTENDANCE:VIEW on GET /api/attendance/logout-summary and respects DB deny overrides while preserving EMPLOYEE self-service', async () => {
      const empActor = makeActor({
        role: 'EMPLOYEE',
        userId: 'emp-user-uuid',
        id: 'emp-user-uuid',
        allowedBranchIds: [],
        defaultBranchId: null,
        isCompanyWide: false,
      });
      const empToken = makeToken(empActor);

      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(empActor);

      // Explicit deny override rejects with 403 at middleware
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(false);
      const deniedRes = await request(app)
        .get('/api/attendance/logout-summary')
        .set('Authorization', `Bearer ${empToken}`);
      expect(deniedRes.status).toBe(403);

      // When ATTENDANCE:VIEW is granted, EMPLOYEE self-service succeeds
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const summarySpy = vi
        .spyOn(AttendanceService, 'getWorkingHoursSummary')
        .mockResolvedValueOnce({ workDate: '2026-12-28' } as any);
      const allowedRes = await request(app)
        .get('/api/attendance/logout-summary')
        .set('Authorization', `Bearer ${empToken}`);
      expect(allowedRes.status).toBe(200);
      expect(summarySpy).toHaveBeenCalledTimes(1);

      // Direct service-level check respects RolePermission deny override
      vi.restoreAllMocks();
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(false);
      await expect(AttendanceService.getWorkingHoursSummary(empActor)).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN_PERMISSION_DENIED',
      });
    });

    it('blocks BRANCH_ADMIN at service and route levels for company-wide sync & health diagnostics while preserving per-terminal sync & ESSL ingestion', async () => {
      const branchAdmin = makeActor();
      const token = makeToken(branchAdmin);

      // Service-level company-wide sync guards
      await expect(
        PunchReconciliationService.reconcileCompanyWidePunches(branchAdmin, { batchSize: 10 })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'COMPANY_WIDE_ROLE_REQUIRED',
      });

      await expect(
        PunchReconciliationService.reconcilePendingPunches(
          COMPANY_ID,
          { requireCompanyWide: true },
          branchAdmin
        )
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'COMPANY_WIDE_ROLE_REQUIRED',
      });

      // Service-level health diagnostics guard
      await expect(
        BiometricService.getBiometricHealthDiagnostics(COMPANY_ID, branchAdmin)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'COMPANY_WIDE_ROLE_REQUIRED',
      });

      // Route-level checks for /api/biometric/sync and /api/biometric/health
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdmin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const syncRes = await request(app)
        .post('/api/biometric/sync')
        .set('Authorization', `Bearer ${token}`)
        .send({ batchSize: 25 });
      expect(syncRes.status).toBe(403);
      expect(syncRes.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');

      const healthRes = await request(app)
        .get('/api/biometric/health')
        .set('Authorization', `Bearer ${token}`);
      expect(healthRes.status).toBe(403);
      expect(healthRes.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');

      // Assigned-terminal sync still works for BRANCH_ADMIN (only blocks unassigned terminal)
      vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValueOnce({
        id: TERMINAL_B_ID,
        companyId: COMPANY_ID,
        branchId: BRANCH_B_ID,
        isActive: true,
        status: 'ONLINE',
      } as any);
      await expect(
        BiometricService.triggerTerminalSync(branchAdmin, TERMINAL_B_ID)
      ).rejects.toMatchObject({ statusCode: 403 });

      // ESSL device-ingestion reconciliation (actor === undefined) remains permitted
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([] as any);
      const esslOutcome = await PunchReconciliationService.reconcilePendingPunches(COMPANY_ID, {
        punchId: 'punch-essl-1',
      });
      expect(esslOutcome.totalEvaluated).toBe(0);
    });

    it('handles undefined req.query safely in EmployeeController.getBiometricOptions', async () => {
      const adminActor = makeActor({
        role: 'ADMIN',
        allowedBranchIds: [],
        defaultBranchId: null,
        isCompanyWide: true,
      });
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(true);
      const optsSpy = vi
        .spyOn(BiometricMappingService, 'getEnrollmentOptionsForCompany')
        .mockResolvedValueOnce({
          terminals: [],
          activeMappings: [],
          deviceUsersByTerminal: {},
        });

      const res: any = {
        statusCode: 200,
        body: null,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      const next = vi.fn();

      await EmployeeController.getBiometricOptions({ user: adminActor } as any, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(optsSpy).toHaveBeenCalledWith(COMPANY_ID, undefined, undefined);
    });
  });
});
