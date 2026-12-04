import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import {
  PayrollMonthEndService,
  derivePayrollMonthEndAdvisoryLockKeys,
  evaluateCompanyMonthEndSchedulerWindow,
  MonthEndRetryBackoffState,
  sanitizeSchedulerError,
} from '../../src/server/services/payroll-month-end.service.js';
import { PayrollMonthEndScheduler } from '../../src/server/services/payroll-month-end.scheduler.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';

describe('Phase 4: S-1 Month-End Payroll Scheduler, Advisory Lock Safety & Governance Boundaries', () => {
  const companyA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const companyB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const periodIdA = 'cccccccc-3333-4333-8333-333333333333';
  const humanCreatorId = 'user-human-creator-001';

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
  });

  // ==========================================================================
  // 1. Trigger Window Evaluation (00:15 Local Time + Outage Catch-Up + Timezones)
  // ==========================================================================
  describe('evaluateCompanyMonthEndSchedulerWindow & Advisory Lock Key Derivation', () => {
    it('defers before 00:15 on day 1, triggers at 00:15 on day 1, and triggers catch-up on day 2+', () => {
      // 2026-04-01 00:14 UTC -> deferred
      const at0014 = evaluateCompanyMonthEndSchedulerWindow(
        'UTC',
        new Date('2026-04-01T00:14:59.000Z')
      );
      expect(at0014.previousYear).toBe(2026);
      expect(at0014.previousMonth).toBe(3);
      expect(at0014.isPreviousMonthTriggerReached).toBe(false);

      // 2026-04-01 00:15 UTC -> triggered
      const at0015 = evaluateCompanyMonthEndSchedulerWindow(
        'UTC',
        new Date('2026-04-01T00:15:00.000Z')
      );
      expect(at0015.isPreviousMonthTriggerReached).toBe(true);

      // Outage catch-up on day 2 at 00:01 UTC -> triggered immediately
      const day2CatchUp = evaluateCompanyMonthEndSchedulerWindow(
        'UTC',
        new Date('2026-04-02T00:01:00.000Z')
      );
      expect(day2CatchUp.isPreviousMonthTriggerReached).toBe(true);

      // Year rollover: 2027-01-01 00:15 UTC -> previous month is 2026-12
      const jan1 = evaluateCompanyMonthEndSchedulerWindow(
        'UTC',
        new Date('2027-01-01T00:15:00.000Z')
      );
      expect(jan1.previousYear).toBe(2026);
      expect(jan1.previousMonth).toBe(12);
      expect(jan1.isPreviousMonthTriggerReached).toBe(true);
    });

    it('evaluates per-company timezone independently at the same UTC instant', () => {
      // 2026-03-31T18:45:00Z -> Asia/Kolkata is 2026-04-01 00:15 (REACHED); UTC is 2026-03-31 18:45 (March still open!)
      const instant = new Date('2026-03-31T18:45:00.000Z');
      const ist = evaluateCompanyMonthEndSchedulerWindow('Asia/Kolkata', instant);
      expect(ist.localDateStr).toBe('2026-04-01');
      expect(ist.previousYear).toBe(2026);
      expect(ist.previousMonth).toBe(3);
      expect(ist.isPreviousMonthTriggerReached).toBe(true);

      const utc = evaluateCompanyMonthEndSchedulerWindow('UTC', instant);
      expect(utc.localDateStr).toBe('2026-03-31');
      expect(utc.previousYear).toBe(2026);
      expect(utc.previousMonth).toBe(2); // March is NOT previous yet in UTC!
    });

    it('derives deterministic 32-bit signed int advisory lock key pairs scoped by (companyId, year, month)', () => {
      const k1 = derivePayrollMonthEndAdvisoryLockKeys(companyA, 2026, 3);
      const k2 = derivePayrollMonthEndAdvisoryLockKeys(companyA, 2026, 3);
      const kOtherMonth = derivePayrollMonthEndAdvisoryLockKeys(companyA, 2026, 4);
      const kOtherCompany = derivePayrollMonthEndAdvisoryLockKeys(companyB, 2026, 3);

      expect(k1).toEqual(k2);
      expect(k1).not.toEqual(kOtherMonth);
      expect(k1).not.toEqual(kOtherCompany);
      expect(Number.isInteger(k1[0]) && k1[0] >= -2147483648 && k1[0] <= 2147483647).toBe(true);
      expect(Number.isInteger(k1[1]) && k1[1] >= -2147483648 && k1[1] <= 2147483647).toBe(true);
    });
  });

  // ==========================================================================
  // 2. Single-Transaction Advisory Lock + FOR UPDATE + S-1 Lifecycle Boundary
  // ==========================================================================
  describe('processDraftPeriodSafely: Single-Transaction Lock Safety & S-1 Boundaries', () => {
    const draftPeriod = {
      id: periodIdA,
      companyId: companyA,
      year: 2026,
      month: 3,
      name: 'March 2026 Payroll',
      startDate: new Date('2026-03-01T00:00:00.000Z'),
      endDate: new Date('2026-03-31T00:00:00.000Z'),
      status: 'DRAFT',
      createdByUserId: humanCreatorId,
    };

    it('holds pg_try_advisory_xact_lock + FOR UPDATE + payslip writes + update + AuditLog(userId: null) inside ONE transaction, preserving createdByUserId and never approving/posting', async () => {
      const referenceNow = new Date('2026-04-01T00:15:00.000Z');
      const approveSpy = vi.spyOn(PayrollService, 'approveAccounts');
      const postSpy = vi.spyOn(PayrollService, 'postPeriod');
      const journalSpy = vi.spyOn(JournalService, 'createJournal');
      const periodCreateSpy = vi.spyOn(prisma.payrollPeriod, 'create');

      const txOperations: string[] = [];
      let capturedUpdateData: any = null;
      let capturedTxClient: any = null;

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const txMock = {
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
            const sql = strings.join('?');
            if (sql.includes('pg_try_advisory_xact_lock')) {
              txOperations.push('ADVISORY_LOCK');
              return [{ acquired: true }];
            }
            if (sql.includes('FOR UPDATE')) {
              txOperations.push('FOR_UPDATE');
              return [{ id: periodIdA }];
            }
            return [];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockImplementation(async () => {
              txOperations.push('RECHECK_PERIOD');
              return draftPeriod;
            }),
            update: vi.fn().mockImplementation(async (args: any) => {
              txOperations.push('UPDATE_PROCESSED');
              capturedUpdateData = args.data;
              return { ...draftPeriod, ...args.data };
            }),
          },
          company: {
            findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }),
          },
          employee: {
            findMany: vi.fn().mockResolvedValue([]),
          },
          payslip: {
            deleteMany: vi.fn().mockImplementation(async () => {
              txOperations.push('DELETE_DRAFT_PAYSLIPS');
              return { count: 0 };
            }),
          },
          companySetting: {
            findUnique: vi.fn().mockResolvedValue(null),
          },
        };
        capturedTxClient = txMock;
        return cb(txMock);
      });

      const outcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: companyA,
        period: draftPeriod,
        referenceNow,
      });

      expect(outcome.outcome).toBe('PROCESSED');
      expect(outcome.currentStatus).toBe('PROCESSED');
      // Verify exact ordering inside ONE transaction
      expect(txOperations).toEqual([
        'ADVISORY_LOCK',
        'FOR_UPDATE',
        'RECHECK_PERIOD',
        'DELETE_DRAFT_PAYSLIPS',
        'UPDATE_PROCESSED',
      ]);
      // Strict DRAFT -> PROCESSED only; createdByUserId untouched
      expect(capturedUpdateData.status).toBe('PROCESSED');
      expect(capturedUpdateData.createdByUserId).toBeUndefined();
      // Atomic AuditLog with userId: null and triggerSource: 'SCHEDULER' inside the same tx
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: companyA,
          userId: null,
          action: 'PAYROLL_PERIOD_PROCESS',
          entity: 'PayrollPeriod',
          entityId: periodIdA,
          details: expect.objectContaining({
            triggerSource: 'SCHEDULER',
            companyTimezone: 'UTC',
            evaluatedLocalDate: '2026-04-01',
          }),
        }),
        capturedTxClient
      );
      // NEVER auto-create, NEVER approve, NEVER post, NEVER create journals
      expect(periodCreateSpy).not.toHaveBeenCalled();
      expect(approveSpy).not.toHaveBeenCalled();
      expect(postSpy).not.toHaveBeenCalled();
      expect(journalSpy).not.toHaveBeenCalled();
    });

    it('returns LOCK_CONTENDED with zero writes when pg_try_advisory_xact_lock returns false', async () => {
      const deleteSpy = vi.fn();
      const updateSpy = vi.fn();

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const txMock = {
          $queryRaw: vi.fn().mockResolvedValue([{ acquired: false }]),
          payrollPeriod: { findUnique: vi.fn(), update: updateSpy },
          payslip: { deleteMany: deleteSpy },
        };
        return cb(txMock);
      });

      const outcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: companyA,
        period: draftPeriod,
        referenceNow: new Date('2026-04-01T00:15:00.000Z'),
      });

      expect(outcome.outcome).toBe('LOCK_CONTENDED');
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(AuditService.log).not.toHaveBeenCalled();
    });

    it.each(['PROCESSED', 'ACCOUNTS_APPROVED', 'POSTED', 'CANCELLED'] as const)(
      'skips without modifying when in-transaction status under FOR UPDATE is %s',
      async (concurrentStatus) => {
        const deleteSpy = vi.fn();
        const updateSpy = vi.fn();

        vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
          const txMock = {
            $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
              if (strings.join('?').includes('pg_try_advisory_xact_lock')) {
                return [{ acquired: true }];
              }
              return [{ id: periodIdA }];
            }),
            payrollPeriod: {
              findUnique: vi.fn().mockResolvedValue({ ...draftPeriod, status: concurrentStatus }),
              update: updateSpy,
            },
            payslip: { deleteMany: deleteSpy },
          };
          return cb(txMock);
        });

        const outcome = await PayrollMonthEndService.processDraftPeriodSafely({
          companyId: companyA,
          period: draftPeriod,
          referenceNow: new Date('2026-04-01T00:15:00.000Z'),
        });

        expect(outcome.outcome).toBe('SKIPPED_NOT_DRAFT');
        expect(outcome.currentStatus).toBe(concurrentStatus);
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
      }
    );
  });

  // ==========================================================================
  // 3. S-1 Missing Shell Deduplicated Notification, Backoff & Company Isolation
  // ==========================================================================
  describe('runScheduledCycle: S-1 Missing Shell Notification, Retry Backoff & Company Isolation', () => {
    it('does NOT auto-create missing DRAFT shells and emits deduplicated Admin Notification once across repeated cycles', async () => {
      const notifications = new Map<string, { id: string; status: string }>();

      vi.spyOn(prisma.company, 'findMany').mockResolvedValue([
        { id: companyA, name: 'Alpha Corp', timezone: 'UTC' },
      ] as any);
      vi.spyOn(prisma.payrollPeriod, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(null);
      const createPeriodSpy = vi.spyOn(prisma.payrollPeriod, 'create');

      vi.spyOn(prisma.notification, 'findUnique').mockImplementation((async (args: any) => {
        const k = args.where.companyId_dedupeKey;
        return notifications.get(`${k.companyId}:${k.dedupeKey}`) ?? null;
      }) as any);
      const upsertSpy = vi.spyOn(prisma.notification, 'upsert').mockImplementation((async (args: any) => {
        const k = args.where.companyId_dedupeKey;
        const row = { id: `notif-${notifications.size + 1}`, status: 'ACTIVE' };
        notifications.set(`${k.companyId}:${k.dedupeKey}`, row);
        return row;
      }) as any);

      // Cycle 1 at 2026-04-01 00:15 UTC -> creates missing shell notification once
      const cycle1 = await PayrollMonthEndService.runScheduledCycle(
        new Date('2026-04-01T00:15:00.000Z')
      );
      expect(cycle1.missingShellNotifications).toBe(1);
      expect(createPeriodSpy).not.toHaveBeenCalled();
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            companyId: companyA,
            dedupeKey: 'PAYROLL_MISSING_DRAFT_SHELL_2026_03',
            status: 'ACTIVE',
          }),
        })
      );

      // Cycle 2 at 2026-04-01 00:16 UTC -> deduplicated, zero duplicate notifications
      const cycle2 = await PayrollMonthEndService.runScheduledCycle(
        new Date('2026-04-01T00:16:00.000Z')
      );
      expect(cycle2.missingShellNotifications).toBe(0);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
    });

    it('isolates failures per company and applies exponential retry backoff without starving healthy companies', async () => {
      const backoffMap = new Map<string, MonthEndRetryBackoffState>();
      const now1 = new Date('2026-04-01T00:15:00.000Z');
      const now2 = new Date('2026-04-01T00:16:00.000Z'); // Only 1m later -> Company A should be deferred by 5m backoff

      vi.spyOn(prisma.company, 'findMany').mockResolvedValue([
        { id: companyA, name: 'Broken Corp', timezone: 'UTC' },
        { id: companyB, name: 'Healthy Corp', timezone: 'UTC' },
      ] as any);

      vi.spyOn(prisma.payrollPeriod, 'findMany').mockImplementation((async (args: any) => {
        if (args.where.companyId === companyA) {
          return [
            {
              id: 'pp-broken',
              companyId: companyA,
              year: 2026,
              month: 3,
              name: 'Mar 2026',
              startDate: new Date('2026-03-01T00:00:00.000Z'),
              endDate: new Date('2026-03-31T00:00:00.000Z'),
              status: 'DRAFT',
            },
          ];
        }
        return [
          {
            id: 'pp-healthy',
            companyId: companyB,
            year: 2026,
            month: 3,
            name: 'Mar 2026',
            startDate: new Date('2026-03-01T00:00:00.000Z'),
            endDate: new Date('2026-03-31T00:00:00.000Z'),
            status: 'DRAFT',
          },
        ];
      }) as any);

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({ id: 'exists', status: 'PROCESSED' } as any);
      vi.spyOn(prisma.notification, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.notification, 'upsert').mockResolvedValue({ id: 'n-fail', status: 'ACTIVE' } as any);
      vi.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 0 } as any);

      const processSpy = vi
        .spyOn(PayrollMonthEndService, 'processDraftPeriodSafely')
        .mockImplementation(async ({ companyId: cid, period }) => {
          if (cid === companyA) {
            throw new Error('Employee EMP-1 has no active salary revision');
          }
          return {
            companyId: cid,
            periodId: period.id,
            year: period.year,
            month: period.month,
            outcome: 'PROCESSED',
            currentStatus: 'PROCESSED',
            employeesCount: 2,
          };
        });

      const cycle1 = await PayrollMonthEndService.runScheduledCycle(now1, { backoffMap });
      expect(cycle1.evaluatedCompanies).toBe(2);
      expect(cycle1.processedPeriods).toBe(1); // Healthy Company B succeeded!
      expect(cycle1.errors).toHaveLength(1);
      expect(cycle1.errors[0].companyId).toBe(companyA);
      expect(backoffMap.get(`${companyA}:2026-03`)?.attempts).toBe(1);

      // Cycle 2 one minute later: Company A is deferred by backoff (not re-attempted yet)
      processSpy.mockClear();
      const cycle2 = await PayrollMonthEndService.runScheduledCycle(now2, { backoffMap });
      expect(cycle2.deferredBackoff).toBe(1);
      expect(processSpy).toHaveBeenCalledTimes(1);
      expect(processSpy).toHaveBeenCalledWith(expect.objectContaining({ companyId: companyB }));
    });
  });

  // ==========================================================================
  // 4. PayrollMonthEndScheduler Lifecycle & Non-Overlapping Tick Guard
  // ==========================================================================
  describe('PayrollMonthEndScheduler Lifecycle & Non-Overlapping Guard', () => {
    it('prevents overlapping ticks and exposes accurate status via getStatus()', async () => {
      let releaseCycle!: () => void;
      const cycleGate = new Promise<void>((resolve) => {
        releaseCycle = resolve;
      });

      vi.spyOn(PayrollMonthEndService, 'runScheduledCycle').mockImplementation(async () => {
        await cycleGate;
        return {
          evaluatedCompanies: 1,
          processedPeriods: 1,
          skippedNonDraft: 0,
          skippedInvalidLegacy: 0,
          lockContended: 0,
          missingShellNotifications: 0,
          deferredBackoff: 0,
          invalidTimezoneCompanies: 0,
          outcomes: [],
          errors: [],
          companySummaries: {},
        };
      });

      const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const scheduler = new PayrollMonthEndScheduler({
        pollIntervalMs: 60_000,
        logger: silentLogger,
        dbReachabilityCheck: async () => true,
      });

      const firstTickPromise = scheduler.tick(new Date('2026-04-01T00:15:00.000Z'));
      // Wait a microtask so tick reaches runScheduledCycle
      await Promise.resolve();

      expect(scheduler.getStatus().inFlightCycle).toBe(true);
      const overlappingResult = await scheduler.tick(new Date('2026-04-01T00:15:05.000Z'));
      expect(overlappingResult).toBeNull();

      releaseCycle();
      const firstResult = await firstTickPromise;
      expect(firstResult?.processedPeriods).toBe(1);

      const status = scheduler.getStatus();
      expect(status.inFlightCycle).toBe(false);
      expect(status.shellStrategy).toBe('S-1');
      expect(status.triggerLocalTime).toBe('00:15');
      expect(status.lastCycleSummary?.processedPeriods).toBe(1);
      expect(status.lastError).toBeNull();
    });

    it('gracefully awaits an active in-flight cycle during stop() and prevents new ticks from starting', async () => {
      let releaseCycle!: () => void;
      const cycleGate = new Promise<void>((resolve) => {
        releaseCycle = resolve;
      });
      let cycleFinished = false;

      vi.spyOn(PayrollMonthEndService, 'runScheduledCycle').mockImplementation(async () => {
        await cycleGate;
        cycleFinished = true;
        return {
          evaluatedCompanies: 1,
          processedPeriods: 1,
          skippedNonDraft: 0,
          skippedInvalidLegacy: 0,
          lockContended: 0,
          missingShellNotifications: 0,
          deferredBackoff: 0,
          invalidTimezoneCompanies: 0,
          outcomes: [],
          errors: [],
          companySummaries: {},
        };
      });

      const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const scheduler = new PayrollMonthEndScheduler({
        pollIntervalMs: 60_000,
        logger: silentLogger,
        dbReachabilityCheck: async () => true,
      });

      const inFlightTick = scheduler.tick(new Date('2026-04-01T00:15:00.000Z'));
      await Promise.resolve();

      let stopResolved = false;
      const stopPromise = scheduler.stop(5_000).then(() => {
        stopResolved = true;
      });

      // While cycle is still active, stop() must wait and any new tick must be ignored
      await Promise.resolve();
      expect(stopResolved).toBe(false);
      expect(await scheduler.tick(new Date('2026-04-01T00:16:00.000Z'))).toBeNull();

      releaseCycle();
      await inFlightTick;
      await stopPromise;

      expect(cycleFinished).toBe(true);
      expect(stopResolved).toBe(true);
      expect(scheduler.getStatus().inFlightCycle).toBe(false);
    });
  });

  // ==========================================================================
  // 5. F-3: Fail-Closed Scheduler Advisory Lock Handling
  // ==========================================================================
  describe('F-3: Scheduler Fail-Closed Advisory Lock Acquisition', () => {
    const draftPeriod = {
      id: periodIdA,
      companyId: companyA,
      year: 2026,
      month: 3,
      name: 'March 2026 Payroll',
      startDate: new Date('2026-03-01T00:00:00.000Z'),
      endDate: new Date('2026-03-31T00:00:00.000Z'),
      status: 'DRAFT',
      createdByUserId: humanCreatorId,
    };

    it.each([
      ['empty result []', vi.fn().mockResolvedValue([])],
      ['malformed object [{}]', vi.fn().mockResolvedValue([{}])],
      ['non-boolean [{ acquired: "true" }]', vi.fn().mockResolvedValue([{ acquired: 'true' }])],
      ['numeric [{ acquired: 1 }]', vi.fn().mockResolvedValue([{ acquired: 1 }])],
      ['missing $queryRaw', undefined],
      ['query error', vi.fn().mockRejectedValue(new Error('lock query failure'))],
    ])(
      'fails closed with 503 PAYROLL_ADVISORY_LOCK_FAILED and zero writes when advisory lock encounters %s',
      async (_label, queryRawMock) => {
        const deleteSpy = vi.fn();
        const updateSpy = vi.fn();

        vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
          const txMock: Record<string, unknown> = {
            payrollPeriod: { findUnique: vi.fn(), update: updateSpy },
            payslip: { deleteMany: deleteSpy },
          };
          if (queryRawMock !== undefined) {
            txMock.$queryRaw = queryRawMock;
          }
          return cb(txMock);
        });

        await expect(
          PayrollMonthEndService.processDraftPeriodSafely({
            companyId: companyA,
            period: draftPeriod,
            referenceNow: new Date('2026-04-01T00:15:00.000Z'),
          })
        ).rejects.toMatchObject({
          statusCode: 503,
          errorCode: 'PAYROLL_ADVISORY_LOCK_FAILED',
        });

        expect(deleteSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(AuditService.log).not.toHaveBeenCalled();
      }
    );
  });

  // ==========================================================================
  // 6. F-6: Legacy Partial DRAFT Handling, Notification Isolation & Error Sanitization
  // ==========================================================================
  describe('F-6: Legacy Partial DRAFT Skip + Deduplicated Admin Alert & Post-Commit Notification Isolation', () => {
    it('rejects legacy partial DRAFT directly in processDraftPeriodSafely without opening a transaction', async () => {
      const txSpy = vi.spyOn(prisma, '$transaction');

      const outcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId: companyA,
        period: {
          id: 'pp-legacy-partial-feb',
          companyId: companyA,
          year: 2026,
          month: 2,
          name: 'Legacy Partial Feb 2026',
          startDate: new Date('2026-02-01T00:00:00.000Z'),
          endDate: new Date('2026-02-15T00:00:00.000Z'),
          status: 'DRAFT',
        },
        referenceNow: new Date('2026-04-01T00:15:00.000Z'),
      });

      expect(outcome.outcome).toBe('SKIPPED_INVALID_LEGACY');
      expect(txSpy).not.toHaveBeenCalled();
    });

    it('skips legacy partial DRAFT without modifying/deleting it, emits deduplicated PII-free notification, and still processes valid full-month due DRAFTs', async () => {
      const notifications = new Map<string, { id: string; status: string }>();
      const legacyPartialPeriod = {
        id: 'pp-legacy-partial-feb',
        companyId: companyA,
        year: 2026,
        month: 2,
        name: 'Legacy Partial Feb 2026',
        startDate: new Date('2026-02-01T00:00:00.000Z'),
        endDate: new Date('2026-02-15T00:00:00.000Z'),
        status: 'DRAFT',
      };
      const validFullMonthPeriod = {
        id: 'pp-valid-mar',
        companyId: companyA,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      };

      vi.spyOn(prisma.company, 'findMany').mockResolvedValue([
        { id: companyA, name: 'Alpha Corp', timezone: 'UTC' },
      ] as any);
      vi.spyOn(prisma.payrollPeriod, 'findMany').mockResolvedValue([
        legacyPartialPeriod,
        validFullMonthPeriod,
      ] as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({
        id: validFullMonthPeriod.id,
        status: 'PROCESSED',
      } as any);
      const periodUpdateSpy = vi.spyOn(prisma.payrollPeriod, 'update');
      const periodDeleteSpy = vi.spyOn(prisma.payrollPeriod, 'delete');

      vi.spyOn(prisma.notification, 'findUnique').mockImplementation((async (args: any) => {
        const k = args.where.companyId_dedupeKey;
        return notifications.get(`${k.companyId}:${k.dedupeKey}`) ?? null;
      }) as any);
      const upsertSpy = vi.spyOn(prisma.notification, 'upsert').mockImplementation((async (args: any) => {
        const k = args.where.companyId_dedupeKey;
        const row = { id: `notif-${notifications.size + 1}`, status: 'ACTIVE' };
        notifications.set(`${k.companyId}:${k.dedupeKey}`, row);
        return row;
      }) as any);
      vi.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 0 } as any);

      const processSpy = vi
        .spyOn(PayrollMonthEndService, 'processDraftPeriodSafely')
        .mockResolvedValue({
          companyId: companyA,
          periodId: validFullMonthPeriod.id,
          year: 2026,
          month: 3,
          outcome: 'PROCESSED',
          currentStatus: 'PROCESSED',
          employeesCount: 3,
        });

      const cycle1 = await PayrollMonthEndService.runScheduledCycle(
        new Date('2026-04-01T00:15:00.000Z')
      );

      expect(cycle1.skippedInvalidLegacy).toBe(1);
      expect(cycle1.processedPeriods).toBe(1);
      expect(cycle1.errors).toHaveLength(0);
      expect(processSpy).toHaveBeenCalledTimes(1);
      expect(processSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          period: expect.objectContaining({ id: validFullMonthPeriod.id }),
        })
      );
      // Legacy partial period was NEVER mutated, deleted, or auto-repaired
      expect(periodUpdateSpy).not.toHaveBeenCalled();
      expect(periodDeleteSpy).not.toHaveBeenCalled();
      expect(upsertSpy).toHaveBeenCalledTimes(1);
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            companyId: companyA,
            dedupeKey: 'PAYROLL_LEGACY_PARTIAL_DRAFT_2026_02',
            status: 'ACTIVE',
          }),
        })
      );

      // Cycle 2 repeats -> legacy partial notification is deduplicated (no duplicate alert)
      const cycle2 = await PayrollMonthEndService.runScheduledCycle(
        new Date('2026-04-01T00:16:00.000Z')
      );
      expect(cycle2.skippedInvalidLegacy).toBe(1);
      expect(upsertSpy).toHaveBeenCalledTimes(1);
    });

    it('isolates post-commit notification cleanup failures so committed payroll processing is not marked failed and subsequent periods continue', async () => {
      const febPeriod = {
        id: 'pp-valid-feb',
        companyId: companyA,
        year: 2026,
        month: 2,
        name: 'February 2026',
        startDate: new Date('2026-02-01T00:00:00.000Z'),
        endDate: new Date('2026-02-28T00:00:00.000Z'),
        status: 'DRAFT',
      };
      const marPeriod = {
        id: 'pp-valid-mar',
        companyId: companyA,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      };

      vi.spyOn(prisma.company, 'findMany').mockResolvedValue([
        { id: companyA, name: 'Alpha Corp', timezone: 'UTC' },
      ] as any);
      vi.spyOn(prisma.payrollPeriod, 'findMany').mockResolvedValue([febPeriod, marPeriod] as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({
        id: marPeriod.id,
        status: 'PROCESSED',
      } as any);

      // Notification cleanup fails after commit
      vi.spyOn(prisma.notification, 'updateMany').mockRejectedValue(
        new Error('Notification table lock timeout')
      );

      vi.spyOn(PayrollMonthEndService, 'processDraftPeriodSafely').mockImplementation(
        async ({ period }) => ({
          companyId: companyA,
          periodId: period.id,
          year: period.year,
          month: period.month,
          outcome: 'PROCESSED',
          currentStatus: 'PROCESSED',
          employeesCount: 2,
        })
      );

      const cycle = await PayrollMonthEndService.runScheduledCycle(
        new Date('2026-04-01T00:15:00.000Z')
      );

      expect(cycle.processedPeriods).toBe(2);
      expect(cycle.errors).toHaveLength(0);
    });

    it('sanitizes raw operational errors to generic codes/messages without leaking employee PII, salary figures, or secrets', () => {
      const sanitized = sanitizeSchedulerError(
        new Error('Employee John Doe (EMP-777) deduction $4,500.00 exceeds basicSalary; token=secret123')
      );
      expect(sanitized.code).toBe('SCHEDULER_PROCESSING_ERROR');
      expect(sanitized.message).not.toContain('John Doe');
      expect(sanitized.message).not.toContain('EMP-777');
      expect(sanitized.message).not.toContain('4,500');
      expect(sanitized.message).not.toContain('secret123');
    });
  });
});
