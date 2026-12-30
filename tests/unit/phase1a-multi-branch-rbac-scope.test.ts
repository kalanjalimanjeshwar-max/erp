import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { UserService } from '../../src/server/services/user.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { BranchScopePolicy, BranchScopeError } from '../../src/server/security/branch-scope.policy.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const BRANCH_C = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';

const USER_SUPER = '10000000-0000-4000-8000-000000000001';
const USER_ADMIN = '10000000-0000-4000-8000-000000000002';
const USER_VICE = '10000000-0000-4000-8000-000000000003';
const USER_EMP = '10000000-0000-4000-8000-000000000004';
const USER_BRANCH_ADMIN_1 = '10000000-0000-4000-8000-000000000010';
const USER_BRANCH_ADMIN_MULTI = '10000000-0000-4000-8000-000000000011';
const USER_BRANCH_ADMIN_NONE = '10000000-0000-4000-8000-000000000012';

const EMP_A_ID = '30000000-0000-4000-8000-000000000001';
const EMP_B_ID = '30000000-0000-4000-8000-000000000002';
const EMP_UNASSIGNED_ID = '30000000-0000-4000-8000-000000000003';

const TERM_A_ID = '40000000-0000-4000-8000-000000000001';
const TERM_B_ID = '40000000-0000-4000-8000-000000000002';

function makeDbUser(id: string, role: Role, email: string, companyId = COMPANY_A) {
  return {
    id,
    companyId,
    email,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
    lastLoginAt: new Date('2026-12-20T08:00:00.000Z'),
    failedLoginAttempts: 0,
    lockedUntil: null,
    passwordHash: '$2a$10$dummyhash',
    company: {
      id: companyId,
      code: 'NAMMA',
      name: 'NAMMA MEDIA',
      legalName: 'NAMMA MEDIA Pvt Ltd',
      taxId: null,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      logoUrl: null,
      address: null,
      phone: null,
      email: 'info@nammamedia.example',
      website: null,
      appHeaderTitle: 'NAMMA MEDIA',
    },
  };
}

