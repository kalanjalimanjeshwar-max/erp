/**
 * CoreERP Multi-Branch Phase 1A — Isolated PostgreSQL 16 Integration Test
 *
 * Scope & Safety:
 * 1. Dedicated Test Database ONLY: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting localhost:5434/core_erp_integration_test with DATABASE_URL unset.
 * 2. Never touches production, development, or NAMMA MEDIA live company data.
 * 3. If TEST_DATABASE_URL is unset or PostgreSQL 16 on localhost:5434 is unreachable, marks tests
 *    explicitly as [BLOCKED / NOT RUN] via `assertIntegrationDbReady` (never silently passes).
 * 4. Verifies against real PostgreSQL 16 + Express app:
 *    - Partial unique index `UserBranchAccess_companyId_userId_single_primary_key` rejects a second
 *      `isPrimary = true` row for the same `(companyId, userId)` with SQLSTATE 23505 / Prisma P2002,
 *      while allowing multiple `isPrimary = false` rows and separate users with `isPrimary = true`.
 *    - Composite tenant foreign keys (`UserBranchAccess_userId_companyId_fkey` and
 *      `UserBranchAccess_branchId_companyId_fkey`) reject cross-company user/branch assignments.
 *    - `BranchScopePolicy.assignUserBranchAccess` and `reassignPrimaryBranch` atomically maintain
 *      strictly one primary branch (including under concurrent reassignment races) and deterministically
 *      update `resolveUserBranchContextFromDb().defaultBranchId`.
 *    - Real DB query-level branch isolation on `GET /api/attendance`, `GET /api/leave/requests`,
 *      `GET /api/biometric/punches`, and `GET /api/employees/biometric-options`, plus cross-branch
 *      read/write rejection and company-wide route denial for `BRANCH_ADMIN`, while preserving
 *      `SUPER_ADMIN` company-wide access and `EMPLOYEE` self-service.
 */

import crypto from 'node:crypto';
import request from 'supertest';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.js';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import {
  assertIntegrationDbReady,
  assertPgConstraintRejection,
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  disconnectIntegrationClients,
  IntegrationFixtureScope,
  INTEGRATION_TEST_DB_NAME,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

