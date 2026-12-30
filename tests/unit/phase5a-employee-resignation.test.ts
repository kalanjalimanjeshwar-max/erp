import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const BRANCH_C = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';

const USER_SUPER = '10000000-0000-4000-8000-000000000001';
const USER_ADMIN = '10000000-0000-4000-8000-000000000002';
const USER_VICE = '10000000-0000-4000-8000-000000000003';
const USER_BRANCH_ADMIN = '10000000-0000-4000-8000-000000000004';
const USER_TARGET_EMP = '10000000-0000-4000-8000-000000000005';
const USER_TARGET_SUPER = '10000000-0000-4000-8000-000000000006';

const EMP_TARGET_ID = '30000000-0000-4000-8000-000000000001';
const LEDGER_ID = '40000000-0000-4000-8000-000000000001';

function makeActor(overrides: Partial<AuthUser> & { role: Role; id: string }): AuthUser {
  const isCompanyWide =
    overrides.isCompanyWide ?? (overrides.role === 'SUPER_ADMIN' || overrides.role === 'ADMIN' || overrides.role === 'VICE_ADMIN');
  return {
    id: overrides.id,
    userId: overrides.userId ?? overrides.id,
    companyId: overrides.companyId ?? COMPANY_A,
    email: overrides.email ?? `${overrides.role.toLowerCase()}@acme.test`,
    fullName: overrides.fullName ?? `${overrides.role} Actor`,
    role: overrides.role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds: overrides.allowedBranchIds ?? (isCompanyWide ? [] : [BRANCH_A]),
    defaultBranchId: overrides.defaultBranchId ?? (isCompanyWide ? null : BRANCH_A),
    isCompanyWide,
  };
}

function makeEmployeeRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: EMP_TARGET_ID,
    companyId: COMPANY_A,
    employeeCode: 'EMP-101',
    fullName: 'Target Employee',
    email: 'target@acme.test',
    phone: null,
    address: null,
    dateOfBirth: null,
    dateOfJoining: new Date('2024-01-15T00:00:00.000Z'),
    employmentType: 'FULL_TIME',
    status: 'ACTIVE',
    departmentId: null,
    designationId: null,
    branchId: BRANCH_A,
    shiftId: null,
    dailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    biometricDeviceId: null,
    photoUrl: null,
    notes: null,
    userId: USER_TARGET_EMP,
    ledgerId: LEDGER_ID,
    resignationDate: null,
    lastWorkingDate: null,
    resignationReason: null,
    approvedById: null,
    approvedAt: null,
    createdAt: new Date('2024-01-15T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    department: null,
    designation: null,
    branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch A' },
    shift: null,
    user: {
      id: USER_TARGET_EMP,
      companyId: COMPANY_A,
      email: 'target@acme.test',
      role: 'EMPLOYEE' as Role,
      isActive: true,
      tokenVersion: 1,
    },
    ledger: { code: '2100-EMP', name: 'Target Employee Payable' },
    salaryRevisions: [{ fixedSalary: '75000.00' }],
    _count: { salaryRevisions: 2 },
    ...overrides,
  };
}