function makeSessionToken(user: {
  id: string;
  companyId: string;
  email: string;
  role: Role;
  tokenVersion: number;
}): string {
  return AuthService.generateSessionToken({
    userId: user.id,
    companyId: user.companyId,
    email: user.email,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
}

function makeEmployeeRecord(id: string, branchId: string | null, code: string) {
  return {
    id,
    companyId: COMPANY_A,
    employeeCode: code,
    fullName: `Employee ${code}`,
    email: `${code.toLowerCase()}@nammamedia.example`,
    phone: '9876543210',
    address: null,
    photoUrl: null,
    dateOfBirth: null,
    dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
    departmentId: null,
    department: null,
    designationId: null,
    designation: null,
    branchId,
    branch: branchId ? { id: branchId, code: branchId === BRANCH_A ? 'BR-A' : 'BR-B', name: branchId === BRANCH_A ? 'Branch A' : 'Branch B' } : null,
    shiftId: null,
    shift: null,
    employmentType: 'FULL_TIME',
    status: 'ACTIVE',
    notes: null,
    biometricDeviceId: null,
    userId: null,
    user: null,
    ledgerId: null,
    ledger: null,
    dailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    salaryRevisions: [],
    _count: { salaryRevisions: 0 },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

describe('CoreERP Multi-Branch Phase 1A: BRANCH_ADMIN Role, UserBranchAccess, Session Resolution, and BranchScopePolicy', () => {
  const app = createApp();

  beforeEach(() => {
    installUnitPrismaGuard();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
      id: COMPANY_A,
      code: 'NAMMA',
      name: 'NAMMA MEDIA',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as never);
    vi.spyOn(CompanyService, 'getPermittedMonthlyLeaveAllowances').mockResolvedValue([4, 5, 6]);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('Asia/Kolkata');
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployees').mockResolvedValue(new Map());
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(BiometricMappingService, 'getMappingsMapForEmployees').mockResolvedValue(new Map());
    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_A,
      timezone: 'Asia/Kolkata',
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. Existing Role Compatibility
  // =========================================================================
  describe('1. Existing role compatibility (SUPER_ADMIN, ADMIN, VICE_ADMIN, EMPLOYEE)', () => {
    it('preserves company-wide access on /api/auth/me for SUPER_ADMIN, ADMIN, and VICE_ADMIN without querying UserBranchAccess', async () => {
      const ubaSpy = vi.spyOn(prisma.userBranchAccess, 'findMany');

      for (const [id, role, email] of [
        [USER_SUPER, 'SUPER_ADMIN', 'super@nammamedia.example'],
        [USER_ADMIN, 'ADMIN', 'admin@nammamedia.example'],
        [USER_VICE, 'VICE_ADMIN', 'vice@nammamedia.example'],
      ] as const) {
        const dbUser = makeDbUser(id, role, email);
        vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(dbUser as never);

        const res = await request(app)
          .get('/api/auth/me')
          .set('Authorization', `Bearer ${makeSessionToken(dbUser)}`);

        expect(res.status).toBe(200);
        expect(res.body.user.role).toBe(role);
        expect(res.body.user.isCompanyWide).toBe(true);
        expect(res.body.user.allowedBranchIds).toEqual([]);
        expect(res.body.user.defaultBranchId).toBeNull();
      }

      expect(ubaSpy).not.toHaveBeenCalled();
    });

    it('preserves EMPLOYEE self-service session and continues blocking directory/branches/online', async () => {
      const empUser = makeDbUser(USER_EMP, 'EMPLOYEE', 'emp@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(empUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([]);

      const token = makeSessionToken(empUser);

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.isCompanyWide).toBe(false);
      expect(meRes.body.user.allowedBranchIds).toEqual([]);
      expect(meRes.body.user.defaultBranchId).toBeNull();

      const empListRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${token}`);
      expect(empListRes.status).toBe(403);
      expect(empListRes.body.error.code).toBe('FORBIDDEN');

      const branchesRes = await request(app)
        .get('/api/branches')
        .set('Authorization', `Bearer ${token}`);
      expect(branchesRes.status).toBe(403);
      expect(branchesRes.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const onlineRes = await request(app)
        .get('/api/attendance/online')
        .set('Authorization', `Bearer ${token}`);
      expect(onlineRes.status).toBe(403);
      expect(onlineRes.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    });
  });

  // =========================================================================
  // 2. Single-branch and Multi-branch Assignments
  // =========================================================================
  describe('2. Single-branch and multi-branch assignments via AuthService & /api/auth/me', () => {
    it('resolves single-branch BRANCH_ADMIN on login and /api/auth/me strictly from DB', async () => {
      const branchAdmin = makeDbUser(
        USER_BRANCH_ADMIN_1,
        'BRANCH_ADMIN',
        'branch-a@nammamedia.example'
      );
      vi.spyOn(prisma.user, 'findMany').mockResolvedValueOnce([branchAdmin] as never);
      vi.spyOn(prisma.user, 'update').mockResolvedValueOnce(branchAdmin as never);
      vi.spyOn(bcrypt, 'compare').mockResolvedValueOnce(true as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const loginResult = await AuthService.login('branch-a@nammamedia.example', 'StrongPass123!');
      expect(loginResult.response.user.role).toBe('BRANCH_ADMIN');
      expect(loginResult.response.user.isCompanyWide).toBe(false);
      expect(loginResult.response.user.allowedBranchIds).toEqual([BRANCH_A]);
      expect(loginResult.response.user.defaultBranchId).toBe(BRANCH_A);

      vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(branchAdmin as never);
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${loginResult.sessionToken}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.user.isCompanyWide).toBe(false);
      expect(meRes.body.user.allowedBranchIds).toEqual([BRANCH_A]);
      expect(meRes.body.user.defaultBranchId).toBe(BRANCH_A);
    });

    it('resolves multi-branch BRANCH_ADMIN deterministically: honors isPrimary, deduplicates, and excludes inactive/cross-company rows', async () => {
      const multiAdmin = makeDbUser(
        USER_BRANCH_ADMIN_MULTI,
        'BRANCH_ADMIN',
        'multi-branch@nammamedia.example'
      );
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(multiAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValueOnce([
        // Non-primary created earlier
        {
          branchId: BRANCH_A,
          isPrimary: false,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
        // Primary branch created later -> MUST become defaultBranchId
        {
          branchId: BRANCH_B,
          isPrimary: true,
          createdAt: new Date('2026-12-05T00:00:00.000Z'),
          branch: { id: BRANCH_B, companyId: COMPANY_A, isActive: true },
        },
        // Duplicate of BRANCH_B -> MUST be deduplicated
        {
          branchId: BRANCH_B,
          isPrimary: false,
          createdAt: new Date('2026-12-06T00:00:00.000Z'),
          branch: { id: BRANCH_B, companyId: COMPANY_A, isActive: true },
        },
        // Deactivated branch -> MUST be excluded
        {
          branchId: BRANCH_C,
          isPrimary: true,
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          branch: { id: BRANCH_C, companyId: COMPANY_A, isActive: false },
        },
        // Cross-company branch row -> MUST be excluded
        {
          branchId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
          isPrimary: true,
          createdAt: new Date('2026-10-01T00:00:00.000Z'),
          branch: { id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4', companyId: COMPANY_B, isActive: true },
        },
      ] as never);

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${makeSessionToken(multiAdmin)}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.user.isCompanyWide).toBe(false);
      expect(meRes.body.user.allowedBranchIds).toEqual([BRANCH_B, BRANCH_A]);
      expect(meRes.body.user.defaultBranchId).toBe(BRANCH_B);
    });

    it('falls back deterministically to earliest created active branch when no isPrimary is flagged', async () => {
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValueOnce([
        {
          branchId: BRANCH_B,
          isPrimary: false,
          createdAt: new Date('2026-12-10T00:00:00.000Z'),
          branch: { id: BRANCH_B, companyId: COMPANY_A, isActive: true },
        },
        {
          branchId: BRANCH_A,
          isPrimary: false,
          createdAt: new Date('2026-12-02T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const ctx = await BranchScopePolicy.resolveUserBranchContextFromDb(
        COMPANY_A,
        USER_BRANCH_ADMIN_MULTI,
        'BRANCH_ADMIN'
      );

      expect(ctx.isCompanyWide).toBe(false);
      expect(ctx.allowedBranchIds).toEqual([BRANCH_A, BRANCH_B]);
      expect(ctx.defaultBranchId).toBe(BRANCH_A);
    });
  });

  // =========================================================================
  // 3. Unauthorized Cross-Branch Reads and Writes
  // =========================================================================
  describe('3. Unauthorized cross-branch reads and writes', () => {
    it('scopes GET /api/branches, GET /api/employees, GET /api/employees/:id, and blocks cross-branch & unassigned records', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(branchAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const token = makeSessionToken(branchAdmin);

      // GET /api/branches passes id: { in: [BRANCH_A] } and ignores includeInactive=true
      const branchFindManySpy = vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: BRANCH_A,
          companyId: COMPANY_A,
          code: 'BR-A',
          name: 'Branch A',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);

      const branchesRes = await request(app)
        .get('/api/branches?includeInactive=true')
        .set('Authorization', `Bearer ${token}`);

      expect(branchesRes.status).toBe(200);
      expect(branchesRes.body).toHaveLength(1);
      expect(branchesRes.body[0].id).toBe(BRANCH_A);
      expect(branchFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, isActive: true, id: { in: [BRANCH_A] } },
        })
      );

      // GET /api/employees clamps query strictly to BRANCH_A
      const empCountSpy = vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(1);
      const empFindManySpy = vi
        .spyOn(prisma.employee, 'findMany')
        .mockResolvedValueOnce([makeEmployeeRecord(EMP_A_ID, BRANCH_A, 'EMP-A1')] as never);

      const empListRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${token}`);

      expect(empListRes.status).toBe(200);
      expect(empCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, branchId: BRANCH_A },
      });
      expect(empFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, branchId: BRANCH_A },
        })
      );

      // GET /api/employees/:id allows in-scope employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(
        makeEmployeeRecord(EMP_A_ID, BRANCH_A, 'EMP-A1') as never
      );
      const empSelfBranchRes = await request(app)
        .get(`/api/employees/${EMP_A_ID}`)
        .set('Authorization', `Bearer ${token}`);
      expect(empSelfBranchRes.status).toBe(200);
      expect(empSelfBranchRes.body.id).toBe(EMP_A_ID);

      // GET /api/employees/:id denies other-branch employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(
        makeEmployeeRecord(EMP_B_ID, BRANCH_B, 'EMP-B1') as never
      );
      const empOtherBranchRes = await request(app)
        .get(`/api/employees/${EMP_B_ID}`)
        .set('Authorization', `Bearer ${token}`);
      expect(empOtherBranchRes.status).toBe(403);
      expect(empOtherBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // GET /api/employees/:id denies unassigned (branchId: null) employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(
        makeEmployeeRecord(EMP_UNASSIGNED_ID, null, 'EMP-U1') as never
      );
      const empUnassignedRes = await request(app)
        .get(`/api/employees/${EMP_UNASSIGNED_ID}`)
        .set('Authorization', `Bearer ${token}`);
      expect(empUnassignedRes.status).toBe(403);
      expect(empUnassignedRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
    });

    it('blocks cross-branch employee writes (POST/PATCH) and cross-branch biometric device reads/writes', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(branchAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const token = makeSessionToken(branchAdmin);
      const empCreateSpy = vi.spyOn(prisma.employee, 'create');

      // 1. POST /api/employees targeting unauthorized BRANCH_B -> 403 before DB create
      const crossCreateRes = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-CROSS-1',
          fullName: 'Cross Branch Attempt',
          dateOfJoining: '2026-12-01',
          branchId: BRANCH_B,
        });
      expect(crossCreateRes.status).toBe(403);
      expect(crossCreateRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
      expect(empCreateSpy).not.toHaveBeenCalled();

      // 2. POST /api/employees with branchId: null -> 403 (cannot create unassigned record)
      const nullCreateRes = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-NULL-1',
          fullName: 'Null Branch Attempt',
          dateOfJoining: '2026-12-01',
          branchId: null,
        });
      expect(nullCreateRes.status).toBe(403);
      expect(nullCreateRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
      expect(empCreateSpy).not.toHaveBeenCalled();

      // 3. PATCH /api/employees/:id for employee belonging to BRANCH_B -> 403
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(
        makeEmployeeRecord(EMP_B_ID, BRANCH_B, 'EMP-B1') as never
      );
      const empUpdateSpy = vi.spyOn(prisma.employee, 'update');
      const crossPatchRes = await request(app)
        .patch(`/api/employees/${EMP_B_ID}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ fullName: 'Hijacked Name' });
      expect(crossPatchRes.status).toBe(403);
      expect(crossPatchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
      expect(empUpdateSpy).not.toHaveBeenCalled();

      // 4. PATCH /api/employees/:id moving in-scope employee to unauthorized BRANCH_B -> 403
      const moveBranchRes = await request(app)
        .patch(`/api/employees/${EMP_A_ID}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ branchId: BRANCH_B });
      expect(moveBranchRes.status).toBe(403);
      expect(moveBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 5. GET /api/biometric/devices?branchId=BRANCH_B -> 403
      const devListCrossRes = await request(app)
        .get(`/api/biometric/devices?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${token}`);
      expect(devListCrossRes.status).toBe(403);
      expect(devListCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 6. PATCH /api/biometric/devices/:id for terminal in BRANCH_B -> 403
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce({
        id: TERM_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        name: 'Branch B Gate',
        isActive: true,
        status: 'ONLINE',
      } as never);
      const devPatchCrossRes = await request(app)
        .patch(`/api/biometric/devices/${TERM_B_ID}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Tampered Terminal' });
      expect(devPatchCrossRes.status).toBe(403);
      expect(devPatchCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
    });

    it('requires explicit branchId when multi-branch BRANCH_ADMIN creates a record without branchId, and allows { in: [...] } reads across assigned branches', async () => {
      const multiAdmin = makeDbUser(USER_BRANCH_ADMIN_MULTI, 'BRANCH_ADMIN', 'multi@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(multiAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
        {
          branchId: BRANCH_B,
          isPrimary: false,
          createdAt: new Date('2026-12-02T00:00:00.000Z'),
          branch: { id: BRANCH_B, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const token = makeSessionToken(multiAdmin);

      // List employees without branchId -> queries { in: [BRANCH_A, BRANCH_B] }
      const empCountSpy = vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(2);
      const empFindManySpy = vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        makeEmployeeRecord(EMP_A_ID, BRANCH_A, 'EMP-A1'),
        makeEmployeeRecord(EMP_B_ID, BRANCH_B, 'EMP-B1'),
      ] as never);

      const listRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${token}`);
      expect(listRes.status).toBe(200);
      expect(empCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, branchId: { in: [BRANCH_A, BRANCH_B] } },
      });
      expect(empFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, branchId: { in: [BRANCH_A, BRANCH_B] } },
        })
      );

      // Omitted branchId on create with multi-branch admin -> 400 BRANCH_ID_REQUIRED
      const missingBranchCreate = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-M1',
          fullName: 'Ambiguous Branch Employee',
          dateOfJoining: '2026-12-01',
        });
      expect(missingBranchCreate.status).toBe(400);
      expect(missingBranchCreate.body.error.code).toBe('BRANCH_ID_REQUIRED');

      // Unauthorized BRANCH_C on list -> 403
      const thirdBranchList = await request(app)
        .get(`/api/employees?branchId=${BRANCH_C}`)
        .set('Authorization', `Bearer ${token}`);
      expect(thirdBranchList.status).toBe(403);
      expect(thirdBranchList.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
    });

    it('clamps /api/attendance/online and /api/biometric/multi-branch/summary strictly to assigned branches', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(branchAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const token = makeSessionToken(branchAdmin);

      // Tampering ?branchId=ALL or ?branchId=BRANCH_B on /api/attendance/online -> 403
      const onlineAllRes = await request(app)
        .get('/api/attendance/online?branchId=ALL')
        .set('Authorization', `Bearer ${token}`);
      expect(onlineAllRes.status).toBe(403);
      expect(onlineAllRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const onlineCrossRes = await request(app)
        .get(`/api/attendance/online?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${token}`);
      expect(onlineCrossRes.status).toBe(403);
      expect(onlineCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Tampering ?branchId=ALL or ?branchId=BRANCH_B on /api/biometric/multi-branch/summary -> 403
      const summaryAllRes = await request(app)
        .get('/api/biometric/multi-branch/summary?branchId=ALL')
        .set('Authorization', `Bearer ${token}`);
      expect(summaryAllRes.status).toBe(403);
      expect(summaryAllRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const summaryCrossRes = await request(app)
        .get(`/api/biometric/multi-branch/summary?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${token}`);
      expect(summaryCrossRes.status).toBe(403);
      expect(summaryCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Allowed request on /api/biometric/multi-branch/summary strips BRANCH_B and UNASSIGNED data
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: BRANCH_A,
          companyId: COMPANY_A,
          code: 'BR-A',
          name: 'Branch A',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
        {
          id: BRANCH_B,
          companyId: COMPANY_A,
          code: 'BR-B',
          name: 'Branch B',
          city: 'Mumbai',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: false,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: TERM_A_ID,
          companyId: COMPANY_A,
          branchId: BRANCH_A,
          branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch A' },
          deviceSerialNumber: 'SN-A',
          name: 'Gate A',
          manufacturer: 'eSSL',
          terminalModel: 'eSSL-X2008',
          protocol: 'ZKTECO_TCP_4370',
          ipAddress: '192.168.1.10',
          port: 4370,
          location: 'Branch A',
          apiKeyPrefix: 'bio_live_a',
          status: 'ONLINE',
          lastHeartbeatAt: new Date(),
          lastSyncAt: new Date(),
          firmwareVersion: null,
          registeredByUserId: USER_SUPER,
          registeredByUser: { fullName: 'Super' },
          isActive: true,
          notes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: TERM_B_ID,
          companyId: COMPANY_A,
          branchId: BRANCH_B,
          branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch B' },
          deviceSerialNumber: 'SN-B',
          name: 'Gate B',
          manufacturer: 'eSSL',
          terminalModel: 'eSSL-X2008',
          protocol: 'ZKTECO_TCP_4370',
          ipAddress: '192.168.2.10',
          port: 4370,
          location: 'Branch B',
          apiKeyPrefix: 'bio_live_b',
          status: 'ONLINE',
          lastHeartbeatAt: new Date(),
          lastSyncAt: new Date(),
          firmwareVersion: null,
          registeredByUserId: USER_SUPER,
          registeredByUser: { fullName: 'Super' },
          isActive: true,
          notes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as never);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        { id: EMP_A_ID, branchId: BRANCH_A, shiftId: null, shift: null },
        { id: EMP_B_ID, branchId: BRANCH_B, shiftId: null, shift: null },
        { id: EMP_UNASSIGNED_ID, branchId: null, shiftId: null, shift: null },
      ] as never);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-19', '2026-12-20'],
        totalOnline: 2,
        items: [
          { employeeId: EMP_A_ID, branchId: BRANCH_A, fullName: 'Emp A' } as never,
          { employeeId: EMP_B_ID, branchId: BRANCH_B, fullName: 'Emp B' } as never,
        ],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });

      const summaryRes = await request(app)
        .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
        .set('Authorization', `Bearer ${token}`);

      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.branches.map((b: { id: string }) => b.id)).toEqual([BRANCH_A]);
      expect(summaryRes.body.devices.map((d: { id: string }) => d.id)).toEqual([TERM_A_ID]);
      expect(summaryRes.body.onlineEmployees.map((e: { employeeId: string }) => e.employeeId)).toEqual([
        EMP_A_ID,
      ]);
      expect(summaryRes.body.attendanceReports.map((r: { branchId: string }) => r.branchId)).toEqual([
        BRANCH_A,
      ]);
    });
  });

  // =========================================================================
  // 4. Client-Supplied branchId Tampering & Spoofed Branch Claims
  // =========================================================================
  describe('4. Client-supplied branchId tampering and spoofed branch permissions', () => {
    it('ignores spoofed client headers/body fields (isCompanyWide, allowedBranchIds, x-branch-scope) and rejects conflicting branchIds', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(branchAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const token = makeSessionToken(branchAdmin);

      // 1. Spoofed headers trying to escalate to BRANCH_B or company-wide
      const spoofHeaderRes = await request(app)
        .get(`/api/employees?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${token}`)
        .set('x-branch-scope', 'ALL')
        .set('x-allowed-branch-ids', `${BRANCH_A},${BRANCH_B}`)
        .set('x-is-company-wide', 'true');
      expect(spoofHeaderRes.status).toBe(403);
      expect(spoofHeaderRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 2. Spoofed body properties on POST /api/employees
      const spoofBodyRes = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-SPOOF',
          fullName: 'Spoofed Claims',
          dateOfJoining: '2026-12-01',
          branchId: BRANCH_B,
          isCompanyWide: true,
          allowedBranchIds: [BRANCH_A, BRANCH_B],
        });
      expect(spoofBodyRes.status).toBe(403);
      expect(spoofBodyRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 3. Conflicting branchId across query string and request body -> 400 BRANCH_ID_CONFLICT
      const conflictRes = await request(app)
        .post(`/api/employees?branchId=${BRANCH_A}`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-CONFLICT',
          fullName: 'Conflict Test',
          dateOfJoining: '2026-12-01',
          branchId: BRANCH_B,
        });
      expect(conflictRes.status).toBe(400);
      expect(conflictRes.body.error.code).toBe('BRANCH_ID_CONFLICT');

      // 4. Query parameter array pollution (?branchId=A&branchId=B) -> 400
      const pollutionRes = await request(app)
        .get(`/api/employees?branchId=${BRANCH_A}&branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${token}`);
      expect(pollutionRes.status).toBe(400);
      expect(pollutionRes.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('never honors forged isCompanyWide: true on a BRANCH_ADMIN or EMPLOYEE actor object', () => {
      const forgedBranchAdmin: AuthUser = {
        id: USER_BRANCH_ADMIN_1,
        userId: USER_BRANCH_ADMIN_1,
        companyId: COMPANY_A,
        email: 'ba1@nammamedia.example',
        fullName: 'Forged Branch Admin',
        role: 'BRANCH_ADMIN',
        isActive: true,
        tokenVersion: 1,
        isCompanyWide: true, // Forged escalation attempt!
        allowedBranchIds: [BRANCH_A],
        defaultBranchId: BRANCH_A,
      };

      const ctx = BranchScopePolicy.getActorBranchContext(forgedBranchAdmin);
      expect(ctx.isCompanyWide).toBe(false);
      expect(ctx.allowedBranchIds).toEqual([BRANCH_A]);

      expect(() => BranchScopePolicy.resolveReadScope(forgedBranchAdmin, 'ALL')).toThrowError(
        BranchScopeError
      );
      expect(() => BranchScopePolicy.resolveReadScope(forgedBranchAdmin, BRANCH_B)).toThrowError(
        BranchScopeError
      );
      expect(() =>
        BranchScopePolicy.assertCompanyWideOnly(forgedBranchAdmin, 'manage branches')
      ).toThrowError(BranchScopeError);
    });
  });

  // =========================================================================
  // 5. Missing or Revoked Branch Assignments (Fail Closed)
  // =========================================================================
  describe('5. Missing or revoked branch assignments fail closed', () => {
    it('fails closed (403 BRANCH_ACCESS_MISSING) when BRANCH_ADMIN has zero UserBranchAccess rows', async () => {
      const unassignedBranchAdmin = makeDbUser(
        USER_BRANCH_ADMIN_NONE,
        'BRANCH_ADMIN',
        'no-branch@nammamedia.example'
      );
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(unassignedBranchAdmin as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([]);

      const token = makeSessionToken(unassignedBranchAdmin);

      // /api/auth/me returns empty allowedBranchIds and isCompanyWide: false
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.isCompanyWide).toBe(false);
      expect(meRes.body.user.allowedBranchIds).toEqual([]);
      expect(meRes.body.user.defaultBranchId).toBeNull();

      // Every branch-scoped read/write endpoint MUST fail closed with 403 BRANCH_ACCESS_MISSING
      for (const path of [
        '/api/branches',
        '/api/employees',
        `/api/employees/${EMP_A_ID}`,
        '/api/attendance/online',
        '/api/biometric/devices',
        '/api/biometric/multi-branch/summary',
      ]) {
        const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('BRANCH_ACCESS_MISSING');
      }

      const createRes = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeCode: 'EMP-NO-BR',
          fullName: 'Blocked',
          dateOfJoining: '2026-12-01',
          branchId: BRANCH_A,
        });
      expect(createRes.status).toBe(403);
      expect(createRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');
    });

    it('fails closed when BRANCH_ADMIN only assigned branch is deactivated or DB throws unexpected error', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(branchAdmin as never);

      // Assigned branch deactivated -> excluded -> empty allowedBranchIds -> 403
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValueOnce([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: false },
        },
      ] as never);

      const deactivatedRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${makeSessionToken(branchAdmin)}`);
      expect(deactivatedRes.status).toBe(403);
      expect(deactivatedRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');

      // Unexpected non-connectivity error in userBranchAccess lookup -> fails closed (403)
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockRejectedValueOnce(
        new Error('Unexpected permission resolver failure')
      );
      const errRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${makeSessionToken(branchAdmin)}`);
      expect(errRes.status).toBe(403);
      expect(errRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');

      // Database connectivity error (P1001) -> propagates HTTP 503 DATABASE_UNREACHABLE (never silent fallback)
      const connErr = Object.assign(new Error("Can't reach database server"), { code: 'P1001' });
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockRejectedValueOnce(connErr);
      const dbDownRes = await request(app)
        .get('/api/employees')
        .set('Authorization', `Bearer ${makeSessionToken(branchAdmin)}`);
      expect(dbDownRes.status).toBe(503);
      expect(dbDownRes.body.error.code).toBe('DATABASE_UNREACHABLE');
    });
  });

  // =========================================================================
  // 6. Super Admin Company-Wide Access
  // =========================================================================
  describe('6. Super Admin company-wide access', () => {
    it('allows SUPER_ADMIN full company-wide reads, branch creation/updates, and cross-branch/unassigned access without UserBranchAccess rows', async () => {
      const superAdmin = makeDbUser(USER_SUPER, 'SUPER_ADMIN', 'super@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(superAdmin as never);
      const token = makeSessionToken(superAdmin);

      // Can query /api/employees?branchId=ALL
      const empCountSpy = vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(3);
      const empFindManySpy = vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        makeEmployeeRecord(EMP_A_ID, BRANCH_A, 'EMP-A1'),
        makeEmployeeRecord(EMP_B_ID, BRANCH_B, 'EMP-B1'),
        makeEmployeeRecord(EMP_UNASSIGNED_ID, null, 'EMP-U1'),
      ] as never);

      const allEmpRes = await request(app)
        .get('/api/employees?branchId=ALL')
        .set('Authorization', `Bearer ${token}`);
      expect(allEmpRes.status).toBe(200);
      expect(allEmpRes.body.total).toBe(3);
      expect(empCountSpy).toHaveBeenCalledWith({ where: { companyId: COMPANY_A } });
      expect(empFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { companyId: COMPANY_A } })
      );

      // Can access unassigned employee by ID
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce(
        makeEmployeeRecord(EMP_UNASSIGNED_ID, null, 'EMP-U1') as never
      );
      const unassignedRes = await request(app)
        .get(`/api/employees/${EMP_UNASSIGNED_ID}`)
        .set('Authorization', `Bearer ${token}`);
      expect(unassignedRes.status).toBe(200);

      // Can create a new branch
      vi.spyOn(prisma.branch, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn: any) =>
        fn({
          branch: {
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            create: vi.fn().mockResolvedValue({
              id: BRANCH_C,
              companyId: COMPANY_A,
              code: 'BR-C',
              name: 'Branch C',
              city: 'Chennai',
              timezone: 'Asia/Kolkata',
              address: null,
              isHeadquarters: false,
              isActive: true,
              createdAt: new Date('2026-12-20T00:00:00.000Z'),
            }),
          },
        })
      );

      const createBranchRes = await request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: 'BR-C', name: 'Branch C', city: 'Chennai', timezone: 'Asia/Kolkata' });
      expect(createBranchRes.status).toBe(201);
      expect(createBranchRes.body.code).toBe('BR-C');
    });
  });

  // =========================================================================
  // 7. Branch Admin Privilege Escalation Prevention
  // =========================================================================
  describe('7. Branch Admin privilege escalation prevention', () => {
    it('blocks BRANCH_ADMIN from assigning roles, modifying users, resetting passwords, or bypassing RBAC via DB overrides', async () => {
      // 1. PermissionService.canAssignRole denies ALL target roles for BRANCH_ADMIN
      for (const targetRole of ['SUPER_ADMIN', 'ADMIN', 'BRANCH_ADMIN', 'VICE_ADMIN', 'EMPLOYEE'] as Role[]) {
        expect(PermissionService.canAssignRole('BRANCH_ADMIN', targetRole)).toBe(false);
      }
      // Existing SUPER_ADMIN and ADMIN role assignment rules preserved (including BRANCH_ADMIN target)
      expect(PermissionService.canAssignRole('SUPER_ADMIN', 'BRANCH_ADMIN')).toBe(true);
      expect(PermissionService.canAssignRole('ADMIN', 'BRANCH_ADMIN')).toBe(true);
      expect(PermissionService.canAssignRole('ADMIN', 'SUPER_ADMIN')).toBe(false);

      // 2. Hard privilege-escalation ceiling blocks dangerous permissions EVEN WITH a DB override isGranted: true!
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue({ isGranted: true } as never);
      vi.spyOn(prisma.rolePermission, 'findMany').mockResolvedValue([
        { role: 'BRANCH_ADMIN', module: 'USER', action: 'CREATE', isGranted: true },
        { role: 'BRANCH_ADMIN', module: 'ROLE_PERMISSION', action: 'EDIT', isGranted: true },
        { role: 'BRANCH_ADMIN', module: 'COMPANY', action: 'EDIT', isGranted: true },
        { role: 'BRANCH_ADMIN', module: 'FISCAL_PERIOD', action: 'EDIT', isGranted: true },
        { role: 'BRANCH_ADMIN', module: 'AUDIT_LOG', action: 'VIEW', isGranted: true },
      ] as never);

      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'USER', 'CREATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'USER', 'VIEW')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'ROLE_PERMISSION', 'EDIT')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'ROLE_PERMISSION', 'VIEW')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'COMPANY', 'EDIT')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FISCAL_PERIOD', 'EDIT')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'AUDIT_LOG', 'VIEW')).toBe(false);

      const effPerms = await PermissionService.getEffectivePermissionsForRole(COMPANY_A, 'BRANCH_ADMIN');
      expect(effPerms.USER.CREATE).toBe(false);
      expect(effPerms.ROLE_PERMISSION.EDIT).toBe(false);
      expect(effPerms.COMPANY.EDIT).toBe(false);
      expect(effPerms.FISCAL_PERIOD.EDIT).toBe(false);
      expect(effPerms.AUDIT_LOG.VIEW).toBe(false);
      // Legitimate operational permissions remain granted
      expect(effPerms.EMPLOYEE.VIEW).toBe(true);
      expect(effPerms.ATTENDANCE.VIEW).toBe(true);
      expect(effPerms.BIOMETRIC.VIEW).toBe(true);

      // 3. Direct UserService calls from BRANCH_ADMIN are blocked with 403
      const branchAdminActor: AuthUser = {
        id: USER_BRANCH_ADMIN_1,
        userId: USER_BRANCH_ADMIN_1,
        companyId: COMPANY_A,
        email: 'ba1@nammamedia.example',
        fullName: 'Branch Admin',
        role: 'BRANCH_ADMIN',
        isActive: true,
        tokenVersion: 1,
        allowedBranchIds: [BRANCH_A],
        defaultBranchId: BRANCH_A,
        isCompanyWide: false,
      };

      await expect(
        UserService.createUser(branchAdminActor, {
          email: 'new-super@nammamedia.example',
          fullName: 'Escalated',
          password: 'Password123!',
          role: 'SUPER_ADMIN',
        })
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        UserService.updateUserRole(branchAdminActor, USER_BRANCH_ADMIN_1, 'SUPER_ADMIN')
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        UserService.updateUserStatus(branchAdminActor, USER_ADMIN, false)
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        UserService.resetUserPassword(branchAdminActor, USER_ADMIN, 'HackedPass123!')
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('blocks BRANCH_ADMIN on HTTP company-wide admin endpoints and prevents override API from granting escalation permissions to BRANCH_ADMIN', async () => {
      const branchAdmin = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      const superAdmin = makeDbUser(USER_SUPER, 'SUPER_ADMIN', 'super@nammamedia.example');

      vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === USER_SUPER) return superAdmin;
        if (args?.where?.id === USER_BRANCH_ADMIN_1) return branchAdmin;
        return null;
      }) as any);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);

      const baToken = makeSessionToken(branchAdmin);
      const superToken = makeSessionToken(superAdmin);

      // 1. BRANCH_ADMIN cannot create or update company branches
      const createBranchRes = await request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${baToken}`)
        .send({ code: 'BR-X', name: 'Rogue Branch' });
      expect(createBranchRes.status).toBe(403);

      const updateBranchRes = await request(app)
        .patch(`/api/branches/${BRANCH_A}`)
        .set('Authorization', `Bearer ${baToken}`)
        .send({ name: 'Renamed By Branch Admin' });
      expect(updateBranchRes.status).toBe(403);
      expect(updateBranchRes.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');

      // 2. BRANCH_ADMIN cannot list/create users, view/edit permissions, access backups, or edit company profile
      const usersRes = await request(app)
        .get('/api/users')
        .set('Authorization', `Bearer ${baToken}`);
      expect(usersRes.status).toBe(403);

      const permOverrideRes = await request(app)
        .patch('/api/permissions/override')
        .set('Authorization', `Bearer ${baToken}`)
        .send({ role: 'BRANCH_ADMIN', module: 'USER', action: 'CREATE', isGranted: true });
      expect(permOverrideRes.status).toBe(403);

      const backupsRes = await request(app)
        .get('/api/backups')
        .set('Authorization', `Bearer ${baToken}`);
      expect(backupsRes.status).toBe(403);

      const companyEditRes = await request(app)
        .patch('/api/company/profile')
        .set('Authorization', `Bearer ${baToken}`)
        .send({ name: 'Hijacked Company' });
      expect(companyEditRes.status).toBe(403);

      // 3. Even SUPER_ADMIN cannot grant USER:CREATE or ROLE_PERMISSION:EDIT override to BRANCH_ADMIN
      const escalateViaOverrideRes = await request(app)
        .patch('/api/permissions/override')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ role: 'BRANCH_ADMIN', module: 'USER', action: 'CREATE', isGranted: true });
      expect(escalateViaOverrideRes.status).toBe(403);
      expect(escalateViaOverrideRes.body.error.code).toBe('FORBIDDEN_PRIVILEGE_ESCALATION');
    });
  });

  // =========================================================================
  // 8. Database Query-Level Branch Scoping on Required Endpoints
  // =========================================================================
  describe('8. DB query-level BranchScopePolicy enforcement on attendance, leave, punches, and biometric options', () => {
    function setupBranchAdminAuth(
      userId: string,
      branchIds: string[],
      email = 'ba-scoped@nammamedia.example'
    ) {
      const dbUser = makeDbUser(userId, 'BRANCH_ADMIN', email);
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(dbUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue(
        branchIds.map((branchId, idx) => ({
          branchId,
          isPrimary: idx === 0,
          createdAt: new Date(`2026-12-0${idx + 1}T00:00:00.000Z`),
          branch: { id: branchId, companyId: COMPANY_A, isActive: true },
        })) as never
      );
      return makeSessionToken(dbUser);
    }

    it('enforces DB query-level employee.branchId scope on GET /api/attendance, rejects cross-branch filters, fails closed on 0 branches, and preserves EMPLOYEE self-service', async () => {
      // Single-branch BRANCH_ADMIN
      const baToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_1, [BRANCH_A]);
      const attCountSpy = vi.spyOn(prisma.attendance, 'count').mockResolvedValue(1);
      const attFindManySpy = vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([] as never);

      const singleRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${baToken}`);
      expect(singleRes.status).toBe(200);
      expect(attCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employee: { branchId: BRANCH_A } },
      });
      expect(attFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, employee: { branchId: BRANCH_A } },
        })
      );

      // Cross-branch ?branchId=BRANCH_B and ?branchId=ALL -> 403
      const crossBranchRes = await request(app)
        .get(`/api/attendance?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossBranchRes.status).toBe(403);
      expect(crossBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const allBranchRes = await request(app)
        .get('/api/attendance?branchId=ALL')
        .set('Authorization', `Bearer ${baToken}`);
      expect(allBranchRes.status).toBe(403);
      expect(allBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Cross-branch ?employeeId=EMP_B_ID -> 403
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const crossEmpRes = await request(app)
        .get(`/api/attendance?employeeId=${EMP_B_ID}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossEmpRes.status).toBe(403);
      expect(crossEmpRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Multi-branch BRANCH_ADMIN -> DB query receives { in: [BRANCH_A, BRANCH_B] }
      attCountSpy.mockClear();
      attFindManySpy.mockClear();
      const multiToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_MULTI, [BRANCH_A, BRANCH_B]);
      const multiRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${multiToken}`);
      expect(multiRes.status).toBe(200);
      expect(attCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employee: { branchId: { in: [BRANCH_A, BRANCH_B] } } },
      });

      // Zero-branch BRANCH_ADMIN -> fails closed with 403 BRANCH_ACCESS_MISSING
      const zeroToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_NONE, []);
      const zeroRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${zeroToken}`);
      expect(zeroRes.status).toBe(403);
      expect(zeroRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');

      // EMPLOYEE self-service still works and scopes strictly to self employeeId
      const empUser = makeDbUser(USER_EMP, 'EMPLOYEE', 'emp@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(empUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce({ id: EMP_A_ID } as never);
      attCountSpy.mockClear();
      const empSelfRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${makeSessionToken(empUser)}`);
      expect(empSelfRes.status).toBe(200);
      expect(attCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employeeId: EMP_A_ID },
      });
    });

    it('enforces DB query-level employee.branchId scope on GET /api/leave/requests, rejects cross-branch filters, fails closed on 0 branches, and preserves EMPLOYEE self-service', async () => {
      const baToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_1, [BRANCH_A]);
      const leaveCountSpy = vi.spyOn(prisma.leaveRequest, 'count').mockResolvedValue(0);
      const leaveFindManySpy = vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([] as never);

      const singleRes = await request(app)
        .get('/api/leave/requests')
        .set('Authorization', `Bearer ${baToken}`);
      expect(singleRes.status).toBe(200);
      expect(leaveCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employee: { branchId: BRANCH_A } },
      });
      expect(leaveFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, employee: { branchId: BRANCH_A } },
        })
      );

      // Cross-branch ?branchId=BRANCH_B and ?branchId=ALL -> 403
      const crossBranchRes = await request(app)
        .get(`/api/leave/requests?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossBranchRes.status).toBe(403);
      expect(crossBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const allBranchRes = await request(app)
        .get('/api/leave/requests?branchId=ALL')
        .set('Authorization', `Bearer ${baToken}`);
      expect(allBranchRes.status).toBe(403);
      expect(allBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Cross-branch ?employeeId=EMP_B_ID -> 403
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const crossEmpRes = await request(app)
        .get(`/api/leave/requests?employeeId=${EMP_B_ID}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossEmpRes.status).toBe(403);
      expect(crossEmpRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Multi-branch -> { in: [BRANCH_A, BRANCH_B] }
      leaveCountSpy.mockClear();
      const multiToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_MULTI, [BRANCH_A, BRANCH_B]);
      const multiRes = await request(app)
        .get('/api/leave/requests')
        .set('Authorization', `Bearer ${multiToken}`);
      expect(multiRes.status).toBe(200);
      expect(leaveCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employee: { branchId: { in: [BRANCH_A, BRANCH_B] } } },
      });

      // Zero-branch BRANCH_ADMIN -> 403 BRANCH_ACCESS_MISSING
      const zeroToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_NONE, []);
      const zeroRes = await request(app)
        .get('/api/leave/requests')
        .set('Authorization', `Bearer ${zeroToken}`);
      expect(zeroRes.status).toBe(403);
      expect(zeroRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');

      // EMPLOYEE self-service preserved
      const empUser = makeDbUser(USER_EMP, 'EMPLOYEE', 'emp@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(empUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce({ id: EMP_A_ID } as never);
      leaveCountSpy.mockClear();
      const empSelfRes = await request(app)
        .get('/api/leave/requests')
        .set('Authorization', `Bearer ${makeSessionToken(empUser)}`);
      expect(empSelfRes.status).toBe(200);
      expect(leaveCountSpy).toHaveBeenCalledWith({
        where: { companyId: COMPANY_A, employeeId: EMP_A_ID },
      });
    });

    it('enforces DB query-level terminal & matchedEmployee branch scope on GET /api/biometric/punches and rejects cross-branch filters', async () => {
      const baToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_1, [BRANCH_A]);
      const punchCountSpy = vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValue(0);
      const punchFindManySpy = vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([] as never);

      const listRes = await request(app)
        .get('/api/biometric/punches')
        .set('Authorization', `Bearer ${baToken}`);
      expect(listRes.status).toBe(200);

      const expectedWhere = expect.objectContaining({
        companyId: COMPANY_A,
        terminal: { branchId: BRANCH_A },
        AND: [
          {
            OR: [
              { matchedEmployeeId: null },
              { matchedEmployee: { branchId: BRANCH_A } },
            ],
          },
        ],
      });
      expect(punchCountSpy).toHaveBeenCalledWith({ where: expectedWhere });
      expect(punchFindManySpy).toHaveBeenCalledWith(expect.objectContaining({ where: expectedWhere }));

      // Cross-branch ?branchId=BRANCH_B -> 403
      const crossBranchRes = await request(app)
        .get(`/api/biometric/punches?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossBranchRes.status).toBe(403);
      expect(crossBranchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Cross-branch ?terminalId=TERM_B_ID -> 403
      vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValueOnce({
        id: TERM_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const crossTermRes = await request(app)
        .get(`/api/biometric/punches?terminalId=${TERM_B_ID}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossTermRes.status).toBe(403);
      expect(crossTermRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Cross-branch ?matchedEmployeeId=EMP_B_ID -> 403
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const crossEmpRes = await request(app)
        .get(`/api/biometric/punches?matchedEmployeeId=${EMP_B_ID}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossEmpRes.status).toBe(403);
      expect(crossEmpRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Zero-branch BRANCH_ADMIN -> 403 BRANCH_ACCESS_MISSING
      const zeroToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_NONE, []);
      const zeroRes = await request(app)
        .get('/api/biometric/punches')
        .set('Authorization', `Bearer ${zeroToken}`);
      expect(zeroRes.status).toBe(403);
      expect(zeroRes.body.error.code).toBe('BRANCH_ACCESS_MISSING');
    });

    it('enforces DB query-level branch scope on GET /api/employees/biometric-options and strips cross-branch terminals, device users, and mappings', async () => {
      const baToken = setupBranchAdminAuth(USER_BRANCH_ADMIN_1, [BRANCH_A]);

      const termFindManySpy = vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: TERM_A_ID,
          name: 'Gate A',
          deviceSerialNumber: 'SN-A',
          location: 'Branch A',
          isActive: true,
        },
      ] as never);

      const empFindManySpy = vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        {
          id: EMP_A_ID,
          employeeCode: 'EMP-A1',
          fullName: 'Alice Branch A',
          biometricDeviceId: '101',
        },
      ] as never);

      vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async (args: any) => {
        const key = args?.where?.companyId_key?.key;
        if (key === 'BIOMETRIC_DEVICE_USERS_V1') {
          return {
            value: JSON.stringify({
              [TERM_A_ID]: [{ enrollmentId: '101', name: 'Alice' }],
              [TERM_B_ID]: [{ enrollmentId: '202', name: 'Bob Secret Branch B' }],
            }),
          };
        }
        if (key === 'BIOMETRIC_EMPLOYEE_MAPPINGS_V1') {
          return {
            value: JSON.stringify([
              {
                id: 'map-a',
                companyId: COMPANY_A,
                employeeId: EMP_A_ID,
                terminalId: TERM_A_ID,
                enrollmentId: '101',
                isActive: true,
                source: 'MANUAL',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
              {
                id: 'map-b',
                companyId: COMPANY_A,
                employeeId: EMP_B_ID,
                terminalId: TERM_B_ID,
                enrollmentId: '202',
                isActive: true,
                source: 'MANUAL',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ]),
          };
        }
        return null;
      }) as any);

      const res = await request(app)
        .get('/api/employees/biometric-options')
        .set('Authorization', `Bearer ${baToken}`);

      expect(res.status).toBe(200);
      expect(termFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, isActive: true, branchId: BRANCH_A },
        })
      );
      expect(empFindManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { companyId: COMPANY_A, branchId: BRANCH_A },
        })
      );
      expect(res.body.terminals.map((t: { id: string }) => t.id)).toEqual([TERM_A_ID]);
      expect(Object.keys(res.body.deviceUsersByTerminal)).toEqual([TERM_A_ID]);
      expect(res.body.activeMappings.map((m: { employeeId: string }) => m.employeeId)).toEqual([
        EMP_A_ID,
      ]);

      // Cross-branch query tamper -> 403
      const crossRes = await request(app)
        .get(`/api/employees/biometric-options?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(crossRes.status).toBe(403);
      expect(crossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // EMPLOYEE role still gets 403 FORBIDDEN
      const empUser = makeDbUser(USER_EMP, 'EMPLOYEE', 'emp@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(empUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([]);
      const empBlockedRes = await request(app)
        .get('/api/employees/biometric-options')
        .set('Authorization', `Bearer ${makeSessionToken(empUser)}`);
      expect(empBlockedRes.status).toBe(403);
      expect(empBlockedRes.body.error.code).toBe('FORBIDDEN');
    });
  });

  // =========================================================================
  // 9. Related Read & Write Cross-Branch Rejection
  // =========================================================================
  describe('9. Related read & write cross-branch rejection across attendance, leave, shifts, employee, and biometric routes', () => {
    function setupBranchAToken() {
      const dbUser = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(dbUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);
      return makeSessionToken(dbUser);
    }

    it('rejects cross-branch attendance reads/writes and logout summary with 403 CROSS_BRANCH_ACCESS_FORBIDDEN', async () => {
      const token = setupBranchAToken();
      const attId = '50000000-0000-4000-8000-000000000001';

      // GET /api/attendance/:id for Branch B employee
      vi.spyOn(prisma.attendance, 'findUnique').mockResolvedValueOnce({
        id: attId,
        companyId: COMPANY_A,
        employeeId: EMP_B_ID,
        workDate: new Date('2026-12-20T00:00:00.000Z'),
        employee: { branchId: BRANCH_B, employeeCode: 'EMP-B1', fullName: 'Emp B' },
      } as never);
      const getRes = await request(app)
        .get(`/api/attendance/${attId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(getRes.status).toBe(403);
      expect(getRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // POST /api/attendance for Branch B employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        shiftId: null,
      } as never);
      const postRes = await request(app)
        .post('/api/attendance')
        .set('Authorization', `Bearer ${token}`)
        .send({ employeeId: EMP_B_ID, workDate: '2026-12-20', status: 'PRESENT' });
      expect(postRes.status).toBe(403);
      expect(postRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // PATCH /api/attendance/:id for Branch B employee
      vi.spyOn(prisma.attendance, 'findUnique').mockResolvedValueOnce({
        id: attId,
        companyId: COMPANY_A,
        employeeId: EMP_B_ID,
        workDate: new Date('2026-12-20T00:00:00.000Z'),
        employee: { branchId: BRANCH_B },
      } as never);
      const patchRes = await request(app)
        .patch(`/api/attendance/${attId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'ABSENT' });
      expect(patchRes.status).toBe(403);
      expect(patchRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // GET /api/attendance/logout-summary for Branch B employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const summaryRes = await request(app)
        .get(`/api/attendance/logout-summary?employeeId=${EMP_B_ID}&workDate=2026-12-20`)
        .set('Authorization', `Bearer ${token}`);
      expect(summaryRes.status).toBe(403);
      expect(summaryRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
    });

    it('rejects cross-branch leave reads/writes/reviews/summaries and company-wide shift & leave-type mutations', async () => {
      const token = setupBranchAToken();
      const leaveReqId = '60000000-0000-4000-8000-000000000001';
      const leaveTypeId = '60000000-0000-4000-8000-000000000002';
      const shiftId = '60000000-0000-4000-8000-000000000003';

      // GET /api/leave/requests/:id for Branch B employee
      vi.spyOn(prisma.leaveRequest, 'findUnique').mockResolvedValueOnce({
        id: leaveReqId,
        companyId: COMPANY_A,
        employeeId: EMP_B_ID,
        employee: { branchId: BRANCH_B, employeeCode: 'EMP-B1', fullName: 'Emp B' },
      } as never);
      const getLeaveRes = await request(app)
        .get(`/api/leave/requests/${leaveReqId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(getLeaveRes.status).toBe(403);
      expect(getLeaveRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // POST /api/leave/requests for Branch B employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        status: 'ACTIVE',
      } as never);
      const submitLeaveRes = await request(app)
        .post('/api/leave/requests')
        .set('Authorization', `Bearer ${token}`)
        .send({
          employeeId: EMP_B_ID,
          leaveTypeId,
          startDate: '2026-12-22',
          endDate: '2026-12-22',
          reason: 'Cross branch attempt',
        });
      expect(submitLeaveRes.status).toBe(403);
      expect(submitLeaveRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // POST /api/leave/requests/:id/approve for Branch B employee
      vi.spyOn(prisma.leaveRequest, 'findUnique').mockResolvedValueOnce({
        id: leaveReqId,
        companyId: COMPANY_A,
        employeeId: EMP_B_ID,
        status: 'PENDING',
        employee: { branchId: BRANCH_B },
      } as never);
      const approveRes = await request(app)
        .post(`/api/leave/requests/${leaveReqId}/approve`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(approveRes.status).toBe(403);
      expect(approveRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // GET /api/leave/summary for Branch B employee
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
      } as never);
      const leaveSummaryRes = await request(app)
        .get(`/api/leave/summary?employeeId=${EMP_B_ID}&year=2026&month=12`)
        .set('Authorization', `Bearer ${token}`);
      expect(leaveSummaryRes.status).toBe(403);
      expect(leaveSummaryRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Company-wide shift & leave-type mutations blocked for BRANCH_ADMIN (403 COMPANY_WIDE_ROLE_REQUIRED)
      for (const reqCall of [
        request(app).post('/api/shifts').set('Authorization', `Bearer ${token}`).send({ name: 'Night' }),
        request(app).patch(`/api/shifts/${shiftId}`).set('Authorization', `Bearer ${token}`).send({ name: 'Night 2' }),
        request(app).post(`/api/shifts/${shiftId}/deactivate`).set('Authorization', `Bearer ${token}`),
        request(app).post('/api/leave/types').set('Authorization', `Bearer ${token}`).send({ code: 'CL', name: 'Casual' }),
        request(app).patch(`/api/leave/types/${leaveTypeId}`).set('Authorization', `Bearer ${token}`).send({ name: 'Casual 2' }),
        request(app).post(`/api/leave/types/${leaveTypeId}/deactivate`).set('Authorization', `Bearer ${token}`),
      ]) {
        const r = await reqCall;
        expect(r.status).toBe(403);
        expect(r.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');
      }
    });

    it('rejects cross-branch employee sub-resources, biometric mappings, statement exports, and device actions', async () => {
      const token = setupBranchAToken();
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(prisma)) as any);
      vi.spyOn(prisma, '$queryRaw').mockResolvedValue([] as never);

      // GET/POST salaries & work-policies for Branch B employee -> 403
      const empBFull = makeEmployeeRecord(EMP_B_ID, BRANCH_B, 'EMP-B1');
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue(empBFull as never);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(empBFull as never);

      for (const [label, reqCall] of [
        ['GET salaries', request(app).get(`/api/employees/${EMP_B_ID}/salaries`).set('Authorization', `Bearer ${token}`)],
        [
          'POST salaries',
          request(app)
            .post(`/api/employees/${EMP_B_ID}/salaries`)
            .set('Authorization', `Bearer ${token}`)
            .send({ basicSalary: 25000, effectiveFrom: '2026-12-01' }),
        ],
        [
          'GET employee-statement export',
          request(app)
            .get(`/api/reports/export/employee-statement?employeeId=${EMP_B_ID}&format=csv`)
            .set('Authorization', `Bearer ${token}`),
        ],
      ] as const) {
        const r = await reqCall;
        expect(r.status, `${label} body=${JSON.stringify(r.body)}`).toBe(403);
        expect(
          ['FORBIDDEN', 'FORBIDDEN_PERMISSION_DENIED', 'CROSS_BRANCH_ACCESS_FORBIDDEN'],
          `${label} code`
        ).toContain(r.body.error.code);
      }

      for (const [label, reqCall] of [
        ['GET work-policies', request(app).get(`/api/employees/${EMP_B_ID}/work-policies`).set('Authorization', `Bearer ${token}`)],
        [
          'POST work-policies',
          request(app)
            .post(`/api/employees/${EMP_B_ID}/work-policies`)
            .set('Authorization', `Bearer ${token}`)
            .send({ dailyWorkingHours: 9, monthlyLeaveAllowance: 4, effectiveFrom: '2026-12-01' }),
        ],
        [
          'PUT biometric-mappings',
          request(app)
            .put(`/api/employees/${EMP_B_ID}/biometric-mappings`)
            .set('Authorization', `Bearer ${token}`)
            .send({ mappings: [{ terminalId: TERM_A_ID, enrollmentId: '101' }] }),
        ],
      ] as const) {
        const r = await reqCall;
        expect(r.status, `${label} body=${JSON.stringify(r.body)}`).toBe(403);
        expect(r.body.error.code, `${label} code`).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
      }

      // PUT /api/employees/:id/biometric-mappings on in-scope EMP_A_ID targeting cross-branch TERM_B_ID -> 403
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValueOnce({
        id: EMP_A_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_A,
      } as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        { id: TERM_B_ID, companyId: COMPANY_A, branchId: BRANCH_B, isActive: true },
      ] as never);
      const crossTermMappingRes = await request(app)
        .put(`/api/employees/${EMP_A_ID}/biometric-mappings`)
        .set('Authorization', `Bearer ${token}`)
        .send({ mappings: [{ terminalId: TERM_B_ID, enrollmentId: '202' }] });
      expect(crossTermMappingRes.status).toBe(403);
      expect(crossTermMappingRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // Biometric device actions targeting cross-branch TERM_B_ID -> 403
      const termBRecord = {
        id: TERM_B_ID,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        isActive: true,
        name: 'Gate B',
        deviceSerialNumber: 'SN-B',
      };
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValue(termBRecord as never);
      vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValue(termBRecord as never);

      for (const [label, reqCall] of [
        ['POST device sync', request(app).post(`/api/biometric/devices/${TERM_B_ID}/sync`).set('Authorization', `Bearer ${token}`).send({})],
        ['POST device sync-users', request(app).post(`/api/biometric/devices/${TERM_B_ID}/sync-users`).set('Authorization', `Bearer ${token}`).send({})],
        ['GET device user-sync-status', request(app).get(`/api/biometric/devices/${TERM_B_ID}/user-sync-status`).set('Authorization', `Bearer ${token}`)],
        ['GET device users', request(app).get(`/api/biometric/devices/${TERM_B_ID}/users`).set('Authorization', `Bearer ${token}`)],
      ] as const) {
        const r = await reqCall;
        expect(r.status, `${label} body=${JSON.stringify(r.body)}`).toBe(403);
        expect(r.body.error.code, `${label} code`).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');
      }

      // Company-wide biometric sync & health endpoints -> 403 COMPANY_WIDE_ROLE_REQUIRED
      const companySyncRes = await request(app)
        .post('/api/biometric/sync')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(companySyncRes.status).toBe(403);
      expect(companySyncRes.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');

      const bioHealthRes = await request(app)
        .get('/api/biometric/health')
        .set('Authorization', `Bearer ${token}`);
      expect(bioHealthRes.status).toBe(403);
      expect(bioHealthRes.body.error.code).toBe('COMPANY_WIDE_ROLE_REQUIRED');

      // GET /api/biometric/sync/summary filters rawPunchLog.count and terminal.findFirst by BRANCH_A
      const punchCountSpy = vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValue(0);
      const termFirstSpy = vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValueOnce(null);
      const syncSummaryRes = await request(app)
        .get('/api/biometric/sync/summary')
        .set('Authorization', `Bearer ${token}`);
      expect(syncSummaryRes.status).toBe(200);
      expect(punchCountSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            terminal: { branchId: BRANCH_A },
          }),
        })
      );
      expect(termFirstSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            branchId: BRANCH_A,
          }),
        })
      );
    });
  });

  // =========================================================================
  // 10. Unscoped Route Removal & Fail-Closed Permission Enforcement
  // =========================================================================
  describe('10. Removal of unscoped BRANCH_ADMIN routes & fail-closed permission ceiling', () => {
    it('denies BRANCH_ADMIN on all non-branch-scoped company, fiscal, accounting, payroll, CRM, expense, and bank routes', async () => {
      const dbUser = makeDbUser(USER_BRANCH_ADMIN_1, 'BRANCH_ADMIN', 'ba1@nammamedia.example');
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValue(dbUser as never);
      vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValue([
        {
          branchId: BRANCH_A,
          isPrimary: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
        },
      ] as never);
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue({ isGranted: true } as never);

      const token = makeSessionToken(dbUser);

      // Even with a DB override attempting isGranted: true, PermissionService hard-blocks all Phase 1B/1C/1D & fiscal modules
      for (const mod of [
        'FISCAL_PERIOD',
        'CURRENCY',
        'PAYROLL',
        'CUSTOMER',
        'QUOTATION',
        'INVOICE',
        'RECEIPT',
        'PAYMENT_VOUCHER',
        'EXPENSE',
        'USER',
        'ROLE_PERMISSION',
        'AUDIT_LOG',
      ] as const) {
        expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', mod, 'VIEW')).toBe(false);
        expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', mod, 'CREATE')).toBe(false);
      }

      // HTTP checks on every removed/locked company-level & unscoped route
      for (const path of [
        '/api/accounting/fiscal-periods',
        '/api/payroll/periods',
        '/api/customers',
        '/api/quotations',
        '/api/invoices',
        '/api/receipts',
        '/api/payment-vouchers',
        '/api/expenses/claims',
        '/api/company/print-settings',
        '/api/company/employee-ledger-group',
        '/api/company/change-requests',
        '/api/company/sequences',
        '/api/company/bank-accounts',
        '/api/company/bank-details',
        '/api/audit-logs',
      ]) {
        const res = await request(app).get(path).set('Authorization', `Bearer ${token}`);
        expect(res.status, `Expected 403 for BRANCH_ADMIN on ${path}`).toBe(403);
      }
    });
  });

  // =========================================================================
  // 11. UserBranchAccess Primary-Branch Integrity (Assignment & Reassignment)
  // =========================================================================
  describe('11. UserBranchAccess primary-branch assignment and reassignment integrity', () => {
    it('assigns primary and secondary branches atomically, demoting previous active primary inside the transaction', async () => {
      const store: Array<{
        id: string;
        companyId: string;
        userId: string;
        branchId: string;
        isPrimary: boolean;
        isActive: boolean;
      }> = [];
      const lockQueries: string[] = [];

      const mockTx = {
        $queryRawUnsafe: vi.fn(async (sql: string) => {
          lockQueries.push(sql);
          return [{ id: USER_BRANCH_ADMIN_MULTI }];
        }),
        user: {
          findFirst: vi.fn(async ({ where }: any) =>
            where.id === USER_BRANCH_ADMIN_MULTI && where.companyId === COMPANY_A
              ? { id: USER_BRANCH_ADMIN_MULTI, companyId: COMPANY_A }
              : null
          ),
        },
        branch: {
          findFirst: vi.fn(async ({ where }: any) =>
            where.companyId === COMPANY_A &&
            where.isActive === true &&
            [BRANCH_A, BRANCH_B].includes(where.id)
              ? { id: where.id, companyId: COMPANY_A, isActive: true }
              : null
          ),
        },
        userBranchAccess: {
          updateMany: vi.fn(async ({ where, data }: any) => {
            let count = 0;
            for (const row of store) {
              if (
                row.companyId === where.companyId &&
                row.userId === where.userId &&
                row.isPrimary === where.isPrimary &&
                (where.isActive === undefined || row.isActive === where.isActive) &&
                row.branchId !== where.branchId?.not
              ) {
                row.isPrimary = data.isPrimary;
                count += 1;
              }
            }
            return { count };
          }),
          findFirst: vi.fn(async ({ where }: any) => {
            return (
              store.find(
                (r) =>
                  r.companyId === where.companyId &&
                  r.userId === where.userId &&
                  r.branchId === where.branchId &&
                  (where.isActive === undefined || r.isActive === where.isActive)
              ) ?? null
            );
          }),
          create: vi.fn(async ({ data }: any) => {
            const row = {
              id: `uba-${store.length + 1}`,
              companyId: data.companyId,
              userId: data.userId,
              branchId: data.branchId,
              isPrimary: data.isPrimary,
              isActive: data.isActive ?? true,
            };
            store.push(row);
            return { ...row };
          }),
          update: vi.fn(async ({ where, data }: any) => {
            const row = store.find((r) => r.id === where.id)!;
            row.isPrimary = data.isPrimary;
            return { ...row };
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(mockTx)) as any);

      // 1. Assign Branch A as primary
      const first = await BranchScopePolicy.assignUserBranchAccess({
        companyId: COMPANY_A,
        userId: USER_BRANCH_ADMIN_MULTI,
        branchId: BRANCH_A,
        isPrimary: true,
      });
      expect(first.branchId).toBe(BRANCH_A);
      expect(first.isPrimary).toBe(true);
      expect(lockQueries[0]).toContain('FOR UPDATE');

      // 2. Assign Branch B as non-primary -> Branch A remains sole primary
      const second = await BranchScopePolicy.assignUserBranchAccess({
        companyId: COMPANY_A,
        userId: USER_BRANCH_ADMIN_MULTI,
        branchId: BRANCH_B,
        isPrimary: false,
      });
      expect(second.branchId).toBe(BRANCH_B);
      expect(second.isPrimary).toBe(false);
      expect(store.filter((r) => r.isActive && r.isPrimary)).toHaveLength(1);
      expect(store.find((r) => r.isActive && r.isPrimary)?.branchId).toBe(BRANCH_A);

      // 3. Reassign primary branch from Branch A to Branch B -> atomically demotes A and promotes B
      const reassigned = await BranchScopePolicy.reassignPrimaryBranch({
        companyId: COMPANY_A,
        userId: USER_BRANCH_ADMIN_MULTI,
        newPrimaryBranchId: BRANCH_B,
      });
      expect(reassigned.branchId).toBe(BRANCH_B);
      expect(reassigned.isPrimary).toBe(true);
      expect(store.filter((r) => r.isActive && r.isPrimary)).toHaveLength(1);
      expect(store.find((r) => r.isActive && r.isPrimary)?.branchId).toBe(BRANCH_B);
      expect(store.find((r) => r.branchId === BRANCH_A)?.isPrimary).toBe(false);

      // 4. Reassigning to an unassigned branch fails with 404 BRANCH_ACCESS_MISSING
      await expect(
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          newPrimaryBranchId: BRANCH_C,
        })
      ).rejects.toMatchObject({ statusCode: 404, code: 'BRANCH_ACCESS_MISSING' });

      // 5. Invalid UUID fails with 400 INVALID_BRANCH_ID
      await expect(
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          newPrimaryBranchId: 'not-a-uuid',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_BRANCH_ID' });
    });

    it('Phase 5A: filters out soft-revoked (isActive: false) UserBranchAccess rows in resolveUserBranchContextFromDb and preserves historical rows on reassignment', async () => {
      // Defense-in-depth: even if a delegate returns an inactive row, resolveUserBranchContextFromDb ignores it
      const findManySpy = vi
        .spyOn(prisma.userBranchAccess, 'findMany')
        .mockResolvedValueOnce([
          {
            companyId: COMPANY_A,
            branchId: BRANCH_A,
            isPrimary: true,
            isActive: false,
            branch: { id: BRANCH_A, companyId: COMPANY_A, isActive: true },
          },
          {
            companyId: COMPANY_A,
            branchId: BRANCH_B,
            isPrimary: false,
            isActive: true,
            branch: { id: BRANCH_B, companyId: COMPANY_A, isActive: true },
          },
        ] as any);

      const ctx = await BranchScopePolicy.resolveUserBranchContextFromDb(
        COMPANY_A,
        USER_BRANCH_ADMIN_MULTI,
        'BRANCH_ADMIN'
      );
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            userId: USER_BRANCH_ADMIN_MULTI,
            isActive: true,
          }),
        })
      );
      expect(ctx.allowedBranchIds).toEqual([BRANCH_B]);
      expect(ctx.defaultBranchId).toBe(BRANCH_B);

      // Historical revoked primary row stays untouched while re-assigning same branch creates a new active row
      const store: Array<{
        id: string;
        companyId: string;
        userId: string;
        branchId: string;
        isPrimary: boolean;
        isActive: boolean;
      }> = [
        {
          id: 'uba-revoked-history',
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          branchId: BRANCH_A,
          isPrimary: true,
          isActive: false,
        },
      ];

      const mockTx = {
        $queryRawUnsafe: vi.fn(async () => [{ id: USER_BRANCH_ADMIN_MULTI }]),
        user: {
          findFirst: vi.fn(async () => ({ id: USER_BRANCH_ADMIN_MULTI, companyId: COMPANY_A })),
        },
        branch: {
          findFirst: vi.fn(async ({ where }: any) => ({
            id: where.id,
            companyId: COMPANY_A,
            isActive: true,
          })),
        },
        userBranchAccess: {
          updateMany: vi.fn(async ({ where, data }: any) => {
            let count = 0;
            for (const row of store) {
              if (
                row.companyId === where.companyId &&
                row.userId === where.userId &&
                row.isPrimary === where.isPrimary &&
                row.isActive === where.isActive &&
                row.branchId !== where.branchId?.not
              ) {
                row.isPrimary = data.isPrimary;
                count += 1;
              }
            }
            return { count };
          }),
          findFirst: vi.fn(async ({ where }: any) => {
            return (
              store.find(
                (r) =>
                  r.companyId === where.companyId &&
                  r.userId === where.userId &&
                  r.branchId === where.branchId &&
                  r.isActive === where.isActive
              ) ?? null
            );
          }),
          create: vi.fn(async ({ data }: any) => {
            const row = {
              id: `uba-new-${store.length + 1}`,
              companyId: data.companyId,
              userId: data.userId,
              branchId: data.branchId,
              isPrimary: data.isPrimary,
              isActive: data.isActive,
            };
            store.push(row);
            return { ...row };
          }),
          update: vi.fn(async ({ where, data }: any) => {
            const row = store.find((r) => r.id === where.id)!;
            row.isPrimary = data.isPrimary;
            return { ...row };
          }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(mockTx)) as any);

      // Promoting an inactive assignment fails closed with 404 BRANCH_ACCESS_MISSING
      await expect(
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          newPrimaryBranchId: BRANCH_A,
        })
      ).rejects.toMatchObject({ statusCode: 404, code: 'BRANCH_ACCESS_MISSING' });

      // Re-assigning the same branch creates a new active primary row while preserving historical isPrimary: true on inactive row
      const reassigned = await BranchScopePolicy.assignUserBranchAccess({
        companyId: COMPANY_A,
        userId: USER_BRANCH_ADMIN_MULTI,
        branchId: BRANCH_A,
        isPrimary: true,
      });
      expect(reassigned.id).toBe('uba-new-2');
      expect(reassigned.isPrimary).toBe(true);
      expect(store).toHaveLength(2);
      expect(store[0]).toMatchObject({
        id: 'uba-revoked-history',
        isActive: false,
        isPrimary: true,
      });
      expect(store[1]).toMatchObject({
        id: 'uba-new-2',
        isActive: true,
        isPrimary: true,
      });
    });

    it('maps PostgreSQL partial unique index violation (P2002 / 23505) to HTTP 409 PRIMARY_BRANCH_CONFLICT', async () => {
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed on UserBranchAccess_companyId_userId_single_primary_key'), {
          code: 'P2002',
        })
      );

      await expect(
        BranchScopePolicy.assignUserBranchAccess({
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          branchId: BRANCH_B,
          isPrimary: true,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'PRIMARY_BRANCH_CONFLICT',
      });

      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
        Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        })
      );

      await expect(
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: COMPANY_A,
          userId: USER_BRANCH_ADMIN_MULTI,
          newPrimaryBranchId: BRANCH_B,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'PRIMARY_BRANCH_CONFLICT',
      });
    });
  });
});

