import { prisma } from '../db/client.js';
import {
  AuthUser,
  PayrollSchedulerErrorCode,
  PayrollStatus,
} from '../../shared/types.js';
import { getUtcCalendarMonthBounds, isValidTimeZone } from '../../shared/timezone.js';
import {
  canUsePrismaDelegate,
  evaluateCalendarMonthEndEligibility,
  validateFullCalendarMonthDates,
} from './work-policy.service.js';
import {
  PayrollService,
  derivePayrollMonthEndAdvisoryLockKeys,
  acquirePayrollPeriodAdvisoryLock,
} from './payroll.service.js';
import { AuditService } from './audit.service.js';

export { derivePayrollMonthEndAdvisoryLockKeys, acquirePayrollPeriodAdvisoryLock };

/**
 * Default local trigger time on the 1st of the next calendar month: 00:15 (15 minutes past midnight).
 */
export const DEFAULT_PAYROLL_MONTH_END_TRIGGER_MINUTE = 15;

const BACKOFF_DELAYS_MS = [
  5 * 60_000,   // 5 minutes
  15 * 60_000,  // 15 minutes
  30 * 60_000,  // 30 minutes
  60 * 60_000,  // 60 minutes (cap)
];

export interface MonthEndRetryBackoffState {
  attempts: number;
  nextAttemptAfterMs: number;
  lastError: string;
}

export interface CompanyMonthEndSchedulerWindow {
  companyTimezone: string;
  localYear: number;
  localMonth: number;
  localDay: number;
  localHour: number;
  localMinute: number;
  localDateStr: string;
  previousYear: number;
  previousMonth: number;
  isPreviousMonthTriggerReached: boolean;
}

export type ScheduledPeriodOutcomeStatus =
  | 'PROCESSED'
  | 'SKIPPED_NOT_DRAFT'
  | 'SKIPPED_INVALID_LEGACY'
  | 'LOCK_CONTENDED'
  | 'DEFERRED_BEFORE_TRIGGER'
  | 'DEFERRED_BACKOFF'
  | 'FAILED';

export interface ScheduledPeriodRunOutcome {
  companyId: string;
  periodId: string;
  year: number;
  month: number;
  outcome: ScheduledPeriodOutcomeStatus;
  currentStatus?: PayrollStatus;
  employeesCount?: number;
  error?: string;
  errorCode?: PayrollSchedulerErrorCode;
}

export interface CompanyMonthEndCycleSummary {
  companyId: string;
  processedPeriods: number;
  skippedNonDraft: number;
  skippedInvalidLegacy: number;
  lockContended: number;
  missingShellNotifications: number;
  deferredBackoff: number;
  errorCount: number;
  lastErrorCode: PayrollSchedulerErrorCode | null;
  lastErrorMessage: string | null;
}

export interface PayrollMonthEndCycleResult {
  evaluatedCompanies: number;
  processedPeriods: number;
  skippedNonDraft: number;
  skippedInvalidLegacy: number;
  lockContended: number;
  missingShellNotifications: number;
  deferredBackoff: number;
  invalidTimezoneCompanies: number;
  outcomes: ScheduledPeriodRunOutcome[];
  errors: Array<{
    companyId: string;
    periodId?: string;
    year?: number;
    month?: number;
    message: string;
    errorCode?: PayrollSchedulerErrorCode;
    safeMessage?: string;
  }>;
  companySummaries?: Record<string, CompanyMonthEndCycleSummary>;
}

/**
 * Classifies any raw scheduler/processing error into a strictly sanitized operational
 * error code and generic safe message. NEVER echoes employee names, employee codes,
 * salary figures, deduction amounts, SQL parameters, credentials, or stack traces.
 */