function makeToken(user: {
  id: string;
  companyId: string;
  email: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'BRANCH_ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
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

describe('Phase 1A — Isolated PostgreSQL 16 Multi-Branch Security & Primary-Branch Integrity Integration Test', () => {
  let testPrisma: PrismaClient | null = null;
  let isDbConnected = false;
  let blockedReason = '';
  const activeScopes: IntegrationFixtureScope[] = [];
  const ownedBranchIdsByCompany = new Map<string, string[]>();

  async function cleanupPhase1aExtras(db: PrismaClient, companyIds: string[]): Promise<string[]> {
    const errors: string[] = [];
    if (companyIds.length === 0) return errors;

    const steps: Array<{ label: string; run: () => Promise<unknown> }> = [
      {
        label: 'auditLog.deleteMany',
        run: () => db.auditLog.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'rawPunchLog.deleteMany',
        run: () => db.rawPunchLog.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'attendanceInterval.deleteMany',
        run: () => db.attendanceInterval.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'attendancePunchEvent.deleteMany',
        run: () => db.attendancePunchEvent.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'attendance.deleteMany',
        run: () => db.attendance.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'leaveRequest.deleteMany',
        run: () => db.leaveRequest.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'leaveType.deleteMany',
        run: () => db.leaveType.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'companySetting.deleteMany',
        run: () => db.companySetting.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'userBranchAccess.deleteMany',
        run: () => db.userBranchAccess.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'biometricTerminal.deleteMany',
        run: () => db.biometricTerminal.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'employee.deleteMany',
        run: () => db.employee.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
      {
        label: 'branch.deleteMany',
        run: () => db.branch.deleteMany({ where: { companyId: { in: companyIds } } }),
      },
    ];

    for (const step of steps) {
      try {
        await step.run();
      } catch (err) {
        errors.push(`${step.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const cid of companyIds) {
      ownedBranchIdsByCompany.delete(cid);
    }

    return errors;
  }

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 1A Multi-Branch PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(
        `\n${blockedReason}` +
          '\nTo run against isolated PostgreSQL 16:' +
          '\n  1. docker compose --env-file .env.integration-test -f docker-compose.integration-test.yml up -d' +
          '\n  2. DATABASE_URL="postgresql://erp_integration_user:<password>@localhost:5434/core_erp_integration_test?schema=public" npx prisma migrate deploy' +
          '\n  3. TEST_DATABASE_URL="postgresql://erp_integration_user:<password>@localhost:5434/core_erp_integration_test?schema=public" node scripts/run-integration-tests.mjs tests/integration/phase1a-multi-branch-pg.test.ts\n'
      );
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(blockedReason);
      return;
    }

    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    await testPrisma.$connect();
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    const rows = await testPrisma.$queryRawUnsafe<Array<{ version: string; db_name: string }>>(
      'SELECT version() AS version, current_database() AS db_name;'
    );
    const versionString = rows[0]?.version || '';
    const dbName = rows[0]?.db_name || '';

    if (!/PostgreSQL\s+16\b/i.test(versionString)) {
      throw new Error('[SECURITY FATAL] Phase 1A integration test requires PostgreSQL major version 16.');
    }
    if (dbName !== INTEGRATION_TEST_DB_NAME) {
      throw new Error(
        `[SECURITY FATAL] Phase 1A integration test connected to unexpected database "${dbName}".`
      );
    }

    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected) {
        const companyIds = Array.from(ownedBranchIdsByCompany.keys());
        cleanupErrors.push(...(await cleanupPhase1aExtras(testPrisma, companyIds)));

        for (const scope of activeScopes) {
          if (scope.hasTrackedRecords()) {
            const scopeErrors = await scope.cleanup(testPrisma, { returnErrors: true });
            cleanupErrors.push(...scopeErrors);
          }
        }
      }
    } finally {
      const disconnectErrors = await disconnectIntegrationClients([
        { label: 'testPrisma', client: testPrisma },
      ]);
      cleanupErrors.push(...disconnectErrors);
      resetPrismaClientForTesting();
    }

    throwIfCleanupErrors(cleanupErrors, 'phase1a-multi-branch-pg');
  });

  it('enforces PostgreSQL partial unique index for single primary branch per (companyId, userId) and composite tenant FKs', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });
    const db = testPrisma!;

    const scope = createIntegrationFixtureScope('P1ADB', 'phase1a-primary-branch-constraints');
    activeScopes.push(scope);

    const companyA = await scope.createCompany(db, {
      name: `Phase1A Company A ${scope.tokens.runToken}`,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    });
    const companyB = await scope.createCompany(db, {
      name: `Phase1A Company B ${scope.tokens.runToken}`,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    });
    ownedBranchIdsByCompany.set(companyA.id, []);
    ownedBranchIdsByCompany.set(companyB.id, []);

    try {
      const branchA1 = await db.branch.create({
        data: { companyId: companyA.id, code: 'BR-A1', name: 'Branch A1', isActive: true },
      });
      const branchA2 = await db.branch.create({
        data: { companyId: companyA.id, code: 'BR-A2', name: 'Branch A2', isActive: true },
      });
      const branchA3 = await db.branch.create({
        data: { companyId: companyA.id, code: 'BR-A3', name: 'Branch A3', isActive: true },
      });
      const branchB1 = await db.branch.create({
        data: { companyId: companyB.id, code: 'BR-B1', name: 'Branch B1', isActive: true },
      });

      const userA1 = await db.user.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          email: `ba1-${scope.tokens.runToken}@coreerp.local`,
          fullName: 'Branch Admin A1',
          role: 'BRANCH_ADMIN',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          isActive: true,
        },
      });
      scope.trackUserId(userA1.id);

      const userA2 = await db.user.create({
        data: {
          id: crypto.randomUUID(),
          companyId: companyA.id,
          email: `ba2-${scope.tokens.runToken}@coreerp.local`,
          fullName: 'Branch Admin A2',
          role: 'BRANCH_ADMIN',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          isActive: true,
        },
      });
      scope.trackUserId(userA2.id);

      // 1. First primary branch succeeds
      await db.userBranchAccess.create({
        data: {
          companyId: companyA.id,
          userId: userA1.id,
          branchId: branchA1.id,
          isPrimary: true,
        },
      });

      // 2. Second primary branch for the SAME (companyId, userId) MUST be rejected by PostgreSQL partial unique index
      await assertPgConstraintRejection(
        db.userBranchAccess.create({
          data: {
            companyId: companyA.id,
            userId: userA1.id,
            branchId: branchA2.id,
            isPrimary: true,
          },
        }),
        {
          label: 'duplicate primary branch for same user in same company',
          expectedConstraintName: 'UserBranchAccess_companyId_userId_single_primary_key',
          expectedPgSqlState: '23505',
          expectedPrismaCode: 'P2002',
          expectedPattern: /UserBranchAccess_companyId_userId_single_primary_key|23505|unique/i,
        }
      );

      // 3. Multiple non-primary branches for the same user succeed
      await db.userBranchAccess.create({
        data: { companyId: companyA.id, userId: userA1.id, branchId: branchA2.id, isPrimary: false },
      });
      await db.userBranchAccess.create({
        data: { companyId: companyA.id, userId: userA1.id, branchId: branchA3.id, isPrimary: false },
      });

      // 4. Different user in the same company can still have their own primary branch
      await db.userBranchAccess.create({
        data: { companyId: companyA.id, userId: userA2.id, branchId: branchA2.id, isPrimary: true },
      });

      // 5. Cross-company branch assignment MUST be rejected by composite FK UserBranchAccess_branchId_companyId_fkey
      await assertPgConstraintRejection(
        db.userBranchAccess.create({
          data: {
            companyId: companyA.id,
            userId: userA1.id,
            branchId: branchB1.id,
            isPrimary: false,
          },
        }),
        {
          label: 'cross-company branch FK rejection',
          expectedConstraintName: 'UserBranchAccess_branchId_companyId_fkey',
          expectedPgSqlState: '23503',
          expectedPrismaCode: 'P2003',
          expectedPattern: /UserBranchAccess_branchId_companyId_fkey|23503|foreign key/i,
        }
      );

      // 6. Transactional primary branch reassignment + concurrent reassignment race leaves strictly ONE primary branch
      const reassigned = await BranchScopePolicy.reassignPrimaryBranch({
        companyId: companyA.id,
        userId: userA1.id,
        newPrimaryBranchId: branchA2.id,
      });
      expect(reassigned.branchId).toBe(branchA2.id);
      expect(reassigned.isPrimary).toBe(true);

      const [race1, race2] = await Promise.allSettled([
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: companyA.id,
          userId: userA1.id,
          newPrimaryBranchId: branchA1.id,
        }),
        BranchScopePolicy.reassignPrimaryBranch({
          companyId: companyA.id,
          userId: userA1.id,
          newPrimaryBranchId: branchA3.id,
        }),
      ]);
      const fulfilledCount = [race1, race2].filter((r) => r.status === 'fulfilled').length;
      expect(fulfilledCount).toBeGreaterThanOrEqual(1);

      const primaryRows = await db.userBranchAccess.findMany({
        where: { companyId: companyA.id, userId: userA1.id, isPrimary: true },
      });
      expect(primaryRows).toHaveLength(1);
      expect([branchA1.id, branchA3.id]).toContain(primaryRows[0].branchId);

      const resolvedCtx = await BranchScopePolicy.resolveUserBranchContextFromDb(
        companyA.id,
        userA1.id,
        'BRANCH_ADMIN'
      );
      expect(resolvedCtx.defaultBranchId).toBe(primaryRows[0].branchId);
      expect(resolvedCtx.allowedBranchIds[0]).toBe(primaryRows[0].branchId);
    } finally {
      const extraErrors = await cleanupPhase1aExtras(db, [companyA.id, companyB.id]);
      const scopeErrors = await scope.cleanup(db, { returnErrors: true });
      throwIfCleanupErrors([...extraErrors, ...scopeErrors], 'phase1a-primary-branch-constraints');
    }
  });

  it('enforces real PostgreSQL DB query-level branch isolation on HTTP endpoints for BRANCH_ADMIN while preserving SUPER_ADMIN and EMPLOYEE', async (ctx) => {
    assertIntegrationDbReady(ctx, { isDbConnected, blockedReason });
    const db = testPrisma!;
    const app = createApp();

    const scope = createIntegrationFixtureScope('P1AHTTP', 'phase1a-http-branch-isolation');
    activeScopes.push(scope);

    const company = await scope.createCompany(db, {
      name: `Phase1A HTTP Co ${scope.tokens.runToken}`,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    });
    ownedBranchIdsByCompany.set(company.id, []);

    try {
      const branchA = await db.branch.create({
        data: { companyId: company.id, code: 'BR-A', name: 'Branch Alpha', isActive: true },
      });
      const branchB = await db.branch.create({
        data: { companyId: company.id, code: 'BR-B', name: 'Branch Beta', isActive: true },
      });

      const superAdmin = await scope.createUser(db, {
        companyId: company.id,
        fullName: 'Super Admin',
        role: 'SUPER_ADMIN',
      });

      const branchAdminA = await db.user.create({
        data: {
          id: crypto.randomUUID(),
          companyId: company.id,
          email: `ba-http-${scope.tokens.runToken}@coreerp.local`,
          fullName: 'Branch A Admin',
          role: 'BRANCH_ADMIN',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          isActive: true,
        },
      });
      scope.trackUserId(branchAdminA.id);

      const empUserA = await scope.createUser(db, {
        companyId: company.id,
        fullName: 'Employee Self',
        role: 'EMPLOYEE',
      });

      await BranchScopePolicy.assignUserBranchAccess({
        companyId: company.id,
        userId: branchAdminA.id,
        branchId: branchA.id,
        isPrimary: true,
      });

      const empA = await db.employee.create({
        data: {
          companyId: company.id,
          branchId: branchA.id,
          userId: empUserA.id,
          employeeCode: `EMPA-${scope.tokens.runToken}`,
          fullName: 'Alice Alpha',
          dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
        },
      });
      const empB = await db.employee.create({
        data: {
          companyId: company.id,
          branchId: branchB.id,
          employeeCode: `EMPB-${scope.tokens.runToken}`,
          fullName: 'Bob Beta',
          dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
        },
      });

      const termA = await db.biometricTerminal.create({
        data: {
          companyId: company.id,
          branchId: branchA.id,
          deviceSerialNumber: `SNA-${scope.tokens.runToken}`,
          name: 'Gate Alpha',
          terminalModel: 'eSSL X2008',
          apiKeyHash: 'hash_a',
          apiKeyPrefix: 'bio_a',
          registeredByUserId: superAdmin.id,
          isActive: true,
        },
      });
      const termB = await db.biometricTerminal.create({
        data: {
          companyId: company.id,
          branchId: branchB.id,
          deviceSerialNumber: `SNB-${scope.tokens.runToken}`,
          name: 'Gate Beta',
          terminalModel: 'eSSL X2008',
          apiKeyHash: 'hash_b',
          apiKeyPrefix: 'bio_b',
          registeredByUserId: superAdmin.id,
          isActive: true,
        },
      });

      const leaveType = await db.leaveType.create({
        data: {
          companyId: company.id,
          code: 'CL',
          name: 'Casual Leave',
          isPaid: true,
          defaultAllowance: 12,
          isActive: true,
        },
      });

      const attA = await db.attendance.create({
        data: {
          companyId: company.id,
          employeeId: empA.id,
          workDate: new Date('2026-12-20T00:00:00.000Z'),
          status: 'PRESENT',
          source: 'MANUAL',
        },
      });
      const attB = await db.attendance.create({
        data: {
          companyId: company.id,
          employeeId: empB.id,
          workDate: new Date('2026-12-20T00:00:00.000Z'),
          status: 'PRESENT',
          source: 'MANUAL',
        },
      });

      const leaveA = await db.leaveRequest.create({
        data: {
          companyId: company.id,
          employeeId: empA.id,
          leaveTypeId: leaveType.id,
          startDate: new Date('2026-12-22T00:00:00.000Z'),
          endDate: new Date('2026-12-22T00:00:00.000Z'),
          totalDays: 1,
          status: 'PENDING',
        },
      });
      const leaveB = await db.leaveRequest.create({
        data: {
          companyId: company.id,
          employeeId: empB.id,
          leaveTypeId: leaveType.id,
          startDate: new Date('2026-12-22T00:00:00.000Z'),
          endDate: new Date('2026-12-22T00:00:00.000Z'),
          totalDays: 1,
          status: 'PENDING',
        },
      });

      const punchA = await db.rawPunchLog.create({
        data: {
          companyId: company.id,
          terminalId: termA.id,
          userEnrollmentId: '101',
          punchTime: new Date('2026-12-20T03:30:00.000Z'),
          idempotencyKey: `p1a-punch-a-${scope.tokens.runToken}`,
          matchedEmployeeId: empA.id,
          syncStatus: 'PENDING',
        },
      });
      const punchB = await db.rawPunchLog.create({
        data: {
          companyId: company.id,
          terminalId: termB.id,
          userEnrollmentId: '202',
          punchTime: new Date('2026-12-20T03:35:00.000Z'),
          idempotencyKey: `p1a-punch-b-${scope.tokens.runToken}`,
          matchedEmployeeId: empB.id,
          syncStatus: 'PENDING',
        },
      });

      const baToken = makeToken({
        id: branchAdminA.id,
        companyId: company.id,
        email: branchAdminA.email,
        role: 'BRANCH_ADMIN',
        tokenVersion: branchAdminA.tokenVersion,
      });
      const superToken = makeToken({
        id: superAdmin.id,
        companyId: company.id,
        email: superAdmin.email,
        role: 'SUPER_ADMIN',
        tokenVersion: superAdmin.tokenVersion,
      });
      const empToken = makeToken({
        id: empUserA.id,
        companyId: company.id,
        email: empUserA.email,
        role: 'EMPLOYEE',
        tokenVersion: empUserA.tokenVersion,
      });

      // 1. GET /api/attendance -> BRANCH_ADMIN sees ONLY attA; SUPER_ADMIN sees both; EMPLOYEE sees self
      const baAttRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${baToken}`);
      expect(baAttRes.status).toBe(200);
      expect(baAttRes.body.items.map((r: { id: string }) => r.id)).toEqual([attA.id]);
      expect(baAttRes.body.total).toBe(1);

      const baAttCrossRes = await request(app)
        .get(`/api/attendance/${attB.id}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(baAttCrossRes.status).toBe(403);
      expect(baAttCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const superAttRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${superToken}`);
      expect(superAttRes.status).toBe(200);
      expect(superAttRes.body.total).toBe(2);

      const empAttRes = await request(app)
        .get('/api/attendance')
        .set('Authorization', `Bearer ${empToken}`);
      expect(empAttRes.status).toBe(200);
      expect(empAttRes.body.items.map((r: { id: string }) => r.id)).toEqual([attA.id]);

      // 2. GET /api/leave/requests -> BRANCH_ADMIN sees ONLY leaveA; cross-branch review rejected
      const baLeaveRes = await request(app)
        .get('/api/leave/requests')
        .set('Authorization', `Bearer ${baToken}`);
      expect(baLeaveRes.status).toBe(200);
      expect(baLeaveRes.body.items.map((r: { id: string }) => r.id)).toEqual([leaveA.id]);
      expect(baLeaveRes.body.total).toBe(1);

      const baApproveCrossRes = await request(app)
        .post(`/api/leave/requests/${leaveB.id}/approve`)
        .set('Authorization', `Bearer ${baToken}`)
        .send({});
      expect(baApproveCrossRes.status).toBe(403);
      expect(baApproveCrossRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 3. GET /api/biometric/punches -> BRANCH_ADMIN sees ONLY punchA; cross-branch terminal/employee rejected
      const baPunchRes = await request(app)
        .get('/api/biometric/punches')
        .set('Authorization', `Bearer ${baToken}`);
      expect(baPunchRes.status).toBe(200);
      expect(baPunchRes.body.items.map((r: { id: string }) => r.id)).toEqual([punchA.id]);
      expect(baPunchRes.body.total).toBe(1);

      const baPunchCrossTermRes = await request(app)
        .get(`/api/biometric/punches?terminalId=${termB.id}`)
        .set('Authorization', `Bearer ${baToken}`);
      expect(baPunchCrossTermRes.status).toBe(403);
      expect(baPunchCrossTermRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      // 4. GET /api/employees/biometric-options -> BRANCH_ADMIN sees ONLY termA (not termB)
      const baOptRes = await request(app)
        .get('/api/employees/biometric-options')
        .set('Authorization', `Bearer ${baToken}`);
      expect(baOptRes.status).toBe(200);
      expect(baOptRes.body.terminals.map((t: { id: string }) => t.id)).toEqual([termA.id]);

      const superOptRes = await request(app)
        .get('/api/employees/biometric-options')
        .set('Authorization', `Bearer ${superToken}`);
      expect(superOptRes.status).toBe(200);
      expect(superOptRes.body.terminals.map((t: { id: string }) => t.id).sort()).toEqual(
        [termA.id, termB.id].sort()
      );

      // 5. Unscoped company-wide routes fail closed (403) for BRANCH_ADMIN
      for (const path of [
        '/api/accounting/fiscal-periods',
        '/api/company/print-settings',
        '/api/company/sequences',
        '/api/biometric/health',
      ]) {
        const res = await request(app).get(path).set('Authorization', `Bearer ${baToken}`);
        expect(res.status).toBe(403);
      }

      // Ensure punchB still exists untouched in DB
      const stillExists = await db.rawPunchLog.findUnique({ where: { id: punchB.id } });
      expect(stillExists?.id).toBe(punchB.id);
    } finally {
      const extraErrors = await cleanupPhase1aExtras(db, [company.id]);
      const scopeErrors = await scope.cleanup(db, { returnErrors: true });
      throwIfCleanupErrors([...extraErrors, ...scopeErrors], 'phase1a-http-branch-isolation');
    }
  });
});
