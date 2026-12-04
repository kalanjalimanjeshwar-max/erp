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
import { JournalService } from './journal.service.js';
import { AuditService } from './audit.service.js';
import { PermissionService } from './permission.service.js';
import { CompanyService } from './company.service.js';
import {
  WorkPolicyService,
  evaluateCalendarMonthEndEligibility,
  validateFullCalendarMonthDates,
  CalendarMonthEndEligibility,
} from './work-policy.service.js';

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
    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to view company-wide payroll periods. Use the /api/payroll/my-payslips endpoint.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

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
    if (actor.role === 'EMPLOYEE') {
      const err = new Error('Employees are not authorized to view company-wide payroll period summaries.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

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

    // Concurrency lock & atomic state revalidation inside the interactive transaction
    if (typeof (tx as any).$queryRaw === 'function') {
      await (tx as any).$queryRaw`SELECT id FROM "PayrollPeriod" WHERE id = ${period.id}::uuid FOR UPDATE`;
    }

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

    const txEligibility = await this.assertMonthEndedForPayroll(
      actor.companyId,
      effectiveYear,
      effectiveMonth,
      tzClient,
      referenceNow
    );

    const employees =
      params.employees !== undefined
        ? params.employees
        : await (typeof tx?.employee?.findMany === 'function' ? tx : prisma).employee.findMany({
            where: {
              companyId: actor.companyId,
              status: 'ACTIVE',
              dateOfJoining: { lte: effectiveEndDate },
            },
            include: {
              ledger: { select: { id: true, code: true, name: true } },
            },
            orderBy: { employeeCode: 'asc' },
          });

    const calendarDays = PayrollCalculationService.getCalendarDays(
      effectiveStartDate,
      effectiveEndDate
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

    // 3. Calculate payslip for each active employee
    for (const emp of employees) {
      // Validation: Joining-date proration check
      const joinedMidPeriod = emp.dateOfJoining > effectiveStartDate;
      if (joinedMidPeriod && prorationPolicy !== 'CALENDAR_DAYS') {
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) joined mid-period on ${emp.dateOfJoining.toISOString().split('T')[0]}, but no company proration policy (PRORATION_POLICY) is configured. To prevent silent full-month overpayment, configure PRORATION_POLICY ('CALENDAR_DAYS') in Company Settings before processing.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Query all revisions applicable to this period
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

      // Validation: Missing salary revision
      if (revisions.length === 0) {
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has no active salary revision applicable on or before ${effectiveEndDate.toISOString().split('T')[0]}. Please establish a salary revision before processing payroll.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Validation: Mid-period revision check
      const hasMidPeriodRevision = revisions.some((r: any) => r.effectiveFrom > effectiveStartDate);
      if ((hasMidPeriodRevision || revisions.length > 1) && prorationPolicy !== 'CALENDAR_DAYS') {
        const latestRev = revisions[revisions.length - 1];
        const err = new Error(
          `Cannot process payroll: Employee ${emp.fullName} (${emp.employeeCode}) has a salary revision effective mid-period (${latestRev.effectiveFrom.toISOString().split('T')[0]}), but no company proration policy (PRORATION_POLICY) is configured. Please configure PRORATION_POLICY ('CALENDAR_DAYS') in Company Settings or align revision dates to period boundaries.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Calculate basic salary with proration if applicable
      let calculatedBasicSalary: Decimal;

      if (prorationPolicy === 'CALENDAR_DAYS' && (joinedMidPeriod || hasMidPeriodRevision || revisions.length > 1)) {
        const empActiveStart = emp.dateOfJoining > effectiveStartDate ? emp.dateOfJoining : effectiveStartDate;
        let weightedSalary = new Decimal(0);

        for (const rev of revisions) {
          const revStart = rev.effectiveFrom > empActiveStart ? rev.effectiveFrom : empActiveStart;
          const revEnd = rev.effectiveTo && rev.effectiveTo < effectiveEndDate ? rev.effectiveTo : effectiveEndDate;

          if (revStart <= revEnd) {
            const intervalDays = PayrollCalculationService.getCalendarDays(revStart, revEnd);
            const portion = AccountingMath.from(rev.fixedSalary)
              .times(intervalDays)
              .dividedBy(calendarDays);
            weightedSalary = weightedSalary.plus(portion);
          }
        }

        calculatedBasicSalary = weightedSalary.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      } else {
        const activeRevision = revisions[revisions.length - 1];
        calculatedBasicSalary = AccountingMath.from(activeRevision.fixedSalary);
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

    // Pre-transaction fast-fail month-end check (also re-verified inside tx after locks)
    await this.assertMonthEndedForPayroll(actor.companyId, period.year, period.month, prisma);

    // SINGLE ATOMIC SERIALIZED TRANSACTION:
    // 1. Acquire transaction-scoped advisory lock (shared with S-1 scheduler)
    // 2. Acquire PayrollPeriod FOR UPDATE row lock
    // 3. Re-read period and reject concurrent status transitions (e.g. scheduler DRAFT -> PROCESSED)
    // 4. Re-verify month-end eligibility inside the lock
    // 5. Load fresh active employee snapshot strictly AFTER locks are held
    // 6. Recalculate payslips, update period status, and write atomic AuditLog
    await prisma.$transaction(async (tx) => {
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
    });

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
  }> {
    // 1. Resolve Payroll Expense Ledger (EXPENSE root type)
    let expenseLedgerId = overrides?.payrollExpenseLedgerId;

    if (!expenseLedgerId) {
      const setting = await prisma.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'PAYROLL_EXPENSE_LEDGER_ID' } },
      });
      if (setting && setting.value) expenseLedgerId = setting.value;
    }

    if (!expenseLedgerId) {
      const autoExpense = await prisma.accountLedger.findFirst({
        where: {
          companyId,
          isActive: true,
          group: { rootType: 'EXPENSE' },
          OR: [
            { name: { contains: 'Salaries', mode: 'insensitive' } },
            { name: { contains: 'Payroll', mode: 'insensitive' } },
            { name: { contains: 'Wages', mode: 'insensitive' } },
          ],
        },
      });
      if (autoExpense) expenseLedgerId = autoExpense.id;
    }

    // 2. Resolve Payroll Payable Ledger (LIABILITY root type)
    let payableLedgerId = overrides?.payrollPayableLedgerId;

    if (!payableLedgerId) {
      const setting = await prisma.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID' } },
      });
      if (setting && setting.value) payableLedgerId = setting.value;
    }

    if (!payableLedgerId) {
      const autoPayable = await prisma.accountLedger.findFirst({
        where: {
          companyId,
          isActive: true,
          group: { rootType: 'LIABILITY' },
          OR: [
            { name: { contains: 'Salaries Payable', mode: 'insensitive' } },
            { name: { contains: 'Payroll Payable', mode: 'insensitive' } },
            { name: { contains: 'Employees', mode: 'insensitive' } },
          ],
        },
      });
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

    // Validate both ledgers belong to company and are active
    const [expLedger, payLedger] = await Promise.all([
      prisma.accountLedger.findUnique({ where: { id: expenseLedgerId } }),
      prisma.accountLedger.findUnique({ where: { id: payableLedgerId } }),
    ]);

    if (!expLedger || expLedger.companyId !== companyId || !expLedger.isActive) {
      const err = new Error('Configured Payroll Expense ledger is invalid, inactive, or belongs to another company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!payLedger || payLedger.companyId !== companyId || !payLedger.isActive) {
      const err = new Error('Configured Payroll Payable ledger is invalid, inactive, or belongs to another company.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    return {
      expenseLedgerId,
      payableLedgerId,
      deductionsLedgerId: overrides?.deductionsLedgerId,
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

    // Concurrency & state safety: update atomically inside transaction
    await prisma.$transaction(async (tx) => {
      // Row lock on PayrollPeriod (ordered lock acquisition)
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM "PayrollPeriod" WHERE id = ${period.id}::uuid FOR UPDATE`;
      }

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
    });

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
    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
      include: {
        payslips: {
          include: {
            employee: { select: { id: true, fullName: true, employeeCode: true, ledgerId: true } },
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

    // Sum totals using Decimal arithmetic
    let totalGross = new Decimal(0);
    let totalNet = new Decimal(0);
    let totalDeductions = new Decimal(0);

    for (const ps of period.payslips) {
      totalGross = totalGross.plus(ps.grossSalary);
      totalNet = totalNet.plus(ps.netSalary);
      totalDeductions = totalDeductions.plus(ps.deductions);
    }

    // Batch query active employee ledgers to eliminate N+1 queries during posting
    const empLedgerIds = period.payslips
      .map((ps) => ps.employee.ledgerId)
      .filter((id): id is string => Boolean(id));

    const activeEmpLedgers = empLedgerIds.length > 0
      ? await prisma.accountLedger.findMany({
          where: {
            id: { in: empLedgerIds },
            companyId: actor.companyId,
            isActive: true,
          },
          select: { id: true },
        })
      : [];
    const activeLedgerSet = new Set(activeEmpLedgers.map((l) => l.id));

    // Build balanced double-entry lines
    // Line 1: Debit Gross Salary Expense
    const lines: Array<{
      ledgerId: string;
      debit: Decimal;
      credit: Decimal;
      description?: string;
    }> = [
      {
        ledgerId: mappings.expenseLedgerId,
        debit: totalGross,
        credit: new Decimal(0),
        description: `Gross Salaries & Wages Expense for ${period.name || period.year + '-' + period.month}`,
      },
    ];

    // Lines 2..N: Credit Net Salaries to Employee Ledgers or General Payroll Payable
    for (const ps of period.payslips) {
      if (AccountingMath.gt(ps.netSalary, 0)) {
        const creditLedgerId =
          ps.employee.ledgerId && activeLedgerSet.has(ps.employee.ledgerId)
            ? ps.employee.ledgerId
            : mappings.payableLedgerId;

        lines.push({
          ledgerId: creditLedgerId,
          debit: new Decimal(0),
          credit: ps.netSalary,
          description: `Salary payable: ${ps.employee.fullName} (${ps.employee.employeeCode})`,
        });
      }
    }

    // Line N+1: Credit Deductions if any, to keep debits === credits
    if (AccountingMath.gt(totalDeductions, 0)) {
      lines.push({
        ledgerId: mappings.deductionsLedgerId || mappings.expenseLedgerId, // Contra-expense or separate deduction ledger
        debit: new Decimal(0),
        credit: totalDeductions,
        description: `Loss-of-pay and payroll deductions for ${period.name}`,
      });
    }

    // Verify double-entry balance: total debits must equal total credits
    let sumDebit = new Decimal(0);
    let sumCredit = new Decimal(0);
    for (const l of lines) {
      sumDebit = sumDebit.plus(l.debit);
      sumCredit = sumCredit.plus(l.credit);
    }

    if (!AccountingMath.isBalanced(sumDebit, sumCredit)) {
      const err = new Error(
        `Payroll journal entry is unbalanced. Total Debit (${sumDebit}) does not equal Total Credit (${sumCredit}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const entryDate = period.endDate.toISOString().split('T')[0];
    let createdJournalId = '';
    let createdVoucherNumber = '';

    // ATOMIC DATABASE TRANSACTION:
    // Row lock, journal creation, period status transition, and audit log execute in a SINGLE database transaction
    await prisma.$transaction(async (tx) => {
      // Concurrency lock: acquire exclusive row lock on PayrollPeriod first (ordered lock acquisition)
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM "PayrollPeriod" WHERE id = ${period.id}::uuid FOR UPDATE`;
      }

      // Concurrency check inside transaction: re-verify status and approvers under lock
      const currentInTx = typeof tx.payrollPeriod?.findUnique === 'function'
        ? await tx.payrollPeriod.findUnique({
            where: { id: period.id },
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

      // In-transaction month-end recheck under FOR UPDATE lock, AFTER POSTED idempotency check and BEFORE journal creation
      const tzClient = typeof (tx as any)?.company?.findUnique === 'function' ? tx : prisma;
      const txEligibility = await this.assertMonthEndedForPayroll(
        actor.companyId,
        currentInTx.year ?? period.year,
        currentInTx.month ?? period.month,
        tzClient
      );

      // 1. Create and post journal passing the active transaction client
      const journal = await JournalService.createJournal(
        actor,
        {
          entryDate,
          narration: `Payroll disbursement posting for ${period.name || period.year + '-' + period.month}`,
          reference: `PAYROLL-${period.year}-${period.month}`,
          idempotencyKey: `PAYROLL-${period.id}`,
          autoPost: true,
          lines: lines.map((l) => ({
            ledgerId: l.ledgerId,
            debit: l.debit.toString(),
            credit: l.credit.toString(),
            description: l.description,
          })),
        },
        correlationId,
        tx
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
        where: { payrollPeriodId: period.id },
        data: {
          status: 'APPROVED',
          journalEntryId: journal.id,
          paymentDate: period.endDate,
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
          totalGross: AccountingMath.format(totalGross, 2),
          totalNet: AccountingMath.format(totalNet, 2),
          accountsApprovedByUserId: currentInTx.accountsApprovedByUserId,
          adminApprovedByUserId: currentUserId,
          companyTimezone: txEligibility.companyTimezone,
          evaluatedLocalDate: txEligibility.asOfDate,
        },
      }, tx);
    });

    return this.getPeriodById(actor, period.id);
  }

  /**
   * Cancels a DRAFT or PROCESSED payroll period
   */
  static async cancelPeriod(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<PayrollPeriodItem> {
    const period = await prisma.payrollPeriod.findUnique({
      where: { id },
    });

    if (!period || period.companyId !== actor.companyId) {
      const err = new Error('Payroll period not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (period.status === 'POSTED') {
      const err = new Error('Posted payroll period cannot be cancelled.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const updated = await prisma.payrollPeriod.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId || actor.id,
      action: 'PAYROLL_PERIOD_CANCEL',
      entity: 'PayrollPeriod',
      entityId: updated.id,
      correlationId,
      details: { previousStatus: period.status },
    });

    return this.getPeriodById(actor, updated.id);
  }
}
