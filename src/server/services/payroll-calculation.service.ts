import { Decimal, AccountingMath } from '../accounting/decimal-math.js';

export interface CalculationInput {
  basicSalary: Decimal | string | number;
  calendarDays?: number;
  unpaidDays?: number;
  allowances?: Decimal | string | number;
  /**
   * @deprecated Mandatory company policy prohibits automatic overtime pay.
   * Retained strictly for backward API/caller compatibility; any supplied value is ignored and forced to 0.
   */
  overtimePay?: Decimal | string | number;
  otherDeductions?: Decimal | string | number;
  lossOfPayDeduction?: Decimal | string | number;
  excessLeaveDeduction?: Decimal | string | number;
  shortHoursDeduction?: Decimal | string | number;
}

export interface CalculationResult {
  basicSalary: Decimal;
  allowances: Decimal;
  /** Backward-compatible zero-valued field; always Decimal(0) for newly calculated payslips. */
  overtimePay: Decimal;
  grossSalary: Decimal;
  lossOfPayDeduction: Decimal;
  deductions: Decimal;
  netSalary: Decimal;
  formatted: {
    basicSalary: string;
    allowances: string;
    /** Backward-compatible zero-valued field; always '0.0000' for newly calculated payslips. */
    overtimePay: string;
    grossSalary: string;
    lossOfPayDeduction: string;
    deductions: string;
    netSalary: string;
  };
}

export interface NormalizedSalaryInterval {
  rev: any;
  revStart: Date;
  revEnd: Date;
  days: number;
}

export function toUtcDateOnly(value: Date | string): Date {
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

export function addUtcDays(d: Date, deltaDays: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + deltaDays));
}

export function formatUtcDateOnly(d: Date): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function normalizeApplicableSalaryIntervals(params: {
  revisions: Array<any>;
  eligibleStartUtc: Date;
  eligibleEndUtc: Date;
  employeeLabel: string;
  contextLabel?: string;
}): NormalizedSalaryInterval[] {
  const {
    revisions,
    eligibleStartUtc,
    eligibleEndUtc,
    employeeLabel,
    contextLabel = 'payroll',
  } = params;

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
        `Cannot process ${contextLabel}: Employee ${employeeLabel} has a salary revision missing effectiveFrom.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'INVALID_SALARY_REVISION';
      throw err;
    }

    const fromUtc = toUtcDateOnly(rev.effectiveFrom);
    const toUtc = rev.effectiveTo ? toUtcDateOnly(rev.effectiveTo) : null;
    if (isNaN(fromUtc.getTime()) || (rev.effectiveTo && (!toUtc || isNaN(toUtc.getTime())))) {
      const err = new Error(
        `Cannot process ${contextLabel}: Employee ${employeeLabel} has a salary revision with malformed effective dates.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode = 'INVALID_SALARY_REVISION';
      throw err;
    }

    if (toUtc !== null && toUtc.getTime() < fromUtc.getTime()) {
      const err = new Error(
        `Cannot process ${contextLabel}: Employee ${employeeLabel} has a salary revision with effectiveTo (${formatUtcDateOnly(toUtc)}) earlier than effectiveFrom (${formatUtcDateOnly(fromUtc)}).`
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
        `Cannot process ${contextLabel}: Employee ${employeeLabel} has contradictory salary revisions starting on the same effectiveFrom date (${formatUtcDateOnly(curr.fromUtc)}).`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode =
        'OVERLAPPING_SALARY_REVISIONS';
      throw err;
    }

    if (curr.toUtc !== null && curr.toUtc.getTime() >= next.fromUtc.getTime()) {
      const err = new Error(
        `Cannot process ${contextLabel}: Employee ${employeeLabel} has overlapping salary revision intervals (${formatUtcDateOnly(curr.fromUtc)}..${formatUtcDateOnly(curr.toUtc)} overlaps ${formatUtcDateOnly(next.fromUtc)}).`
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
        `Cannot process ${contextLabel}: Employee ${employeeLabel} produced overlapping normalized salary revision intervals.`
      );
      (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
      (err as { statusCode?: number; errorCode?: string }).errorCode =
        'OVERLAPPING_SALARY_REVISIONS';
      throw err;
    }
  }
  if (totalCoveredDays > maxWindowDays) {
    const err = new Error(
      `Cannot process ${contextLabel}: Normalized salary revision days (${totalCoveredDays}) exceed eligible calendar days (${maxWindowDays}) for ${employeeLabel}.`
    );
    (err as { statusCode?: number; errorCode?: string }).statusCode = 400;
    (err as { statusCode?: number; errorCode?: string }).errorCode =
      'OVERLAPPING_SALARY_REVISIONS';
    throw err;
  }

  return activeIntervals;
}

export class PayrollCalculationService {
  /**
   * Calculates calendar days between two dates inclusive
   */
  static getCalendarDays(startDate: Date, endDate: Date): number {
    const startUtcMidnight = Date.UTC(
      startDate.getUTCFullYear(),
      startDate.getUTCMonth(),
      startDate.getUTCDate()
    );
    const endUtcMidnight = Date.UTC(
      endDate.getUTCFullYear(),
      endDate.getUTCMonth(),
      endDate.getUTCDate()
    );
    const days = Math.round((endUtcMidnight - startUtcMidnight) / (1000 * 60 * 60 * 24)) + 1;
    return Math.max(1, days);
  }