export function sanitizeSchedulerError(err: unknown): {
  code: PayrollSchedulerErrorCode;
  message: string;
} {
  const e = (err && typeof err === 'object' ? err : {}) as {
    name?: string;
    code?: string;
    errorCode?: string;
    statusCode?: number;
    message?: string;
  };
  const msg = typeof e.message === 'string' ? e.message : typeof err === 'string' ? err : '';
  const prismaCode = e.code || e.errorCode;

  if (
    e.name === 'PrismaClientInitializationError' ||
    prismaCode === 'P1001' ||
    prismaCode === 'P1002' ||
    prismaCode === 'P1003' ||
    prismaCode === 'P1017' ||
    msg.includes('PrismaClientInitializationError') ||
    msg.includes("Can't reach database server") ||
    msg.includes('Server has closed the connection') ||
    msg.includes('Connection refused') ||
    msg.includes('ECONNREFUSED')
  ) {
    return {
      code: 'DATABASE_UNAVAILABLE',
      message: 'Database temporarily unavailable.',
    };
  }

  if (e.errorCode === 'COMPANY_TIMEZONE_MISSING') {
    return {
      code: 'COMPANY_TIMEZONE_MISSING',
      message: 'Company timezone is not configured.',
    };
  }
  if (e.errorCode === 'COMPANY_TIMEZONE_INVALID') {
    return {
      code: 'COMPANY_TIMEZONE_INVALID',
      message: 'Company timezone configuration is invalid.',
    };
  }
  if (e.errorCode === 'COMPANY_TIMEZONE_LOOKUP_FAILED') {
    return {
      code: 'COMPANY_TIMEZONE_LOOKUP_FAILED',
      message: 'Unable to verify company timezone configuration.',
    };
  }
  if (e.errorCode === 'PAYROLL_MONTH_NOT_ENDED') {
    return {
      code: 'PAYROLL_MONTH_NOT_ENDED',
      message: 'Payroll period calendar month has not ended.',
    };
  }
  if (e.errorCode === 'INVALID_PAYROLL_PERIOD_DATES') {
    return {
      code: 'LEGACY_PARTIAL_PERIOD_SKIPPED',
      message: 'Payroll period dates do not match a full calendar month; manual review required.',
    };
  }
  if (
    e.errorCode === 'PAYROLL_ADVISORY_LOCK_FAILED' ||
    e.errorCode === 'PAYROLL_PERIOD_PROCESSING_IN_PROGRESS'
  ) {
    return {
      code: 'LOCK_ACQUISITION_FAILED',
      message: 'Unable to acquire payroll processing lock; retry scheduled.',
    };
  }
  if (
    e.statusCode === 400 ||
    e.statusCode === 409 ||
    e.errorCode === 'PAYROLL_PERIOD_ALREADY_PROCESSED' ||
    e.errorCode === 'PAYROLL_PERIOD_STATUS_CONFLICT'
  ) {
    return {
      code: 'PAYROLL_VALIDATION_FAILED',
      message: 'Payroll processing blocked by validation rules; review Admin notifications.',
    };
  }

  return {
    code: 'SCHEDULER_PROCESSING_ERROR',
    message: 'Month-end payroll processing encountered an operational error; retry scheduled.',
  };
}

function validateCandidatePeriodFullCalendarMonth(period: {
  year: number;
  month: number;
  startDate: Date;
  endDate: Date;
}): {
  valid: boolean;
  startDateStr: string;
  endDateStr: string;
  expectedStartDate: string | null;
  expectedEndDate: string | null;
} {
  const startDateStr =
    period.startDate instanceof Date && !Number.isNaN(period.startDate.getTime())
      ? period.startDate.toISOString().split('T')[0]
      : '';
  const endDateStr =
    period.endDate instanceof Date && !Number.isNaN(period.endDate.getTime())
      ? period.endDate.toISOString().split('T')[0]
      : '';

  let expectedStartDate: string | null = null;
  let expectedEndDate: string | null = null;
  if (
    Number.isInteger(period.year) &&
    period.year >= 2000 &&
    period.year <= 2100 &&
    Number.isInteger(period.month) &&
    period.month >= 1 &&
    period.month <= 12
  ) {
    const bounds = getUtcCalendarMonthBounds(period.year, period.month);
    expectedStartDate = bounds.startDate;
    expectedEndDate = bounds.endDate;
  }

  try {
    validateFullCalendarMonthDates(period.year, period.month, startDateStr, endDateStr);
    return {
      valid: true,
      startDateStr,
      endDateStr,
      expectedStartDate,
      expectedEndDate,
    };
  } catch {
    return {
      valid: false,
      startDateStr,
      endDateStr,
      expectedStartDate,
      expectedEndDate,
    };
  }
}

