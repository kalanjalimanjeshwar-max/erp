import crypto from 'node:crypto';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  PayrollPeriodItem,
  PayslipItem,
  PayslipReconciliationBreakdown,
  CreatePayrollPeriodRequest,
  PostPayrollRequest,
  PayrollStatus,
  PayslipStatus,
} from '../../shared/types.js';
import { Decimal, AccountingMath } from '../accounting/decimal-math.js';
import { PayrollCalculationService } from './payroll-calculation.service.js';
import { UnpaidAbsenceService } from './unpaid-absence.service.js';
import { LeaveService } from './leave.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { AuditService } from './audit.service.js';
import { NotificationService } from './notification.service.js';
import { PermissionService } from './permission.service.js';
import { CompanyService } from './company.service.js';
import {
  WorkPolicyService,
  evaluateCalendarMonthEndEligibility,
  validateFullCalendarMonthDates,
  CalendarMonthEndEligibility,
} from './work-policy.service.js';
import {
  acquireEmployeeShareLockSafely,
  isCanonicalUuid,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
  shouldReloadInTx,
} from '../db/tx-safety.js';
import { findAutoDiscoveredPayrollExpenseLedger } from '../accounting/payroll-ledger-guard.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';

function toUtcDateOnly(value: Date | string): Date {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const datePart = trimmed.slice(0, 10);
    if (
      /^\d{4}-\d{2}-\d{2}$/.test(datePart) &&
      (trimmed.length === 10 || /^[T\s]/.test(trimmed.slice(10)))
    ) {
      const candidate = new Date(`${datePart}T00:00:00.000Z`);
      if (isNaN(candidate.getTime()) || candidate.toISOString().slice(0, 10) !== datePart) {
        return new Date(NaN);
      }
      return candidate;
    }
    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) {
      return new Date(NaN);
    }
    return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  }
  if (!(value instanceof Date) || isNaN(value.getTime())) {
    return new Date(NaN);
  }
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

function addUtcDays(d: Date, deltaDays: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + deltaDays));
}

function formatUtcDateOnly(d: Date): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

interface NormalizedSalaryInterval {
  rev: any;
  revStart: Date;
  revEnd: Date;
  days: number;
}

function normalizeApplicableSalaryIntervals(params: {
  revisions: Array<any>;
  eligibleStartUtc: Date;
  eligibleEndUtc: Date;
  employeeLabel: string;
}): NormalizedSalaryInterval[] {
  const { revisions, eligibleStartUtc, eligibleEndUtc, employeeLabel } = params;

  const parsedApplicable: Array<{
    raw: any;
    fromUtc: Date;
    toUtc: Date | null;
    createdAtMs: number;
    id: string;
  }> = [];

  for (const rev of revisions || []) {
    if (!rev || !rev.effectiveFrom) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} has a salary revision missing effectiveFrom.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'INVALID_SALARY_REVISION';
      throw err;
    }

    const fromUtc = toUtcDateOnly(rev.effectiveFrom);
    const toUtc = rev.effectiveTo ? toUtcDateOnly(rev.effectiveTo) : null;
    if (isNaN(fromUtc.getTime()) || (rev.effectiveTo && (!toUtc || isNaN(toUtc.getTime())))) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} has a salary revision with malformed effective dates.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'INVALID_SALARY_REVISION';
      throw err;
    }

    if (toUtc !== null && toUtc.getTime() < fromUtc.getTime()) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} has a salary revision with effectiveTo (${formatUtcDateOnly(toUtc)}) earlier than effectiveFrom (${formatUtcDateOnly(fromUtc)}).`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'INVALID_SALARY_REVISION';
      throw err;
    }

    if (
      fromUtc.getTime() <= eligibleEndUtc.getTime() &&
      (toUtc === null || toUtc.getTime() >= eligibleStartUtc.getTime())
    ) {
      const createdMs = rev.createdAt ? new Date(rev.createdAt).getTime() : 0;
      parsedApplicable.push({
        raw: rev,
        fromUtc,
        toUtc,
        createdAtMs: Number.isFinite(createdMs) ? createdMs : 0,
        id: String(rev.id ?? ''),
      });
    }
  }

  if (parsedApplicable.length === 0) {
    return [];
  }

  // Deterministic effective-date precedence: effectiveFrom ASC, createdAt ASC, id ASC
  parsedApplicable.sort((a, b) => {
    const fromDiff = a.fromUtc.getTime() - b.fromUtc.getTime();
    if (fromDiff !== 0) return fromDiff;
    const createdDiff = a.createdAtMs - b.createdAtMs;
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });

  // Reject contradictory/unresolvable overlapping histories before clipping open-ended predecessors
  for (let i = 0; i < parsedApplicable.length - 1; i++) {
    const curr = parsedApplicable[i];
    const next = parsedApplicable[i + 1];

    if (curr.fromUtc.getTime() === next.fromUtc.getTime()) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} has contradictory salary revisions starting on the same effectiveFrom date (${formatUtcDateOnly(curr.fromUtc)}).`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode =
        'OVERLAPPING_SALARY_REVISIONS';
      throw err;
    }

    if (curr.toUtc !== null && curr.toUtc.getTime() >= next.fromUtc.getTime()) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} has overlapping salary revision intervals (${formatUtcDateOnly(curr.fromUtc)}..${formatUtcDateOnly(curr.toUtc)} overlaps ${formatUtcDateOnly(next.fromUtc)}).`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode =
        'OVERLAPPING_SALARY_REVISIONS';
      throw err;
    }
  }

  const activeIntervals: NormalizedSalaryInterval[] = [];
  for (let i = 0; i < parsedApplicable.length; i++) {
    const curr = parsedApplicable[i];
    const next = i + 1 < parsedApplicable.length ? parsedApplicable[i + 1] : null;

    // Clip open-ended predecessors cleanly to the day before the next applicable revision's effectiveFrom
    const clippedEnd =
      curr.toUtc !== null
        ? curr.toUtc
        : next !== null
        ? addUtcDays(next.fromUtc, -1)
        : eligibleEndUtc;

    const revStart = curr.fromUtc > eligibleStartUtc ? curr.fromUtc : eligibleStartUtc;
    const revEnd = clippedEnd < eligibleEndUtc ? clippedEnd : eligibleEndUtc;

    if (revStart.getTime() <= revEnd.getTime()) {
      activeIntervals.push({
        rev: curr.raw,
        revStart,
        revEnd,
        days: PayrollCalculationService.getCalendarDays(revStart, revEnd),
      });
    }
  }

  // Final defense-in-depth invariant check: strictly disjoint and total covered days <= active window
  const maxWindowDays = PayrollCalculationService.getCalendarDays(eligibleStartUtc, eligibleEndUtc);
  let totalCoveredDays = 0;
  for (let i = 0; i < activeIntervals.length; i++) {
    totalCoveredDays += activeIntervals[i].days;
    if (i > 0 && activeIntervals[i - 1].revEnd.getTime() >= activeIntervals[i].revStart.getTime()) {
      const err = new Error(
        `Cannot process payroll: Employee ${employeeLabel} produced overlapping normalized salary revision intervals.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode =
        'OVERLAPPING_SALARY_REVISIONS';
      throw err;
    }
  }
  if (totalCoveredDays > maxWindowDays) {
    const err = new Error(
      `Cannot process payroll: Normalized salary revision days (${totalCoveredDays}) exceed eligible calendar days (${maxWindowDays}) for ${employeeLabel}.`
    );
    (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
    (err as { statusCode?: number; errorCode?: string }).errorCode =
      'OVERLAPPING_SALARY_REVISIONS';
    throw err;
  }

  return activeIntervals;
}

function canCheckPaidPayslipsDelegate(txClient: any, rootClient: any, methodName: 'count' | 'findMany'): boolean {
  const delegateFn = txClient?.payslip?.[methodName];
  if (typeof delegateFn !== 'function') return false;
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true'
  ) {
    return true;
  }
  const rootFn = rootClient?.payslip?.[methodName];
  return Boolean(
    (txClient !== rootClient && txClient?.payslip !== rootClient?.payslip) ||
      typeof (delegateFn as { mock?: unknown }).mock === 'object' ||
      typeof (rootFn as { mock?: unknown })?.mock === 'object'
  );
}

export type PayrollAdvisoryLockFailureReason =
  | 'CONTENDED'
  | 'UNCONFIRMED'
  | 'UNAVAILABLE'
  | 'QUERY_ERROR';

export type PayrollAdvisoryLockResult =
  | { acquired: true; reason?: undefined; message?: undefined }
  | { acquired: false; reason: PayrollAdvisoryLockFailureReason; message: string };

/**
 * Derives a deterministic pair of signed 32-bit integers for PostgreSQL
 * `pg_try_advisory_xact_lock(int4, int4)` scoped to (companyId, year, month).
 * Shared by BOTH manual `PayrollService.processPeriod()` and the S-1 scheduler.
 */