describe('Phase 5A: Employee Resignation & Account Deactivation (Unit & Route Security)', () => {
  beforeEach(() => {
    installUnitPrismaGuard();
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(BiometricMappingService, 'listMappingsForEmployee').mockResolvedValue([]);
    vi.spyOn(BiometricMappingService, 'deactivateMappingsForEmployee').mockResolvedValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('acquires FOR UPDATE row lock, soft-revokes UserBranchAccess preserving isPrimary, revokes Web Push subscriptions, and logs EMPLOYEE_RESIGNED inside the same transaction', async () => {
    const queryRawCalls: string[] = [];
    const branchAccessUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const pushUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const userUpdate = vi.fn().mockResolvedValue({ id: USER_TARGET_EMP, isActive: false, tokenVersion: 2 });
    const auditCreate = vi.fn().mockResolvedValue({ id: 'audit-1' });
    const savepointSql: string[] = [];

    const employeeRec = makeEmployeeRecord();
    const txMock: any = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        queryRawCalls.push(strings.join('?'));
        return [{ id: EMP_TARGET_ID }];
      }),
      $executeRawUnsafe: vi.fn(async (sql: string) => {
        savepointSql.push(sql);
        return 0;
      }),
      employee: {
        findFirst: vi.fn().mockResolvedValue(employeeRec),
        update: vi.fn(async ({ where, data, include }: any) => {
          expect(where).toEqual({ id_companyId: { id: EMP_TARGET_ID, companyId: COMPANY_A } });
          return {
            ...employeeRec,
            ...data,
            user: { email: employeeRec.user.email, isActive: false },
            ...(include.ledger ? {} : { ledger: undefined, salaryRevisions: undefined, _count: undefined }),
          };
        }),
      },
      user: {
        update: userUpdate,
        count: vi.fn().mockResolvedValue(2),
      },
      userBranchAccess: {
        updateMany: branchAccessUpdateMany,
      },
      pushSubscription: {
        updateMany: pushUpdateMany,
      },
      auditLog: {
        create: auditCreate,
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);

    const actor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
    const result = await EmployeeService.resignEmployee(actor, EMP_TARGET_ID, {
      resignationDate: '2026-08-01',
      lastWorkingDate: '2026-08-15',
      resignationReason: 'Career move',
    });

    // Row lock acquired inside tx
    expect(queryRawCalls.some((sql) => sql.includes('FROM "Employee"') && sql.includes('FOR UPDATE'))).toBe(true);

    // User deactivated & tokenVersion incremented with tenant-scoped where
    expect(userUpdate).toHaveBeenCalledWith({
      where: { id_companyId: { id: USER_TARGET_EMP, companyId: COMPANY_A } },
      data: { isActive: false, tokenVersion: { increment: 1 } },
    });

    // Soft-revoked ONLY active UserBranchAccess rows WITHOUT clearing historical isPrimary
    expect(branchAccessUpdateMany).toHaveBeenCalledWith({
      where: { companyId: COMPANY_A, userId: USER_TARGET_EMP, isActive: true },
      data: { isActive: false },
    });
    expect(branchAccessUpdateMany.mock.calls[0][0].data).not.toHaveProperty('isPrimary');

    // Web Push revoked inside savepoint
    expect(savepointSql).toContain('SAVEPOINT sp_resign_push_revoke');
    expect(savepointSql).toContain('RELEASE SAVEPOINT sp_resign_push_revoke');
    expect(pushUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: COMPANY_A, userId: USER_TARGET_EMP, isActive: true },
        data: expect.objectContaining({ isActive: false, revokedReason: 'USER_DEACTIVATED' }),
      })
    );

    // Atomic audit log written inside tx
    const resignAuditCall = auditCreate.mock.calls.find(
      (call) => call[0]?.data?.action === 'EMPLOYEE_RESIGNED'
    );
    expect(resignAuditCall).toBeDefined();
    expect(resignAuditCall![0].data.entityId).toBe(EMP_TARGET_ID);
    expect(resignAuditCall![0].data.userId).toBe(USER_SUPER);

    // SUPER_ADMIN receives full financial fields
    expect(result.status).toBe('EXITED');
    expect(result.ledgerId).toBe(LEDGER_ID);
    expect(result.currentSalary).toBe('75000.00');
    expect(result.salaryRevisionsCount).toBe(2);
  });

  it('redacts financial fields (ledger, salary, salaryRevisionsCount) when BRANCH_ADMIN resigns an employee', async () => {
    const employeeRec = makeEmployeeRecord();
    let capturedInclude: any = null;

    const txMock: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_TARGET_ID }]),
      $executeRawUnsafe: vi.fn().mockResolvedValue(0),
      employee: {
        findFirst: vi.fn().mockResolvedValue(employeeRec),
        update: vi.fn(async ({ data, include }: any) => {
          capturedInclude = include;
          return {
            ...employeeRec,
            ...data,
            user: { email: employeeRec.user.email, isActive: false },
            ledger: undefined,
            salaryRevisions: undefined,
            _count: undefined,
          };
        }),
      },
      user: { update: vi.fn().mockResolvedValue({}) },
      userBranchAccess: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      pushSubscription: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-2' }) },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);

    const branchAdmin = makeActor({
      id: USER_BRANCH_ADMIN,
      role: 'BRANCH_ADMIN',
      allowedBranchIds: [BRANCH_A, BRANCH_B],
      defaultBranchId: BRANCH_A,
      isCompanyWide: false,
    });

    const result = await EmployeeService.resignEmployee(branchAdmin, EMP_TARGET_ID, {
      resignationDate: '2026-08-01',
      lastWorkingDate: '2026-08-15',
    });

    // Financial relations were never even queried for BRANCH_ADMIN
    expect(capturedInclude.ledger).toBeUndefined();
    expect(capturedInclude.salaryRevisions).toBeUndefined();
    expect(capturedInclude._count).toBeUndefined();

    // Financial fields are redacted in the response payload
    expect(result.ledgerId).toBeNull();
    expect(result.ledgerCode).toBeNull();
    expect(result.ledgerName).toBeNull();
    expect(result.currentSalary).toBeNull();
    expect(result.salaryRevisionsCount).toBe(0);
  });

  it('returns HTTP 409 ALREADY_EXITED when target employee is already EXITED under the row lock', async () => {
    const txMock: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_TARGET_ID }]),
      employee: {
        findFirst: vi.fn().mockResolvedValue(makeEmployeeRecord({ status: 'EXITED' })),
      },
    };
    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);

    const actor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });
    await expect(
      EmployeeService.resignEmployee(actor, EMP_TARGET_ID, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'ALREADY_EXITED' });
  });

  it('enforces self-resignation denial, strict role hierarchy, and sole SUPER_ADMIN protection', async () => {
    const setupTxWithTargetUser = (targetUser: { id: string; role: Role; isActive: boolean }, activeSuperAdminCount = 1) => {
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_TARGET_ID }]),
        employee: {
          findFirst: vi.fn().mockResolvedValue(
            makeEmployeeRecord({
              userId: targetUser.id,
              user: { ...targetUser, companyId: COMPANY_A, email: 'u@acme.test', tokenVersion: 1 },
            })
          ),
        },
        user: {
          count: vi.fn().mockResolvedValue(activeSuperAdminCount),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);
    };

    // 1. Self-resignation blocked
    setupTxWithTargetUser({ id: USER_SUPER, role: 'SUPER_ADMIN', isActive: true }, 2);
    await expect(
      EmployeeService.resignEmployee(makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' }), EMP_TARGET_ID, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'SELF_RESIGNATION_FORBIDDEN' });

    // 2. BRANCH_ADMIN cannot resign ADMIN, SUPER_ADMIN, VICE_ADMIN, or another BRANCH_ADMIN
    const branchAdmin = makeActor({
      id: USER_BRANCH_ADMIN,
      role: 'BRANCH_ADMIN',
      allowedBranchIds: [BRANCH_A],
      defaultBranchId: BRANCH_A,
      isCompanyWide: false,
    });
    for (const targetRole of ['BRANCH_ADMIN', 'VICE_ADMIN', 'ADMIN', 'SUPER_ADMIN'] as Role[]) {
      setupTxWithTargetUser({ id: USER_TARGET_SUPER, role: targetRole, isActive: true }, 2);
      await expect(
        EmployeeService.resignEmployee(branchAdmin, EMP_TARGET_ID, {
          resignationDate: '2026-08-01',
          lastWorkingDate: '2026-08-15',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_ROLE_HIERARCHY' });
    }

    // 3. ADMIN cannot resign SUPER_ADMIN or equal ADMIN
    const adminActor = makeActor({ id: USER_ADMIN, role: 'ADMIN' });
    for (const targetRole of ['ADMIN', 'SUPER_ADMIN'] as Role[]) {
      setupTxWithTargetUser({ id: USER_TARGET_SUPER, role: targetRole, isActive: true }, 2);
      await expect(
        EmployeeService.resignEmployee(adminActor, EMP_TARGET_ID, {
          resignationDate: '2026-08-01',
          lastWorkingDate: '2026-08-15',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_ROLE_HIERARCHY' });
    }

    // 4. Sole active SUPER_ADMIN cannot be resigned even by another SUPER_ADMIN actor
    setupTxWithTargetUser({ id: USER_TARGET_SUPER, role: 'SUPER_ADMIN', isActive: true }, 1);
    await expect(
      EmployeeService.resignEmployee(makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' }), EMP_TARGET_ID, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'SOLE_SUPER_ADMIN_PROTECTED' });
  });

  it('rejects non-YYYY-MM-DD and invalid calendar dates with HTTP 400 VALIDATION_ERROR', async () => {
    const actor = makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' });

    await expect(
      EmployeeService.resignEmployee(actor, EMP_TARGET_ID, {
        resignationDate: '2026-08-01T10:00:00Z',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    await expect(
      EmployeeService.resignEmployee(actor, EMP_TARGET_ID, {
        resignationDate: '2026-02-31',
        lastWorkingDate: '2026-03-01',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  it('propagates audit log failure so the resignation transaction rolls back atomically', async () => {
    const employeeRec = makeEmployeeRecord();
    const txMock: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_TARGET_ID }]),
      $executeRawUnsafe: vi.fn().mockResolvedValue(0),
      employee: {
        findFirst: vi.fn().mockResolvedValue(employeeRec),
        update: vi.fn().mockResolvedValue(employeeRec),
      },
      user: { update: vi.fn().mockResolvedValue({}) },
      userBranchAccess: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      pushSubscription: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: vi.fn().mockRejectedValue(new Error('Simulated audit table write failure')) },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txMock)) as any);

    await expect(
      EmployeeService.resignEmployee(makeActor({ id: USER_SUPER, role: 'SUPER_ADMIN' }), EMP_TARGET_ID, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toThrow('Simulated audit table write failure');
  });

  it('HTTP route POST /api/employees/:id/resign enforces EMPLOYEE:DEACTIVATE and allows multi-branch BRANCH_ADMIN without branchId in body', async () => {
    const app = createApp();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);

    // 1. VICE_ADMIN lacks EMPLOYEE:DEACTIVATE -> 403 FORBIDDEN_PERMISSION_DENIED
    const viceToken = AuthService.generateSessionToken({
      userId: USER_VICE,
      companyId: COMPANY_A,
      email: 'vice@acme.test',
      role: 'VICE_ADMIN',
      tokenVersion: 1,
    });
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      id: USER_VICE,
      companyId: COMPANY_A,
      email: 'vice@acme.test',
      fullName: 'Vice Admin',
      role: 'VICE_ADMIN',
      isActive: true,
      tokenVersion: 1,
      company: { id: COMPANY_A, code: 'ACME', name: 'Acme', currency: 'INR', timezone: 'UTC' },
    } as any);
    vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({
      EMPLOYEE: ['VIEW', 'CREATE', 'EDIT'],
    } as any);
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, _role, module, action) => !(module === 'EMPLOYEE' && action === 'DEACTIVATE')
    );

    const viceRes = await request(app)
      .post(`/api/employees/${EMP_TARGET_ID}/resign`)
      .set('Authorization', `Bearer ${viceToken}`)
      .send({ resignationDate: '2026-08-01', lastWorkingDate: '2026-08-15' });
    expect(viceRes.status).toBe(403);
    expect(viceRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

    // 2. Multi-branch BRANCH_ADMIN with EMPLOYEE:DEACTIVATE can POST without branchId in body
    const multiBaToken = AuthService.generateSessionToken({
      userId: USER_BRANCH_ADMIN,
      companyId: COMPANY_A,
      email: 'ba-multi@acme.test',
      role: 'BRANCH_ADMIN',
      tokenVersion: 1,
    });
    vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
      id: USER_BRANCH_ADMIN,
      companyId: COMPANY_A,
      email: 'ba-multi@acme.test',
      fullName: 'Multi Branch Admin',
      role: 'BRANCH_ADMIN',
      isActive: true,
      tokenVersion: 1,
      company: { id: COMPANY_A, code: 'ACME', name: 'Acme', currency: 'INR', timezone: 'UTC' },
    } as any);
    vi.spyOn(BranchScopePolicy, 'resolveUserBranchContextFromDb').mockResolvedValue({
      isCompanyWide: false,
      allowedBranchIds: Object.freeze([BRANCH_A, BRANCH_B]),
      defaultBranchId: BRANCH_A,
    });
    vi.spyOn(PermissionService, 'getEffectivePermissionsForRole').mockResolvedValue({
      EMPLOYEE: ['VIEW', 'CREATE', 'EDIT', 'DEACTIVATE'],
    } as any);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

    const resignSpy = vi.spyOn(EmployeeService, 'resignEmployee').mockResolvedValue({
      id: EMP_TARGET_ID,
      status: 'EXITED',
      resignationDate: '2026-08-01',
      lastWorkingDate: '2026-08-15',
      ledgerId: null,
      ledgerCode: null,
      ledgerName: null,
      currentSalary: null,
      salaryRevisionsCount: 0,
    } as any);

    const baRes = await request(app)
      .post(`/api/employees/${EMP_TARGET_ID}/resign`)
      .set('Authorization', `Bearer ${multiBaToken}`)
      .send({ resignationDate: '2026-08-01', lastWorkingDate: '2026-08-15' });
    expect(baRes.status).toBe(200);
    expect(baRes.body?.status).toBe('EXITED');
    expect(resignSpy).toHaveBeenCalledTimes(1);

    // 3. Multi-branch BRANCH_ADMIN supplying an unauthorized branchId in body is rejected by middleware with 403
    const badBranchRes = await request(app)
      .post(`/api/employees/${EMP_TARGET_ID}/resign`)
      .set('Authorization', `Bearer ${multiBaToken}`)
      .send({ resignationDate: '2026-08-01', lastWorkingDate: '2026-08-15', branchId: BRANCH_C });
    expect(badBranchRes.status).toBe(403);
    expect(resignSpy).toHaveBeenCalledTimes(1);
  });
});