/**
 * Evaluates a company's local calendar date/time against the post-month-end trigger window
 * (default 00:15 local time on the 1st day of the next month).
 * Strictly fail-closed when the company timezone is missing or invalid.
 */
export function evaluateCompanyMonthEndSchedulerWindow(
  companyTimezone: string | null | undefined,
  referenceNow: Date = new Date(),
  triggerMinuteOfDay: number = DEFAULT_PAYROLL_MONTH_END_TRIGGER_MINUTE
): CompanyMonthEndSchedulerWindow {
  const trimmedTz = typeof companyTimezone === 'string' ? companyTimezone.trim() : '';
  if (!trimmedTz) {
    const err = new Error('Company timezone is missing; cannot evaluate month-end scheduler window.');
    (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
    (err as { statusCode?: number; errorCode?: string }).errorCode = 'COMPANY_TIMEZONE_MISSING';
    throw err;
  }
  if (!isValidTimeZone(trimmedTz)) {
    const err = new Error(
      `Invalid company timezone '${trimmedTz}'; cannot evaluate month-end scheduler window.`
    );
    (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
    (err as { statusCode?: number; errorCode?: string }).errorCode = 'COMPANY_TIMEZONE_INVALID';
    throw err;
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: trimmedTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(referenceNow);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }

  const localYear = Number(map.year);
  const localMonth = Number(map.month);
  const localDay = Number(map.day);
  const rawHour = Number(map.hour || '0');
  const localHour = rawHour === 24 ? 0 : rawHour;
  const localMinute = Number(map.minute || '0');
  const pad = (n: number) => String(n).padStart(2, '0');
  const localDateStr = `${localYear}-${pad(localMonth)}-${pad(localDay)}`;

  const previousYear = localMonth === 1 ? localYear - 1 : localYear;
  const previousMonth = localMonth === 1 ? 12 : localMonth - 1;

  // Trigger at >= 00:15 local time on day 1, or immediately on any subsequent day (outage catch-up)
  const minutesSinceMidnight = localHour * 60 + localMinute;
  const isPreviousMonthTriggerReached =
    localDay > 1 || minutesSinceMidnight >= triggerMinuteOfDay;

  return {
    companyTimezone: trimmedTz,
    localYear,
    localMonth,
    localDay,
    localHour,
    localMinute,
    localDateStr,
    previousYear,
    previousMonth,
    isPreviousMonthTriggerReached,
  };
}

/**
 * S-1 Post-Month-End Payroll Draft Processing Service.
 *
 * Strict Governance Guarantees:
 * 1. Shell Strategy S-1: Processes existing DRAFT PayrollPeriod shells ONLY.
 *    Never auto-creates PayrollPeriod records and never alters human createdByUserId.
 * 2. Strict Lifecycle Boundary: Transitions DRAFT -> PROCESSED ONLY.
 *    NEVER calls approveAccounts(), NEVER transitions to ACCOUNTS_APPROVED,
 *    NEVER calls postPeriod(), NEVER creates accounting journals, and
 *    NEVER modifies PROCESSED, ACCOUNTS_APPROVED, POSTED, or CANCELLED periods.
 * 3. Concurrency Safety: Acquires PostgreSQL transaction-scoped advisory lock
 *    (`pg_try_advisory_xact_lock`), `PayrollPeriod FOR UPDATE` row lock, DRAFT recheck,
 *    month-end eligibility recheck, payslip computation, status transition, and atomic
 *    AuditLog write ALL inside a SINGLE database transaction.
 */
export class PayrollMonthEndService {
  private static buildSchedulerActor(companyId: string): AuthUser {
    return {
      id: 'SYSTEM_PAYROLL_MONTH_END_SCHEDULER',
      userId: 'SYSTEM_PAYROLL_MONTH_END_SCHEDULER',
      companyId,
      email: 'scheduler@coreerp.internal',
      fullName: 'Payroll Month-End Scheduler',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 0,
    };
  }

  /**
   * Creates or refreshes a deduplicated persistent Notification row for Admin/Payroll users.
   * Returns true if a new notification was created (or re-activated from non-ACTIVE status),
   * false if an identical ACTIVE notification already existed.
   */
  private static async notifyAdminsDeduplicated(params: {
    companyId: string;
    dedupeKey: string;
    type: string;
    severity: 'INFO' | 'WARN' | 'ERROR';
    title: string;
    message: string;
    metadata: Record<string, unknown>;
    auditAction?: string;
  }): Promise<boolean> {
    const { companyId, dedupeKey, type, severity, title, message, metadata, auditAction } = params;

    if (!canUsePrismaDelegate(prisma, 'notification', 'findUnique') &&
        !canUsePrismaDelegate(prisma, 'notification', 'upsert')) {
      return false;
    }

    let existing: { id: string; status: string } | null = null;
    if (canUsePrismaDelegate(prisma, 'notification', 'findUnique')) {
      existing = await prisma.notification.findUnique({
        where: {
          companyId_dedupeKey: {
            companyId,
            dedupeKey,
          },
        },
        select: { id: true, status: true },
      });
    }

    if (existing && existing.status === 'ACTIVE') {
      return false;
    }

    if (canUsePrismaDelegate(prisma, 'notification', 'upsert')) {
      await prisma.notification.upsert({
        where: {
          companyId_dedupeKey: {
            companyId,
            dedupeKey,
          },
        },
        create: {
          companyId,
          dedupeKey,
          type,
          severity,
          audience: 'ADMIN_ONLY',
          targetUserId: null,
          title: title.slice(0, 128),
          message,
          actionUrl: '/payroll',
          status: 'ACTIVE',
          metadata: metadata as any,
        },
        update: {
          severity,
          audience: 'ADMIN_ONLY',
          targetUserId: null,
          title: title.slice(0, 128),
          message,
          actionUrl: '/payroll',
          status: 'ACTIVE',
          resolvedAt: null,
          metadata: metadata as any,
        },
      });
    }

    if (auditAction) {
      await AuditService.log({
        companyId,
        userId: null,
        action: auditAction,
        entity: 'PayrollPeriod',
        entityId: null,
        details: {
          dedupeKey,
          type,
          severity,
          ...metadata,
        },
      });
    }

    return true;
  }

  private static async resolveNotificationsForPeriod(
    companyId: string,
    year: number,
    month: number,
    referenceNow: Date
  ): Promise<void> {
    if (!canUsePrismaDelegate(prisma, 'notification', 'updateMany')) {
      return;
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    const ymKey = `${year}_${pad(month)}`;
    await prisma.notification.updateMany({
      where: {
        companyId,
        dedupeKey: {
          in: [
            `PAYROLL_MISSING_DRAFT_SHELL_${ymKey}`,
            `PAYROLL_MONTH_END_PROCESS_FAILED_${ymKey}`,
            `PAYROLL_LEGACY_PARTIAL_DRAFT_${ymKey}`,
          ],
        },
        status: 'ACTIVE',
      },
      data: {
        status: 'RESOLVED',
        resolvedAt: referenceNow,
      },
    });
  }

  /**
   * Executes a single DRAFT -> PROCESSED payroll period transition inside ONE atomic
   * database transaction that holds BOTH the PostgreSQL transaction-scoped advisory lock
   * (`pg_try_advisory_xact_lock`) AND the `PayrollPeriod FOR UPDATE` row lock for the
   * entire duration of the operation.
   */
  static async processDraftPeriodSafely(params: {
    companyId: string;
    period: {
      id: string;
      companyId: string;
      year: number;
      month: number;
      name: string | null;
      startDate: Date;
      endDate: Date;
      status: string;
    };
    referenceNow?: Date;
    correlationId?: string;
  }): Promise<ScheduledPeriodRunOutcome> {
    const { companyId, period, correlationId } = params;
    const referenceNow = params.referenceNow || new Date();
    const schedulerActor = this.buildSchedulerActor(companyId);

    // Fast pre-check: S-1 scheduler only ever considers DRAFT shells
    if (period.status !== 'DRAFT') {
      return {
        companyId,
        periodId: period.id,
        year: period.year,
        month: period.month,
        outcome: 'SKIPPED_NOT_DRAFT',
        currentStatus: period.status as PayrollStatus,
      };
    }

    // F-6: Reject legacy partial-month DRAFT records before opening a transaction; never modify them
    const dateValidation = validateCandidatePeriodFullCalendarMonth(period);
    if (!dateValidation.valid) {
      return {
        companyId,
        periodId: period.id,
        year: period.year,
        month: period.month,
        outcome: 'SKIPPED_INVALID_LEGACY',
        currentStatus: period.status as PayrollStatus,
      };
    }

    // SINGLE ATOMIC TRANSACTION:
    // 1. Acquire fail-closed transaction-scoped advisory lock (shared with manual processPeriod)
    // 2. Acquire PayrollPeriod FOR UPDATE row lock
    // 3. Re-read period and verify status === 'DRAFT' strictly
    // 4. Re-verify month-end eligibility inside the lock
    // 5. Load fresh active employees inside the lock, compute payslips, update DRAFT -> PROCESSED,
    //    and write AuditLog(userId: null)
    const txResult = await prisma.$transaction(async (tx) => {
      const lockResult = await acquirePayrollPeriodAdvisoryLock(
        tx,
        companyId,
        period.year,
        period.month
      );
      if (!lockResult.acquired) {
        if (lockResult.reason === 'CONTENDED') {
          return {
            locked: false as const,
          };
        }
        const lockErr = new Error(lockResult.message);
        (lockErr as { statusCode?: number; errorCode?: string }).statusCode = 503;
        (lockErr as { statusCode?: number; errorCode?: string }).errorCode =
          'PAYROLL_ADVISORY_LOCK_FAILED';
        throw lockErr;
      }

      const execResult = await PayrollService.executeProcessPeriodInTransaction({
        tx,
        actor: schedulerActor,
        period,
        allowedStatuses: ['DRAFT'],
        skipIfDisallowedStatus: true,
        auditUserId: null,
        triggerSource: 'SCHEDULER',
        correlationId,
        referenceNow,
      });

      return {
        locked: true as const,
        execResult,
      };
    });

    if (!txResult.locked) {
      return {
        companyId,
        periodId: period.id,
        year: period.year,
        month: period.month,
        outcome: 'LOCK_CONTENDED',
      };
    }

    if (!txResult.execResult.processed) {
      return {
        companyId,
        periodId: period.id,
        year: period.year,
        month: period.month,
        outcome: 'SKIPPED_NOT_DRAFT',
        currentStatus: txResult.execResult.skippedStatus,
      };
    }

    return {
      companyId,
      periodId: period.id,
      year: period.year,
      month: period.month,
      outcome: 'PROCESSED',
      currentStatus: 'PROCESSED',
      employeesCount: txResult.execResult.employeesCount,
    };
  }

  /**
   * Executes one scheduled evaluation cycle across all companies with strict per-company
   * failure isolation, per-company timezone evaluation, 00:15 local trigger enforcement,
   * outage catch-up, S-1 missing-shell Admin notifications, and safe retry/backoff.
   */
  static async runScheduledCycle(
    referenceNow: Date = new Date(),
    options?: {
      triggerMinuteOfDay?: number;
      backoffMap?: Map<string, MonthEndRetryBackoffState>;
    }
  ): Promise<PayrollMonthEndCycleResult> {
    const triggerMinuteOfDay =
      options?.triggerMinuteOfDay ?? DEFAULT_PAYROLL_MONTH_END_TRIGGER_MINUTE;
    const backoffMap = options?.backoffMap;

    const companies = await prisma.company.findMany({
      select: {
        id: true,
        name: true,
        timezone: true,
      },
    });

    const companySummaries: Record<string, CompanyMonthEndCycleSummary> = {};
    const result: PayrollMonthEndCycleResult = {
      evaluatedCompanies: companies.length,
      processedPeriods: 0,
      skippedNonDraft: 0,
      skippedInvalidLegacy: 0,
      lockContended: 0,
      missingShellNotifications: 0,
      deferredBackoff: 0,
      invalidTimezoneCompanies: 0,
      outcomes: [],
      errors: [],
      companySummaries,
    };

    const pad = (n: number) => String(n).padStart(2, '0');

    for (const company of companies) {
      const companySummary: CompanyMonthEndCycleSummary = {
        companyId: company.id,
        processedPeriods: 0,
        skippedNonDraft: 0,
        skippedInvalidLegacy: 0,
        lockContended: 0,
        missingShellNotifications: 0,
        deferredBackoff: 0,
        errorCount: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
      };
      companySummaries[company.id] = companySummary;

      let window: CompanyMonthEndSchedulerWindow;
      try {
        window = evaluateCompanyMonthEndSchedulerWindow(
          company.timezone,
          referenceNow,
          triggerMinuteOfDay
        );
      } catch (tzErr: unknown) {
        result.invalidTimezoneCompanies++;
        const msg = tzErr instanceof Error ? tzErr.message : String(tzErr);
        const safeErr = sanitizeSchedulerError(tzErr);
        companySummary.errorCount++;
        companySummary.lastErrorCode = safeErr.code;
        companySummary.lastErrorMessage = safeErr.message;
        result.errors.push({
          companyId: company.id,
          message: msg,
          errorCode: safeErr.code,
          safeMessage: safeErr.message,
        });
        try {
          await this.notifyAdminsDeduplicated({
            companyId: company.id,
            dedupeKey: 'PAYROLL_MONTH_END_TIMEZONE_INVALID',
            type: 'PAYROLL_MONTH_END_TIMEZONE_INVALID',
            severity: 'ERROR',
            title: 'Invalid Company Timezone — Payroll Scheduler Blocked',
            message: `${msg} Configure a valid IANA timezone in Company Profile so month-end payroll processing can run.`,
            metadata: {
              configuredTimezone: company.timezone ?? null,
            },
            auditAction: 'PAYROLL_MONTH_END_SCHEDULER_TIMEZONE_ERROR',
          });
        } catch {
          // Notification failure must not break per-company isolation
        }
        continue;
      }

      try {
        // 1. Discover all existing DRAFT shells for completed calendar months (including outage catch-up)
        const draftPeriods = await prisma.payrollPeriod.findMany({
          where: {
            companyId: company.id,
            status: 'DRAFT',
            OR: [
              { year: { lt: window.localYear } },
              { year: window.localYear, month: { lt: window.localMonth } },
            ],
          },
          orderBy: [{ year: 'asc' }, { month: 'asc' }],
        });

        for (const period of draftPeriods) {
          // Verify calendar month-end eligibility on every single attempt
          const eligibility = evaluateCalendarMonthEndEligibility(
            period.year,
            period.month,
            window.companyTimezone,
            referenceNow
          );
          if (!eligibility.isMonthEnded) {
            continue;
          }

          // For the immediately preceding month, wait until 00:15 local time on the 1st
          const isImmediatelyPreviousMonth =
            period.year === window.previousYear && period.month === window.previousMonth;
          if (isImmediatelyPreviousMonth && !window.isPreviousMonthTriggerReached) {
            result.outcomes.push({
              companyId: company.id,
              periodId: period.id,
              year: period.year,
              month: period.month,
              outcome: 'DEFERRED_BEFORE_TRIGGER',
            });
            continue;
          }

          // F-6: Validate candidate DRAFT period against authoritative BD-1 full calendar-month rules.
          // Skip legacy partial-month records without modifying, repairing, or deleting them.
          const dateCheck = validateCandidatePeriodFullCalendarMonth(period);
          if (!dateCheck.valid) {
            result.skippedInvalidLegacy++;
            companySummary.skippedInvalidLegacy++;
            result.outcomes.push({
              companyId: company.id,
              periodId: period.id,
              year: period.year,
              month: period.month,
              outcome: 'SKIPPED_INVALID_LEGACY',
              currentStatus: period.status as PayrollStatus,
            });
            try {
              const ymStr = `${period.year}-${pad(period.month)}`;
              const ymKey = `${period.year}_${pad(period.month)}`;
              const expectedLabel =
                dateCheck.expectedStartDate && dateCheck.expectedEndDate
                  ? `${dateCheck.expectedStartDate} to ${dateCheck.expectedEndDate}`
                  : 'the full calendar month';
              await this.notifyAdminsDeduplicated({
                companyId: company.id,
                dedupeKey: `PAYROLL_LEGACY_PARTIAL_DRAFT_${ymKey}`,
                type: 'PAYROLL_LEGACY_PARTIAL_DRAFT',
                severity: 'WARN',
                title: `Legacy Partial Payroll Period Skipped (${ymStr})`,
                message: `DRAFT payroll period ${ymStr} (${dateCheck.startDateStr || 'invalid'} to ${dateCheck.endDateStr || 'invalid'}) does not match complete calendar-month boundaries (${expectedLabel}). The scheduler skipped this period without modifying it; manual Admin review is required.`,
                metadata: {
                  periodId: period.id,
                  year: period.year,
                  month: period.month,
                  startDate: dateCheck.startDateStr || null,
                  endDate: dateCheck.endDateStr || null,
                  expectedStartDate: dateCheck.expectedStartDate,
                  expectedEndDate: dateCheck.expectedEndDate,
                  companyTimezone: window.companyTimezone,
                  evaluatedLocalDate: window.localDateStr,
                },
                auditAction: 'PAYROLL_MONTH_END_LEGACY_PARTIAL_SKIPPED',
              });
            } catch {
              // Notification failure must never block other valid due periods for this company
            }
            continue;
          }

          const backoffKey = `${company.id}:${period.year}-${pad(period.month)}`;
          const existingBackoff = backoffMap?.get(backoffKey);
          if (existingBackoff && referenceNow.getTime() < existingBackoff.nextAttemptAfterMs) {
            result.deferredBackoff++;
            companySummary.deferredBackoff++;
            result.outcomes.push({
              companyId: company.id,
              periodId: period.id,
              year: period.year,
              month: period.month,
              outcome: 'DEFERRED_BACKOFF',
            });
            continue;
          }

          try {
            const outcome = await this.processDraftPeriodSafely({
              companyId: company.id,
              period,
              referenceNow,
            });
            result.outcomes.push(outcome);

            if (outcome.outcome === 'PROCESSED') {
              result.processedPeriods++;
              companySummary.processedPeriods++;
              backoffMap?.delete(backoffKey);
              // F-6: Post-commit notification cleanup is strictly non-fatal and isolated
              try {
                await this.resolveNotificationsForPeriod(
                  company.id,
                  period.year,
                  period.month,
                  referenceNow
                );
              } catch (cleanupErr: unknown) {
                const safeCleanup = sanitizeSchedulerError(cleanupErr);
                console.warn(
                  `[PayrollMonthEndService] Post-commit notification cleanup failed for company ${company.id} period ${period.year}-${pad(period.month)} (${safeCleanup.code}): ${safeCleanup.message}`
                );
              }
            } else if (outcome.outcome === 'LOCK_CONTENDED') {
              result.lockContended++;
              companySummary.lockContended++;
            } else if (outcome.outcome === 'SKIPPED_NOT_DRAFT') {
              result.skippedNonDraft++;
              companySummary.skippedNonDraft++;
              backoffMap?.delete(backoffKey);
            } else if (outcome.outcome === 'SKIPPED_INVALID_LEGACY') {
              result.skippedInvalidLegacy++;
              companySummary.skippedInvalidLegacy++;
            }
          } catch (procErr: unknown) {
            const errMsg = procErr instanceof Error ? procErr.message : String(procErr);
            const safeErr = sanitizeSchedulerError(procErr);
            companySummary.errorCount++;
            companySummary.lastErrorCode = safeErr.code;
            companySummary.lastErrorMessage = safeErr.message;
            result.errors.push({
              companyId: company.id,
              periodId: period.id,
              year: period.year,
              month: period.month,
              message: errMsg,
              errorCode: safeErr.code,
              safeMessage: safeErr.message,
            });
            result.outcomes.push({
              companyId: company.id,
              periodId: period.id,
              year: period.year,
              month: period.month,
              outcome: 'FAILED',
              error: safeErr.message,
              errorCode: safeErr.code,
            });

            if (backoffMap) {
              const attempts = (existingBackoff?.attempts || 0) + 1;
              const delayMs =
                BACKOFF_DELAYS_MS[Math.min(attempts - 1, BACKOFF_DELAYS_MS.length - 1)];
              backoffMap.set(backoffKey, {
                attempts,
                nextAttemptAfterMs: referenceNow.getTime() + delayMs,
                lastError: safeErr.code,
              });
            }

            try {
              const ymStr = `${period.year}-${pad(period.month)}`;
              const ymKey = `${period.year}_${pad(period.month)}`;
              await this.notifyAdminsDeduplicated({
                companyId: company.id,
                dedupeKey: `PAYROLL_MONTH_END_PROCESS_FAILED_${ymKey}`,
                type: 'PAYROLL_MONTH_END_PROCESS_FAILED',
                severity: 'ERROR',
                title: `Month-End Payroll Processing Failed (${ymStr})`,
                message: `Automatic month-end processing for ${ymStr} could not complete (${safeErr.code}: ${safeErr.message}). Review company payroll configuration and process manually.`,
                metadata: {
                  periodId: period.id,
                  year: period.year,
                  month: period.month,
                  companyTimezone: window.companyTimezone,
                  evaluatedLocalDate: window.localDateStr,
                  errorCode: safeErr.code,
                },
                auditAction: 'PAYROLL_MONTH_END_PROCESS_FAILED_NOTIFIED',
              });
            } catch {
              // Preserve per-company error isolation
            }
          }
        }

        // 2. S-1 Missing DRAFT Shell Check for the completed previous month (once 00:15 local time is reached)
        if (window.isPreviousMonthTriggerReached) {
          const prevPeriod = await prisma.payrollPeriod.findUnique({
            where: {
              companyId_year_month: {
                companyId: company.id,
                year: window.previousYear,
                month: window.previousMonth,
              },
            },
            select: { id: true, status: true },
          });

          if (!prevPeriod) {
            const ymStr = `${window.previousYear}-${pad(window.previousMonth)}`;
            const ymKey = `${window.previousYear}_${pad(window.previousMonth)}`;
            const notified = await this.notifyAdminsDeduplicated({
              companyId: company.id,
              dedupeKey: `PAYROLL_MISSING_DRAFT_SHELL_${ymKey}`,
              type: 'PAYROLL_MISSING_DRAFT_SHELL',
              severity: 'WARN',
              title: `Missing Payroll Period Shell (${ymStr})`,
              message: `Calendar month ${ymStr} has ended in ${window.companyTimezone}, but no DRAFT payroll period exists. Under S-1 policy, the scheduler does not auto-create payroll periods. Please create the ${ymStr} payroll period and process it.`,
              metadata: {
                year: window.previousYear,
                month: window.previousMonth,
                companyTimezone: window.companyTimezone,
                evaluatedLocalDate: window.localDateStr,
              },
              auditAction: 'PAYROLL_MONTH_END_MISSING_SHELL_NOTIFIED',
            });
            if (notified) {
              result.missingShellNotifications++;
              companySummary.missingShellNotifications++;
            }
          }
        }
      } catch (companyErr: unknown) {
        const msg = companyErr instanceof Error ? companyErr.message : String(companyErr);
        const safeErr = sanitizeSchedulerError(companyErr);
        companySummary.errorCount++;
        companySummary.lastErrorCode = safeErr.code;
        companySummary.lastErrorMessage = safeErr.message;
        result.errors.push({
          companyId: company.id,
          message: msg,
          errorCode: safeErr.code,
          safeMessage: safeErr.message,
        });
      }
    }

    return result;
  }
}
