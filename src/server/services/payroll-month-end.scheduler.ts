import {
  DEFAULT_PAYROLL_MONTH_END_TRIGGER_MINUTE,
  MonthEndRetryBackoffState,
  PayrollMonthEndCycleResult,
  PayrollMonthEndService,
  sanitizeSchedulerError,
} from './payroll-month-end.service.js';
import {
  isPostgresPortReachable,
  parseHostAndPort,
} from '../db/health.js';
import type {
  CompanyPayrollMonthEndSchedulerStatus,
  PayrollMonthEndSchedulerStatus,
  PayrollSchedulerErrorCode,
} from '../../shared/types.js';

export type { PayrollMonthEndSchedulerStatus, CompanyPayrollMonthEndSchedulerStatus };

export const DEFAULT_PAYROLL_MONTH_END_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_PAYROLL_MONTH_END_STOP_TIMEOUT_MS = 15_000;

export interface PayrollMonthEndSchedulerOptions {
  pollIntervalMs?: number;
  triggerMinuteOfDay?: number;
  nowProvider?: () => Date;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  dbReachabilityCheck?: () => Promise<boolean>;
}

interface CompanySchedulerTelemetry {
  lastSuccessfulCycleAt: string | null;
  lastError: string | null;
  lastErrorCode: PayrollSchedulerErrorCode | null;
  lastErrorAt: string | null;
  lastCycleSummary: CompanyPayrollMonthEndSchedulerStatus['lastCycleSummary'];
}

function isPrismaConnectivityError(err: unknown): boolean {
  return sanitizeSchedulerError(err).code === 'DATABASE_UNAVAILABLE';
}