  /**
   * Prorates a single salary component independently using exact calendar days and rounds
   * using ROUND_HALF_UP (default 2 decimal places per currency precision convention).
   */
  static prorateComponent(
    monthlyAmount: Decimal | string | number,
    eligibleDays: number,
    calendarDays: number,
    decimals = 2
  ): Decimal {
    const amount = AccountingMath.from(monthlyAmount);
    if (AccountingMath.lt(amount, 0)) {
      throw new Error('Salary component amount cannot be negative.');
    }
    if (!Number.isFinite(calendarDays) || calendarDays < 1) {
      throw new Error('Calendar days in period must be at least 1.');
    }
    if (!Number.isFinite(eligibleDays) || eligibleDays <= 0) {
      return new Decimal(0);
    }
    if (eligibleDays >= calendarDays) {
      return amount.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
    }
    return amount
      .times(eligibleDays)
      .dividedBy(calendarDays)
      .toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  }

  /**
   * Prorates each salary component independently and rounds each component to `decimals`
   * (default 2 decimal places) BEFORE summing to calculate the prorated total.
   */
  static prorateComponents(input: {
    basicSalary: Decimal | string | number;
    allowances?: Decimal | string | number;
    eligibleDays: number;
    calendarDays: number;
    decimals?: number;
  }): {
    basicSalary: Decimal;
    allowances: Decimal;
    total: Decimal;
  } {
    const decimals = input.decimals ?? 2;
    const basicSalary = this.prorateComponent(
      input.basicSalary,
      input.eligibleDays,
      input.calendarDays,
      decimals
    );
    const allowances = this.prorateComponent(
      input.allowances || 0,
      input.eligibleDays,
      input.calendarDays,
      decimals
    );
    return {
      basicSalary,
      allowances,
      total: basicSalary.plus(allowances),
    };
  }

  /**
   * Computes individual payslip figures strictly adhering to Decimal.js precision
   *
   * Formulas:
   * 1. grossSalary = basicSalary + allowances (Mandatory policy: automatic overtimePay is prohibited and always forced to 0)
   * 2. dailySalaryRate = basicSalary / 30 (Approved corporate daily salary formula: monthly salary / 30)
   * 3. lossOfPayDeduction = reconciled (excessLeaveDeduction + shortHoursDeduction) OR round(dailySalaryRate * unpaidDays, 4)
   * 4. deductions = otherDeductions + lossOfPayDeduction
   * 5. netSalary = max(0, grossSalary - deductions)
   */
  static calculatePayslip(input: CalculationInput): CalculationResult {
    const basicSalary = AccountingMath.from(input.basicSalary);
    const allowances = AccountingMath.from(input.allowances || 0);
    // Mandatory policy: automatic overtime pay is strictly prohibited.
    // Ignore any caller-supplied input.overtimePay (positive or negative) and always enforce 0.
    const overtimePay = new Decimal(0);
    const otherDeductions = AccountingMath.from(input.otherDeductions || 0);

    // Negative values are guarded against
    if (AccountingMath.lt(basicSalary, 0)) {
      throw new Error('Basic salary cannot be negative.');
    }
    if (AccountingMath.lt(allowances, 0)) {
      throw new Error('Allowances cannot be negative.');
    }
    if (AccountingMath.lt(otherDeductions, 0)) {
      throw new Error('Other deductions cannot be negative.');
    }

    const unpaidDays = Math.max(0, input.unpaidDays || 0);

    // 1. Gross Salary = basicSalary + allowances (overtime compensation is never added)
    const grossSalary = basicSalary.plus(allowances);

    // 2. Loss-of-Pay Deduction:
    // Approved corporate daily salary formula: monthly salary / 30.
    // Supports reconciled excess leave + short hours deductions from LeaveService
    let lossOfPayDeduction = new Decimal(0);

    if (input.lossOfPayDeduction !== undefined && input.lossOfPayDeduction !== null) {
      lossOfPayDeduction = AccountingMath.from(input.lossOfPayDeduction).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    } else if (input.excessLeaveDeduction !== undefined || input.shortHoursDeduction !== undefined) {
      const excess = AccountingMath.from(input.excessLeaveDeduction || 0);
      const shortH = AccountingMath.from(input.shortHoursDeduction || 0);
      lossOfPayDeduction = excess.plus(shortH).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    } else if (unpaidDays > 0 && AccountingMath.gt(basicSalary, 0)) {
      // Fixed 30-day corporate divisor
      const perDaySalary = basicSalary.dividedBy(30);
      lossOfPayDeduction = perDaySalary.times(unpaidDays).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    }

    // Guard: LOP cannot exceed basic salary
    if (AccountingMath.gt(lossOfPayDeduction, basicSalary)) {
      lossOfPayDeduction = basicSalary;
    }

    // 3. Total Deductions = otherDeductions + lossOfPayDeduction
    const totalDeductions = otherDeductions.plus(lossOfPayDeduction);

    // 4. Net Salary = grossSalary - totalDeductions (floored at zero)
    let netSalary = grossSalary.minus(totalDeductions);
    if (AccountingMath.lt(netSalary, 0)) {
      netSalary = new Decimal(0);
    }

    return {
      basicSalary,
      allowances,
      overtimePay,
      grossSalary,
      lossOfPayDeduction,
      deductions: totalDeductions,
      netSalary,
      formatted: {
        basicSalary: AccountingMath.format(basicSalary, 4),
        allowances: AccountingMath.format(allowances, 4),
        overtimePay: AccountingMath.format(overtimePay, 4),
        grossSalary: AccountingMath.format(grossSalary, 4),
        lossOfPayDeduction: AccountingMath.format(lossOfPayDeduction, 4),
        deductions: AccountingMath.format(totalDeductions, 4),
        netSalary: AccountingMath.format(netSalary, 4),
      },
    };
  }
}
