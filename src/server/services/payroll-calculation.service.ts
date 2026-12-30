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