async function defaultDbReachabilityCheck(): Promise<boolean> {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return true;
  }
  const rawUrl = process.env.DATABASE_URL?.trim().replace(/^["']|["']$/g, '') || '';
  if (!rawUrl) {
    return false;
  }
  const { host, port } = parseHostAndPort(rawUrl);
  return isPostgresPortReachable(host, port, 1500);
}

function formatTriggerMinute(minuteOfDay: number): string {
  const safe = Math.max(0, Math.min(1439, Math.floor(minuteOfDay)));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Lightweight, non-overlapping scheduler modeled on AutoCheckoutScheduler.
 * Polls companies periodically and on startup (for downtime catch-up) to run
 * S-1 post-month-end DRAFT -> PROCESSED payroll draft processing starting at
 * 00:15 local time on the 1st of the next calendar month in each company's timezone.
 *
 * Strictly NEVER approves or posts payroll periods.
 */
export class PayrollMonthEndScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningCycle = false;
  private stopping = false;
  private activeCyclePromise: Promise<PayrollMonthEndCycleResult | null> | null = null;
  private dbUnavailableLogged = false;
  private startedAt: string | null = null;
  private lastTickAt: string | null = null;
  private lastSuccessfulCycleAt: string | null = null;
  private lastError: string | null = null;
  private lastErrorCode: PayrollSchedulerErrorCode | null = null;
  private lastErrorAt: string | null = null;
  private lastCycleSummary: PayrollMonthEndSchedulerStatus['lastCycleSummary'] = null;
  private readonly companyTelemetry = new Map<string, CompanySchedulerTelemetry>();
  private readonly backoffMap = new Map<string, MonthEndRetryBackoffState>();
  private readonly pollIntervalMs: number;
  private readonly triggerMinuteOfDay: number;
  private readonly nowProvider: () => Date;
  private readonly logger: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly dbReachabilityCheck: () => Promise<boolean>;

  constructor(options: PayrollMonthEndSchedulerOptions = {}) {
    const envPoll = Number(process.env.PAYROLL_MONTH_END_POLL_INTERVAL_MS);
    const defaultPoll =
      Number.isFinite(envPoll) && envPoll >= 5_000
        ? envPoll
        : DEFAULT_PAYROLL_MONTH_END_POLL_INTERVAL_MS;

    this.pollIntervalMs =
      options.pollIntervalMs && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : defaultPoll;
    this.triggerMinuteOfDay =
      options.triggerMinuteOfDay !== undefined
        ? options.triggerMinuteOfDay
        : DEFAULT_PAYROLL_MONTH_END_TRIGGER_MINUTE;
    this.nowProvider = options.nowProvider || (() => new Date());
    this.logger = options.logger || console;
    this.dbReachabilityCheck = options.dbReachabilityCheck || defaultDbReachabilityCheck;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  /**
   * Internal / diagnostic scheduler status. Errors are strictly sanitized to generic
   * operational codes/messages with zero tenant PII or financial details.
   * Never expose this unscoped view directly to tenant API callers; use `getCompanyStatus(companyId)`.
   */
  getStatus(): PayrollMonthEndSchedulerStatus {
    return {
      running: this.isRunning(),
      inFlightCycle: this.runningCycle,
      pollIntervalMs: this.pollIntervalMs,
      triggerLocalTime: formatTriggerMinute(this.triggerMinuteOfDay),
      shellStrategy: 'S-1',
      startedAt: this.startedAt,
      lastTickAt: this.lastTickAt,
      lastSuccessfulCycleAt: this.lastSuccessfulCycleAt,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      lastErrorAt: this.lastErrorAt,
      dbUnavailable: this.dbUnavailableLogged,
      lastCycleSummary: this.lastCycleSummary ? { ...this.lastCycleSummary } : null,
    };
  }

  /**
   * Strictly tenant-scoped scheduler status for authorized company Payroll users (F-1).
   * Returns ONLY the specified company's counters and sanitized operational error state —
   * never global multi-tenant counts or another tenant's processing/error details.
   */
  getCompanyStatus(companyId: string): CompanyPayrollMonthEndSchedulerStatus {
    const telemetry = this.companyTelemetry.get(companyId);
    const dbDown = this.dbUnavailableLogged;

    return {
      scope: 'COMPANY',
      companyId,
      running: this.isRunning(),
      inFlightCycle: this.runningCycle,
      pollIntervalMs: this.pollIntervalMs,
      triggerLocalTime: formatTriggerMinute(this.triggerMinuteOfDay),
      shellStrategy: 'S-1',
      startedAt: this.startedAt,
      lastTickAt: this.lastTickAt,
      lastSuccessfulCycleAt: telemetry?.lastSuccessfulCycleAt ?? null,
      lastError: dbDown ? 'Database temporarily unavailable.' : (telemetry?.lastError ?? null),
      lastErrorCode: dbDown ? 'DATABASE_UNAVAILABLE' : (telemetry?.lastErrorCode ?? null),
      lastErrorAt: dbDown ? this.lastErrorAt : (telemetry?.lastErrorAt ?? null),
      dbUnavailable: dbDown,
      lastCycleSummary: telemetry?.lastCycleSummary ? { ...telemetry.lastCycleSummary } : null,
    };
  }

  start(): void {
    if (this.timer) {
      return;
    }

    this.stopping = false;
    this.startedAt = this.nowProvider().toISOString();

    // Immediate non-blocking startup catch-up check after downtime
    void this.tick().catch((err) => {
      const safe = sanitizeSchedulerError(err);
      this.logger.error(`[PayrollMonthEndScheduler] Initial tick failed (${safe.code}): ${safe.message}`);
    });

    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        const safe = sanitizeSchedulerError(err);
        this.logger.error(`[PayrollMonthEndScheduler] Scheduled tick failed (${safe.code}): ${safe.message}`);
      });
    }, this.pollIntervalMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /**
   * Stops scheduling new ticks immediately and awaits any active in-flight cycle
   * (bounded by `timeoutMs`) so Prisma is not disconnected mid-transaction on shutdown (F-6).
   */
  async stop(timeoutMs: number = DEFAULT_PAYROLL_MONTH_END_STOP_TIMEOUT_MS): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    const active = this.activeCyclePromise;
    if (!active) {
      return;
    }

    const safeTimeout = Math.max(0, Math.floor(timeoutMs));
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        active.catch(() => null),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, safeTimeout);
          if (typeof timeoutHandle.unref === 'function') {
            timeoutHandle.unref();
          }
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  async tick(referenceNow?: Date): Promise<PayrollMonthEndCycleResult | null> {
    if (this.stopping || this.runningCycle) {
      return null;
    }

    this.runningCycle = true;
    const tickNow = referenceNow || this.nowProvider();
    this.lastTickAt = tickNow.toISOString();

    const cyclePromise = this.executeCycle(tickNow);
    this.activeCyclePromise = cyclePromise;

    try {
      return await cyclePromise;
    } finally {
      this.runningCycle = false;
      if (this.activeCyclePromise === cyclePromise) {
        this.activeCyclePromise = null;
      }
    }
  }

  private async executeCycle(tickNow: Date): Promise<PayrollMonthEndCycleResult | null> {
    try {
      const dbReachable = await this.dbReachabilityCheck();
      if (!dbReachable) {
        if (!this.dbUnavailableLogged) {
          this.dbUnavailableLogged = true;
          this.logger.warn(
            '[PayrollMonthEndScheduler] PostgreSQL is currently unreachable; deferring month-end payroll cycles until database connectivity is restored.'
          );
        }
        this.lastError = 'Database temporarily unavailable.';
        this.lastErrorCode = 'DATABASE_UNAVAILABLE';
        this.lastErrorAt = this.lastTickAt;
        return null;
      }

      const result = await PayrollMonthEndService.runScheduledCycle(tickNow, {
        triggerMinuteOfDay: this.triggerMinuteOfDay,
        backoffMap: this.backoffMap,
      });

      const connectivityErrors = result.errors.filter((e) =>
        isPrismaConnectivityError(e)
      );
      const nonConnectivityErrors = result.errors.filter(
        (e) => !isPrismaConnectivityError(e)
      );

      this.lastCycleSummary = {
        evaluatedCompanies: result.evaluatedCompanies,
        processedPeriods: result.processedPeriods,
        skippedNonDraft: result.skippedNonDraft,
        skippedInvalidLegacy: result.skippedInvalidLegacy ?? 0,
        lockContended: result.lockContended,
        missingShellNotifications: result.missingShellNotifications,
        deferredBackoff: result.deferredBackoff,
        errorCount: result.errors.length,
      };

      // Update strictly per-company telemetry map from companySummaries
      if (result.companySummaries) {
        const tickIso = tickNow.toISOString();
        for (const [cid, summary] of Object.entries(result.companySummaries)) {
          const prev = this.companyTelemetry.get(cid);
          const hasError = summary.errorCount > 0;
          this.companyTelemetry.set(cid, {
            lastSuccessfulCycleAt: hasError ? (prev?.lastSuccessfulCycleAt ?? null) : tickIso,
            lastError: hasError ? (summary.lastErrorMessage ?? 'Month-end payroll processing encountered an operational error; retry scheduled.') : null,
            lastErrorCode: hasError ? (summary.lastErrorCode ?? 'SCHEDULER_PROCESSING_ERROR') : null,
            lastErrorAt: hasError ? tickIso : (prev?.lastErrorAt ?? null),
            lastCycleSummary: {
              processedPeriods: summary.processedPeriods,
              skippedNonDraft: summary.skippedNonDraft,
              skippedInvalidLegacy: summary.skippedInvalidLegacy,
              lockContended: summary.lockContended,
              missingShellNotifications: summary.missingShellNotifications,
              deferredBackoff: summary.deferredBackoff,
              errorCount: summary.errorCount,
            },
          });
        }
      }

      if (connectivityErrors.length > 0) {
        this.lastError = 'Database temporarily unavailable.';
        this.lastErrorCode = 'DATABASE_UNAVAILABLE';
        this.lastErrorAt = tickNow.toISOString();
        if (!this.dbUnavailableLogged) {
          this.dbUnavailableLogged = true;
          this.logger.warn(
            '[PayrollMonthEndScheduler] Database connectivity unavailable during cycle; deferring month-end payroll cycles until restored.'
          );
        }
      } else {
        if (this.dbUnavailableLogged) {
          this.dbUnavailableLogged = false;
          this.logger.info(
            '[PayrollMonthEndScheduler] PostgreSQL connectivity restored; resumed month-end payroll cycles.'
          );
        }
        if (nonConnectivityErrors.length === 0) {
          this.lastSuccessfulCycleAt = tickNow.toISOString();
          this.lastError = null;
          this.lastErrorCode = null;
        }
      }

      if (
        result.processedPeriods > 0 ||
        result.missingShellNotifications > 0 ||
        (result.skippedInvalidLegacy ?? 0) > 0
      ) {
        this.logger.info(
          `[PayrollMonthEndScheduler] Cycle complete: processed=${result.processedPeriods}, missingShellNotifications=${result.missingShellNotifications}, skippedInvalidLegacy=${result.skippedInvalidLegacy ?? 0}, lockContended=${result.lockContended}, skippedNonDraft=${result.skippedNonDraft}.`
        );
      }

      if (nonConnectivityErrors.length > 0) {
        const firstSafe = sanitizeSchedulerError(nonConnectivityErrors[0]);
        this.lastError = nonConnectivityErrors[0].safeMessage || firstSafe.message;
        this.lastErrorCode = nonConnectivityErrors[0].errorCode || firstSafe.code;
        this.lastErrorAt = tickNow.toISOString();
        for (const err of nonConnectivityErrors) {
          const safe = sanitizeSchedulerError(err);
          const code = err.errorCode || safe.code;
          const message = err.safeMessage || safe.message;
          this.logger.error(
            `[PayrollMonthEndScheduler] Company ${err.companyId} month-end payroll error (${code}): ${message}`
          );
        }
      }

      return result;
    } catch (err) {
      const safe = sanitizeSchedulerError(err);
      this.lastError = safe.message;
      this.lastErrorCode = safe.code;
      this.lastErrorAt = tickNow.toISOString();
      if (safe.code === 'DATABASE_UNAVAILABLE') {
        if (!this.dbUnavailableLogged) {
          this.dbUnavailableLogged = true;
          this.logger.warn(
            `[PayrollMonthEndScheduler] Database connectivity unavailable (${safe.code}); deferring month-end payroll cycles until restored.`
          );
        }
        return null;
      }
      throw err;
    }
  }
}

export const defaultPayrollMonthEndScheduler = new PayrollMonthEndScheduler();
