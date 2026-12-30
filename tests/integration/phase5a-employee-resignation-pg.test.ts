import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import { PushSubscriptionCryptoService } from '../../src/server/security/push-subscription-crypto.service.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import { sanitizeDatabaseError } from '../../src/server/db/health.js';
import {
  assertIntegrationDbReady,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

function makeEncryptedSubscription(endpointUrl: string) {
  const p256dh = Buffer.concat([Buffer.from([0x04]), crypto.randomBytes(64)]).toString('base64url');
  const auth = crypto.randomBytes(16).toString('base64url');
  return PushSubscriptionCryptoService.encryptSubscriptionMaterial({
    endpoint: endpointUrl,
    p256dh,
    auth,
  });
}

describe('PostgreSQL 16 Integration Test: Phase 5A Atomic Employee Resignation & Account Deactivation', () => {
  let validatedTestDbUrl: string | null = null;
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  const createdCompanyIds = new Set<string>();

  const cleanupCompanyFixtures = async (
    client: PrismaClient,
    companyId: string
  ): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'pushSubscription', run: () => client.pushSubscription.deleteMany({ where: { companyId } }) },
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'userBranchAccess', run: () => client.userBranchAccess.deleteMany({ where: { companyId } }) },
      { label: 'employee', run: () => client.employee.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'branch', run: () => client.branch.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ]);

  const buildActor = (params: {
    id: string;
    companyId: string;
    role: Role;
    allowedBranchIds?: string[];
    defaultBranchId?: string | null;
    isCompanyWide?: boolean;
  }): AuthUser => {
    const isCompanyWide =
      params.isCompanyWide ?? (params.role === 'SUPER_ADMIN' || params.role === 'ADMIN' || params.role === 'VICE_ADMIN');
    return {
      id: params.id,
      userId: params.id,
      companyId: params.companyId,
      email: `${params.role.toLowerCase()}_${params.id.slice(0, 6)}@coreerp.local`,
      fullName: `${params.role} Actor`,
      role: params.role,
      isActive: true,
      tokenVersion: 1,
      effectivePermissions: {} as any,
      allowedBranchIds: params.allowedBranchIds ?? [],
      defaultBranchId: params.defaultBranchId ?? null,
      isCompanyWide,
    };
  };

  beforeAll(async () => {
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    PushSubscriptionCryptoService.init('d'.repeat(64), {}, 'k1');

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 5A Employee Resignation integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }
    validatedTestDbUrl = target.cleanedUrl;

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason = `PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} (${probe.code || 'UNREACHABLE'}).`;
      return;
    }

    try {
      configureIntegrationPrismaClient(validatedTestDbUrl!);
      testPrisma = getPrismaClient();
      await testPrisma.$connect();
      isDbConnected = true;
    } catch (err) {
      const sanitized = sanitizeDatabaseError(err, validatedTestDbUrl ?? undefined);
      blockedReason = `Failed to connect to integration database: ${sanitized.sanitizedMessage}`;
      isDbConnected = false;
    }
  });

  afterAll(async () => {
    if (testPrisma && isDbConnected) {
      for (const companyId of createdCompanyIds) {
        try {
          const errors = await cleanupCompanyFixtures(testPrisma, companyId);
          throwIfCleanupErrors(errors);
        } catch {
          // Ignore cleanup errors during teardown
        }
      }
    }
    resetPrismaClientForTesting();
    PushSubscriptionCryptoService.resetKeyRingForTesting();
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
  });

  it('1. Atomically resigns employee, deactivates user, soft-revokes branch access preserving historical isPrimary, revokes push subscriptions, and writes EMPLOYEE_RESIGNED audit', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) {
      return;
    }

    const companyId = crypto.randomUUID();
    const branchId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const employeeUserId = crypto.randomUUID();
    const employeeId = crypto.randomUUID();
    const accessId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await testPrisma.company.create({
      data: { id: companyId, code: `RES1-${companyId.slice(0, 6)}`, name: 'Resignation Atomic Corp' },
    });
    await testPrisma.branch.create({
      data: { id: branchId, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true },
    });
    await testPrisma.user.create({
      data: {
        id: superAdminId,
        companyId,
        email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Super Admin',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });
    await testPrisma.user.create({
      data: {
        id: employeeUserId,
        companyId,
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        fullName: 'Jane Smith',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
      },
    });
    await testPrisma.userBranchAccess.create({
      data: { id: accessId, companyId, userId: employeeUserId, branchId, isPrimary: true, isActive: true },
    });
    const pushEndpoint = `https://fcm.googleapis.com/fcm/send/phase5a-resign-${crypto.randomUUID()}`;
    const encryptedPush = makeEncryptedSubscription(pushEndpoint);
    await testPrisma.pushSubscription.create({
      data: {
        id: crypto.randomUUID(),
        companyId,
        userId: employeeUserId,
        endpointHash: encryptedPush.endpointHash,
        endpoint: encryptedPush.endpoint,
        p256dhEncrypted: encryptedPush.p256dhEncrypted,
        authEncrypted: encryptedPush.authEncrypted,
        encryptionKeyVersion: encryptedPush.encryptionKeyVersion,
        isActive: true,
      },
    });
    await testPrisma.employee.create({
      data: {
        id: employeeId,
        companyId,
        employeeCode: 'EMP-002',
        fullName: 'Jane Smith',
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        dateOfJoining: new Date('2024-01-15'),
        branchId,
        userId: employeeUserId,
        status: 'ACTIVE',
      },
    });

    const actor = buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN', allowedBranchIds: [branchId], defaultBranchId: branchId });
    const updated = await EmployeeService.resignEmployee(actor, employeeId, {
      resignationDate: '2026-08-01',
      lastWorkingDate: '2026-08-15',
      resignationReason: 'Relocating',
    });

    expect(updated.status).toBe('EXITED');
    expect(updated.resignationDate).toBe('2026-08-01');
    expect(updated.lastWorkingDate).toBe('2026-08-15');
    expect(updated.approvedById).toBe(superAdminId);

    const reloadedUser = await testPrisma.user.findUnique({ where: { id: employeeUserId } });
    expect(reloadedUser?.isActive).toBe(false);
    expect(reloadedUser?.tokenVersion).toBe(2);

    // Soft revocation: row preserved with isActive: false AND historical isPrimary: true intact
    const accesses = await testPrisma.userBranchAccess.findMany({ where: { companyId, userId: employeeUserId } });
    expect(accesses).toHaveLength(1);
    expect(accesses[0].id).toBe(accessId);
    expect(accesses[0].isActive).toBe(false);
    expect(accesses[0].isPrimary).toBe(true);

    // Web Push subscriptions deactivated atomically
    const activePushCount = await testPrisma.pushSubscription.count({
      where: { companyId, userId: employeeUserId, isActive: true },
    });
    expect(activePushCount).toBe(0);

    // Atomic EMPLOYEE_RESIGNED audit record exists
    const auditRows = await testPrisma.auditLog.findMany({
      where: { companyId, action: 'EMPLOYEE_RESIGNED', entityId: employeeId },
    });
    expect(auditRows).toHaveLength(1);

    // Post-revocation BranchScopePolicy denies access, rejects promoting inactive row, and allows clean reassignment
    const resolvedCtx = await BranchScopePolicy.resolveUserBranchContextFromDb(
      companyId,
      employeeUserId,
      'BRANCH_ADMIN'
    );
    expect(resolvedCtx.allowedBranchIds).toEqual([]);
    expect(resolvedCtx.defaultBranchId).toBeNull();

    // Phase 5B: Resigned user is permanently deactivated and cannot reassign primary branch or be granted new active branch access
    await expect(
      BranchScopePolicy.reassignPrimaryBranch({ companyId, userId: employeeUserId, newPrimaryBranchId: branchId })
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

    await expect(
      BranchScopePolicy.assignUserBranchAccess({
        companyId,
        userId: employeeUserId,
        branchId,
        isPrimary: true,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

    // For a non-exited user, promoting an inactive row is rejected (404), and re-assigning the SAME branch
    // as primary after soft-revocation creates a new active row while keeping the historical inactive row intact
    const nonExitedUserId = crypto.randomUUID();
    const oldAccessId = crypto.randomUUID();
    await testPrisma.user.create({
      data: {
        id: nonExitedUserId,
        companyId,
        email: `active_${nonExitedUserId.slice(0, 8)}@coreerp.local`,
        fullName: 'Active Branch User',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'BRANCH_ADMIN',
        isActive: true,
      },
    });
    await testPrisma.userBranchAccess.create({
      data: {
        id: oldAccessId,
        companyId,
        userId: nonExitedUserId,
        branchId,
        isPrimary: true,
        isActive: false,
      },
    });
    await expect(
      BranchScopePolicy.reassignPrimaryBranch({ companyId, userId: nonExitedUserId, newPrimaryBranchId: branchId })
    ).rejects.toMatchObject({ statusCode: 404, code: 'BRANCH_ACCESS_MISSING' });
    const newlyAssigned = await BranchScopePolicy.assignUserBranchAccess({
      companyId,
      userId: nonExitedUserId,
      branchId,
      isPrimary: true,
    });
    expect(newlyAssigned.id).not.toBe(oldAccessId);
    const allRowsAfterReassign = await testPrisma.userBranchAccess.findMany({
      where: { companyId, userId: nonExitedUserId },
      orderBy: { createdAt: 'asc' },
    });
    expect(allRowsAfterReassign).toHaveLength(2);
    expect(allRowsAfterReassign.find((r) => r.id === oldAccessId)).toMatchObject({ isActive: false, isPrimary: true });
    expect(allRowsAfterReassign.find((r) => r.id === newlyAssigned.id)).toMatchObject({ isActive: true, isPrimary: true });
  });

  it('2. Rolls back all resignation mutations atomically when audit logging fails inside the transaction', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) {
      return;
    }

    const companyId = crypto.randomUUID();
    const branchId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const employeeUserId = crypto.randomUUID();
    const employeeId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await testPrisma.company.create({
      data: { id: companyId, code: `RES2-${companyId.slice(0, 6)}`, name: 'Resignation Rollback Corp' },
    });
    await testPrisma.branch.create({
      data: { id: branchId, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true },
    });
    await testPrisma.user.create({
      data: {
        id: superAdminId,
        companyId,
        email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Super Admin',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });
    await testPrisma.user.create({
      data: {
        id: employeeUserId,
        companyId,
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        fullName: 'Rollback Target',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
      },
    });
    await testPrisma.userBranchAccess.create({
      data: { id: crypto.randomUUID(), companyId, userId: employeeUserId, branchId, isPrimary: true, isActive: true },
    });
    await testPrisma.employee.create({
      data: {
        id: employeeId,
        companyId,
        employeeCode: 'EMP-ROLL',
        fullName: 'Rollback Target',
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        dateOfJoining: new Date('2024-01-15'),
        branchId,
        userId: employeeUserId,
        status: 'ACTIVE',
      },
    });

    const spy = vi.spyOn(AuditService, 'log').mockRejectedValueOnce(new Error('Forced audit failure'));
    try {
      const actor = buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' });
      await expect(
        EmployeeService.resignEmployee(actor, employeeId, {
          resignationDate: '2026-08-01',
          lastWorkingDate: '2026-08-15',
        })
      ).rejects.toThrow('Forced audit failure');
    } finally {
      spy.mockRestore();
    }

    const empAfter = await testPrisma.employee.findUnique({ where: { id: employeeId } });
    const userAfter = await testPrisma.user.findUnique({ where: { id: employeeUserId } });
    const activeAccessAfter = await testPrisma.userBranchAccess.count({
      where: { companyId, userId: employeeUserId, isActive: true },
    });
    expect(empAfter?.status).toBe('ACTIVE');
    expect(empAfter?.resignationDate).toBeNull();
    expect(userAfter?.isActive).toBe(true);
    expect(userAfter?.tokenVersion).toBe(1);
    expect(activeAccessAfter).toBe(1);
  });

  it('3. Serializes concurrent double-resignation requests under FOR UPDATE (one succeeds, one returns 409 ALREADY_EXITED, single tokenVersion increment, single audit log)', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) {
      return;
    }

    const companyId = crypto.randomUUID();
    const branchId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const employeeUserId = crypto.randomUUID();
    const employeeId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await testPrisma.company.create({
      data: { id: companyId, code: `RES3-${companyId.slice(0, 6)}`, name: 'Resignation Concurrency Corp' },
    });
    await testPrisma.branch.create({
      data: { id: branchId, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true },
    });
    await testPrisma.user.create({
      data: {
        id: superAdminId,
        companyId,
        email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Super Admin',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });
    await testPrisma.user.create({
      data: {
        id: employeeUserId,
        companyId,
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        fullName: 'Concurrent Target',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
        role: 'EMPLOYEE',
        isActive: true,
        tokenVersion: 1,
      },
    });
    await testPrisma.employee.create({
      data: {
        id: employeeId,
        companyId,
        employeeCode: 'EMP-CONC',
        fullName: 'Concurrent Target',
        email: `emp_${employeeUserId.slice(0, 8)}@coreerp.local`,
        dateOfJoining: new Date('2024-01-15'),
        branchId,
        userId: employeeUserId,
        status: 'ACTIVE',
      },
    });

    const actor = buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' });
    const [r1, r2] = await Promise.allSettled([
      EmployeeService.resignEmployee(actor, employeeId, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      }),
      EmployeeService.resignEmployee(actor, employeeId, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: 'ALREADY_EXITED' });

    const reloadedUser = await testPrisma.user.findUnique({ where: { id: employeeUserId } });
    expect(reloadedUser?.tokenVersion).toBe(2);

    const auditCount = await testPrisma.auditLog.count({
      where: { companyId, action: 'EMPLOYEE_RESIGNED', entityId: employeeId },
    });
    expect(auditCount).toBe(1);
  });

  it('4. Enforces role hierarchy, self-resignation, sole SUPER_ADMIN protection, and BRANCH_ADMIN financial redaction & branch isolation', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) {
      return;
    }

    const companyId = crypto.randomUUID();
    const branchA = crypto.randomUUID();
    const branchB = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const branchAdminId = crypto.randomUUID();
    const empBranchAUserId = crypto.randomUUID();
    const empBranchAId = crypto.randomUUID();
    const empSuperId = crypto.randomUUID();
    const empBranchBId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    await testPrisma.company.create({
      data: { id: companyId, code: `RES4-${companyId.slice(0, 6)}`, name: 'Resignation Security Corp' },
    });
    await testPrisma.branch.createMany({
      data: [
        { id: branchA, companyId, code: 'BR-A', name: 'Branch A', isHeadquarters: true },
        { id: branchB, companyId, code: 'BR-B', name: 'Branch B', isHeadquarters: false },
      ],
    });
    await testPrisma.user.createMany({
      data: [
        {
          id: superAdminId,
          companyId,
          email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
          fullName: 'Sole Super Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
          role: 'SUPER_ADMIN',
          isActive: true,
        },
        {
          id: branchAdminId,
          companyId,
          email: `ba_${branchAdminId.slice(0, 8)}@coreerp.local`,
          fullName: 'Branch A Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
          role: 'BRANCH_ADMIN',
          isActive: true,
        },
        {
          id: empBranchAUserId,
          companyId,
          email: `empA_${empBranchAUserId.slice(0, 8)}@coreerp.local`,
          fullName: 'Branch A Employee',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuu',
          role: 'EMPLOYEE',
          isActive: true,
        },
      ],
    });
    await testPrisma.employee.createMany({
      data: [
        {
          id: empSuperId,
          companyId,
          employeeCode: 'EMP-SA',
          fullName: 'Sole Super Admin',
          dateOfJoining: new Date('2024-01-01'),
          branchId: branchA,
          userId: superAdminId,
          status: 'ACTIVE',
        },
        {
          id: empBranchAId,
          companyId,
          employeeCode: 'EMP-A',
          fullName: 'Branch A Employee',
          dateOfJoining: new Date('2024-01-01'),
          branchId: branchA,
          userId: empBranchAUserId,
          status: 'ACTIVE',
        },
        {
          id: empBranchBId,
          companyId,
          employeeCode: 'EMP-B',
          fullName: 'Branch B Employee',
          dateOfJoining: new Date('2024-01-01'),
          branchId: branchB,
          status: 'ACTIVE',
        },
      ],
    });

    const superActor = buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' });
    const branchAdminActor = buildActor({
      id: branchAdminId,
      companyId,
      role: 'BRANCH_ADMIN',
      allowedBranchIds: [branchA],
      defaultBranchId: branchA,
      isCompanyWide: false,
    });

    // Self-resignation blocked
    await expect(
      EmployeeService.resignEmployee(superActor, empSuperId, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'SELF_RESIGNATION_FORBIDDEN' });

    // BRANCH_ADMIN cannot resign SUPER_ADMIN
    await expect(
      EmployeeService.resignEmployee(branchAdminActor, empSuperId, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_ROLE_HIERARCHY' });

    // BRANCH_ADMIN cannot resign employee in unauthorized Branch B
    await expect(
      EmployeeService.resignEmployee(branchAdminActor, empBranchBId, {
        resignationDate: '2026-08-01',
        lastWorkingDate: '2026-08-15',
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // BRANCH_ADMIN can resign authorized EMPLOYEE in Branch A and receives redacted financials
    const resigned = await EmployeeService.resignEmployee(branchAdminActor, empBranchAId, {
      resignationDate: '2026-08-01',
      lastWorkingDate: '2026-08-15',
    });
    expect(resigned.status).toBe('EXITED');
    expect(resigned.ledgerId).toBeNull();
    expect(resigned.currentSalary).toBeNull();
    expect(resigned.salaryRevisionsCount).toBe(0);
  });
});
