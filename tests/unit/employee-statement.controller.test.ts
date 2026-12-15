import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuthUser, Role } from '../../src/shared/types.js';

describe('Batch 5 — Employee Account Statement Controller, Routing & Access-Control Tests', () => {
  const app = createApp();

  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';
  const empA1Id = '33333333-3333-4333-8333-333333333301';
  const empA2Id = '33333333-3333-4333-8333-333333333302';
  const empUnlinkedId = '33333333-3333-4333-8333-333333333303';
  const ledgerA1Id = '55555555-5555-4555-8555-555555555501';
  const groupAId = '66666666-6666-4666-8666-666666666601';

  const makeUser = (role: Role, companyId: string, idSuffix: string): AuthUser => ({
    id: `user-${idSuffix}`,
    userId: `user-${idSuffix}`,
    companyId,
    email: `${idSuffix}@company.test`,
    fullName: `${role} ${idSuffix}`,
    role,
    isActive: true,
    tokenVersion: 1,
  });

  const employeeUserA1 = makeUser('EMPLOYEE', companyA, 'emp-a1');
  const employeeUserNoProfile = makeUser('EMPLOYEE', companyA, 'emp-no-profile');
  const adminA = makeUser('ADMIN', companyA, 'admin-a');
  const viceAdminA = makeUser('VICE_ADMIN', companyA, 'va-a');
  const adminB = makeUser('ADMIN', companyB, 'admin-b');

  let rolePermissionOverrides: Record<string, boolean>;

  const setOverride = (
    companyId: string,
    role: Role,
    module: string,
    action: string,
    isGranted: boolean
  ) => {
    rolePermissionOverrides[`${companyId}:${role}:${module}:${action}`] = isGranted;
  };

  const employeeA1Row = {
    id: empA1Id,
    companyId: companyA,
    userId: employeeUserA1.id,
    employeeCode: 'EMP-001',
    fullName: 'Asha Rao',
    status: 'ACTIVE' as const,
    dateOfJoining: new Date('2025-01-15T00:00:00.000Z'),
    ledgerId: ledgerA1Id,
    department: { name: 'Engineering' },
    designation: { name: 'Senior Engineer' },
  };

  const employeeUnlinkedRow = {
    id: empUnlinkedId,
    companyId: companyA,
    userId: 'user-unlinked',
    employeeCode: 'EMP-003',
    fullName: 'Legacy Employee',
    status: 'ACTIVE' as const,
    dateOfJoining: new Date('2024-01-01T00:00:00.000Z'),
    ledgerId: null,
    department: null,
    designation: null,
  };

  const ledgerA1Row = {
    id: ledgerA1Id,
    companyId: companyA,
    groupId: groupAId,
    code: '2100-001',
    name: 'Asha Rao (EMP-001)',
    description: null,
    currency: 'INR',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'CREDIT' as const,
    paymentClassification: 'EMPLOYEE_PAYABLE' as const,
    createdAt: new Date('2025-01-15T00:00:00.000Z'),
    group: {
      id: groupAId,
      name: 'Employees & Payroll',
      rootType: 'LIABILITY' as const,
    },
  };

  const sampleJournalLines = [
    {
      id: 'jl-ctrl-1',
      journalId: 'je-ctrl-1',
      companyId: companyA,
      ledgerId: ledgerA1Id,
      lineNumber: 2,
      debit: '0.0000',
      credit: '5000.0000',
      description: 'Salary payable: Asha Rao',
      journal: {
        id: 'je-ctrl-1',
        voucherNumber: 'JV-2026-0001',
        idempotencyKey: 'PAYROLL-mar-2026',
        entryDate: new Date('2026-03-31T00:00:00.000Z'),
        narration: 'Payroll March 2026',
        reference: 'PAYROLL-2026-03',
        status: 'POSTED' as const,
        reversalOfId: null,
        payslips: [{ id: 'ps-1' }],
        expenseClaims: [],
        expensePaymentClaims: [],
        paymentVouchers: [],
        paymentVoucherReversals: [],
      },
    },
  ];

  const userByToken: Record<string, AuthUser> = {
    'tok-emp-a1': employeeUserA1,
    'tok-emp-noprofile': employeeUserNoProfile,
    'tok-admin-a': adminA,
    'tok-va-a': viceAdminA,
    'tok-admin-b': adminB,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    rolePermissionOverrides = {};

    vi.spyOn(AuthService, 'verifySessionToken').mockImplementation((token: string) => {
      const user = userByToken[token];
      if (!user) return null;
      return {
        userId: user.id,
        email: user.email,
        companyId: user.companyId,
        role: user.role,
        tokenVersion: user.tokenVersion ?? 1,
        exp: Date.now() + 60_000,
      };
    });

    vi.spyOn(AuthService, 'validateSessionUser').mockImplementation(async (payload) => {
      const found = Object.values(userByToken).find(
        (u) => u.id === payload.userId && u.companyId === payload.companyId
      );
      return found ?? null;
    });

    vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async (args: any) => {
      const keyObj = args?.where?.companyId_role_module_action;
      if (!keyObj) return null;
      const lookup = `${keyObj.companyId}:${keyObj.role}:${keyObj.module}:${keyObj.action}`;
      if (lookup in rolePermissionOverrides) {
        return { isGranted: rolePermissionOverrides[lookup] } as any;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const where = args?.where || {};
      if (where.userId) {
        if (where.companyId === companyA && where.userId === employeeUserA1.id) {
          return employeeA1Row as any;
        }
        return null;
      }
      if (where.id) {
        if (where.companyId === companyA && where.id === empA1Id) {
          return employeeA1Row as any;
        }
        if (where.companyId === companyA && where.id === empUnlinkedId) {
          return employeeUnlinkedRow as any;
        }
        return null;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id === ledgerA1Id) {
        return ledgerA1Row as any;
      }
      return null;
    }) as any);

    vi.spyOn(prisma.journalLine, 'findMany').mockImplementation((async (args: any) => {
      if (args?.select?.debit && args?.select?.credit && !args?.include) {
        return [] as any;
      }
      return sampleJournalLines as any;
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res1 = await request(app).get('/api/employees/self/statement');
    expect(res1.status).toBe(401);

    const res2 = await request(app).get(`/api/employees/${empA1Id}/statement`);
    expect(res2.status).toBe(401);
  });

  it('allows EMPLOYEE to access own statement exclusively through GET /api/employees/self/statement without ACCOUNTING:VIEW', async () => {
    const res = await request(app)
      .get('/api/employees/self/statement?fromDate=2026-03-01&toDate=2026-03-31&employeeId=ignored-other-id')
      .set('Authorization', 'Bearer tok-emp-a1');

    expect(res.status).toBe(200);
    expect(res.body.employee.id).toBe(empA1Id);
    expect(res.body.ledger.id).toBe(ledgerA1Id);
    expect(res.body.closingBalance).toBe('5000.0000');
    expect(res.body.closingBalanceType).toBe('CREDIT');
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.lines[0].sourceType).toBe('SALARY_POSTING');
  });

  it('returns 404 EMPLOYEE_SELF_NOT_FOUND when self-service caller has no linked Employee record', async () => {
    const res = await request(app)
      .get('/api/employees/self/statement')
      .set('Authorization', 'Bearer tok-emp-noprofile');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('EMPLOYEE_SELF_NOT_FOUND');
  });

  it('blocks EMPLOYEE on GET /api/employees/:id/statement with 403 FORBIDDEN for BOTH other employee IDs and own ID', async () => {
    const otherRes = await request(app)
      .get(`/api/employees/${empA2Id}/statement`)
      .set('Authorization', 'Bearer tok-emp-a1');
    expect(otherRes.status).toBe(403);
    expect(otherRes.body.error.code).toBe('FORBIDDEN');

    const ownIdRes = await request(app)
      .get(`/api/employees/${empA1Id}/statement`)
      .set('Authorization', 'Bearer tok-emp-a1');
    expect(ownIdRes.status).toBe(403);
    expect(ownIdRes.body.error.code).toBe('FORBIDDEN');
  });

  it('allows non-employee users with EMPLOYEE:VIEW to access GET /api/employees/:id/statement', async () => {
    const res = await request(app)
      .get(`/api/employees/${empA1Id}/statement?fromDate=2026-03-01&toDate=2026-03-31`)
      .set('Authorization', 'Bearer tok-va-a');

    expect(res.status).toBe(200);
    expect(res.body.employee.id).toBe(empA1Id);
    expect(res.body.closingBalance).toBe('5000.0000');
  });

  it('enforces explicit DB RolePermission deny overrides on EMPLOYEE:VIEW and NEVER accepts ACCOUNTING:VIEW alone', async () => {
    // Explicitly deny EMPLOYEE:VIEW while explicitly granting ACCOUNTING:VIEW for VICE_ADMIN
    setOverride(companyA, 'VICE_ADMIN', 'EMPLOYEE', 'VIEW', false);
    setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'VIEW', true);

    const res = await request(app)
      .get(`/api/employees/${empA1Id}/statement`)
      .set('Authorization', 'Bearer tok-va-a');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');
  });

  it('enforces strict multi-tenant company isolation (cross-company employee ID returns 404)', async () => {
    const res = await request(app)
      .get(`/api/employees/${empA1Id}/statement`)
      .set('Authorization', 'Bearer tok-admin-b');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('EMPLOYEE_NOT_FOUND');
  });

  it('returns 422 EMPLOYEE_LEDGER_NOT_LINKED for unlinked employee and 400 for invalid date queries', async () => {
    const unlinkedRes = await request(app)
      .get(`/api/employees/${empUnlinkedId}/statement`)
      .set('Authorization', 'Bearer tok-admin-a');
    expect(unlinkedRes.status).toBe(422);
    expect(unlinkedRes.body.error.code).toBe('EMPLOYEE_LEDGER_NOT_LINKED');

    const badDateRes = await request(app)
      .get(`/api/employees/${empA1Id}/statement?fromDate=2026-02-30`)
      .set('Authorization', 'Bearer tok-admin-a');
    expect(badDateRes.status).toBe(400);

    const arrayParamRes = await request(app)
      .get(`/api/employees/${empA1Id}/statement?fromDate=2026-01-01&fromDate=2026-02-01`)
      .set('Authorization', 'Bearer tok-admin-a');
    expect(arrayParamRes.status).toBe(400);
  });
});