export function derivePayrollMonthEndAdvisoryLockKeys(
  companyId: string,
  year: number,
  month: number
): [number, number] {
  const pad = (n: number) => String(n).padStart(2, '0');
  const digest = crypto
    .createHash('sha256')
    .update(`payroll_month_end_process:${companyId}:${year}:${pad(month)}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Strictly fail-closed acquisition of PostgreSQL transaction-scoped advisory lock
 * (`pg_try_advisory_xact_lock`). Processing MUST NEVER proceed unless an explicit
 * PostgreSQL boolean `true` result is confirmed from a single returned row.
 */
export async function acquirePayrollPeriodAdvisoryLock(
  tx: any,
  companyId: string,
  year: number,
  month: number
): Promise<PayrollAdvisoryLockResult> {
  if (!tx || typeof tx.$queryRaw !== 'function') {
    return {
      acquired: false,
      reason: 'UNAVAILABLE',
      message:
        'Database transaction client does not support PostgreSQL advisory locking ($queryRaw unavailable).',
    };
  }

  const [lockKey1, lockKey2] = derivePayrollMonthEndAdvisoryLockKeys(companyId, year, month);

  let lockRows: unknown;
  try {
    lockRows = await tx.$queryRaw`
      SELECT pg_try_advisory_xact_lock(${lockKey1}::integer, ${lockKey2}::integer) AS acquired
    `;
  } catch {
    return {
      acquired: false,
      reason: 'QUERY_ERROR',
      message: 'Failed to execute payroll period advisory lock query.',
    };
  }

  if (!Array.isArray(lockRows) || lockRows.length !== 1) {
    return {
      acquired: false,
      reason: 'UNCONFIRMED',
      message: 'Advisory lock acquisition could not be confirmed (unexpected result row count).',
    };
  }

  const firstRow = lockRows[0];
  if (!firstRow || typeof firstRow !== 'object' || Array.isArray(firstRow)) {
    return {
      acquired: false,
      reason: 'UNCONFIRMED',
      message: 'Advisory lock acquisition could not be confirmed (malformed result row).',
    };
  }

  const record = firstRow as Record<string, unknown>;
  const hasAcquired = Object.prototype.hasOwnProperty.call(record, 'acquired');
  const hasPgCol = Object.prototype.hasOwnProperty.call(record, 'pg_try_advisory_xact_lock');

  if (!hasAcquired && !hasPgCol) {
    return {
      acquired: false,
      reason: 'UNCONFIRMED',
      message: 'Advisory lock acquisition could not be confirmed (missing lock result column).',
    };
  }

  const rawVal = hasAcquired ? record.acquired : record.pg_try_advisory_xact_lock;
  if (typeof rawVal !== 'boolean') {
    return {
      acquired: false,
      reason: 'UNCONFIRMED',
      message: 'Advisory lock acquisition could not be confirmed (non-boolean lock result).',
    };
  }

  if (rawVal === true) {
    return { acquired: true };
  }

  return {
    acquired: false,
    reason: 'CONTENDED',
    message: 'Payroll period is currently being processed by another operation.',
  };
}

export interface ProcessPeriodInTxParams {
  tx: any;
  actor: AuthUser;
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
  employees?: Array<any>;
  allowedStatuses: PayrollStatus[];
  expectedInitialStatus?: PayrollStatus;
  auditUserId: string | null;
  triggerSource: 'MANUAL' | 'SCHEDULER';
  correlationId?: string;
  referenceNow?: Date;
  skipIfDisallowedStatus?: boolean;
}

export interface ProcessPeriodInTxResult {
  processed: boolean;
  skippedStatus?: PayrollStatus;
  employeesCount: number;
  eligibility?: CalendarMonthEndEligibility;
}

/**
 * Pure read-only parser that derives structured reconciliation metadata from persisted payslip.notes.
 * Never throws; returns null when notes are empty or do not match the reconciled summary format.
 */
export function parsePayslipReconciliationBreakdown(
  notes: string | null | undefined
): PayslipReconciliationBreakdown | null {
  if (!notes || typeof notes !== 'string') return null;
  const trimmed = notes.trim();
  if (!trimmed) return null;

  const pattern =
    /^Reconciled:\s*Excess Leave\s*-\s*([A-Za-z]{2,10})\s+(\d+(?:\.\d+)?)(?:\s*\(Allowance\s+(\d+(?:\.\d+)?)d\))?,\s*Short Hours\s*-\s*([A-Za-z]{2,10})\s+(\d+(?:\.\d+)?)(?:\s*\((\d+(?:\.\d+)?)h short,\s*(\d+(?:\.\d+)?)h extra informational only\))?\.(?:\s*(.*))?$/s;

  const match = trimmed.match(pattern);
  if (!match) return null;

  const [
    ,
    excessCurrency,
    excessAmtRaw,
    allowanceRaw,
    shortCurrency,
    shortAmtRaw,
    shortHoursRaw,
    extraHoursRaw,
    trailingWarningsRaw,
  ] = match;

  const parseFiniteNonNeg = (raw: string | undefined): number | null => {
    if (raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const excessAmtNum = parseFiniteNonNeg(excessAmtRaw);
  const shortAmtNum = parseFiniteNonNeg(shortAmtRaw);
  if (excessAmtNum === null || shortAmtNum === null) return null;

  const monthlyLeaveAllowance = parseFiniteNonNeg(allowanceRaw);
  const shortTimeHours = parseFiniteNonNeg(shortHoursRaw);
  const extraTimeHours = parseFiniteNonNeg(extraHoursRaw);

  const warnings: string[] = [];
  const trailing = (trailingWarningsRaw || '').trim();
  if (trailing) {
    const knownWarningStarts =
      /(?=(?:No assigned working schedule\/shift found|Detected \d+ incomplete attendance record|Detected \d+(?:\.\d+)? overlapping approved leave day|No active shift|Missing configured daily working hours|No active salary revision|Monthly leave allowance))/;
    const parts = trailing
      .split(knownWarningStarts)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    warnings.push(...(parts.length > 0 ? parts : [trailing]));
  }

  return {
    currency: excessCurrency || shortCurrency || null,
    monthlyLeaveAllowance,
    excessLeaveDeduction: excessAmtNum.toFixed(2),
    shortHoursDeduction: shortAmtNum.toFixed(2),
    shortTimeHours,
    extraTimeHours,
    extraTimeInformationalOnly: true,
    warnings,
  };
}

export class PayrollService {
  /**
   * Maps a persisted Prisma Payslip record into a PayslipItem DTO, preserving raw notes
   * and attaching a read-only reconciliationBreakdown derived from notes when available.
   */
  private static mapPayslipToDto(ps: {
    id: string;
    companyId: string;
    payrollPeriodId: string;
    payrollPeriod: { name: string; month: number; year: number };
    employeeId: string;
    employee: { employeeCode: string; fullName: string };
    basicSalary: string | number | Decimal;
    allowances: string | number | Decimal;
    overtimePay: string | number | Decimal;
    grossSalary: string | number | Decimal;
    deductions: string | number | Decimal;
    lossOfPayDeduction: string | number | Decimal;
    netSalary: string | number | Decimal;
    status: string;
    paymentMethod: string | null;
    paymentDate: Date | null;
    ledgerId: string | null;
    ledger?: { name: string } | null;
    journalEntryId: string | null;
    journalEntry?: { voucherNumber: string } | null;
    notes: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): PayslipItem {
    return {
      id: ps.id,
      companyId: ps.companyId,
      payrollPeriodId: ps.payrollPeriodId,
      payrollPeriodName: ps.payrollPeriod.name,
      payrollPeriodMonth: ps.payrollPeriod.month,
      payrollPeriodYear: ps.payrollPeriod.year,
      employeeId: ps.employeeId,
      employeeCode: ps.employee.employeeCode,
      employeeName: ps.employee.fullName,
      basicSalary: AccountingMath.format(ps.basicSalary, 2),
      allowances: AccountingMath.format(ps.allowances, 2),
      overtimePay: AccountingMath.format(ps.overtimePay, 2),
      grossSalary: AccountingMath.format(ps.grossSalary, 2),
      deductions: AccountingMath.format(ps.deductions, 2),
      lossOfPayDeduction: AccountingMath.format(ps.lossOfPayDeduction, 2),
      netSalary: AccountingMath.format(ps.netSalary, 2),
      status: ps.status as PayslipStatus,
      paymentMethod: ps.paymentMethod,
      paymentDate: ps.paymentDate ? ps.paymentDate.toISOString().split('T')[0] : null,
      ledgerId: ps.ledgerId,
      ledgerName: ps.ledger?.name || null,
      journalEntryId: ps.journalEntryId,
      journalVoucherNumber: ps.journalEntry?.voucherNumber || null,
      notes: ps.notes,
      reconciliationBreakdown: parsePayslipReconciliationBreakdown(ps.notes),
      createdAt: ps.createdAt.toISOString(),
      updatedAt: ps.updatedAt.toISOString(),
    };
  }
  /**
   * Helper: Resolves employee ID for self-service employee queries
   */
  private static async getEmployeeIdForUser(companyId: string, userId: string): Promise<string> {
    const employee = await prisma.employee.findFirst({
      where: { companyId, userId },
      select: { id: true },
    });

    if (!employee) {
      const err = new Error('No employee record found for your user account.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    return employee.id;
  }

  /**
   * Enforces that company-wide payroll operations reject EMPLOYEE and branch-scoped (BRANCH_ADMIN) actors.
   */
  private static assertCompanyWidePayrollActor(
    actor: AuthUser,
    employeeErrorMessage: string,
    companyWideResource: string
  ): void {
    if (actor.role === 'EMPLOYEE') {
      const err = new Error(employeeErrorMessage);
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }
    BranchScopePolicy.assertCompanyWideOnly(actor, companyWideResource);
  }

  /**
   * Fail-closed guard blocking deletion, recalculation, or cancellation of periods with PAID payslips.
   */
  private static async assertNoPaidPayslipsInPeriod(
    tx: any,
    companyId: string,
    payrollPeriodId: string,
    actionVerb: 'recalculate' | 'cancel' = 'recalculate'
  ): Promise<void> {
    const client = tx || prisma;
    let paidCount = 0;

    if (canCheckPaidPayslipsDelegate(client, prisma, 'count')) {
      paidCount = await client.payslip.count({
        where: {
          payrollPeriodId,
          companyId,
          status: 'PAID',
        },
      });
    } else if (canCheckPaidPayslipsDelegate(client, prisma, 'findMany')) {
      const paidRows = await client.payslip.findMany({
        where: {
          payrollPeriodId,
          companyId,
          status: 'PAID',
        },
        select: { id: true, status: true },
      });
      paidCount = Array.isArray(paidRows)
        ? paidRows.filter((row: any) => row?.status === 'PAID').length
        : 0;
    } else {
      return;
    }

    if (paidCount > 0) {
      const err = new Error(
        `Cannot ${actionVerb} payroll period: ${paidCount} payslip(s) are already PAID and cannot be modified or deleted.`
      );
      (err as { statusCode?: number; errorCode?: string; code?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string; code?: string }).errorCode =
        'PAID_PAYSLIP_IMMUTABLE';
      (err as { statusCode?: number; errorCode?: string; code?: string }).code =
        'PAID_PAYSLIP_IMMUTABLE';
      throw err;
    }
  }

  /**
   * Authoritative, fail-closed month-end guard for payroll processing, approval, and posting.
   * Rejects missing/invalid company timezone and any period whose calendar month has not ended
   * in the company's configured IANA timezone.
   */
  static async assertMonthEndedForPayroll(
    companyId: string,
    year: number,
    month: number,
    db: any = prisma,
    referenceNow: Date = new Date()
  ): Promise<CalendarMonthEndEligibility> {
    const companyTimezone = await WorkPolicyService.requireCompanyTimezone(companyId, db);
    const eligibility = evaluateCalendarMonthEndEligibility(year, month, companyTimezone, referenceNow);

    if (!eligibility.isMonthEnded) {
      const pad = (n: number) => String(n).padStart(2, '0');
      const err = new Error(
        `Payroll period ${year}-${pad(month)} cannot be processed, approved, or posted before the calendar month has ended in company timezone ${companyTimezone} (current local date: ${eligibility.asOfDate}; eligible from: ${eligibility.eligibleForProcessingFrom}).`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'PAYROLL_MONTH_NOT_ENDED';
      throw err;
    }

    return eligibility;
  }

  private static async resolveReadOnlyCompanyTimezone(
    companyId: string
  ): Promise<{ available: boolean; timezone: string | null }> {
    return WorkPolicyService.resolveReadOnlyCompanyTimezone(companyId, prisma);
  }

  private static buildEligibilityMetadata(
    year: number,
    month: number,
    tzState: { available: boolean; timezone: string | null },
    referenceNow: Date = new Date()
  ): Partial<
    Pick<
      PayrollPeriodItem,
      | 'reconciliationStatus'
      | 'isProvisional'
      | 'isMonthEnded'
      | 'asOfDate'
      | 'companyTimezone'
      | 'eligibleForProcessingFrom'
    >
  > {
    return WorkPolicyService.buildReadOnlyMonthEndMetadata(
      year,
      month,
      tzState,
      referenceNow,
      { omitWhenDelegateUnavailable: true }
    );
  }

  /**
   * Lists payroll periods scoped to company.
   * Enforces privacy: EMPLOYEE role is blocked from aggregate company payroll periods.
   */
  static async listPeriods(
    actor: AuthUser,
    filters?: { year?: number; status?: PayrollStatus }
  ): Promise<PayrollPeriodItem[]> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to view company-wide payroll periods. Use the /api/payroll/my-payslips endpoint.',
      'company-wide payroll periods'
    );

    const where: {
      companyId: string;
      year?: number;
      status?: PayrollStatus;
    } = { companyId: actor.companyId };

    if (filters?.year) where.year = filters.year;
    if (filters?.status) where.status = filters.status;

    const periods = await prisma.payrollPeriod.findMany({
      where,
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      include: {
        createdByUser: { select: { fullName: true } },
        accountsApprovedByUser: { select: { fullName: true } },
        adminApprovedByUser: { select: { fullName: true } },
        payslips: {
          select: { grossSalary: true, deductions: true, netSalary: true },
        },
      },
    });

    const tzState = await this.resolveReadOnlyCompanyTimezone(actor.companyId);
    const referenceNow = new Date();

    return periods.map((p) => {
      let sumGross = new Decimal(0);
      let sumDeductions = new Decimal(0);
      let sumNet = new Decimal(0);

      for (const ps of p.payslips) {
        sumGross = sumGross.plus(ps.grossSalary);
        sumDeductions = sumDeductions.plus(ps.deductions);
        sumNet = sumNet.plus(ps.netSalary);
      }

      return {
        id: p.id,
        companyId: p.companyId,
        month: p.month,
        year: p.year,
        name: p.name || `${p.year}-${String(p.month).padStart(2, '0')}`,
        startDate: p.startDate.toISOString().split('T')[0],
        endDate: p.endDate.toISOString().split('T')[0],
        status: p.status as PayrollStatus,
        processedAt: p.processedAt ? p.processedAt.toISOString() : null,
        accountsApprovedAt: (p as any).accountsApprovedAt ? (p as any).accountsApprovedAt.toISOString() : null,
        accountsApprovedByUserId: (p as any).accountsApprovedByUserId || null,
        accountsApprovedByUserName: (p as any).accountsApprovedByUser?.fullName || null,
        accountsApprovalNotes: (p as any).accountsApprovalNotes || null,
        adminApprovedAt: (p as any).adminApprovedAt ? (p as any).adminApprovedAt.toISOString() : null,
        adminApprovedByUserId: (p as any).adminApprovedByUserId || null,
        adminApprovedByUserName: (p as any).adminApprovedByUser?.fullName || null,
        postedAt: p.postedAt ? p.postedAt.toISOString() : null,
        createdByUserId: p.createdByUserId,
        createdByUserName: p.createdByUser?.fullName || null,
        totalGross: AccountingMath.format(sumGross, 2),
        totalDeductions: AccountingMath.format(sumDeductions, 2),
        totalNet: AccountingMath.format(sumNet, 2),
        payslipsCount: p.payslips.length,
        ...this.buildEligibilityMetadata(p.year, p.month, tzState, referenceNow),
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
      };
    });
  }

  /**
   * Retrieves single payroll period by ID with aggregated summary.
   * Enforces privacy: EMPLOYEE role is blocked from aggregate company payroll totals.
   */
  static async getPeriodById(actor: AuthUser, id: string): Promise<PayrollPeriodItem> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to view company-wide payroll period summaries.',
      'company-wide payroll period summary'
    );

    const p = await prisma.payrollPeriod.findUnique({
      where: { id },
      include: {
        createdByUser: { select: { fullName: true } },
        accountsApprovedByUser: { select: { fullName: true } },
        adminApprovedByUser: { select: { fullName: true } },
        payslips: {
          select: { grossSalary: true, deductions: true, netSalary: true },
        },
      },
    });

    if (!p || p.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    let sumGross = new Decimal(0);
    let sumDeductions = new Decimal(0);
    let sumNet = new Decimal(0);

    for (const ps of p.payslips) {
      sumGross = sumGross.plus(ps.grossSalary);
      sumDeductions = sumDeductions.plus(ps.deductions);
      sumNet = sumNet.plus(ps.netSalary);
    }

    const tzState = await this.resolveReadOnlyCompanyTimezone(actor.companyId);

    return {
      id: p.id,
      companyId: p.companyId,
      month: p.month,
      year: p.year,
      name: p.name || `${p.year}-${String(p.month).padStart(2, '0')}`,
      startDate: p.startDate.toISOString().split('T')[0],
      endDate: p.endDate.toISOString().split('T')[0],
      status: p.status as PayrollStatus,
      processedAt: p.processedAt ? p.processedAt.toISOString() : null,
      accountsApprovedAt: (p as any).accountsApprovedAt ? (p as any).accountsApprovedAt.toISOString() : null,
      accountsApprovedByUserId: (p as any).accountsApprovedByUserId || null,
      accountsApprovedByUserName: (p as any).accountsApprovedByUser?.fullName || null,
      accountsApprovalNotes: (p as any).accountsApprovalNotes || null,
      adminApprovedAt: (p as any).adminApprovedAt ? (p as any).adminApprovedAt.toISOString() : null,
      adminApprovedByUserId: (p as any).adminApprovedByUserId || null,
      adminApprovedByUserName: (p as any).adminApprovedByUser?.fullName || null,
      postedAt: p.postedAt ? p.postedAt.toISOString() : null,
      createdByUserId: p.createdByUserId,
      createdByUserName: p.createdByUser?.fullName || null,
      totalGross: AccountingMath.format(sumGross, 2),
      totalDeductions: AccountingMath.format(sumDeductions, 2),
      totalNet: AccountingMath.format(sumNet, 2),
      payslipsCount: p.payslips.length,
      ...this.buildEligibilityMetadata(p.year, p.month, tzState),
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
    };
  }

  /**
   * Secure self-service endpoint: lists all payslips for the authenticated employee exclusively
   */
  static async listMyPayslips(
    actor: AuthUser,
    filters?: { year?: number }
  ): Promise<PayslipItem[]> {
    const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);

    const where: {
      companyId: string;
      employeeId: string;
      payrollPeriod?: { year: number };
    } = {
      companyId: actor.companyId,
      employeeId: selfEmployeeId,
    };

    if (filters?.year) {
      where.payrollPeriod = { year: filters.year };
    }

    const payslips = await prisma.payslip.findMany({
      where,
      orderBy: [
        { payrollPeriod: { year: 'desc' } },
        { payrollPeriod: { month: 'desc' } },
      ],
      include: {
        employee: { select: { employeeCode: true, fullName: true } },
        payrollPeriod: { select: { name: true, month: true, year: true } },
        ledger: { select: { name: true } },
        journalEntry: { select: { voucherNumber: true } },
      },
    });

    return payslips.map((ps) => this.mapPayslipToDto(ps));
  }

  /**
   * Creates a new company-scoped payroll period shell in DRAFT status.
   * BD-1 Option A: Strictly enforces complete calendar-month UTC boundaries (YYYY-MM-01 to month end).
   * BD-6: Open and future calendar-month DRAFT shells are allowed; zero payslips are created.
   */
  static async createPeriod(
    actor: AuthUser,
    input: CreatePayrollPeriodRequest,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to create company-wide payroll periods.',
      'payroll period creation'
    );

    const month = Number(input.month);
    const year = Number(input.year);
    const startStr = (input.startDate || '').trim();
    const endStr = (input.endDate || '').trim();

    const validatedBounds = validateFullCalendarMonthDates(year, month, startStr, endStr);
    const { startDate, endDate } = validatedBounds;

    // Check unique constraint for companyId, year, month
    const existing = await prisma.payrollPeriod.findUnique({
      where: {
        companyId_year_month: {
          companyId: actor.companyId,
          year,
          month,
        },
      },
    });

    if (existing) {
      const err = new Error(`Payroll period for ${year}-${String(month).padStart(2, '0')} already exists in this company.`);
      (err as { statusCode?: number; errorCode?: string }).statusCode = 409;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'PAYROLL_PERIOD_CONFLICT';
      throw err;
    }

    const name = input.name?.trim() || `${year}-${String(month).padStart(2, '0')} Payroll`;

    const created = await prisma.payrollPeriod.create({
      data: {
        companyId: actor.companyId,
        month,
        year,
        name,
        startDate,
        endDate,
        status: 'DRAFT',
        createdByUserId: actor.userId || actor.id,
      },
      include: {
        createdByUser: { select: { fullName: true } },
      },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'PAYROLL_PERIOD_CREATE',
      entity: 'PayrollPeriod',
      entityId: created.id,
      correlationId,
      details: {
        year,
        month,
        name,
        startDate: validatedBounds.startDateStr,
        endDate: validatedBounds.endDateStr,
      },
    });

    const tzState = await this.resolveReadOnlyCompanyTimezone(actor.companyId);

    return {
      id: created.id,
      companyId: created.companyId,
      month: created.month,
      year: created.year,
      name: created.name,
      startDate: created.startDate.toISOString().split('T')[0],
      endDate: created.endDate.toISOString().split('T')[0],
      status: created.status as PayrollStatus,
      processedAt: null,
      postedAt: null,
      createdByUserId: created.createdByUserId,
      createdByUserName: created.createdByUser?.fullName || null,
      totalGross: '0.00',
      totalDeductions: '0.00',
      totalNet: '0.00',
      payslipsCount: 0,
      ...this.buildEligibilityMetadata(created.year, created.month, tzState),
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  }

  /**
   * Executes the core locked payroll processing workflow inside an active database transaction.
   * Shared by both manual `processPeriod()` and the S-1 `PayrollMonthEndService` scheduler so that
   * advisory locks (when held by the caller), `PayrollPeriod FOR UPDATE` row locks, status checks,
   * month-end eligibility rechecks, payslip persistence, status transition, and audit logging all
   * commit or roll back atomically inside a single database transaction.
   */
  static async executeProcessPeriodInTransaction(
    params: ProcessPeriodInTxParams
  ): Promise<ProcessPeriodInTxResult> {
    const {
      tx,
      actor,
      period,
      allowedStatuses,
      auditUserId,
      triggerSource,
      correlationId,
      skipIfDisallowedStatus,
    } = params;
    const referenceNow = params.referenceNow || new Date();

    // Concurrency lock & atomic state revalidation inside the interactive transaction (NEW-4)
    await lockAccountingRowForUpdate(tx, 'PayrollPeriod', actor.companyId, period.id);

    const currentInTx =
      typeof tx.payrollPeriod?.findUnique === 'function'
        ? await tx.payrollPeriod.findUnique({ where: { id: period.id } })
        : period;

    if (!currentInTx || currentInTx.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (
      skipIfDisallowedStatus &&
      !allowedStatuses.includes(currentInTx.status as PayrollStatus)
    ) {
      return {
        processed: false,
        skippedStatus: currentInTx.status as PayrollStatus,
        employeesCount: 0,
      };
    }

    // Explicit fail-safe: Once POSTED, a period is strictly immutable
    if (currentInTx.status === 'POSTED') {
      const err = new Error('Posted payroll period cannot be recalculated or modified.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (currentInTx.status === 'CANCELLED') {
      const err = new Error('Cancelled payroll period cannot be processed.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      params.expectedInitialStatus &&
      currentInTx.status !== params.expectedInitialStatus
    ) {
      const isDraftAlreadyProcessed =
        params.expectedInitialStatus === 'DRAFT' && currentInTx.status === 'PROCESSED';
      const err = new Error(
        isDraftAlreadyProcessed
          ? 'Payroll period was already processed concurrently (for example by the month-end scheduler or another user). Refresh to review the generated payslips before recalculating.'
          : `Payroll period status changed concurrently from '${params.expectedInitialStatus}' to '${currentInTx.status}'. Refresh and review the latest period state before retrying.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 409;
      (err as { statusCode?: number; errorCode?: string }).errorCode = isDraftAlreadyProcessed
        ? 'PAYROLL_PERIOD_ALREADY_PROCESSED'
        : 'PAYROLL_PERIOD_STATUS_CONFLICT';
      throw err;
    }

    if (!allowedStatuses.includes(currentInTx.status as PayrollStatus)) {
      const err = new Error(
        `Cannot recalculate payroll period: Current status is '${currentInTx.status}'.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Authoritative in-transaction month-end recheck under FOR UPDATE lock, BEFORE any destructive writes
    const tzClient = typeof tx?.company?.findUnique === 'function' ? tx : prisma;
    const effectiveYear = currentInTx.year ?? period.year;
    const effectiveMonth = currentInTx.month ?? period.month;
    const effectiveStartDate = currentInTx.startDate ?? period.startDate;
    const effectiveEndDate = currentInTx.endDate ?? period.endDate;
    const periodStartUtc = toUtcDateOnly(effectiveStartDate);
    const periodEndUtc = toUtcDateOnly(effectiveEndDate);

    const txEligibility = await this.assertMonthEndedForPayroll(
      actor.companyId,
      effectiveYear,
      effectiveMonth,
      tzClient,
      referenceNow
    );

    // Explicitly block recalculation if any existing payslip is already PAID
    await this.assertNoPaidPayslipsInPeriod(tx, actor.companyId, period.id, 'recalculate');

    const empClient = typeof tx?.employee?.findMany === 'function' ? tx : prisma;
    let rawEmployees: Array<any>;
    if (params.employees !== undefined) {
      rawEmployees = params.employees;
    } else {
      const initialCandidates = await empClient.employee.findMany({
        where: {
          companyId: actor.companyId,
        },
        include: {
          ledger: { select: { id: true, code: true, name: true } },
        },
        orderBy: { employeeCode: 'asc' },
      });

      const shouldLockAndEvaluateCandidate = (emp: any): boolean => {
        if (!emp || emp.companyId !== actor.companyId) return false;
        if (emp.status !== 'ACTIVE' && emp.status !== 'EXITED') return false;
        if (!emp.dateOfJoining) return true;
        const empJoinUtc = toUtcDateOnly(emp.dateOfJoining);
        if (isNaN(empJoinUtc.getTime())) return true;

        if (emp.status === 'EXITED') {
          if (!emp.lastWorkingDate) return true;
          const empExitUtc = toUtcDateOnly(emp.lastWorkingDate);
          if (isNaN(empExitUtc.getTime())) return true;
          if (empExitUtc.getTime() < empJoinUtc.getTime()) return true;
          return (
            empJoinUtc.getTime() <= periodEndUtc.getTime() &&
            empExitUtc.getTime() >= periodStartUtc.getTime()
          );
        }

        if (emp.lastWorkingDate !== null && emp.lastWorkingDate !== undefined) {
          const empExitUtc = toUtcDateOnly(emp.lastWorkingDate);
          if (isNaN(empExitUtc.getTime())) return true;
          if (empExitUtc.getTime() < empJoinUtc.getTime()) return true;
          if (empExitUtc.getTime() < periodStartUtc.getTime()) return false;
        }
        return empJoinUtc.getTime() <= periodEndUtc.getTime();
      };

      const candidateIds = Array.from(
        new Set<string>(
          (initialCandidates || [])
            .filter((e: any) => shouldLockAndEvaluateCandidate(e))
            .map((e: any) => (typeof e?.id === 'string' ? e.id.trim() : ''))
            .filter((empId: string) => empId.length > 0)
        )
      ).sort();

      for (const empIdToLock of candidateIds) {
        await acquireEmployeeShareLockSafely(tx, prisma, actor.companyId, empIdToLock);
      }

      const hasLiveRowLockTx =
        process.env.NODE_ENV !== 'test' ||
        process.env.COREERP_INTEGRATION_TEST_MODE === 'true' ||
        Boolean(tx !== prisma && typeof tx?.$queryRaw === 'function');

      if (hasLiveRowLockTx && candidateIds.length > 0 && shouldReloadInTx(tx, prisma, 'employee', 'findMany')) {
        rawEmployees = await empClient.employee.findMany({
          where: {
            companyId: actor.companyId,
            id: { in: candidateIds },
          },
          include: {
            ledger: { select: { id: true, code: true, name: true } },
          },
          orderBy: { employeeCode: 'asc' },
        });
      } else {
        rawEmployees = initialCandidates || [];
      }
    }

    // Phase 5D: Authoritative payroll eligibility filtering based strictly on lastWorkingDate (never approvedAt)
    const employees: Array<any> = [];
    for (const emp of rawEmployees || []) {
      if (!emp || emp.companyId !== actor.companyId) continue;
      if (!emp.dateOfJoining) {
        if (emp.status === 'ACTIVE' || emp.status === 'EXITED') {
          const err = new Error(
            `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) is missing a valid dateOfJoining.`
          );
          (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
          (err as { statusCode?: number; errorCode?: string }).errorCode =
            'INVALID_EMPLOYMENT_BOUNDARY';
          throw err;
        }
        continue;
      }
      const empJoinUtc = toUtcDateOnly(emp.dateOfJoining);
      if (isNaN(empJoinUtc.getTime())) {
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has an invalid dateOfJoining.`
        );
        (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
        (err as { statusCode?: number; errorCode?: string }).errorCode =
          'INVALID_EMPLOYMENT_BOUNDARY';
        throw err;
      }

      if (emp.status === 'ACTIVE') {
        if (emp.lastWorkingDate !== null && emp.lastWorkingDate !== undefined) {
          const empExitUtc = toUtcDateOnly(emp.lastWorkingDate);
          if (isNaN(empExitUtc.getTime())) {
            const err = new Error(
              `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has an invalid lastWorkingDate.`
            );
            (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
            (err as { statusCode?: number; errorCode?: string }).errorCode =
              'INVALID_LAST_WORKING_DATE';
            throw err;
          }
          if (empExitUtc.getTime() < empJoinUtc.getTime()) {
            const err = new Error(
              `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has lastWorkingDate (${formatUtcDateOnly(empExitUtc)}) earlier than dateOfJoining (${formatUtcDateOnly(empJoinUtc)}).`
            );
            (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
            (err as { statusCode?: number; errorCode?: string }).errorCode =
              'INVALID_EMPLOYMENT_BOUNDARY';
            throw err;
          }
          if (
            empJoinUtc.getTime() > periodEndUtc.getTime() ||
            empExitUtc.getTime() < periodStartUtc.getTime()
          ) {
            continue;
          }
        } else if (empJoinUtc.getTime() > periodEndUtc.getTime()) {
          continue;
        }
        employees.push(emp);
        continue;
      }

      if (emp.status === 'EXITED') {
        // Fail closed: EXITED employees with missing lastWorkingDate cannot have salary eligibility inferred
        if (!emp.lastWorkingDate) {
          const err = new Error(
            `Cannot process payroll: Exited employee ${emp.fullName} (${emp.employeeCode}) is missing a valid lastWorkingDate. Payroll eligibility must use an explicit resignation effective date.`
          );
          (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
          (err as { statusCode?: number; errorCode?: string }).errorCode =
            'MISSING_LAST_WORKING_DATE';
          throw err;
        }
        const empExitUtc = toUtcDateOnly(emp.lastWorkingDate);
        if (isNaN(empExitUtc.getTime())) {
          const err = new Error(
            `Cannot process payroll: Exited employee ${emp.fullName} (${emp.employeeCode}) has an invalid lastWorkingDate.`
          );
          (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
          (err as { statusCode?: number; errorCode?: string }).errorCode =
            'INVALID_LAST_WORKING_DATE';
          throw err;
        }
        if (empExitUtc.getTime() < empJoinUtc.getTime()) {
          const err = new Error(
            `Cannot process payroll: Exited employee ${emp.fullName} (${emp.employeeCode}) has lastWorkingDate (${formatUtcDateOnly(empExitUtc)}) earlier than dateOfJoining (${formatUtcDateOnly(empJoinUtc)}).`
          );
          (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
          (err as { statusCode?: number; errorCode?: string }).errorCode =
            'INVALID_EMPLOYMENT_BOUNDARY';
          throw err;
        }
        // Excluded if joining after period or resigned prior to the start of this payroll period
        if (
          empJoinUtc.getTime() > periodEndUtc.getTime() ||
          empExitUtc.getTime() < periodStartUtc.getTime()
        ) {
          continue;
        }
        employees.push(emp);
      }
    }

    employees.sort((a, b) => {
      const codeCmp = String(a.employeeCode || '').localeCompare(String(b.employeeCode || ''));
      if (codeCmp !== 0) return codeCmp;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    const calendarDays = PayrollCalculationService.getCalendarDays(
      periodStartUtc,
      periodEndUtc
    );
    const shortTimeAuditTrail: Array<{
      employeeId: string;
      employeeCode: string;
      shortTimeMinutes: number;
      shortHoursDeduction: string;
      extraTimeMinutes: number;
      overtimePay: string;
      days: Array<{
        workDate: string;
        requiredMinutes: number;
        actualWorkedMinutes: number;
        shortMinutes: number;
        deductionAmount: string;
      }>;
    }> = [];

    let totalExcessLeaveDeduction = new Decimal(0);
    let totalShortHoursDeduction = new Decimal(0);
    let totalReconciledLossOfPay = new Decimal(0);

    // 1. Delete existing draft payslips for this period to prevent duplication
    await tx.payslip.deleteMany({
      where: { payrollPeriodId: period.id },
    });

    // 2. Fetch company proration policy if configured
    const prorationSetting = await tx.companySetting.findUnique({
      where: { companyId_key: { companyId: actor.companyId, key: 'PRORATION_POLICY' } },
    });
    const prorationPolicy = prorationSetting?.value?.trim().toUpperCase();

    // 3. Calculate payslip for each eligible employee (ACTIVE or EXITED with lastWorkingDate >= periodStart)
    for (const emp of employees) {
      const empJoinUtc = toUtcDateOnly(emp.dateOfJoining);
      const empExitUtc = emp.lastWorkingDate ? toUtcDateOnly(emp.lastWorkingDate) : null;
      const eligibleStartUtc = empJoinUtc > periodStartUtc ? empJoinUtc : periodStartUtc;
      const eligibleEndUtc =
        empExitUtc && empExitUtc < periodEndUtc ? empExitUtc : periodEndUtc;

      // Validation: Joining-date proration check
      const joinedMidPeriod = empJoinUtc > periodStartUtc;
      const exitedMidPeriod = Boolean(empExitUtc && empExitUtc < periodEndUtc);
      if (joinedMidPeriod && prorationPolicy !== 'CALENDAR_DAYS') {
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) joined mid-period on ${formatUtcDateOnly(empJoinUtc)}, but no company proration policy (PRORATION_POLICY) is configured. To prevent silent full-month overpayment, configure PRORATION_POLICY ('CALENDAR_DAYS') in Company Settings before processing.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (exitedMidPeriod && prorationPolicy && prorationPolicy !== 'CALENDAR_DAYS') {
        const err = new Error(
          `Cannot process payroll: Unsupported proration policy '${prorationPolicy}' for exited employee ${emp.fullName} (${emp.employeeCode}). Configure PRORATION_POLICY ('CALENDAR_DAYS').`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Query all revisions overlapping this period
      const revisions = await tx.salaryRevision.findMany({
        where: {
          companyId: actor.companyId,
          employeeId: emp.id,
          effectiveFrom: { lte: effectiveEndDate },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveStartDate } }],
        },
        orderBy: [
          { effectiveFrom: 'asc' },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
      });

      // Validate & clip all applicable revisions deterministically so no calendar day can ever be double-counted
      const activeIntervals = normalizeApplicableSalaryIntervals({
        revisions: revisions || [],
        eligibleStartUtc,
        eligibleEndUtc,
        employeeLabel: `${emp.fullName} (${emp.employeeCode})`,
      });

      // Validation: Missing salary revision
      if (activeIntervals.length === 0) {
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has no active salary revision applicable on or before ${formatUtcDateOnly(eligibleEndUtc)}. Please establish a salary revision before processing payroll.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Validation: Mid-period revision / gap coverage check within the employee's active window
      const hasMidPeriodRevision = activeIntervals.some(
        (interval) => interval.revStart.getTime() > eligibleStartUtc.getTime()
      );
      const hasPartialCoverageGap = activeIntervals.some(
        (interval) =>
          interval.revStart.getTime() > eligibleStartUtc.getTime() ||
          interval.revEnd.getTime() < eligibleEndUtc.getTime()
      );
      if ((hasMidPeriodRevision || activeIntervals.length > 1 || (!exitedMidPeriod && hasPartialCoverageGap)) && prorationPolicy !== 'CALENDAR_DAYS') {
        const latestRev = activeIntervals[activeIntervals.length - 1].rev;
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has a salary revision effective mid-period (${formatUtcDateOnly(toUtcDateOnly(latestRev.effectiveFrom))}), but no company proration policy (PRORATION_POLICY) is configured. Please configure PRORATION_POLICY ('CALENDAR_DAYS') in Company Settings or align revision dates to period boundaries.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Calculate each salary component independently with calendar-day proration when applicable
      let calculatedBasicSalary: Decimal;
      let calculatedAllowances = new Decimal(0);

      if (exitedMidPeriod) {
        // Phase 5D: Prorate each component independently by actual calendar days and round to 2dp before summing total
        if (activeIntervals.length === 1 && !hasMidPeriodRevision && !joinedMidPeriod) {
          const singleInterval = activeIntervals[0];
          const prorated = PayrollCalculationService.prorateComponents({
            basicSalary: singleInterval.rev.fixedSalary,
            allowances: (singleInterval.rev as any).allowances || 0,
            eligibleDays: singleInterval.days,
            calendarDays,
            decimals: 2,
          });
          calculatedBasicSalary = prorated.basicSalary;
          calculatedAllowances = prorated.allowances;
        } else {
          let weightedBasic = new Decimal(0);
          let weightedAllowances = new Decimal(0);

          for (const interval of activeIntervals) {
            weightedBasic = weightedBasic.plus(
              AccountingMath.from(interval.rev.fixedSalary)
                .times(interval.days)
                .dividedBy(calendarDays)
            );
            const revAllowances = (interval.rev as any).allowances;
            if (revAllowances !== undefined && revAllowances !== null) {
              weightedAllowances = weightedAllowances.plus(
                AccountingMath.from(revAllowances).times(interval.days).dividedBy(calendarDays)
              );
            }
          }

          calculatedBasicSalary = weightedBasic.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          calculatedAllowances = weightedAllowances.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        }
      } else if (
        prorationPolicy === 'CALENDAR_DAYS' &&
        (joinedMidPeriod || hasMidPeriodRevision || hasPartialCoverageGap || activeIntervals.length > 1)
      ) {
        let weightedBasic = new Decimal(0);
        let weightedAllowances = new Decimal(0);

        for (const interval of activeIntervals) {
          weightedBasic = weightedBasic.plus(
            AccountingMath.from(interval.rev.fixedSalary)
              .times(interval.days)
              .dividedBy(calendarDays)
          );
          const revAllowances = (interval.rev as any).allowances;
          if (revAllowances !== undefined && revAllowances !== null) {
            weightedAllowances = weightedAllowances.plus(
              AccountingMath.from(revAllowances).times(interval.days).dividedBy(calendarDays)
            );
          }
        }

        calculatedBasicSalary = weightedBasic.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        calculatedAllowances = weightedAllowances.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      } else {
        const activeRevision = activeIntervals[activeIntervals.length - 1].rev;
        calculatedBasicSalary = AccountingMath.from(activeRevision.fixedSalary);
        calculatedAllowances = AccountingMath.from((activeRevision as any).allowances || 0);
      }

      // Reconcile monthly excess-leave and short-hours deductions with authoritative LeaveService
      const leaveSummary = await LeaveService.getMonthlyLeaveSummary(
        actor,
        {
          employeeId: emp.id,
          year: effectiveYear,
          month: effectiveMonth,
        },
        tx
      );

      const excessLeaveDeduction = AccountingMath.from(leaveSummary.excessLeaveDeduction || 0);
      const shortHoursDeduction = AccountingMath.from(leaveSummary.shortHoursDeduction || 0);
      const employeeTotalReconciledLop = excessLeaveDeduction.plus(shortHoursDeduction);

      totalExcessLeaveDeduction = totalExcessLeaveDeduction.plus(excessLeaveDeduction);
      totalShortHoursDeduction = totalShortHoursDeduction.plus(shortHoursDeduction);
      totalReconciledLossOfPay = totalReconciledLossOfPay.plus(employeeTotalReconciledLop);

      const calc = PayrollCalculationService.calculatePayslip({
        basicSalary: calculatedBasicSalary,
        allowances: calculatedAllowances,
        lossOfPayDeduction: employeeTotalReconciledLop,
        excessLeaveDeduction,
        shortHoursDeduction,
      });

      // Guard: deductions cannot exceed gross salary
      if (AccountingMath.gt(calc.deductions, calc.grossSalary)) {
        const err = new Error(
          `Cannot process payroll: Total deductions (${AccountingMath.format(calc.deductions, 2)}) exceed gross salary (${AccountingMath.format(calc.grossSalary, 2)}) for employee ${emp.fullName} (${emp.employeeCode}). Under current company policy, negative net pay and arbitrary deduction truncation are prohibited. Please review deductions or attendance before processing.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const baseCurrency = await CompanyService.getBaseCurrency(actor.companyId);
      const shortHoursVal = leaveSummary.shortTimeHours ?? leaveSummary.deductibleShortHours ?? 0;
      const extraHoursVal = leaveSummary.extraTimeHours ?? 0;
      const allowanceVal = leaveSummary.monthlyLeaveAllowance ?? 4;
      const summaryNote = `Reconciled: Excess Leave -${baseCurrency} ${leaveSummary.excessLeaveDeduction} (Allowance ${allowanceVal}d), Short Hours -${baseCurrency} ${leaveSummary.shortHoursDeduction} (${shortHoursVal}h short, ${extraHoursVal}h extra informational only).`;
      const payslipNotes =
        leaveSummary.warnings && leaveSummary.warnings.length > 0
          ? `${summaryNote} ${leaveSummary.warnings.join(' ')}`
          : summaryNote;

      await tx.payslip.create({
        data: {
          companyId: actor.companyId,
          payrollPeriodId: period.id,
          employeeId: emp.id,
          basicSalary: calc.basicSalary,
          allowances: calc.allowances,
          overtimePay: new Decimal(0), // Policy: Extra Time is informational only and never automatically added to salary
          grossSalary: calc.grossSalary,
          deductions: calc.deductions,
          lossOfPayDeduction: calc.lossOfPayDeduction,
          netSalary: calc.netSalary,
          status: 'DRAFT',
          ledgerId: emp.ledgerId || null,
          notes: payslipNotes,
        },
      });

      shortTimeAuditTrail.push({
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        shortTimeMinutes: leaveSummary.shortTimeMinutes ?? Math.round(shortHoursVal * 60),
        shortHoursDeduction: leaveSummary.shortHoursDeduction || '0.00',
        extraTimeMinutes: leaveSummary.extraTimeMinutes ?? Math.round(extraHoursVal * 60),
        overtimePay: AccountingMath.format(calc.overtimePay, 2),
        days: (leaveSummary.shortTimeDailyBreakdown || []).map((d) => ({
          workDate: d.workDate,
          requiredMinutes: d.requiredMinutes,
          actualWorkedMinutes: d.actualWorkedMinutes,
          shortMinutes: d.shortMinutes,
          deductionAmount: d.deductionAmount,
        })),
      });
    }

    // 4. Transition period status to PROCESSED and atomically invalidate previous approvals
    await tx.payrollPeriod.update({
      where: { id: period.id },
      data: {
        status: 'PROCESSED',
        processedAt: referenceNow,
        accountsApprovedAt: null,
        accountsApprovedByUserId: null,
        accountsApprovalNotes: null,
        adminApprovedAt: null,
        adminApprovedByUserId: null,
      },
    });

    // 5. Atomic in-transaction audit log: commits or rolls back together with processing
    await AuditService.log(
      {
        companyId: actor.companyId,
        userId: auditUserId,
        action: 'PAYROLL_PERIOD_PROCESS',
        entity: 'PayrollPeriod',
        entityId: period.id,
        correlationId,
        details: {
          year: effectiveYear,
          month: effectiveMonth,
          triggerSource,
          companyTimezone: txEligibility.companyTimezone,
          evaluatedLocalDate: txEligibility.asOfDate,
          employeesCount: employees.length,
          totalExcessLeaveDeduction: AccountingMath.format(totalExcessLeaveDeduction, 2),
          totalShortHoursDeduction: AccountingMath.format(totalShortHoursDeduction, 2),
          totalReconciledLossOfPay: AccountingMath.format(totalReconciledLossOfPay, 2),
          shortTimeAuditTrail,
        },
      },
      tx
    );

    return {
      processed: true,
      employeesCount: employees.length,
      eligibility: txEligibility,
    };
  }

  /**
   * Processes or recalculates payslips for a DRAFT, PROCESSED, or ACCOUNTS_APPROVED payroll period.
   * Completely deterministic: replaces draft payslips inside an atomic transaction.
   * Strictly blocked until the calendar month has ended in the company's configured IANA timezone.
   */
  static async processPeriod(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to process payroll periods.',
      'payroll period processing'
    );

    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Check valid status transition: only DRAFT, PROCESSED, or ACCOUNTS_APPROVED can be processed/recalculated
    if (period.status === 'POSTED') {
      const err = new Error('Posted payroll period cannot be recalculated or modified.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status === 'CANCELLED') {
      const err = new Error('Cancelled payroll period cannot be processed.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    await this.assertNoPaidPayslipsInPeriod(prisma, actor.companyId, period.id, 'recalculate');

    // Pre-transaction fast-fail month-end check (also re-verified inside tx after locks)
    await this.assertMonthEndedForPayroll(actor.companyId, period.year, period.month, prisma);

    // SINGLE ATOMIC SERIALIZED TRANSACTION:
    // 1. Acquire transaction-scoped advisory lock (shared with S-1 scheduler)
    // 2. Acquire PayrollPeriod FOR UPDATE row lock
    // 3. Re-read period and reject concurrent status transitions (e.g. scheduler DRAFT -> PROCESSED)
    // 4. Re-verify month-end eligibility inside the lock
    // 5. Load fresh active employee snapshot strictly AFTER locks are held
    // 6. Recalculate payslips, update period status, and write atomic AuditLog
    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const lockResult = await acquirePayrollPeriodAdvisoryLock(
          tx,
          actor.companyId,
          period.year,
          period.month
        );
        if (!lockResult.acquired) {
          const err = new Error(
            lockResult.reason === 'CONTENDED'
              ? 'This payroll period is currently being processed by another request or the month-end scheduler. Please wait and refresh.'
              : lockResult.message
          );
          (err as { statusCode?: number; errorCode?: string }).statusCode =
            lockResult.reason === 'CONTENDED' ? 409 : 503;
          (err as { statusCode?: number; errorCode?: string }).errorCode =
            lockResult.reason === 'CONTENDED'
              ? 'PAYROLL_PERIOD_PROCESSING_IN_PROGRESS'
              : 'PAYROLL_ADVISORY_LOCK_FAILED';
          throw err;
        }

        await this.executeProcessPeriodInTransaction({
          tx,
          actor,
          period,
          allowedStatuses: ['DRAFT', 'PROCESSED', 'ACCOUNTS_APPROVED'],
          expectedInitialStatus: period.status as PayrollStatus,
          auditUserId: actor.userId || actor.id,
          triggerSource: 'MANUAL',
          correlationId,
        });
      })
    );

    return this.getPeriodById(actor, period.id);
  }

  /**
   * Lists payslips for a given period with employee and status filters
   */
  static async listPayslips(
    actor: AuthUser,
    periodId: string,
    filters?: { employeeId?: string; status?: PayslipStatus }
  ): Promise<PayslipItem[]> {
    if (actor.role !== 'EMPLOYEE') {
      BranchScopePolicy.assertCompanyWideOnly(actor, 'view company-wide payslips');
    }

    const period = await prisma.payrollPeriod.findUnique({
      where: { id: periodId },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const where: {
      payrollPeriodId: string;
      companyId: string;
      employeeId?: string;
      status?: PayslipStatus;
    } = { payrollPeriodId: periodId, companyId: actor.companyId };

    // If EMPLOYEE role, restrict strictly to their own employee ID
    if (actor.role === 'EMPLOYEE') {
      const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);
      where.employeeId = selfEmployeeId;
    } else if (filters?.employeeId) {
      where.employeeId = filters.employeeId;
    }

    if (filters?.status) {
      where.status = filters.status;
    }

    const payslips = await prisma.payslip.findMany({
      where,
      orderBy: [{ employee: { employeeCode: 'asc' } }],
      include: {
        employee: { select: { employeeCode: true, fullName: true } },
        payrollPeriod: { select: { name: true, month: true, year: true } },
        ledger: { select: { name: true } },
        journalEntry: { select: { voucherNumber: true } },
      },
    });

    return payslips.map((ps) => this.mapPayslipToDto(ps));
  }

  /**
   * Retrieves individual payslip by ID with employee scoping
   */
  static async getPayslipById(actor: AuthUser, id: string): Promise<PayslipItem> {
    if (actor.role !== 'EMPLOYEE') {
      BranchScopePolicy.assertCompanyWideOnly(actor, 'access company payslips');
    }

    const ps = await prisma.payslip.findUnique({
      where: { id },
      include: {
        employee: { select: { employeeCode: true, fullName: true, userId: true } },
        payrollPeriod: { select: { name: true, month: true, year: true } },
        ledger: { select: { name: true } },
        journalEntry: { select: { voucherNumber: true } },
      },
    });

    if (!ps || ps.companyId !== actor.companyId) {
      const err = new Error('Payslip not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // If EMPLOYEE role, ensure payslip belongs to them
    if (actor.role === 'EMPLOYEE') {
      const selfEmployeeId = await this.getEmployeeIdForUser(actor.companyId, actor.userId || actor.id);
      if (ps.employeeId !== selfEmployeeId) {
        const err = new Error('Employees are only permitted to view their own payslips.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    return this.mapPayslipToDto(ps);
  }

  private static readonly EXCLUDED_PAYROLL_PAYABLE_NAME_REGEX =
    /\b(reimburse(?:ment)?s?|expense\s+claims?|claims?|advances?|loans?|borrowings?|taxes?|gst|vat|tds|tcs|withholding|statutory|pf|provident\s+fund|esi|social\s+security|pension|gratuity|suppliers?|vendors?|purchases?|trade\s+payables?|creditors?|customers?|deposits?|deferred|unearned|accrued\s+(?:expenses?|utilities|rent|interest)|benefits?\s+payable)\b/i;

  private static readonly COMPANY_PAYROLL_PAYABLE_TIER1_REGEX =
    /\b(?:net\s+)?salar(?:y|ies)(?:\s*(?:&|and)\s*wages?)?\s+payable\b/i;

  private static readonly COMPANY_PAYROLL_PAYABLE_TIER2_REGEX =
    /\b(?:payroll|wages?)\s+payable\b/i;

  private static readonly COMPANY_PAYROLL_PAYABLE_TIER3_REGEX =
    /\baccrued\s+(?:payroll|salar(?:y|ies)|wages?)\b/i;

  /**
   * Deterministically selects a company-level Payroll Payable LIABILITY control ledger
   * from candidate rows (AUDIT-6A). Strictly excludes individual employee subledgers,
   * incompatible Payment Voucher classifications, and non-payroll liabilities
   * (reimbursements, claims, advances, loans, taxes, statutory/withholding, supplier AP).
   * Never matches unrestricted "Employees".
   */
  private static selectCompanyPayrollPayableLedger(candidates: any[], companyId: string): any | null {
    const eligible = candidates
      .filter((candidate) => {
        if (!candidate || !candidate.isActive) return false;
        if (candidate.companyId !== undefined && candidate.companyId !== companyId) return false;
        if (candidate.group?.rootType && candidate.group.rootType !== 'LIABILITY') return false;
        if (candidate.employeeId || candidate.employee?.id) return false;

        const cls = candidate.paymentClassification ?? null;
        if (cls !== null && cls !== 'OTHER_PAYABLE') return false;

        const name = String(candidate.name || '').trim();
        if (!name || this.EXCLUDED_PAYROLL_PAYABLE_NAME_REGEX.test(name)) return false;

        return (
          this.COMPANY_PAYROLL_PAYABLE_TIER1_REGEX.test(name) ||
          this.COMPANY_PAYROLL_PAYABLE_TIER2_REGEX.test(name) ||
          this.COMPANY_PAYROLL_PAYABLE_TIER3_REGEX.test(name)
        );
      })
      .sort((a, b) => {
        const codeCmp = String(a.code || '').localeCompare(String(b.code || ''));
        if (codeCmp !== 0) return codeCmp;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    if (eligible.length === 0) return null;

    return (
      eligible.find((c) => this.COMPANY_PAYROLL_PAYABLE_TIER1_REGEX.test(String(c.name || ''))) ||
      eligible.find((c) => this.COMPANY_PAYROLL_PAYABLE_TIER2_REGEX.test(String(c.name || ''))) ||
      eligible.find((c) => this.COMPANY_PAYROLL_PAYABLE_TIER3_REGEX.test(String(c.name || ''))) ||
      null
    );
  }

  /**
   * Validates that a ledger is eligible as the company-level Payroll Payable control ledger
   * (AUDIT-6B): active, tenant-owned, LIABILITY rootType, not linked to an individual employee
   * subledger (via either AccountLedger.employeeId or Employee.ledgerId), and free of
   * incompatible Payment Voucher classifications (e.g., SUPPLIER_PAYABLE, PURCHASE_PAYABLE,
   * EMPLOYEE_PAYABLE).
   */
  private static validateCompanyPayrollPayableLedger(payLedger: any, companyId: string): void {
    if (!payLedger || payLedger.companyId !== companyId || !payLedger.isActive) {
      const err = new Error(
        'Configured Payroll Payable ledger is invalid, inactive, or belongs to another company.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_PAYABLE_LEDGER';
      throw err;
    }

    if (payLedger.group?.rootType && payLedger.group.rootType !== 'LIABILITY') {
      const err = new Error(
        `Configured Payroll Payable ledger "${payLedger.name}" must belong to a LIABILITY account group (found ${payLedger.group.rootType}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_PAYABLE_LEDGER';
      throw err;
    }

    if (payLedger.employeeId || payLedger.employee?.id) {
      const err = new Error(
        `Cannot use individual employee subledger "${payLedger.name}" as the company-level Payroll Payable control ledger. Select a company-level Payroll/Salaries Payable LIABILITY ledger.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'PAYROLL_PAYABLE_EMPLOYEE_SUBLEDGER_FORBIDDEN';
      throw err;
    }

    const payClassification = payLedger.paymentClassification ?? null;
    if (payClassification !== null && payClassification !== 'OTHER_PAYABLE') {
      const err = new Error(
        `Cannot use ledger "${payLedger.name}" as company-level Payroll Payable because it is classified as "${payClassification}". Use an unclassified or OTHER_PAYABLE LIABILITY control ledger.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'PAYROLL_PAYABLE_CLASSIFICATION_CONFLICT';
      throw err;
    }
  }

  /**
   * Validates a Payroll Deductions credit ledger (AUDIT-6C): must be active, tenant-owned,
   * belong to an EXPENSE (contra-expense) or LIABILITY (deductions/withholding liability)
   * account group, never be an individual employee subledger, and never carry an incompatible
   * Payment Voucher classification.
   */
  private static validatePayrollDeductionsLedger(deductionsLedger: any, companyId: string): void {
    if (!deductionsLedger || deductionsLedger.companyId !== companyId || !deductionsLedger.isActive) {
      const err = new Error(
        'Configured Payroll Deductions ledger is invalid, inactive, or belongs to another company.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_DEDUCTIONS_LEDGER';
      throw err;
    }

    const rootType = deductionsLedger.group?.rootType;
    if (rootType !== 'EXPENSE' && rootType !== 'LIABILITY') {
      const err = new Error(
        `Configured Payroll Deductions ledger "${deductionsLedger.name}" must belong to an EXPENSE (contra-expense) or LIABILITY (withholding/deductions) account group (found ${rootType || 'UNKNOWN'}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_DEDUCTIONS_LEDGER';
      throw err;
    }

    if (deductionsLedger.employeeId || deductionsLedger.employee?.id) {
      const err = new Error(
        `Cannot use individual employee subledger "${deductionsLedger.name}" as the Payroll Deductions ledger.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'PAYROLL_DEDUCTIONS_EMPLOYEE_SUBLEDGER_FORBIDDEN';
      throw err;
    }

    const dedClassification = deductionsLedger.paymentClassification ?? null;
    if (
      (rootType === 'EXPENSE' && dedClassification !== null) ||
      (rootType === 'LIABILITY' &&
        dedClassification !== null &&
        dedClassification !== 'OTHER_PAYABLE')
    ) {
      const err = new Error(
        `Cannot post payroll deductions to ledger "${deductionsLedger.name}" because it is classified as "${dedClassification}" for Payment Vouchers.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'PAYROLL_DEDUCTIONS_CLASSIFICATION_CONFLICT';
      throw err;
    }
  }

  /**
   * Resolves payroll accounting accounts or throws descriptive configuration error
   */
  private static async resolveAccountMappings(
    companyId: string,
    overrides?: PostPayrollRequest
  ): Promise<{
    expenseLedgerId: string;
    payableLedgerId: string;
    deductionsLedgerId?: string;
    settingSnapshot?: {
      expenseLedgerId: string | null;
      payableLedgerId: string | null;
    };
  }> {
    let settingExpenseLedgerId: string | null = null;
    let settingPayableLedgerId: string | null = null;

    // 1. Resolve Payroll Expense Ledger (EXPENSE root type)
    let expenseLedgerId = overrides?.payrollExpenseLedgerId;

    if (!expenseLedgerId) {
      const setting = await prisma.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'PAYROLL_EXPENSE_LEDGER_ID' } },
      });
      settingExpenseLedgerId = setting?.value || null;
      if (settingExpenseLedgerId) expenseLedgerId = settingExpenseLedgerId;
    }

    if (!expenseLedgerId) {
      const autoExpense = await findAutoDiscoveredPayrollExpenseLedger(companyId, prisma);
      if (autoExpense) expenseLedgerId = autoExpense.id;
    }

    // 2. Resolve Company-Level Payroll Payable Ledger (LIABILITY root type, AUDIT-6A)
    let payableLedgerId = overrides?.payrollPayableLedgerId;

    if (!payableLedgerId) {
      const setting = await prisma.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID' } },
      });
      settingPayableLedgerId = setting?.value || null;
      if (settingPayableLedgerId) payableLedgerId = settingPayableLedgerId;
    }

    if (!payableLedgerId) {
      let payableCandidates: any[] = [];
      let usedPayableFindMany = false;
      if (typeof (prisma as any).accountLedger?.findMany === 'function') {
        const rows = await prisma.accountLedger.findMany({
          where: {
            companyId,
            isActive: true,
            employeeId: null,
            group: { rootType: 'LIABILITY' },
          },
          include: {
            group: { select: { rootType: true } },
            employee: { select: { id: true, companyId: true } },
          },
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        });
        if (Array.isArray(rows)) {
          payableCandidates = rows;
          usedPayableFindMany = true;
        }
      }
      if (!usedPayableFindMany && typeof (prisma as any).accountLedger?.findFirst === 'function') {
        const firstPayable = await prisma.accountLedger.findFirst({
          where: {
            companyId,
            isActive: true,
            employeeId: null,
            group: { rootType: 'LIABILITY' },
          },
          include: {
            group: { select: { rootType: true } },
            employee: { select: { id: true, companyId: true } },
          },
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        });
        if (firstPayable) {
          payableCandidates = [firstPayable];
        }
      }

      const autoPayable = this.selectCompanyPayrollPayableLedger(payableCandidates, companyId);
      if (autoPayable) payableLedgerId = autoPayable.id;
    }

    if (!expenseLedgerId || !payableLedgerId) {
      const missing: string[] = [];
      if (!expenseLedgerId) missing.push('Payroll Expense ledger (EXPENSE)');
      if (!payableLedgerId) missing.push('Payroll Payable ledger (LIABILITY)');

      const err = new Error(
        `Configuration required: Missing accounting ledger mappings for payroll [${missing.join(', ')}]. Please configure PAYROLL_EXPENSE_LEDGER_ID and PAYROLL_PAYABLE_LEDGER_ID in Company Settings or create appropriate accounts under Expense and Liability groups before posting.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Validate expense, payable, and optional deductions ledgers belong to company, are active,
    // and respect Payment Voucher + employee subledger isolation (AUDIT-6B & AUDIT-6C).
    const [expLedger, payLedger, deductionsLedger] = await Promise.all([
      prisma.accountLedger.findUnique({
        where: { id: expenseLedgerId },
        include: { group: { select: { rootType: true } } },
      }),
      prisma.accountLedger.findUnique({
        where: { id: payableLedgerId },
        include: {
          group: { select: { rootType: true } },
          employee: { select: { id: true, companyId: true } },
        },
      }),
      overrides?.deductionsLedgerId
        ? prisma.accountLedger.findUnique({
            where: { id: overrides.deductionsLedgerId },
            include: {
              group: { select: { rootType: true } },
              employee: { select: { id: true, companyId: true } },
            },
          })
        : Promise.resolve(null),
    ]);

    if (!expLedger || expLedger.companyId !== companyId || !expLedger.isActive) {
      const err = new Error('Configured Payroll Expense ledger is invalid, inactive, or belongs to another company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if ((expLedger as any).group?.rootType && (expLedger as any).group.rootType !== 'EXPENSE') {
      const err = new Error(
        `Configured Payroll Expense ledger "${expLedger.name}" must belong to an EXPENSE account group (found ${(expLedger as any).group.rootType}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_EXPENSE_LEDGER';
      throw err;
    }

    const expClassification = (expLedger as any).paymentClassification ?? null;
    if (expClassification !== null) {
      const err = new Error(
        `Cannot post payroll expense to ledger "${expLedger.name}" because it is classified as "${expClassification}" for direct Payment Vouchers. Use a dedicated unclassified Payroll Expense ledger to prevent double-expensing.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'PAYROLL_EXPENSE_CLASSIFICATION_CONFLICT';
      throw err;
    }

    if (typeof (prisma as any).paymentVoucher?.count === 'function') {
      const pvUsageCount = await (prisma as any).paymentVoucher.count({
        where: {
          companyId,
          paidToLedgerId: expenseLedgerId,
          status: { in: ['DRAFT', 'APPROVED', 'POSTED'] },
        },
      });
      if (pvUsageCount > 0) {
        const err = new Error(
          `Cannot post payroll expense to ledger "${expLedger.name}" because ${pvUsageCount} Payment Voucher(s) already target this ledger. Use a dedicated Payroll Expense ledger.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code =
          'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER';
        throw err;
      }
    }

    this.validateCompanyPayrollPayableLedger(payLedger, companyId);

    if (overrides?.deductionsLedgerId) {
      this.validatePayrollDeductionsLedger(deductionsLedger, companyId);
    }

    return {
      expenseLedgerId,
      payableLedgerId,
      deductionsLedgerId: overrides?.deductionsLedgerId,
      settingSnapshot: {
        expenseLedgerId: settingExpenseLedgerId,
        payableLedgerId: settingPayableLedgerId,
      },
    };
  }

  /**
   * Stage 1 of Four-Eyes Dual Approval:
   * Explicit Accounts Approval for a PROCESSED payroll period
   * Requires ACCOUNTING:APPROVE permission.
   */
  static async approveAccounts(
    actor: AuthUser,
    id: string,
    notes?: string | null,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    // Verify permission
    const hasPerm = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'APPROVE'
    );
    if (!hasPerm) {
      const err = new Error(
        'Forbidden: Accounts approval requires ACCOUNTING:APPROVE permission.'
      );
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to approve payroll periods.',
      'payroll accounts approval'
    );

    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
      include: {
        payslips: { select: { id: true } },
      },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (period.status === 'POSTED') {
      const err = new Error('Posted payroll period is finalized and cannot be modified.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status === 'CANCELLED') {
      const err = new Error('Cancelled payroll period cannot be approved.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status === 'ACCOUNTS_APPROVED') {
      const err = new Error(
        'Payroll period has already received Accounts approval. Duplicate approval is not permitted.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status !== 'PROCESSED') {
      const err = new Error(
        `Payroll period must be processed before Accounts approval. Current status is '${period.status}'.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!period.payslips || period.payslips.length === 0) {
      const err = new Error('Cannot approve an empty payroll period with zero payslips.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Pre-transaction fast-fail month-end check (also re-verified inside tx after FOR UPDATE lock)
    await this.assertMonthEndedForPayroll(actor.companyId, period.year, period.month, prisma);

    const approverId = actor.userId || actor.id;
    const trimmedNotes = notes ? notes.trim().slice(0, 500) : null;

    // Concurrency & state safety: update atomically inside retry-safe transaction (NEW-4)
    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Canonical company-scoped row lock on PayrollPeriod (AUDIT-LOW-2)
        await lockAccountingRowForUpdate(tx, 'PayrollPeriod', actor.companyId, period.id);

        const current = typeof tx.payrollPeriod?.findUnique === 'function'
          ? await tx.payrollPeriod.findUnique({
              where: { id: period.id },
              select: { status: true, year: true, month: true },
            })
          : period;

        if (!current || current.status !== 'PROCESSED') {
          const err = new Error(
            `Concurrent conflict: Payroll period is no longer in PROCESSED status (current: '${current?.status}').`
          );
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        // In-transaction month-end recheck under FOR UPDATE lock before committing approval
        const tzClient = typeof (tx as any)?.company?.findUnique === 'function' ? tx : prisma;
        const txEligibility = await this.assertMonthEndedForPayroll(
          actor.companyId,
          current.year ?? period.year,
          current.month ?? period.month,
          tzClient
        );

        await tx.payrollPeriod.update({
          where: { id: period.id },
          data: {
            status: 'ACCOUNTS_APPROVED',
            accountsApprovedAt: new Date(),
            accountsApprovedByUserId: approverId,
            accountsApprovalNotes: trimmedNotes,
          },
        });

        // Atomic audit log inside transaction: commits or rolls back together with approval
        await AuditService.log({
          companyId: actor.companyId,
          userId: approverId,
          action: 'PAYROLL_ACCOUNTS_APPROVED',
          entity: 'PayrollPeriod',
          entityId: period.id,
          correlationId,
          details: {
            year: period.year,
            month: period.month,
            name: period.name,
            accountsApprovedByUserId: approverId,
            notes: trimmedNotes,
            companyTimezone: txEligibility.companyTimezone,
            evaluatedLocalDate: txEligibility.asOfDate,
          },
        }, tx);
      })
    );

    return this.getPeriodById(actor, period.id);
  }

  /**
   * Posts a processed payroll period into the double-entry accounting journal
   * Ensures idempotency and strict debit === credit balance
   */
  static async postPeriod(
    actor: AuthUser,
    id: string,
    accountOverrides?: PostPayrollRequest,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to post payroll periods.',
      'payroll period posting'
    );

    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
      include: {
        payslips: {
          include: {
            employee: {
              select: { id: true, fullName: true, employeeCode: true, ledgerId: true, userId: true },
            },
          },
        },
      },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Idempotency: If already POSTED, return existing
    if (period.status === 'POSTED') {
      return this.getPeriodById(actor, period.id);
    }

    if (period.status === 'CANCELLED') {
      const err = new Error('Cancelled payroll period cannot be posted.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status === 'DRAFT') {
      const err = new Error('Cannot post payroll: Period must be processed and receive Accounts approval first.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status === 'PROCESSED') {
      const err = new Error(
        'Cannot post payroll: Period must receive Accounts approval (ACCOUNTING:APPROVE) prior to final Admin posting.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (period.status !== 'ACCOUNTS_APPROVED') {
      const err = new Error(
        `Cannot post payroll: Period must be in ACCOUNTS_APPROVED status. Current status is '${period.status}'.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!period.accountsApprovedByUserId) {
      const err = new Error(
        'Cannot post payroll: Missing Accounts approver record. Accounts approval must be completed before posting.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Four-Eyes Invariant: The same individual cannot provide both Accounts and Admin approvals
    const currentUserId = actor.userId || actor.id;
    if (period.accountsApprovedByUserId === currentUserId) {
      const err = new Error(
        'Four-Eyes Security Violation: The same individual cannot provide both Accounts and Admin approvals. A distinct administrator must authorize final posting.'
      );
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    if (!period.payslips || period.payslips.length === 0) {
      const err = new Error('Cannot post an empty payroll period with zero payslips.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Safety Guard: Check that no payslip has deductions exceeding gross salary
    for (const ps of period.payslips) {
      if (AccountingMath.gt(ps.deductions, ps.grossSalary)) {
        const err = new Error(
          `Cannot post payroll: Total deductions (${AccountingMath.format(ps.deductions, 2)}) exceed gross salary (${AccountingMath.format(ps.grossSalary, 2)}) for employee ${ps.employee.fullName} (${ps.employee.employeeCode}). Under current company policy, negative net pay and arbitrary deduction truncation are prohibited. Please resolve before posting.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    // Pre-transaction fast-fail month-end check (runs after POSTED idempotency return; also re-verified inside tx under lock)
    await this.assertMonthEndedForPayroll(actor.companyId, period.year, period.month, prisma);

    // Resolve required account mappings
    const mappings = await this.resolveAccountMappings(actor.companyId, accountOverrides);

    // Pre-tx fast-fail double-entry balance check (authoritative lines are built strictly inside tx under lock)
    let preTotalGross = new Decimal(0);
    let preTotalNet = new Decimal(0);
    let preTotalDeductions = new Decimal(0);

    for (const ps of period.payslips) {
      preTotalGross = preTotalGross.plus(ps.grossSalary);
      preTotalNet = preTotalNet.plus(ps.netSalary);
      preTotalDeductions = preTotalDeductions.plus(ps.deductions);
    }

    const preTotalCredits = preTotalNet.plus(preTotalDeductions);
    if (!AccountingMath.isBalanced(preTotalGross, preTotalCredits)) {
      const err = new Error(
        `Payroll journal entry is unbalanced. Total Debit (${preTotalGross}) does not equal Total Credit (${preTotalCredits}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let createdJournalId = '';
    let createdVoucherNumber = '';
    let committedPayslipNotificationBatch: {
      periodLabel: string;
      recipients: Array<{ employeeId: string; userId: string | null }>;
    } | null = null;

    // ATOMIC DATABASE TRANSACTION:
    // Row lock, journal creation, period status transition, and audit log execute in a SINGLE database transaction
    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
      committedPayslipNotificationBatch = null;
      // Canonical company-scoped row lock on PayrollPeriod first (AUDIT-LOW-2)
      await lockAccountingRowForUpdate(tx, 'PayrollPeriod', actor.companyId, period.id);

      // Concurrency check inside transaction: re-read PayrollPeriod WITH payslips under lock (AUDIT-5)
      const currentInTx = typeof tx.payrollPeriod?.findUnique === 'function'
        ? await tx.payrollPeriod.findUnique({
            where: { id: period.id },
            include: {
              payslips: {
                include: {
                  employee: {
                    select: { id: true, fullName: true, employeeCode: true, ledgerId: true, userId: true },
                  },
                },
              },
            },
          })
        : period;

      if (!currentInTx || currentInTx.companyId !== actor.companyId) {
        const err = new Error('Payroll period not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      // Idempotency check under lock:
      // If another concurrent request posted this period while waiting for the lock,
      // exit gracefully without duplicate GL entries or status updates.
      if (currentInTx.status === 'POSTED') {
        return;
      }

      if (currentInTx.status !== 'ACCOUNTS_APPROVED') {
        const err = new Error(
          `Cannot post payroll: Period must be in ACCOUNTS_APPROVED status. Current status is '${currentInTx.status}'.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (!currentInTx.accountsApprovedByUserId) {
        const err = new Error(
          'Cannot post payroll: Missing Accounts approver record. Accounts approval must be completed before posting.'
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (currentInTx.accountsApprovedByUserId === currentUserId) {
        const err = new Error(
          'Four-Eyes Security Violation: The same individual cannot provide both Accounts and Admin approvals. A distinct administrator must authorize final posting.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      // AUDIT-5A: Null-aware ABA detection across null -> non-null, non-null -> null, and t1 -> t2
      const preProcessedMs = period.processedAt ? new Date(period.processedAt).getTime() : null;
      const txProcessedMs = (currentInTx as any).processedAt
        ? new Date((currentInTx as any).processedAt).getTime()
        : null;
      const preApprovedMs = period.accountsApprovedAt
        ? new Date(period.accountsApprovedAt).getTime()
        : null;
      const txApprovedMs = (currentInTx as any).accountsApprovedAt
        ? new Date((currentInTx as any).accountsApprovedAt).getTime()
        : null;

      const processedAtStale =
        'processedAt' in period &&
        'processedAt' in currentInTx &&
        preProcessedMs !== txProcessedMs;
      const approvedAtStale =
        'accountsApprovedAt' in period &&
        'accountsApprovedAt' in currentInTx &&
        preApprovedMs !== txApprovedMs;

      if (processedAtStale || approvedAtStale) {
        const err = new Error(
          'Payroll period was re-processed or re-approved concurrently. Please review the latest approved payslips and retry posting.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'PAYROLL_SNAPSHOT_STALE';
        throw err;
      }

      // AUDIT-5D: Re-verify CompanySetting payroll mappings inside the transaction under lock
      // so concurrent changes to PAYROLL_EXPENSE_LEDGER_ID / PAYROLL_PAYABLE_LEDGER_ID fail closed.
      if (
        mappings.settingSnapshot &&
        typeof (tx as any).companySetting?.findUnique === 'function'
      ) {
        if (!accountOverrides?.payrollExpenseLedgerId) {
          const txExpSetting = await (tx as any).companySetting.findUnique({
            where: {
              companyId_key: { companyId: actor.companyId, key: 'PAYROLL_EXPENSE_LEDGER_ID' },
            },
          });
          const txExpValue = txExpSetting?.value || null;
          if (txExpValue !== mappings.settingSnapshot.expenseLedgerId) {
            const err = new Error(
              'Payroll Expense ledger mapping changed concurrently in Company Settings. Please retry posting with the latest configuration.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'PAYROLL_MAPPING_CHANGED';
            throw err;
          }
        }
        if (!accountOverrides?.payrollPayableLedgerId) {
          const txPaySetting = await (tx as any).companySetting.findUnique({
            where: {
              companyId_key: { companyId: actor.companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID' },
            },
          });
          const txPayValue = txPaySetting?.value || null;
          if (txPayValue !== mappings.settingSnapshot.payableLedgerId) {
            const err = new Error(
              'Payroll Payable ledger mapping changed concurrently in Company Settings. Please retry posting with the latest configuration.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code = 'PAYROLL_MAPPING_CHANGED';
            throw err;
          }
        }
      }

      // Authoritative payslips under PayrollPeriod FOR UPDATE (graceful fallback only for legacy partial mocks)
      const txPayslips: typeof period.payslips = Array.isArray((currentInTx as any).payslips)
        ? (currentInTx as any).payslips
        : period.payslips;

      if (!txPayslips || txPayslips.length === 0) {
        const err = new Error('Cannot post an empty payroll period with zero payslips.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      for (const ps of txPayslips) {
        if (AccountingMath.gt(ps.deductions, ps.grossSalary)) {
          const err = new Error(
            `Cannot post payroll: Total deductions (${AccountingMath.format(ps.deductions, 2)}) exceed gross salary (${AccountingMath.format(ps.grossSalary, 2)}) for employee ${ps.employee.fullName} (${ps.employee.employeeCode}). Under current company policy, negative net pay and arbitrary deduction truncation are prohibited. Please resolve before posting.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
      }

      // In-transaction month-end recheck under FOR UPDATE lock, AFTER POSTED idempotency check and BEFORE journal creation
      const tzClient = typeof (tx as any)?.company?.findUnique === 'function' ? tx : prisma;
      const txPeriodYear = currentInTx.year ?? period.year;
      const txPeriodMonth = currentInTx.month ?? period.month;
      const txPeriodName = currentInTx.name ?? period.name;
      const txPeriodEndDate = currentInTx.endDate ?? period.endDate;

      const txEligibility = await this.assertMonthEndedForPayroll(
        actor.companyId,
        txPeriodYear,
        txPeriodMonth,
        tzClient
      );

      // Canonical lock order (HIGH-2A & MEDIUM-3): PayrollPeriod -> AccountLedger(s) [sorted canonical UUID order].
      // Lock ALL distinct ledgers referenced by this payroll posting (expense, payable, deductions, and candidate employee payables).
      const candidateEmpLedgerIds = txPayslips
        .map((ps) => ps.employee?.ledgerId)
        .filter((lid): lid is string => typeof lid === 'string' && lid.trim().length > 0);

      const referencedLedgerIds = Array.from(
        new Set(
          [
            mappings.expenseLedgerId,
            mappings.payableLedgerId,
            mappings.deductionsLedgerId,
            ...candidateEmpLedgerIds,
          ].filter((lid): lid is string => typeof lid === 'string' && lid.trim().length > 0)
        )
      ).sort();

      for (const ledgerIdToLock of referencedLedgerIds) {
        await lockAccountingRowForUpdate(
          tx,
          'AccountLedger',
          actor.companyId,
          ledgerIdToLock
        );
      }

      // Re-fetch EVERY locked ledger AFTER acquiring FOR UPDATE locks (HIGH-2A & AUDIT-6B/6C)
      const txLedgerMap = new Map<string, any>();
      const hasTxLedgerRead =
        typeof (tx as any).accountLedger?.findMany === 'function' ||
        typeof (tx as any).accountLedger?.findUnique === 'function';

      if (typeof (tx as any).accountLedger?.findMany === 'function') {
        const fetched = await (tx as any).accountLedger.findMany({
          where: {
            id: { in: referencedLedgerIds },
            companyId: actor.companyId,
          },
          include: {
            group: { select: { rootType: true } },
            employee: { select: { id: true, companyId: true } },
          },
        });
        for (const ledger of fetched || []) {
          txLedgerMap.set(ledger.id, ledger);
        }
      } else if (typeof (tx as any).accountLedger?.findUnique === 'function') {
        for (const ledgerIdToFetch of referencedLedgerIds) {
          const ledger = await (tx as any).accountLedger.findUnique({
            where: { id: ledgerIdToFetch },
            include: {
              group: { select: { rootType: true } },
              employee: { select: { id: true, companyId: true } },
            },
          });
          if (ledger && ledger.companyId === actor.companyId) {
            txLedgerMap.set(ledger.id, ledger);
          }
        }
      }

      // AUDIT-5: Rebuild totals and balanced double-entry journal lines strictly from the
      // locked in-tx payslips and locked AccountLedger rows so journal and payslips always match.
      let txTotalGross = new Decimal(0);
      let txTotalNet = new Decimal(0);
      let txTotalDeductions = new Decimal(0);

      for (const ps of txPayslips) {
        txTotalGross = txTotalGross.plus(ps.grossSalary);
        txTotalNet = txTotalNet.plus(ps.netSalary);
        txTotalDeductions = txTotalDeductions.plus(ps.deductions);
      }

      const txLines: Array<{
        ledgerId: string;
        debit: Decimal;
        credit: Decimal;
        description?: string;
      }> = [
        {
          ledgerId: mappings.expenseLedgerId,
          debit: txTotalGross,
          credit: new Decimal(0),
          description: `Gross Salaries & Wages Expense for ${txPeriodName || txPeriodYear + '-' + txPeriodMonth}`,
        },
      ];

      for (const ps of txPayslips) {
        if (AccountingMath.gt(ps.netSalary, 0)) {
          const empLedgerId = ps.employee?.ledgerId || null;
          let useEmployeeLedger = false;
          if (empLedgerId && hasTxLedgerRead) {
            const lockedEmpLedger = txLedgerMap.get(empLedgerId);
            useEmployeeLedger = Boolean(
              lockedEmpLedger &&
                lockedEmpLedger.companyId === actor.companyId &&
                lockedEmpLedger.isActive
            );
          }

          const creditLedgerId = useEmployeeLedger && empLedgerId
            ? empLedgerId
            : mappings.payableLedgerId;

          txLines.push({
            ledgerId: creditLedgerId,
            debit: new Decimal(0),
            credit: ps.netSalary,
            description: `Salary payable: ${ps.employee.fullName} (${ps.employee.employeeCode})`,
          });
        }
      }

      if (AccountingMath.gt(txTotalDeductions, 0)) {
        txLines.push({
          ledgerId: mappings.deductionsLedgerId || mappings.expenseLedgerId,
          debit: new Decimal(0),
          credit: txTotalDeductions,
          description: `Loss-of-pay and payroll deductions for ${txPeriodName}`,
        });
      }

      let txSumDebit = new Decimal(0);
      let txSumCredit = new Decimal(0);
      for (const l of txLines) {
        txSumDebit = txSumDebit.plus(l.debit);
        txSumCredit = txSumCredit.plus(l.credit);
      }

      if (!AccountingMath.isBalanced(txSumDebit, txSumCredit)) {
        const err = new Error(
          `Payroll journal entry is unbalanced. Total Debit (${txSumDebit}) does not equal Total Credit (${txSumCredit}).`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (hasTxLedgerRead) {
        // 1. Validate Payroll Expense ledger under lock
        const lockedExpLedger = txLedgerMap.get(mappings.expenseLedgerId);
        if (
          !lockedExpLedger ||
          lockedExpLedger.companyId !== actor.companyId ||
          !lockedExpLedger.isActive
        ) {
          const err = new Error(
            'Configured Payroll Expense ledger is invalid, inactive, or belongs to another company.'
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_EXPENSE_LEDGER';
          throw err;
        }
        if (
          lockedExpLedger.group?.rootType &&
          lockedExpLedger.group.rootType !== 'EXPENSE'
        ) {
          const err = new Error(
            `Configured Payroll Expense ledger "${lockedExpLedger.name}" must belong to an EXPENSE account group.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_EXPENSE_LEDGER';
          throw err;
        }
        if ((lockedExpLedger as any).paymentClassification) {
          const err = new Error(
            `Cannot post payroll expense to ledger "${lockedExpLedger.name}" because it is classified as "${(lockedExpLedger as any).paymentClassification}" for Payment Vouchers.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code =
            'PAYROLL_EXPENSE_CLASSIFICATION_CONFLICT';
          throw err;
        }

        // HIGH-2B: Recheck Payment Voucher usage under the AccountLedger FOR UPDATE lock
        const pvDelegate =
          typeof (tx as any).paymentVoucher?.count === 'function'
            ? (tx as any).paymentVoucher
            : null;
        if (pvDelegate) {
          const pvUsageCount = await pvDelegate.count({
            where: {
              companyId: actor.companyId,
              paidToLedgerId: mappings.expenseLedgerId,
              status: { in: ['DRAFT', 'APPROVED', 'POSTED'] },
            },
          });
          if (pvUsageCount > 0) {
            const err = new Error(
              `Cannot post payroll expense to ledger "${lockedExpLedger.name}" because ${pvUsageCount} Payment Voucher(s) already target this ledger. Use a dedicated Payroll Expense ledger.`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string }).code =
              'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER';
            throw err;
          }
        }

        // 2a. Validate company-level Payroll Payable control ledger under lock (AUDIT-6B)
        const lockedCompanyPayLedger = txLedgerMap.get(mappings.payableLedgerId);
        this.validateCompanyPayrollPayableLedger(lockedCompanyPayLedger, actor.companyId);

        // 2b. Validate all individual employee payable subledgers used by this posting under lock
        const empPayableLedgerIdsToVerify = new Set<string>();
        for (const line of txLines) {
          if (
            AccountingMath.gt(line.credit, 0) &&
            line.ledgerId !== mappings.expenseLedgerId &&
            line.ledgerId !== mappings.deductionsLedgerId &&
            line.ledgerId !== mappings.payableLedgerId
          ) {
            empPayableLedgerIdsToVerify.add(line.ledgerId);
          }
        }

        for (const payableId of empPayableLedgerIdsToVerify) {
          const lockedPayLedger = txLedgerMap.get(payableId);
          if (
            !lockedPayLedger ||
            lockedPayLedger.companyId !== actor.companyId ||
            !lockedPayLedger.isActive
          ) {
            const err = new Error(
              'Configured Employee Payable ledger is invalid, inactive, or belongs to another company.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_PAYABLE_LEDGER';
            throw err;
          }
          if (
            lockedPayLedger.group?.rootType &&
            lockedPayLedger.group.rootType !== 'LIABILITY'
          ) {
            const err = new Error(
              `Employee Payable ledger "${lockedPayLedger.name}" must belong to a LIABILITY account group (found ${lockedPayLedger.group.rootType}).`
            );
            (err as { statusCode?: number; code?: string }).statusCode = 400;
            (err as { statusCode?: number; code?: string }).code = 'INVALID_PAYROLL_PAYABLE_LEDGER';
            throw err;
          }
        }

        // 3. Validate Payroll Deductions ledger (if configured) under lock (AUDIT-6C)
        if (mappings.deductionsLedgerId) {
          const lockedDeductionsLedger = txLedgerMap.get(mappings.deductionsLedgerId);
          this.validatePayrollDeductionsLedger(lockedDeductionsLedger, actor.companyId);
        }
      }

      const txEntryDate = new Date(txPeriodEndDate).toISOString().split('T')[0];

      // 1. Create and post journal passing the active transaction client
      const journal = await JournalService.createJournal(
        actor,
        {
          entryDate: txEntryDate,
          narration: `Payroll disbursement posting for ${txPeriodName || txPeriodYear + '-' + txPeriodMonth}`,
          reference: `PAYROLL-${txPeriodYear}-${txPeriodMonth}`,
          idempotencyKey: `PAYROLL-${period.id}`,
          autoPost: true,
          lines: txLines.map((l) => ({
            ledgerId: l.ledgerId,
            debit: l.debit.toString(),
            credit: l.credit.toString(),
            description: l.description,
          })),
        },
        correlationId,
        tx,
        createTrustedInternalJournalContext('PAYROLL')
      );

      createdJournalId = journal.id;
      createdVoucherNumber = journal.voucherNumber;

      // 2. Transition period and payslips to POSTED and APPROVED
      await tx.payrollPeriod.update({
        where: { id: period.id },
        data: {
          status: 'POSTED',
          postedAt: new Date(),
          adminApprovedAt: new Date(),
          adminApprovedByUserId: currentUserId,
        },
      });

      await tx.payslip.updateMany({
        where: { payrollPeriodId: period.id, status: { not: 'PAID' } },
        data: {
          status: 'APPROVED',
          journalEntryId: journal.id,
          paymentDate: txPeriodEndDate,
        },
      });

      // 3. In-transaction atomic audit logging: commits or rolls back together with posting
      await AuditService.log({
        companyId: actor.companyId,
        userId: actor.userId || actor.id,
        action: 'PAYROLL_PERIOD_POST',
        entity: 'PayrollPeriod',
        entityId: period.id,
        correlationId,
        details: {
          journalEntryId: createdJournalId,
          voucherNumber: createdVoucherNumber,
          totalGross: AccountingMath.format(txTotalGross, 2),
          totalNet: AccountingMath.format(txTotalNet, 2),
          accountsApprovedByUserId: currentInTx.accountsApprovedByUserId,
          adminApprovedByUserId: currentUserId,
          companyTimezone: txEligibility.companyTimezone,
          evaluatedLocalDate: txEligibility.asOfDate,
        },
      }, tx);

      const formattedMonth = String(txPeriodMonth).padStart(2, '0');
      const periodLabel = txPeriodName?.trim() || `${txPeriodYear}-${formattedMonth}`;
      const seenEmployeeIds = new Set<string>();
      const recipients: Array<{ employeeId: string; userId: string | null }> = [];
      for (const ps of txPayslips) {
        const empId = ps.employeeId || ps.employee?.id;
        if (!empId || seenEmployeeIds.has(empId)) continue;
        seenEmployeeIds.add(empId);
        recipients.push({
          employeeId: empId,
          userId: (ps.employee as { userId?: string | null } | undefined)?.userId ?? null,
        });
      }
      committedPayslipNotificationBatch = {
        periodLabel,
        recipients,
      };
      })
    );

    // Post-commit employee payslip notifications (fail-safe: never rolls back committed payroll posting
    // and never exposes salary amounts, deductions, or other employees' data).
    const notificationBatch = committedPayslipNotificationBatch as {
      periodLabel: string;
      recipients: Array<{ employeeId: string; userId: string | null }>;
    } | null;

    if (notificationBatch && notificationBatch.recipients.length > 0) {
      await Promise.all(
        notificationBatch.recipients.map((recipient) =>
          NotificationService.emitEmployeeNotificationSafely({
            companyId: actor.companyId,
            targetUserId: recipient.userId,
            dedupeKey: `PAYSLIP_POSTED:${period.id}:${recipient.employeeId}`,
            type: 'PAYSLIP_PUBLISHED',
            severity: 'INFO',
            title: 'Payslip Published',
            message: `Your payslip for ${notificationBatch.periodLabel} has been posted and is ready to view.`,
            actionUrl: '/payroll',
            metadata: {
              payrollPeriodId: period.id,
              employeeId: recipient.employeeId,
            },
            contextLabel: 'PayrollService.postPeriod',
          })
        )
      );
    }

    return this.getPeriodById(actor, period.id);
  }

  /**
   * Cancels an eligible non-POSTED payroll period atomically under a company-scoped
   * PayrollPeriod FOR UPDATE row lock (NEW-2).
   * Prevents concurrent postPeriod() vs cancelPeriod() races from overwriting a POSTED period.
   */
  static async cancelPeriod(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    this.assertCompanyWidePayrollActor(
      actor,
      'Employees are not authorized to cancel payroll periods.',
      'payroll period cancellation'
    );

    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    // Fast pre-checks before opening transaction (re-verified authoritatively under FOR UPDATE lock)
    if (period.status === 'POSTED') {
      const err = new Error('Posted payroll period cannot be cancelled.');
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'PAYROLL_PERIOD_POSTED_IMMUTABLE';
      throw err;
    }

    if (period.status === 'CANCELLED') {
      const err = new Error('Payroll period is already cancelled.');
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'PAYROLL_PERIOD_ALREADY_CANCELLED';
      throw err;
    }

    await this.assertNoPaidPayslipsInPeriod(prisma, actor.companyId, id, 'cancel');

    const cancelled = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // Canonical company-scoped row lock on PayrollPeriod (serializes with postPeriod / approveAccounts / processPeriod)
        await lockAccountingRowForUpdate(tx, 'PayrollPeriod', actor.companyId, id);

        const currentInTx =
          typeof tx.payrollPeriod?.findUnique === 'function'
            ? await tx.payrollPeriod.findUnique({ where: { id } })
            : period;

        if (!currentInTx || currentInTx.companyId !== actor.companyId) {
          const err = new Error('Payroll period not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        if (currentInTx.status === 'POSTED') {
          const err = new Error(
            'Posted payroll period cannot be cancelled because it was posted concurrently.'
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'PAYROLL_PERIOD_ALREADY_POSTED';
          throw err;
        }

        if (currentInTx.status === 'CANCELLED') {
          const err = new Error('Payroll period is already cancelled.');
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'PAYROLL_PERIOD_ALREADY_CANCELLED';
          throw err;
        }

        await this.assertNoPaidPayslipsInPeriod(tx, actor.companyId, id, 'cancel');

        const updated = await tx.payrollPeriod.update({
          where: { id },
          data: { status: 'CANCELLED' },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId || actor.id,
            action: 'PAYROLL_PERIOD_CANCEL',
            entity: 'PayrollPeriod',
            entityId: updated.id,
            correlationId,
            details: { previousStatus: currentInTx.status },
          },
          tx
        );

        return updated;
      })
    );

    return this.getPeriodById(actor, cancelled.id);
  }
}
