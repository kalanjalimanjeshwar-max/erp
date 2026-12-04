import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  prisma,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import {
  PayrollService,
  acquirePayrollPeriodAdvisoryLock,
  derivePayrollMonthEndAdvisoryLockKeys,
} from '../../src/server/services/payroll.service.js';
import { PayrollMonthEndService } from '../../src/server/services/payroll-month-end.service.js';
import { AuthUser } from '../../src/shared/types.js';
import {
  checkTcpPortReachable,
  createIntegrationFixtureScope,
  disconnectIntegrationClients,
  IntegrationFixtureScope,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

/**
 * Real PostgreSQL 16 Concurrency Integration Test Suite:
 * Month-End Payroll Advisory Locking, Transaction Serialization & Legacy DRAFT Protection (A-1 to A-8)
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL
 *    pointing to isolated 'core_erp_integration_test' on localhost/127.0.0.1:5434 with DATABASE_URL unset.
 * 2. Never connects to development (5432), standard unit-test (5433), staging, or production databases.
 * 3. If integration mode is not enabled, TEST_DATABASE_URL is missing, or PostgreSQL 16 on port 5434 is
 *    unreachable, skips cleanly with explicit `[BLOCKED / NOT RUN]` annotations rather than mocking.
 * 4. Establishes TWO independent PrismaClient instances (`testPrisma1` as the configured singleton and
 *    `testPrisma2` as an independent connection pool) and verifies PostgreSQL 16 identity, `current_database()`,
 *    and distinct backend PIDs (`pg_backend_pid()`).
 * 5. Isolates every test with unique UUID/token fixtures via `IntegrationFixtureScope` and performs
 *    failure-safe, FK-ordered, ownership-scoped cleanup in `try/finally` plus `afterAll`.
 */

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HttpCodedError extends Error {
  statusCode?: number;
  errorCode?: string;
}

interface SeededPayrollTenant {
  company: {
    id: string;
    code: string;
    name: string;
    timezone: string;
    currency: string;
  };
  user: {
    id: string;
    email: string;
    fullName: string;
  };
  actor: AuthUser;
  schedulerActor: AuthUser;
  employees: Array<{
    id: string;
    employeeCode: string;
    fullName: string;
  }>;
  period: {
    id: string;
    companyId: string;
    year: number;
    month: number;
    name: string | null;
    startDate: Date;
    endDate: Date;
    status: string;
    processedAt: Date | null;
    updatedAt: Date;
  };
}

interface SeedPayrollTenantOptions {
  label: string;
  timezone?: string;
  year?: number;
  month?: number;
  startDate?: Date;
  endDate?: Date;
  seedLeaveFixture?: boolean;
}

const COMPLETED_TEST_YEAR = 2025;
const COMPLETED_TEST_MONTH = 11;
const COMPLETED_MONTH_START = new Date('2025-11-01T00:00:00.000Z');
const COMPLETED_MONTH_END = new Date('2025-11-30T00:00:00.000Z');
const COMPLETED_CYCLE_REFERENCE_NOW = new Date('2025-12-01T00:30:00.000Z');
const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

function parseAuditDetails(details: string | null): Record<string, unknown> {
  if (!details) return {};
  try {
    return JSON.parse(details) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to parse AuditLog.details JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

describe('PostgreSQL 16 Concurrency Integration Test: Month-End Payroll Locking & Serialization (A-1 to A-8)', () => {
  let validatedTestDbUrl: string | null = null;
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma1: PrismaClient | null = null;
  let testPrisma2: PrismaClient | null = null;
  const activeScopes: IntegrationFixtureScope[] = [];

  const assertDatabaseReady = async (ctx: {
    annotate: (message: string, type?: string) => Promise<unknown>;
    skip: (note?: string) => never;
  }): Promise<{ client1: PrismaClient; client2: PrismaClient }> => {
    if (blockedReason) {
      console.warn(blockedReason);
      await ctx.annotate(blockedReason, 'blocked');
      ctx.skip(blockedReason);
    }

    if (!isDbConnected || !testPrisma1 || !testPrisma2 || !validatedTestDbUrl) {
      throw new Error(
        '[INTEGRATION TEST INVARIANT ERROR] Database connection state inconsistent without blockedReason.'
      );
    }

    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');
    expect(getPrismaClient()).toBe(testPrisma1);

    const urlConsistency = verifyDatabaseUrlConsistency(validatedTestDbUrl, prisma);
    expect(urlConsistency.consistent).toBe(true);
    expect(urlConsistency.portMatch).toBe(true);
    expect(urlConsistency.databaseMatch).toBe(true);

    return { client1: testPrisma1, client2: testPrisma2 };
  };

  const seedPayrollTenantFixture = async (
    client: PrismaClient,
    scope: IntegrationFixtureScope,
    options: SeedPayrollTenantOptions
  ): Promise<SeededPayrollTenant> => {
    const timezone = options.timezone ?? 'UTC';
    const year = options.year ?? COMPLETED_TEST_YEAR;
    const month = options.month ?? COMPLETED_TEST_MONTH;
    const startDate = options.startDate ?? COMPLETED_MONTH_START;
    const endDate = options.endDate ?? COMPLETED_MONTH_END;

    const company = await scope.createCompany(client, {
      name: `Payroll Concurrency ${options.label} ${scope.tokens.runToken}`,
      currency: 'USD',
      timezone,
    });

    const user = await scope.createUser(client, {
      companyId: company.id,
      fullName: `Payroll Admin ${options.label}`,
      role: 'ADMIN',
      isActive: true,
    });

    const actor: AuthUser = {
      id: user.id,
      userId: user.id,
      companyId: company.id,
      email: user.email,
      fullName: user.fullName,
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const schedulerActor: AuthUser = {
      id: 'SYSTEM_PAYROLL_MONTH_END_SCHEDULER',
      userId: 'SYSTEM_PAYROLL_MONTH_END_SCHEDULER',
      companyId: company.id,
      email: 'scheduler@coreerp.internal',
      fullName: 'Payroll Month-End Scheduler',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 0,
    };

    const employeeSpecs = [
      { suffix: 'A', fullName: `${options.label} Employee Alpha`, salary: '60000.0000' },
      { suffix: 'B', fullName: `${options.label} Employee Beta`, salary: '45000.0000' },
    ];

    const employees: Array<{ id: string; employeeCode: string; fullName: string }> = [];

    for (const spec of employeeSpecs) {
      const empId = crypto.randomUUID();
      const employeeCode = `EMP-${spec.suffix}-${empId.slice(0, 8)}`;

      const createdEmp = await client.employee.create({
        data: {
          id: empId,
          companyId: company.id,
          employeeCode,
          fullName: spec.fullName,
          dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
        },
      });
      scope.trackEmployeeId(createdEmp.id);

      await client.salaryRevision.create({
        data: {
          id: crypto.randomUUID(),
          companyId: company.id,
          employeeId: createdEmp.id,
          fixedSalary: spec.salary,
          effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
          effectiveTo: null,
          createdByUserId: user.id,
        },
      });

      employees.push({
        id: createdEmp.id,
        employeeCode: createdEmp.employeeCode,
        fullName: createdEmp.fullName,
      });
    }

    if (options.seedLeaveFixture && employees.length > 0) {
      const leaveType = await client.leaveType.create({
        data: {
          id: crypto.randomUUID(),
          companyId: company.id,
          code: `AL-${company.id.slice(0, 6).toUpperCase()}`,
          name: 'Annual Leave',
          isPaid: true,
          defaultAllowance: 12,
          isActive: true,
        },
      });

      await client.leaveRequest.create({
        data: {
          id: crypto.randomUUID(),
          companyId: company.id,
          employeeId: employees[0].id,
          leaveTypeId: leaveType.id,
          startDate: new Date('2025-11-05T00:00:00.000Z'),
          endDate: new Date('2025-11-05T00:00:00.000Z'),
          totalDays: 1,
          reason: 'Integration fixture approved leave',
          status: 'APPROVED',
          reviewedByUserId: user.id,
          reviewedAt: new Date('2025-11-02T00:00:00.000Z'),
        },
      });
    }

    const period = await client.payrollPeriod.create({
      data: {
        id: crypto.randomUUID(),
        companyId: company.id,
        name: `${year}-${String(month).padStart(2, '0')} (${options.label})`,
        month,
        year,
        startDate,
        endDate,
        status: 'DRAFT',
        createdByUserId: user.id,
      },
    });

    return {
      company: {
        id: company.id,
        code: company.code,
        name: company.name,
        timezone: company.timezone,
        currency: company.currency,
      },
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
      },
      actor,
      schedulerActor,
      employees,
      period: {
        id: period.id,
        companyId: period.companyId,
        year: period.year,
        month: period.month,
        name: period.name,
        startDate: period.startDate,
        endDate: period.endDate,
        status: period.status,
        processedAt: period.processedAt,
        updatedAt: period.updatedAt,
      },
    };
  };

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Payroll Month-End PostgreSQL 16 concurrency integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(
        `\n${blockedReason}` +
          '\nTo run live PostgreSQL 16 payroll concurrency tests:' +
          '\n  1. Start container: docker compose --env-file .env.integration-test -f docker-compose.integration-test.yml up -d' +
          '\n  2. Deploy migrations: DATABASE_URL="postgresql://erp_integration_user:<password>@localhost:5434/core_erp_integration_test?schema=public" npx prisma migrate deploy' +
          '\n  3. Run test: TEST_DATABASE_URL="postgresql://erp_integration_user:<password>@localhost:5434/core_erp_integration_test?schema=public" node scripts/run-integration-tests.mjs tests/integration/payroll-month-end-concurrency.test.ts\n'
      );
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    validatedTestDbUrl = target.cleanedUrl;
    testPrisma1 = configureIntegrationPrismaClient(target.cleanedUrl);
    testPrisma2 = new PrismaClient({ datasources: { db: { url: target.cleanedUrl } } });
    await testPrisma1.$connect();
    await testPrisma2.$connect();

    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    // Verify PostgreSQL major version 16 on primary client
    const versionRows = await testPrisma1.$queryRawUnsafe<Array<{ version: string }>>(
      'SELECT version();'
    );
    const versionString = versionRows[0]?.version || '';
    if (!/PostgreSQL\s+16\b/i.test(versionString)) {
      throw new Error(
        `[SECURITY FATAL] Integration test requires PostgreSQL major version 16, got "${versionString || 'unknown'}".`
      );
    }

    // Verify connected database identity on BOTH independent Prisma clients
    const dbRows1 = await testPrisma1.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    if (dbRows1[0]?.db_name !== 'core_erp_integration_test') {
      throw new Error(
        `[SECURITY FATAL] Primary integration client connected to unexpected database "${dbRows1[0]?.db_name || 'unknown'}".`
      );
    }

    const dbRows2 = await testPrisma2.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    if (dbRows2[0]?.db_name !== 'core_erp_integration_test') {
      throw new Error(
        `[SECURITY FATAL] Secondary integration client connected to unexpected database "${dbRows2[0]?.db_name || 'unknown'}".`
      );
    }

    // Verify both clients hold distinct PostgreSQL backend sessions when simultaneously active
    const gate = createDeferred<void>();
    const pid2Ready = createDeferred<number>();
    let pid1 = 0;

    const tx2Hold = testPrisma2.$transaction(async (tx2) => {
      const rows = await tx2.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::integer AS pid`;
      pid2Ready.resolve(rows[0]?.pid ?? 0);
      await gate.promise;
    }, TX_OPTIONS);

    try {
      const pid2 = await pid2Ready.promise;
      await testPrisma1.$transaction(async (tx1) => {
        const rows = await tx1.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::integer AS pid`;
        pid1 = rows[0]?.pid ?? 0;
      }, TX_OPTIONS);

      if (!pid1 || !pid2 || pid1 === pid2) {
        throw new Error(
          `[INTEGRATION TEST INVARIANT ERROR] Expected distinct PostgreSQL backend sessions for testPrisma1 and testPrisma2 (got pid1=${pid1}, pid2=${pid2}).`
        );
      }
    } finally {
      gate.resolve();
      await tx2Hold;
    }

    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma1 && isDbConnected) {
        for (const scope of activeScopes) {
          if (scope.hasTrackedRecords()) {
            const scopeErrors = await scope.cleanup(testPrisma1, { returnErrors: true });
            cleanupErrors.push(...scopeErrors);
          }
        }
      }
    } finally {
      const disconnectErrors = await disconnectIntegrationClients([
        { label: 'testPrisma1', client: testPrisma1 },
        { label: 'testPrisma2', client: testPrisma2 },
      ]);
      cleanupErrors.push(...disconnectErrors);
      resetPrismaClientForTesting();
    }

    throwIfCleanupErrors(cleanupErrors, 'payroll-month-end-concurrency');
  });

  // ============================================================================
  // A-1 — Manual vs Scheduler Race
  // ============================================================================
  it('A-1: serializes manual vs scheduler race on the same period and prevents duplicate or stale payslip replacement', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);

    // Phase 1: Simultaneous race via real production entrypoints
    const raceScope = createIntegrationFixtureScope('PMRA1', 'a1-manual-vs-scheduler-race');
    activeScopes.push(raceScope);

    try {
      const fixture = await seedPayrollTenantFixture(client1, raceScope, { label: 'A1-Race' });

      const [manualResult, schedulerResult] = await Promise.allSettled([
        PayrollService.processPeriod(fixture.actor, fixture.period.id, 'corr-a1-manual'),
        PayrollMonthEndService.processDraftPeriodSafely({
          companyId: fixture.company.id,
          period: fixture.period,
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
          correlationId: 'corr-a1-scheduler',
        }),
      ]);

      expect(schedulerResult.status).toBe('fulfilled');
      const schedOutcome =
        schedulerResult.status === 'fulfilled' ? schedulerResult.value : null;
      expect(schedOutcome).not.toBeNull();

      if (manualResult.status === 'fulfilled') {
        expect(manualResult.value.status).toBe('PROCESSED');
        expect(['LOCK_CONTENDED', 'SKIPPED_NOT_DRAFT']).toContain(schedOutcome!.outcome);
      } else {
        expect(schedOutcome!.outcome).toBe('PROCESSED');
        expect(schedOutcome!.employeesCount).toBe(2);
        const err = manualResult.reason as HttpCodedError;
        expect(err.statusCode).toBe(409);
        expect([
          'PAYROLL_PERIOD_PROCESSING_IN_PROGRESS',
          'PAYROLL_PERIOD_ALREADY_PROCESSED',
        ]).toContain(err.errorCode);
      }

      const periodAfter = await client1.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(periodAfter?.status).toBe('PROCESSED');

      const payslips = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
        orderBy: { employeeId: 'asc' },
      });
      expect(payslips).toHaveLength(2);
      expect(new Set(payslips.map((p) => p.employeeId)).size).toBe(2);

      const processAudits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(processAudits).toHaveLength(1);
    } finally {
      await raceScope.cleanup(client1);
    }

    // Phase 2: Deterministic cross-connection overlap (testPrisma2 holds scheduler tx while testPrisma1 calls manual processPeriod)
    const overlapScope = createIntegrationFixtureScope('PMOA1', 'a1-cross-client-overlap');
    activeScopes.push(overlapScope);

    const lockHeld = createDeferred<void>();
    const releaseTx2 = createDeferred<void>();
    let tx2Promise: Promise<unknown> | null = null;

    try {
      const fixture = await seedPayrollTenantFixture(client1, overlapScope, {
        label: 'A1-Overlap',
      });

      tx2Promise = client2.$transaction(async (tx2) => {
        const lock = await acquirePayrollPeriodAdvisoryLock(
          tx2,
          fixture.company.id,
          fixture.period.year,
          fixture.period.month
        );
        expect(lock.acquired).toBe(true);
        lockHeld.resolve();
        await releaseTx2.promise;

        return PayrollService.executeProcessPeriodInTransaction({
          tx: tx2,
          actor: fixture.schedulerActor,
          period: fixture.period,
          allowedStatuses: ['DRAFT'],
          skipIfDisallowedStatus: true,
          auditUserId: null,
          triggerSource: 'SCHEDULER',
          correlationId: 'corr-a1-overlap-sched',
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        });
      }, TX_OPTIONS);

      await lockHeld.promise;

      let manualErr: HttpCodedError | null = null;
      try {
        await PayrollService.processPeriod(
          fixture.actor,
          fixture.period.id,
          'corr-a1-overlap-manual'
        );
      } catch (err) {
        manualErr = err as HttpCodedError;
      }

      expect(manualErr).not.toBeNull();
      expect(manualErr!.statusCode).toBe(409);
      expect(manualErr!.errorCode).toBe('PAYROLL_PERIOD_PROCESSING_IN_PROGRESS');

      releaseTx2.resolve();
      await tx2Promise;
      tx2Promise = null;

      const finalPeriod = await client1.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(finalPeriod?.status).toBe('PROCESSED');

      const finalPayslips = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
      });
      expect(finalPayslips).toHaveLength(2);

      const audits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0].userId).toBeNull();
      expect(parseAuditDetails(audits[0].details).triggerSource).toBe('SCHEDULER');
    } finally {
      releaseTx2.resolve();
      if (tx2Promise) {
        await tx2Promise.catch((err) => {
          console.warn('A-1 tx2 teardown warning:', err instanceof Error ? err.message : String(err));
        });
      }
      await overlapScope.cleanup(client1);
    }
  });

  // ============================================================================
  // A-2 — Concurrent Manual Processing
  // ============================================================================
  it('A-2: allows only one valid serialized transition under concurrent manual processing and rejects the competing stale request with 409', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);

    // Phase 1: Two simultaneous manual PayrollService.processPeriod calls on the same DRAFT period
    const scope1 = createIntegrationFixtureScope('PMRA2', 'a2-concurrent-manual');
    activeScopes.push(scope1);

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope1, { label: 'A2-Simultaneous' });

      const [res1, res2] = await Promise.allSettled([
        PayrollService.processPeriod(fixture.actor, fixture.period.id, 'corr-a2-req1'),
        PayrollService.processPeriod(fixture.actor, fixture.period.id, 'corr-a2-req2'),
      ]);

      const fulfilled = [res1, res2].filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof PayrollService.processPeriod>>> =>
          r.status === 'fulfilled'
      );
      const rejected = [res1, res2].filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(fulfilled[0].value.status).toBe('PROCESSED');

      const err = rejected[0].reason as HttpCodedError;
      expect(err.statusCode).toBe(409);
      expect([
        'PAYROLL_PERIOD_PROCESSING_IN_PROGRESS',
        'PAYROLL_PERIOD_ALREADY_PROCESSED',
      ]).toContain(err.errorCode);

      const payslips = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
      });
      expect(payslips).toHaveLength(2);

      const audits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0].userId).toBe(fixture.user.id);
      expect(parseAuditDetails(audits[0].details).triggerSource).toBe('MANUAL');
    } finally {
      await scope1.cleanup(client1);
    }

    // Phase 2: Deterministic dual-client manual contention (testPrisma2 holds manual lock while testPrisma1 retries)
    const scope2 = createIntegrationFixtureScope('PMOA2', 'a2-dual-client-manual');
    activeScopes.push(scope2);

    const lockHeld = createDeferred<void>();
    const releaseTx2 = createDeferred<void>();
    let tx2Promise: Promise<unknown> | null = null;

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope2, { label: 'A2-DualClient' });

      tx2Promise = client2.$transaction(async (tx2) => {
        const lock = await acquirePayrollPeriodAdvisoryLock(
          tx2,
          fixture.company.id,
          fixture.period.year,
          fixture.period.month
        );
        expect(lock.acquired).toBe(true);
        lockHeld.resolve();
        await releaseTx2.promise;

        return PayrollService.executeProcessPeriodInTransaction({
          tx: tx2,
          actor: fixture.actor,
          period: fixture.period,
          allowedStatuses: ['DRAFT', 'PROCESSED', 'ACCOUNTS_APPROVED'],
          expectedInitialStatus: 'DRAFT',
          auditUserId: fixture.actor.userId,
          triggerSource: 'MANUAL',
          correlationId: 'corr-a2-tx2',
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        });
      }, TX_OPTIONS);

      await lockHeld.promise;

      let competingErr: HttpCodedError | null = null;
      try {
        await PayrollService.processPeriod(fixture.actor, fixture.period.id, 'corr-a2-tx1');
      } catch (err) {
        competingErr = err as HttpCodedError;
      }

      expect(competingErr).not.toBeNull();
      expect(competingErr!.statusCode).toBe(409);
      expect(competingErr!.errorCode).toBe('PAYROLL_PERIOD_PROCESSING_IN_PROGRESS');

      releaseTx2.resolve();
      await tx2Promise;
      tx2Promise = null;

      const finalPayslips = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
      });
      expect(finalPayslips).toHaveLength(2);
    } finally {
      releaseTx2.resolve();
      if (tx2Promise) {
        await tx2Promise.catch((err) => {
          console.warn('A-2 tx2 teardown warning:', err instanceof Error ? err.message : String(err));
        });
      }
      await scope2.cleanup(client1);
    }
  });

  // ============================================================================
  // A-3 — Concurrent Scheduler Processing
  // ============================================================================
  it('A-3: prevents duplicate scheduler processing when two workers target the same DRAFT period concurrently', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);

    // Phase 1: Simultaneous processDraftPeriodSafely workers
    const scope1 = createIntegrationFixtureScope('PMRA3', 'a3-concurrent-scheduler');
    activeScopes.push(scope1);

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope1, { label: 'A3-Simultaneous' });

      const [worker1, worker2] = await Promise.all([
        PayrollMonthEndService.processDraftPeriodSafely({
          companyId: fixture.company.id,
          period: fixture.period,
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
          correlationId: 'corr-a3-w1',
        }),
        PayrollMonthEndService.processDraftPeriodSafely({
          companyId: fixture.company.id,
          period: fixture.period,
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
          correlationId: 'corr-a3-w2',
        }),
      ]);

      const outcomes = [worker1.outcome, worker2.outcome];
      expect(outcomes.filter((o) => o === 'PROCESSED')).toHaveLength(1);
      const nonProcessed = outcomes.find((o) => o !== 'PROCESSED');
      expect(['LOCK_CONTENDED', 'SKIPPED_NOT_DRAFT']).toContain(nonProcessed);

      const payslips = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
      });
      expect(payslips).toHaveLength(2);

      const audits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0].userId).toBeNull();
    } finally {
      await scope1.cleanup(client1);
    }

    // Phase 2: Deterministic cross-client scheduler contention + stale-snapshot post-commit skip
    const scope2 = createIntegrationFixtureScope('PMOA3', 'a3-dual-client-scheduler');
    activeScopes.push(scope2);

    const lockHeld = createDeferred<void>();
    const releaseTx2 = createDeferred<void>();
    let tx2Promise: Promise<unknown> | null = null;

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope2, { label: 'A3-DualClient' });

      tx2Promise = client2.$transaction(async (tx2) => {
        const lock = await acquirePayrollPeriodAdvisoryLock(
          tx2,
          fixture.company.id,
          fixture.period.year,
          fixture.period.month
        );
        expect(lock.acquired).toBe(true);
        lockHeld.resolve();
        await releaseTx2.promise;

        return PayrollService.executeProcessPeriodInTransaction({
          tx: tx2,
          actor: fixture.schedulerActor,
          period: fixture.period,
          allowedStatuses: ['DRAFT'],
          skipIfDisallowedStatus: true,
          auditUserId: null,
          triggerSource: 'SCHEDULER',
          correlationId: 'corr-a3-tx2',
          referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        });
      }, TX_OPTIONS);

      await lockHeld.promise;

      const contended = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a3-tx1-contended',
      });
      expect(contended.outcome).toBe('LOCK_CONTENDED');

      releaseTx2.resolve();
      await tx2Promise;
      tx2Promise = null;

      // Pass stale DRAFT snapshot after tx2 committed -> FOR UPDATE re-read must return SKIPPED_NOT_DRAFT
      const skipped = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a3-tx1-stale',
      });
      expect(skipped.outcome).toBe('SKIPPED_NOT_DRAFT');
      expect(skipped.currentStatus).toBe('PROCESSED');

      const audits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(audits).toHaveLength(1);
    } finally {
      releaseTx2.resolve();
      if (tx2Promise) {
        await tx2Promise.catch((err) => {
          console.warn('A-3 tx2 teardown warning:', err instanceof Error ? err.message : String(err));
        });
      }
      await scope2.cleanup(client1);
    }
  });

  // ============================================================================
  // A-4 — Held Advisory Lock (Real pg_locks Verification & Fail-Fast Contention)
  // ============================================================================
  it('A-4: fails closed immediately for both manual and scheduler callers when an independent connection holds the PostgreSQL advisory lock', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);
    const scope = createIntegrationFixtureScope('PMRA4', 'a4-held-advisory-lock');
    activeScopes.push(scope);

    const lockHeld = createDeferred<number>();
    const releaseLock = createDeferred<void>();
    let holderTx: Promise<unknown> | null = null;

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope, { label: 'A4-HeldLock' });
      const [lockKey1, lockKey2] = derivePayrollMonthEndAdvisoryLockKeys(
        fixture.company.id,
        fixture.period.year,
        fixture.period.month
      );

      // Hold the exact transaction-scoped advisory lock on independent connection client2
      holderTx = client2.$transaction(async (tx2) => {
        const pidRows = await tx2.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid()::integer AS pid
        `;
        const holderPid = pidRows[0]?.pid ?? 0;

        const lockResult = await acquirePayrollPeriodAdvisoryLock(
          tx2,
          fixture.company.id,
          fixture.period.year,
          fixture.period.month
        );
        expect(lockResult).toEqual({ acquired: true });

        lockHeld.resolve(holderPid);
        await releaseLock.promise;
      }, TX_OPTIONS);

      const holderPid = await lockHeld.promise;
      expect(holderPid).toBeGreaterThan(0);

      // Verify the live advisory lock row in PostgreSQL pg_locks from independent connection client1
      const classIdUnsigned = lockKey1 >>> 0;
      const objIdUnsigned = lockKey2 >>> 0;
      const pgLockRows = await client1.$queryRaw<
        Array<{ pid: number; mode: string; granted: boolean }>
      >`
        SELECT pid::integer AS pid, mode, granted
        FROM pg_locks
        WHERE locktype = 'advisory'
          AND objsubid = 2
          AND granted = true
          AND pid = ${holderPid}::integer
          AND classid::bigint = ${classIdUnsigned}::bigint
          AND objid::bigint = ${objIdUnsigned}::bigint
      `;
      expect(pgLockRows).toHaveLength(1);
      expect(pgLockRows[0].granted).toBe(true);
      expect(pgLockRows[0].mode).toBe('ExclusiveLock');

      // Direct acquisition probe on client1 must fail fast with CONTENDED (non-blocking pg_try_advisory_xact_lock)
      const probeStartMs = Date.now();
      const probeResult = await client1.$transaction(
        (tx1) =>
          acquirePayrollPeriodAdvisoryLock(
            tx1,
            fixture.company.id,
            fixture.period.year,
            fixture.period.month
          ),
        TX_OPTIONS
      );
      expect(Date.now() - probeStartMs).toBeLessThan(5_000);
      expect(probeResult.acquired).toBe(false);
      if (!probeResult.acquired) {
        expect(probeResult.reason).toBe('CONTENDED');
      }

      // Competing manual call fails closed immediately with 409 PAYROLL_PERIOD_PROCESSING_IN_PROGRESS
      const manualStartMs = Date.now();
      let manualErr: HttpCodedError | null = null;
      try {
        await PayrollService.processPeriod(fixture.actor, fixture.period.id, 'corr-a4-manual');
      } catch (err) {
        manualErr = err as HttpCodedError;
      }
      expect(Date.now() - manualStartMs).toBeLessThan(5_000);
      expect(manualErr).not.toBeNull();
      expect(manualErr!.statusCode).toBe(409);
      expect(manualErr!.errorCode).toBe('PAYROLL_PERIOD_PROCESSING_IN_PROGRESS');

      // Competing scheduler call returns LOCK_CONTENDED immediately without mutating DB
      const schedStartMs = Date.now();
      const schedOutcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a4-sched',
      });
      expect(Date.now() - schedStartMs).toBeLessThan(5_000);
      expect(schedOutcome.outcome).toBe('LOCK_CONTENDED');

      // Zero mutations occurred while lock was held
      const periodWhileHeld = await client1.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(periodWhileHeld?.status).toBe('DRAFT');
      expect(
        await client1.payslip.count({ where: { payrollPeriodId: fixture.period.id } })
      ).toBe(0);

      // Release holder transaction -> subsequent processing succeeds cleanly
      releaseLock.resolve();
      await holderTx;
      holderTx = null;

      const afterRelease = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a4-after-release',
      });
      expect(afterRelease.outcome).toBe('PROCESSED');
      expect(afterRelease.employeesCount).toBe(2);
    } finally {
      releaseLock.resolve();
      if (holderTx) {
        await holderTx.catch((err) => {
          console.warn('A-4 holderTx teardown warning:', err instanceof Error ? err.message : String(err));
        });
      }
      await scope.cleanup(client1);
    }
  });

  // ============================================================================
  // A-5 — Transaction Rollback Releases Advisory Lock & Leaves Zero Partial State
  // ============================================================================
  it('A-5: automatically releases the advisory lock on transaction rollback with zero partial payslips and allows clean subsequent processing', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);
    const scope = createIntegrationFixtureScope('PMRA5', 'a5-rollback-releases-lock');
    activeScopes.push(scope);

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope, { label: 'A5-Rollback' });
      const sentinelMessage = 'CONTROLLED_ROLLBACK_SENTINEL_A5';

      // Execute full payroll processing inside tx1, assert in-tx writes occurred, then force ROLLBACK
      await expect(
        client1.$transaction(async (tx1) => {
          const lockResult = await acquirePayrollPeriodAdvisoryLock(
            tx1,
            fixture.company.id,
            fixture.period.year,
            fixture.period.month
          );
          expect(lockResult).toEqual({ acquired: true });

          const execResult = await PayrollService.executeProcessPeriodInTransaction({
            tx: tx1,
            actor: fixture.actor,
            period: fixture.period,
            allowedStatuses: ['DRAFT', 'PROCESSED', 'ACCOUNTS_APPROVED'],
            expectedInitialStatus: 'DRAFT',
            auditUserId: fixture.actor.userId,
            triggerSource: 'MANUAL',
            correlationId: 'corr-a5-rollback',
            referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
          });
          expect(execResult.processed).toBe(true);
          expect(execResult.employeesCount).toBe(2);

          const inTxPayslipCount = await tx1.payslip.count({
            where: { payrollPeriodId: fixture.period.id },
          });
          expect(inTxPayslipCount).toBe(2);

          throw new Error(sentinelMessage);
        }, TX_OPTIONS)
      ).rejects.toThrow(sentinelMessage);

      // Verify PostgreSQL rolled back payslips, period status, and audit logs completely
      const periodAfterRollback = await client2.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(periodAfterRollback?.status).toBe('DRAFT');
      expect(periodAfterRollback?.processedAt).toBeNull();
      expect(
        await client2.payslip.count({ where: { payrollPeriodId: fixture.period.id } })
      ).toBe(0);
      expect(
        await client2.auditLog.count({
          where: {
            companyId: fixture.company.id,
            action: 'PAYROLL_PERIOD_PROCESS',
            entityId: fixture.period.id,
          },
        })
      ).toBe(0);

      // Immediately acquire the advisory lock on independent client2 to prove PG released the xact lock
      const reacquireResult = await client2.$transaction(
        (tx2) =>
          acquirePayrollPeriodAdvisoryLock(
            tx2,
            fixture.company.id,
            fixture.period.year,
            fixture.period.month
          ),
        TX_OPTIONS
      );
      expect(reacquireResult).toEqual({ acquired: true });

      // Subsequent normal processing commits cleanly
      const recoveryOutcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a5-recovery',
      });
      expect(recoveryOutcome.outcome).toBe('PROCESSED');
      expect(recoveryOutcome.employeesCount).toBe(2);

      expect(
        await client1.payslip.count({ where: { payrollPeriodId: fixture.period.id } })
      ).toBe(2);
    } finally {
      await scope.cleanup(client1);
    }
  });

  // ============================================================================
  // A-6 — Stale Manual Request Rejected Without Replacing Existing Payslips
  // ============================================================================
  it('A-6: rejects a stale DRAFT manual request after transition to PROCESSED with 409 PAYROLL_PERIOD_ALREADY_PROCESSED and leaves existing payslips untouched', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);
    const scope = createIntegrationFixtureScope('PMRA6', 'a6-stale-manual-request');
    activeScopes.push(scope);

    try {
      const fixture = await seedPayrollTenantFixture(client1, scope, { label: 'A6-StaleManual' });

      // Stale snapshot taken while period is still DRAFT
      const staleDraftSnapshot = { ...fixture.period, status: 'DRAFT' };

      // Scheduler commits DRAFT -> PROCESSED first
      const schedulerOutcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a6-scheduler-first',
      });
      expect(schedulerOutcome.outcome).toBe('PROCESSED');
      expect(schedulerOutcome.employeesCount).toBe(2);

      // Capture immutable snapshot of committed payslip row IDs, amounts, and timestamps
      const payslipsBefore = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
        orderBy: { employeeId: 'asc' },
      });
      expect(payslipsBefore).toHaveLength(2);
      const beforeSummary = payslipsBefore.map((p) => ({
        id: p.id,
        employeeId: p.employeeId,
        netSalary: p.netSalary.toString(),
        createdAtMs: p.createdAt.getTime(),
        updatedAtMs: p.updatedAt.getTime(),
      }));

      // Execute stale manual request on independent client2 with expectedInitialStatus: 'DRAFT'
      let staleErr: HttpCodedError | null = null;
      try {
        await client2.$transaction(async (tx2) => {
          const lock = await acquirePayrollPeriodAdvisoryLock(
            tx2,
            fixture.company.id,
            fixture.period.year,
            fixture.period.month
          );
          expect(lock).toEqual({ acquired: true });

          await PayrollService.executeProcessPeriodInTransaction({
            tx: tx2,
            actor: fixture.actor,
            period: staleDraftSnapshot,
            allowedStatuses: ['DRAFT', 'PROCESSED', 'ACCOUNTS_APPROVED'],
            expectedInitialStatus: 'DRAFT',
            auditUserId: fixture.actor.userId,
            triggerSource: 'MANUAL',
            correlationId: 'corr-a6-stale-manual',
            referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
          });
        }, TX_OPTIONS);
      } catch (err) {
        staleErr = err as HttpCodedError;
      }

      expect(staleErr).not.toBeNull();
      expect(staleErr!.statusCode).toBe(409);
      expect(staleErr!.errorCode).toBe('PAYROLL_PERIOD_ALREADY_PROCESSED');

      // Existing payslips must have identical row UUIDs, amounts, and timestamps (deleteMany never ran)
      const payslipsAfter = await client1.payslip.findMany({
        where: { payrollPeriodId: fixture.period.id },
        orderBy: { employeeId: 'asc' },
      });
      const afterSummary = payslipsAfter.map((p) => ({
        id: p.id,
        employeeId: p.employeeId,
        netSalary: p.netSalary.toString(),
        createdAtMs: p.createdAt.getTime(),
        updatedAtMs: p.updatedAt.getTime(),
      }));
      expect(afterSummary).toEqual(beforeSummary);

      // Still strictly one PAYROLL_PERIOD_PROCESS audit entry (from the scheduler)
      const audits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
          entityId: fixture.period.id,
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0].userId).toBeNull();
    } finally {
      await scope.cleanup(client1);
    }
  });

  // ============================================================================
  // A-7 — Different Tenants Process Concurrently Without Cross-Tenant Blocking
  // ============================================================================
  it('A-7: allows distinct tenants to process the same (year, month) concurrently without cross-tenant advisory lock blocking', async (ctx) => {
    const { client1, client2 } = await assertDatabaseReady(ctx);
    const scopeA = createIntegrationFixtureScope('PMTA7A', 'a7-tenant-a');
    const scopeB = createIntegrationFixtureScope('PMTA7B', 'a7-tenant-b');
    activeScopes.push(scopeA, scopeB);

    const tenantALockHeld = createDeferred<void>();
    const releaseTenantALock = createDeferred<void>();
    let tenantALockTx: Promise<unknown> | null = null;

    try {
      const tenantA = await seedPayrollTenantFixture(client1, scopeA, {
        label: 'A7-TenantA',
        timezone: 'UTC',
      });
      const tenantB = await seedPayrollTenantFixture(client1, scopeB, {
        label: 'A7-TenantB',
        timezone: 'Asia/Kolkata',
      });

      expect(tenantA.company.id).not.toBe(tenantB.company.id);

      const keysA = derivePayrollMonthEndAdvisoryLockKeys(
        tenantA.company.id,
        COMPLETED_TEST_YEAR,
        COMPLETED_TEST_MONTH
      );
      const keysB = derivePayrollMonthEndAdvisoryLockKeys(
        tenantB.company.id,
        COMPLETED_TEST_YEAR,
        COMPLETED_TEST_MONTH
      );
      expect(keysA).not.toEqual(keysB);

      // Hold Tenant A's advisory lock open on client2
      tenantALockTx = client2.$transaction(async (tx2) => {
        const lockA = await acquirePayrollPeriodAdvisoryLock(
          tx2,
          tenantA.company.id,
          COMPLETED_TEST_YEAR,
          COMPLETED_TEST_MONTH
        );
        expect(lockA).toEqual({ acquired: true });
        tenantALockHeld.resolve();
        await releaseTenantALock.promise;
      }, TX_OPTIONS);

      await tenantALockHeld.promise;

      // While Tenant A is actively locked on client2, Tenant B must process the same (year, month) immediately on client1
      const tenantBStartMs = Date.now();
      const processedB = await PayrollService.processPeriod(
        tenantB.actor,
        tenantB.period.id,
        'corr-a7-tenant-b'
      );
      expect(Date.now() - tenantBStartMs).toBeLessThan(10_000);
      expect(processedB.status).toBe('PROCESSED');

      // Verify Tenant A remained untouched while Tenant B committed
      const periodAWhileLocked = await client1.payrollPeriod.findUnique({
        where: { id: tenantA.period.id },
      });
      expect(periodAWhileLocked?.status).toBe('DRAFT');
      expect(
        await client1.payslip.count({ where: { companyId: tenantA.company.id } })
      ).toBe(0);
      expect(
        await client1.payslip.count({ where: { companyId: tenantB.company.id } })
      ).toBe(2);

      // Release Tenant A lock and process Tenant A cleanly
      releaseTenantALock.resolve();
      await tenantALockTx;
      tenantALockTx = null;

      const processedA = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: tenantA.company.id,
        period: tenantA.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a7-tenant-a',
      });
      expect(processedA.outcome).toBe('PROCESSED');
      expect(processedA.employeesCount).toBe(2);

      // Verify strict cross-tenant data isolation
      const payslipsA = await client1.payslip.findMany({
        where: { companyId: tenantA.company.id },
      });
      const payslipsB = await client1.payslip.findMany({
        where: { companyId: tenantB.company.id },
      });
      expect(payslipsA).toHaveLength(2);
      expect(payslipsB).toHaveLength(2);
      expect(payslipsA.every((p) => p.payrollPeriodId === tenantA.period.id)).toBe(true);
      expect(payslipsB.every((p) => p.payrollPeriodId === tenantB.period.id)).toBe(true);
    } finally {
      releaseTenantALock.resolve();
      if (tenantALockTx) {
        await tenantALockTx.catch((err) => {
          console.warn('A-7 tenantALockTx teardown warning:', err instanceof Error ? err.message : String(err));
        });
      }
      const cleanupErrors: string[] = [];
      cleanupErrors.push(...(await scopeB.cleanup(client1, { returnErrors: true })));
      cleanupErrors.push(...(await scopeA.cleanup(client1, { returnErrors: true })));
      throwIfCleanupErrors(cleanupErrors, 'A-7 multi-tenant cleanup');
    }
  });

  // ============================================================================
  // A-8 — Legacy Partial DRAFT Period Skipped Without Mutation + Deduplicated Alert
  // ============================================================================
  it('A-8: skips a legacy partial-month DRAFT period with zero mutations and writes one deduplicated Admin notification and audit log', async (ctx) => {
    const { client1 } = await assertDatabaseReady(ctx);
    const scope = createIntegrationFixtureScope('PMRA8', 'a8-legacy-partial-draft');
    activeScopes.push(scope);

    try {
      const legacyStart = new Date('2025-11-01T00:00:00.000Z');
      const legacyEnd = new Date('2025-11-15T00:00:00.000Z');

      const fixture = await seedPayrollTenantFixture(client1, scope, {
        label: 'A8-LegacyPartial',
        timezone: 'UTC',
        year: COMPLETED_TEST_YEAR,
        month: COMPLETED_TEST_MONTH,
        startDate: legacyStart,
        endDate: legacyEnd,
        seedLeaveFixture: true,
      });

      const periodBefore = await client1.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(periodBefore).not.toBeNull();

      // 1. Direct processDraftPeriodSafely skips immediately as SKIPPED_INVALID_LEGACY
      const directOutcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: fixture.company.id,
        period: fixture.period,
        referenceNow: COMPLETED_CYCLE_REFERENCE_NOW,
        correlationId: 'corr-a8-direct',
      });
      expect(directOutcome).toMatchObject({
        companyId: fixture.company.id,
        periodId: fixture.period.id,
        year: COMPLETED_TEST_YEAR,
        month: COMPLETED_TEST_MONTH,
        outcome: 'SKIPPED_INVALID_LEGACY',
        currentStatus: 'DRAFT',
      });

      // 2. Run full scheduled cycle TWICE to verify notification & audit deduplication
      const cycle1 = await PayrollMonthEndService.runScheduledCycle(COMPLETED_CYCLE_REFERENCE_NOW);
      const cycle2 = await PayrollMonthEndService.runScheduledCycle(COMPLETED_CYCLE_REFERENCE_NOW);

      for (const cycle of [cycle1, cycle2]) {
        const summary = cycle.companySummaries?.[fixture.company.id];
        expect(summary).toBeDefined();
        expect(summary!.skippedInvalidLegacy).toBe(1);
        expect(summary!.processedPeriods).toBe(0);
        expect(summary!.errorCount).toBe(0);

        const tenantOutcomes = cycle.outcomes.filter((o) => o.companyId === fixture.company.id);
        expect(tenantOutcomes).toHaveLength(1);
        expect(tenantOutcomes[0]).toMatchObject({
          companyId: fixture.company.id,
          periodId: fixture.period.id,
          outcome: 'SKIPPED_INVALID_LEGACY',
          currentStatus: 'DRAFT',
        });
      }

      // 3. Zero mutation to PayrollPeriod or Payslip
      const periodAfter = await client1.payrollPeriod.findUnique({
        where: { id: fixture.period.id },
      });
      expect(periodAfter).not.toBeNull();
      expect(periodAfter!.status).toBe('DRAFT');
      expect(periodAfter!.startDate.toISOString()).toBe(legacyStart.toISOString());
      expect(periodAfter!.endDate.toISOString()).toBe(legacyEnd.toISOString());
      expect(periodAfter!.processedAt).toBeNull();
      expect(periodAfter!.updatedAt.getTime()).toBe(periodBefore!.updatedAt.getTime());

      expect(
        await client1.payslip.count({ where: { companyId: fixture.company.id } })
      ).toBe(0);

      // 4. Exactly ONE deduplicated ACTIVE Notification row across both scheduled cycles
      const notifications = await client1.notification.findMany({
        where: { companyId: fixture.company.id },
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0].dedupeKey).toBe('PAYROLL_LEGACY_PARTIAL_DRAFT_2025_11');
      expect(notifications[0].type).toBe('PAYROLL_LEGACY_PARTIAL_DRAFT');
      expect(notifications[0].severity).toBe('WARN');
      expect(notifications[0].status).toBe('ACTIVE');

      // 5. Exactly ONE PAYROLL_MONTH_END_LEGACY_PARTIAL_SKIPPED audit log and ZERO PAYROLL_PERIOD_PROCESS logs
      const skipAudits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_MONTH_END_LEGACY_PARTIAL_SKIPPED',
        },
      });
      expect(skipAudits).toHaveLength(1);
      expect(skipAudits[0].entity).toBe('PayrollPeriod');
      expect(skipAudits[0].userId).toBeNull();

      const processAudits = await client1.auditLog.findMany({
        where: {
          companyId: fixture.company.id,
          action: 'PAYROLL_PERIOD_PROCESS',
        },
      });
      expect(processAudits).toHaveLength(0);
    } finally {
      await scope.cleanup(client1);
    }
  });
});
