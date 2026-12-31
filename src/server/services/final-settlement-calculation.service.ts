import {
  FinalSettlementLineType,
  FinalSettlementOutcome,
  FinalSettlementStatus,
} from '@prisma/client';
import { prisma } from '../db/client.js';
import { AuthUser, AccountRootType } from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { AccountingReportService } from './accounting-report.service.js';
import { LeaveService } from './leave.service.js';
import { UnpaidAbsenceService } from './unpaid-absence.service.js';
import {
  PayrollCalculationService,
  formatUtcDateOnly,
  normalizeApplicableSalaryIntervals,
  toUtcDateOnly,
} from './payroll-calculation.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import { computeLedgerSeparationTotals } from '../security/final-settlement-safety.policy.js';
import {
  acquireEmployeeShareLockSafely,
  isCanonicalUuid,
  lockAccountingRowForShare,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

const EFFECTIVE_JOURNAL_STATUSES = ['POSTED', 'REVERSED'] as const;

const IMMUTABLE_SETTLEMENT_STATUSES = new Set<string>([
  FinalSettlementStatus.ACCOUNTS_APPROVED,
  FinalSettlementStatus.POSTED,
  FinalSettlementStatus.SETTLED,
  FinalSettlementStatus.REVERSED,
  FinalSettlementStatus.CANCELLED,
]);

export type SettlementOutcomeClassification = 'POSITIVE' | 'ZERO' | 'NEGATIVE';

export interface SelectedAdvanceRecoveryInput {
  paymentVoucherId: string;
  advanceAllocationId?: string | null;
  recoveryAmount: Decimal | string | number;
  notes?: string | null;
}

export interface OptionalPolicyFlagsInput {
  leaveEncashmentEnabled?: boolean;
  noticePayEnabled?: boolean;
  noticeRecoveryEnabled?: boolean;
  gratuityEnabled?: boolean;
  severanceEnabled?: boolean;
}

export interface CalculateFinalSettlementInput {
  employeeId: string;
  finalSettlementId?: string;
  selectedAdvanceRecoveries?: SelectedAdvanceRecoveryInput[];
  policyFlags?: OptionalPolicyFlagsInput;
  /** Optional explicit calculation timestamp for deterministic testing/reproducibility. */
  calculatedAt?: Date;
}

export interface CalculatedSalaryIntervalSummary {
  revisionId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  appliedStartDate: string;
  appliedEndDate: string;
  days: number;
  monthlyBasicSalary: string;
  monthlyAllowances: string;
  proratedBasicSalary: string;
  proratedAllowances: string;
}

export interface CalculatedAdvanceRecoverySummary {
  paymentVoucherId: string;
  advanceAllocationId: string | null;
  voucherNumber: string;
  voucherDate: string;
  advanceLedgerId: string;
  advanceLedgerName: string;
  advanceLedgerClassification: string | null;
  attributionBasis:
    | 'HEADER_ADVANCE_LEDGER'
    | 'HEADER_PAID_TO_LEDGER'
    | 'LINE_ALLOCATION'
    | 'ADVANCE_ALLOCATION';
  voucherAmountSnapshot: Decimal;
  employeeAttributedAmount: Decimal;
  alreadyRecoveredAmount: Decimal;
  remainingRecoverableBefore: Decimal;
  recoveryAmount: Decimal;
  remainingRecoverableAfter: Decimal;
  notes: string | null;
  formatted: {
    voucherAmountSnapshot: string;
    employeeAttributedAmount: string;
    alreadyRecoveredAmount: string;
    remainingRecoverableBefore: string;
    recoveryAmount: string;
    remainingRecoverableAfter: string;
  };
}

export interface CalculatedLedgerSnapshot {
  ledgerId: string;
  ledgerCode: string | null;
  ledgerName: string;
  groupRootType: AccountRootType;
  paymentClassification: string | null;
  currency: string;
  openingBalance: Decimal;
  openingBalanceType: 'DEBIT' | 'CREDIT';
  effectiveJournalLineCount: number;
  reversedJournalLineCount: number;
  postLastWorkingDateJournalLineCount: number;
  totalDebit: Decimal;
  totalCredit: Decimal;
  normalSide: 'DEBIT' | 'CREDIT';
  /** Balance expressed in the ledger's natural root-type direction. */
  signedNaturalBalance: Decimal;
  /**
   * Economic payable balance from the company-to-employee perspective:
   * totalCredit - totalDebit (including directional opening balance).
   * Positive = company owes employee; Negative = employee owes company / excess paid.
   */
  payableBalance: Decimal;
  formatted: {
    openingBalance: string;
    totalDebit: string;
    totalCredit: string;
    signedNaturalBalance: string;
    payableBalance: string;
  };
}

export interface CalculatedSettlementLine {
  lineNumber: number;
  lineType: FinalSettlementLineType;
  description: string;
  ledgerId: string | null;
  isDeduction: boolean;
  amount: Decimal;
  sourceEntityType: string | null;
  sourceEntityId: string | null;
  metadata?: Record<string, unknown>;
  formattedAmount: string;
}

export interface CalculatedLeaveReconciliation {
  year: number;
  month: number;
  monthlyLeaveAllowance: number;
  monthApprovedDays: number;
  monthlyExcessLeaveDays: number;
  excessLeaveDeduction: Decimal;
  shortHoursDeduction: Decimal;
  shortTimeHours: number;
  extraTimeHours: number;
  incompleteAttendanceCount: number;
  deductionSource: 'LEAVE_SERVICE_RECONCILED';
  doubleDeductionPrevented: true;
  warnings: string[];
  formatted: {
    excessLeaveDeduction: string;
    shortHoursDeduction: string;
    totalLeaveAndAttendanceDeductions: string;
  };
}

export interface CalculatedUnpaidAbsenceVerification {
  totalUnpaidDays: Decimal;
  calendarDaysInPeriod: number;
  clippedLeaveCount: number;
  breakdown: Array<{
    date: string;
    units: string;
    source: 'LEAVE' | 'ATTENDANCE_ABSENT' | 'ATTENDANCE_HALF_DAY';
    notes?: string;
  }>;
  monetaryDeductionApplied: '0.00';
  note: string;
}

export interface FinalSettlementCalculationResult {
  // Identifiers & employment scope (strictly single Employee record; E1/E2/E3 isolated)
  companyId: string;
  branchId: string | null;
  employeeId: string;
  employeeCode: string;
  fullName: string;
  employmentStatus: 'EXITED';
  previousEmployeeId: string | null;
  ledgerId: string;
  currency: string;
  finalSettlementId: string | null;

  // Authoritative date boundaries
  dateOfJoining: string;
  resignationDate: string | null;
  lastWorkingDate: string;
  periodYear: number;
  periodMonth: number;
  periodStartDate: string;
  periodEndDate: string;
  eligibleStartDate: string;
  eligibleEndDate: string;
  calendarDaysInMonth: number;
  eligibleDays: number;
  isFullMonthWorked: boolean;

  // Policy flags (all OFF by default in Phase 5E-B)
  policyFlags: {
    leaveEncashmentEnabled: boolean;
    noticePayEnabled: boolean;
    noticeRecoveryEnabled: boolean;
    gratuityEnabled: boolean;
    severanceEnabled: boolean;
  };

  // Source snapshot vs calculated values separation
  sourceSnapshot: {
    salaryIntervals: CalculatedSalaryIntervalSummary[];
    ledgerSnapshot: CalculatedLedgerSnapshot;
    selectedAdvanceVoucherIds: string[];
    leaveSummarySource: {
      year: number;
      month: number;
      monthlyLeaveAllowance: number;
      monthApprovedDays: number;
      monthlyExcessLeaveDays: number;
      shortTimeHours: number;
      extraTimeHours: number;
      incompleteAttendanceCount: number;
    };
    unpaidAbsenceSummarySource: {
      totalUnpaidDays: string;
      clippedLeaveCount: number;
    };
  };

  // Component calculations (Decimal-only)
  salaryComponents: {
    proratedBasicSalary: Decimal;
    proratedAllowances: Decimal;
    overtimePay: Decimal;
    totalProratedSalary: Decimal;
    formatted: {
      proratedBasicSalary: string;
      proratedAllowances: string;
      overtimePay: string;
      totalProratedSalary: string;
    };
  };
  leaveReconciliation: CalculatedLeaveReconciliation;
  unpaidAbsenceVerification: CalculatedUnpaidAbsenceVerification;
  ledgerSnapshot: CalculatedLedgerSnapshot;
  advanceRecoveries: CalculatedAdvanceRecoverySummary[];
  lines: CalculatedSettlementLine[];

  // Final totals satisfying FinalSettlement CHECK constraints & H-6 ledger separation
  grossEarnings: Decimal;
  totalDeductions: Decimal;
  advanceRecoveryTotal: Decimal;
  /** Signed prior balance on Employee.ledgerId — never re-expensed or re-deducted during F&F posting (H-6). */
  priorLedgerBalanceSnapshot: Decimal;
  /** Newly accrued F&F earnings only (excludes prior positive Employee.ledgerId balance, H-6). */
  newEarningsTotal: Decimal;
  /** Newly accrued F&F deductions only (excludes prior negative Employee.ledgerId balance and advance recoveries, H-6). */
  newDeductionsTotal: Decimal;
  netSettlementAmount: Decimal;
  netPayableAmount: Decimal;
  recoverableInitialAmount: Decimal;
  outcome: SettlementOutcomeClassification;
  dbOutcome: FinalSettlementOutcome;

  formatted: {
    grossEarnings: string;
    totalDeductions: string;
    advanceRecoveryTotal: string;
    priorLedgerBalanceSnapshot: string;
    newEarningsTotal: string;
    newDeductionsTotal: string;
    netSettlementAmount: string;
    netPayableAmount: string;
    recoverableInitialAmount: string;
  };

  warnings: string[];
  calculatedAt: string;
  readOnly: true;
  accountingSideEffects: false;
}

class FinalSettlementCalculationError extends Error {
  statusCode: number;
  errorCode: string;
  code: string;

  constructor(message: string, statusCode: number, errorCode: string) {
    super(message);
    this.name = 'FinalSettlementCalculationError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.code = errorCode;
  }
}

function roundCurrency(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function formatCurrency(value: Decimal): string {
  return roundCurrency(value).toFixed(2);
}

function formatDbAmount(value: Decimal): string {
  return roundCurrency(value).toFixed(4);
}

function isLedgerExclusivelyOwnedByEmployee(
  ledger: any,
  employee: { id: string; ledgerId: string | null }
): boolean {
  if (!ledger || typeof ledger.id !== 'string') return false;
  if (ledger.employeeId && ledger.employeeId !== employee.id) {
    return false;
  }
  return ledger.id === employee.ledgerId || ledger.employeeId === employee.id;
}

function isAdvanceLedgerOwnedByEmployee(ledger: any, employeeId: string): boolean {
  if (!ledger || typeof ledger.id !== 'string') return false;
  return ledger.paymentClassification === 'EMPLOYEE_ADVANCE' && ledger.employeeId === employeeId;
}

function isPooledAdvanceLedger(ledger: any, employeeId: string): boolean {
  if (!ledger) return false;
  if (ledger.paymentClassification !== 'EMPLOYEE_ADVANCE') return false;
  return !ledger.employeeId || ledger.employeeId !== employeeId;
}

function shouldAcquireShareLock(tx: any, companyId: string, id: string): boolean {
  return (
    process.env.NODE_ENV !== 'test' ||
    process.env.COREERP_INTEGRATION_TEST_MODE === 'true' ||
    (isCanonicalUuid(companyId) &&
      isCanonicalUuid(id) &&
      tx !== prisma &&
      typeof tx.$queryRaw === 'function')
  );
}

async function runInReadOnlySnapshot<T>(
  txOverride: any | undefined,
  work: (tx: any) => Promise<T>
): Promise<T> {
  if (txOverride) {
    return work(txOverride);
  }
  const isIsolatedUnitTest =
    process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
  const txFn = (prisma as any).$transaction;
  const canUseTx =
    typeof txFn === 'function' && (!isIsolatedUnitTest || Boolean((txFn as any).mock));
  if (canUseTx) {
    return runWithPgTransactionRetry(() =>
      txFn.call(prisma, async (tx: any) => work(tx), {
        isolationLevel: 'RepeatableRead',
      })
    );
  }
  return work(prisma);
}

/**
 * Pure Read-Only Full & Final (F&F) Settlement Calculation Engine (Phase 5E-B).
 *
 * Guarantees:
 * - Zero database writes, journals, payments, receipts, or settlement status mutations.
 * - Strictly isolated to a single EXITED Employee employment record (E1/E2/E3 independent).
 * - Exact Phase 5D salary interval normalization and calendar-day proration via Decimal.js.
 * - Signed Employee Main Ledger balance read strictly from AccountLedger + effective JournalLines
 *   (POSTED & REVERSED) — never reconstructed by re-summing payslips.
 * - Authoritative LeaveService reconciliation with zero double deduction against UnpaidAbsenceService.
 * - Pooled EMPLOYEE_ADVANCE ledgers are NEVER automatically recovered; only explicit, verified,
 *   individually attributable POSTED PaymentVouchers may be recovered within remaining balance bounds.
 * - Optional policy items (leave encashment, notice pay/recovery, gratuity, severance) are OFF by
 *   default and fail closed when enabled without configured contractual basis.
 * - Supports positive (PAYABLE), zero (ZERO), and negative (RECOVERABLE) outcomes with zero clamping.
 */
export class FinalSettlementCalculationService {
  static async calculate(
    actor: AuthUser,
    input: CalculateFinalSettlementInput,
    txOverride?: any
  ): Promise<FinalSettlementCalculationResult> {
    if (!actor || !actor.companyId) {
      throw new FinalSettlementCalculationError(
        'Authenticated company context is required to calculate final settlements.',
        401,
        'UNAUTHORIZED'
      );
    }

    if (actor.role === 'EMPLOYEE') {
      throw new FinalSettlementCalculationError(
        'Employees cannot calculate final settlements.',
        403,
        'FORBIDDEN'
      );
    }

    BranchScopePolicy.assertCompanyWideOnly(actor, 'calculate employee final settlements');

    if (!input || !input.employeeId || typeof input.employeeId !== 'string') {
      throw new FinalSettlementCalculationError(
        'A valid employeeId is required to calculate final settlement.',
        400,
        'INVALID_EMPLOYEE_ID'
      );
    }

    const calculatedAtDate =
      input.calculatedAt instanceof Date && !isNaN(input.calculatedAt.getTime())
        ? input.calculatedAt
        : new Date();

    // Pre-validate, deduplicate, and deterministically sort selected advance recovery voucher/allocation IDs
    // BEFORE acquiring any database locks so Level-1 PaymentVoucher and Level-2 EmployeeAdvanceAllocation
    // locks always precede Employee and AccountLedger locks (eliminates AB-BA deadlocks).
    const requestedRecoveries = Array.isArray(input.selectedAdvanceRecoveries)
      ? input.selectedAdvanceRecoveries
      : [];
    const seenHeaderVoucherIds = new Set<string>();
    const seenAllocationIds = new Set<string>();
    const normalizedRecoveries: Array<SelectedAdvanceRecoveryInput & { normalizedAllocationId: string | null }> = [];
    for (const req of requestedRecoveries) {
      if (!req || !req.paymentVoucherId || typeof req.paymentVoucherId !== 'string') {
        throw new FinalSettlementCalculationError(
          'Each selected advance recovery must specify a valid paymentVoucherId.',
          400,
          'INVALID_ADVANCE_VOUCHER'
        );
      }
      const trimmedVoucherId = req.paymentVoucherId.trim();
      const rawAllocId =
        typeof req.advanceAllocationId === 'string' && req.advanceAllocationId.trim().length > 0
          ? req.advanceAllocationId.trim()
          : null;
      if (rawAllocId) {
        if (!isCanonicalUuid(rawAllocId)) {
          throw new FinalSettlementCalculationError(
            `Invalid advanceAllocationId '${rawAllocId}': canonical UUID required.`,
            400,
            'INVALID_ADVANCE_ALLOCATION'
          );
        }
        if (seenAllocationIds.has(rawAllocId)) {
          throw new FinalSettlementCalculationError(
            `Duplicate advance recovery selection for allocation '${rawAllocId}'.`,
            400,
            'DUPLICATE_ADVANCE_ALLOCATION'
          );
        }
        seenAllocationIds.add(rawAllocId);
      } else {
        if (seenHeaderVoucherIds.has(trimmedVoucherId)) {
          throw new FinalSettlementCalculationError(
            `Duplicate advance recovery selection for payment voucher '${trimmedVoucherId}'.`,
            400,
            'DUPLICATE_ADVANCE_VOUCHER'
          );
        }
        seenHeaderVoucherIds.add(trimmedVoucherId);
      }
      normalizedRecoveries.push({
        ...req,
        paymentVoucherId: trimmedVoucherId,
        advanceAllocationId: rawAllocId,
        normalizedAllocationId: rawAllocId,
      });
    }
    const sortedRecoveries = normalizedRecoveries
      .slice()
      .sort(
        (a, b) =>
          a.paymentVoucherId.localeCompare(b.paymentVoucherId) ||
          (a.normalizedAllocationId || '').localeCompare(b.normalizedAllocationId || '')
      );
    const uniqueSortedVoucherIds = Array.from(
      new Set(sortedRecoveries.map((r) => r.paymentVoucherId))
    ).sort();
    const uniqueSortedAllocationIds = Array.from(
      new Set(
        sortedRecoveries
          .map((r) => r.normalizedAllocationId)
          .filter((id): id is string => Boolean(id))
      )
    ).sort();

    return runInReadOnlySnapshot(txOverride, async (tx) => {
      const warnings: string[] = [];

      // 1. Optional existing FinalSettlement immutability check & policy-flag inheritance
      let existingSettlement: any = null;
      if (input.finalSettlementId) {
        existingSettlement = await tx.finalSettlement.findFirst({
          where: {
            id: input.finalSettlementId,
            companyId: actor.companyId,
          },
        });
        if (!existingSettlement) {
          throw new FinalSettlementCalculationError(
            `Final settlement '${input.finalSettlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }
        if (existingSettlement.employeeId !== input.employeeId) {
          throw new FinalSettlementCalculationError(
            'Final settlement record does not belong to the requested employee employment record.',
            400,
            'FINAL_SETTLEMENT_EMPLOYEE_MISMATCH'
          );
        }
        if (IMMUTABLE_SETTLEMENT_STATUSES.has(existingSettlement.status)) {
          throw new FinalSettlementCalculationError(
            `Cannot recalculate final settlement in status '${existingSettlement.status}'. Approved, posted, settled, reversed, and cancelled settlements are immutable.`,
            409,
            'FINAL_SETTLEMENT_IMMUTABLE'
          );
        }
      }

      // 2. Enforce optional policy flags (all OFF by default; fail closed if any enabled)
      const policyFlags = {
        leaveEncashmentEnabled: Boolean(
          existingSettlement?.leaveEncashmentEnabled || input.policyFlags?.leaveEncashmentEnabled
        ),
        noticePayEnabled: Boolean(
          existingSettlement?.noticePayEnabled || input.policyFlags?.noticePayEnabled
        ),
        noticeRecoveryEnabled: Boolean(
          existingSettlement?.noticeRecoveryEnabled || input.policyFlags?.noticeRecoveryEnabled
        ),
        gratuityEnabled: Boolean(
          existingSettlement?.gratuityEnabled || input.policyFlags?.gratuityEnabled
        ),
        severanceEnabled: Boolean(input.policyFlags?.severanceEnabled),
      };

      const enabledOptionalPolicies = (
        [
          ['leaveEncashmentEnabled', 'leave encashment'],
          ['noticePayEnabled', 'notice pay'],
          ['noticeRecoveryEnabled', 'notice recovery'],
          ['gratuityEnabled', 'gratuity'],
          ['severanceEnabled', 'statutory severance'],
        ] as const
      )
        .filter(([key]) => policyFlags[key])
        .map(([, label]) => label);

      if (enabledOptionalPolicies.length > 0) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: optional policy component(s) [${enabledOptionalPolicies.join(', ')}] are enabled, but no approved contractual policy basis or formula is configured in CoreERP. Disable these flags or complete policy configuration and approval before calculating.`,
          400,
          'OPTIONAL_POLICY_BASIS_MISSING'
        );
      }

      // 3. Canonical deadlock-free lock order (FOR SHARE only — read-only):
      //    Level 1: PaymentVoucher (sorted UUIDs)            -> matches PaymentVoucherService / AllocationService
      //    Level 2: EmployeeAdvanceAllocation (sorted UUIDs) -> matches EmployeeAdvanceAllocationService
      //    Level 3: Employee                                 -> matches EmployeeService / PayrollService
      //    Level 4: AccountLedger                            -> acquired below after Employee.ledgerId is validated
      for (const voucherId of uniqueSortedVoucherIds) {
        if (shouldAcquireShareLock(tx, actor.companyId, voucherId)) {
          await lockAccountingRowForShare(tx, 'PaymentVoucher', actor.companyId, voucherId);
        }
      }
      for (const allocationId of uniqueSortedAllocationIds) {
        if (shouldAcquireShareLock(tx, actor.companyId, allocationId)) {
          await lockAccountingRowForShare(
            tx,
            'EmployeeAdvanceAllocation',
            actor.companyId,
            allocationId
          );
        }
      }

      await acquireEmployeeShareLockSafely(tx, prisma, actor.companyId, input.employeeId);

      // 4. Load single Employee employment record strictly scoped by companyId
      const employee = await tx.employee.findFirst({
        where: {
          id: input.employeeId,
          companyId: actor.companyId,
        },
        include: {
          company: { select: { id: true, currency: true } },
        },
      });

      if (!employee) {
        throw new FinalSettlementCalculationError(
          `Employee '${input.employeeId}' was not found in this company.`,
          404,
          'EMPLOYEE_NOT_FOUND'
        );
      }

      if (employee.status !== 'EXITED') {
        throw new FinalSettlementCalculationError(
          `Final settlement calculation requires an EXITED employee. Employee ${employee.fullName} (${employee.employeeCode}) currently has status '${employee.status}'.`,
          400,
          'EMPLOYEE_NOT_EXITED'
        );
      }

      // 5. Validate employment date boundaries (fail closed on missing, malformed, invalid calendar, or inverted dates)
      if (!employee.dateOfJoining) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) is missing dateOfJoining.`,
          400,
          'MISSING_EMPLOYMENT_BOUNDARIES'
        );
      }
      if (!employee.lastWorkingDate) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: EXITED employee ${employee.fullName} (${employee.employeeCode}) is missing lastWorkingDate.`,
          400,
          'MISSING_EMPLOYMENT_BOUNDARIES'
        );
      }

      const dateOfJoiningUtc = toUtcDateOnly(employee.dateOfJoining);
      if (isNaN(dateOfJoiningUtc.getTime())) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has an invalid or malformed dateOfJoining.`,
          400,
          'INVALID_EMPLOYMENT_DATE'
        );
      }

      const lastWorkingDateUtc = toUtcDateOnly(employee.lastWorkingDate);
      if (isNaN(lastWorkingDateUtc.getTime())) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has an invalid or malformed lastWorkingDate.`,
          400,
          'INVALID_EMPLOYMENT_DATE'
        );
      }

      if (lastWorkingDateUtc.getTime() < dateOfJoiningUtc.getTime()) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has lastWorkingDate (${formatUtcDateOnly(lastWorkingDateUtc)}) earlier than dateOfJoining (${formatUtcDateOnly(dateOfJoiningUtc)}).`,
          400,
          'INVALID_EMPLOYMENT_BOUNDARIES'
        );
      }

      let resignationDateStr: string | null = null;
      if (employee.resignationDate) {
        const resignationUtc = toUtcDateOnly(employee.resignationDate);
        if (isNaN(resignationUtc.getTime())) {
          throw new FinalSettlementCalculationError(
            `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has an invalid or malformed resignationDate.`,
            400,
            'INVALID_EMPLOYMENT_DATE'
          );
        }
        resignationDateStr = formatUtcDateOnly(resignationUtc);
        if (resignationUtc.getTime() > lastWorkingDateUtc.getTime()) {
          warnings.push(
            `Resignation date (${resignationDateStr}) is later than lastWorkingDate (${formatUtcDateOnly(lastWorkingDateUtc)}). Calculation uses lastWorkingDate as the final eligible employment boundary.`
          );
        }
      }

      // 6. Validate exact Employee.ledgerId (fail closed; never create/backfill/substitute a ledger)
      if (!employee.ledgerId) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: EXITED employee ${employee.fullName} (${employee.employeeCode}) has no linked Employee Main Ledger (ledgerId). Finance must link the employee's individual payable ledger before calculating F&F.`,
          400,
          'EMPLOYEE_LEDGER_MISSING'
        );
      }

      if (shouldAcquireShareLock(tx, actor.companyId, employee.ledgerId)) {
        await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, employee.ledgerId);
      }

      const employeeLedger = await tx.accountLedger.findFirst({
        where: {
          id: employee.ledgerId,
          companyId: actor.companyId,
        },
        include: {
          group: { select: { rootType: true, name: true } },
        },
      });

      if (!employeeLedger) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Linked ledger '${employee.ledgerId}' for employee ${employee.fullName} (${employee.employeeCode}) was not found in this company. Cross-company or missing ledgers are prohibited.`,
          400,
          'EMPLOYEE_LEDGER_COMPANY_MISMATCH'
        );
      }

      if (employeeLedger.employeeId && employeeLedger.employeeId !== employee.id) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Ledger '${employeeLedger.name}' (${employeeLedger.id}) is linked to another employee employment record ('${employeeLedger.employeeId}'), not '${employee.id}'.`,
          400,
          'EMPLOYEE_LEDGER_MISMATCH'
        );
      }

      if (isPooledAdvanceLedger(employeeLedger, employee.id)) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employee.fullName} (${employee.employeeCode}) cannot use a pooled EMPLOYEE_ADVANCE ledger ('${employeeLedger.name}') as their main payable ledger.`,
          400,
          'POOLED_ADVANCE_LEDGER_INVALID'
        );
      }

      const groupRootType: AccountRootType = employeeLedger.group?.rootType;
      if (!groupRootType) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee main ledger '${employeeLedger.name}' is missing its account group rootType classification.`,
          400,
          'EMPLOYEE_LEDGER_INVALID'
        );
      }

      const currency = (employeeLedger.currency || employee.company?.currency || 'USD')
        .trim()
        .toUpperCase();

      // 7. Determine resignation-month calendar period strictly anchored on lastWorkingDate
      const periodYear = lastWorkingDateUtc.getUTCFullYear();
      const periodMonth = lastWorkingDateUtc.getUTCMonth() + 1;
      const periodStartUtc = new Date(Date.UTC(periodYear, periodMonth - 1, 1));
      const periodEndUtc = new Date(Date.UTC(periodYear, periodMonth, 0)); // 28/29/30/31-day exact
      const calendarDaysInMonth = PayrollCalculationService.getCalendarDays(
        periodStartUtc,
        periodEndUtc
      );
      const eligibleStartUtc =
        dateOfJoiningUtc.getTime() > periodStartUtc.getTime() ? dateOfJoiningUtc : periodStartUtc;
      const eligibleEndUtc = lastWorkingDateUtc;
      const eligibleDays = PayrollCalculationService.getCalendarDays(
        eligibleStartUtc,
        eligibleEndUtc
      );
      const isFullMonthWorked = eligibleDays === calendarDaysInMonth;

      const employeeLabel = `${employee.fullName} (${employee.employeeCode})`;

      // 8. Query SalaryRevision strictly for this single employeeId & normalize via Phase 5D engine
      const revisions = await tx.salaryRevision.findMany({
        where: {
          companyId: actor.companyId,
          employeeId: employee.id,
          effectiveFrom: { lte: eligibleEndUtc },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: eligibleStartUtc } }],
        },
        orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });

      const activeIntervals = normalizeApplicableSalaryIntervals({
        revisions: revisions || [],
        eligibleStartUtc,
        eligibleEndUtc,
        employeeLabel,
        contextLabel: 'final settlement',
      });

      if (activeIntervals.length === 0) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employeeLabel} has no active salary revision applicable within [${formatUtcDateOnly(eligibleStartUtc)}, ${formatUtcDateOnly(eligibleEndUtc)}]. Future revisions cannot be used.`,
          400,
          'MISSING_SALARY_REVISION'
        );
      }

      // Ensure no uncovered eligible calendar days remain inside [eligibleStartUtc, eligibleEndUtc]
      const coveredDays = activeIntervals.reduce((acc, item) => acc + item.days, 0);
      if (coveredDays < eligibleDays) {
        throw new FinalSettlementCalculationError(
          `Cannot calculate final settlement: Employee ${employeeLabel} has uncovered salary revision gap(s) within [${formatUtcDateOnly(eligibleStartUtc)}, ${formatUtcDateOnly(eligibleEndUtc)}] (covered ${coveredDays} of ${eligibleDays} eligible calendar days).`,
          400,
          'SALARY_REVISION_GAP'
        );
      }

      // Validate revision salary amounts are non-negative Decimals
      for (const interval of activeIntervals) {
        const basicAmt = AccountingMath.from(interval.rev.fixedSalary);
        const allowAmt = AccountingMath.from((interval.rev as any).allowances || 0);
        if (AccountingMath.lt(basicAmt, 0) || AccountingMath.lt(allowAmt, 0)) {
          throw new FinalSettlementCalculationError(
            `Cannot calculate final settlement: Employee ${employeeLabel} has a salary revision with a negative salary component.`,
            400,
            'INVALID_SALARY_REVISION'
          );
        }
      }

      // Prorate salary components using exact Phase 5D calendar-day formula & ROUND_HALF_UP (2dp)
      let proratedBasicSalary: Decimal;
      let proratedAllowances: Decimal;
      const salaryIntervalsSummary: CalculatedSalaryIntervalSummary[] = [];

      if (activeIntervals.length === 1) {
        const single = activeIntervals[0];
        const prorated = PayrollCalculationService.prorateComponents({
          basicSalary: single.rev.fixedSalary,
          allowances: (single.rev as any).allowances || 0,
          eligibleDays: single.days,
          calendarDays: calendarDaysInMonth,
          decimals: 2,
        });
        proratedBasicSalary = prorated.basicSalary;
        proratedAllowances = prorated.allowances;
        salaryIntervalsSummary.push({
          revisionId: String(single.rev.id ?? ''),
          effectiveFrom: formatUtcDateOnly(toUtcDateOnly(single.rev.effectiveFrom)),
          effectiveTo: single.rev.effectiveTo
            ? formatUtcDateOnly(toUtcDateOnly(single.rev.effectiveTo))
            : null,
          appliedStartDate: formatUtcDateOnly(single.revStart),
          appliedEndDate: formatUtcDateOnly(single.revEnd),
          days: single.days,
          monthlyBasicSalary: formatCurrency(AccountingMath.from(single.rev.fixedSalary)),
          monthlyAllowances: formatCurrency(
            AccountingMath.from((single.rev as any).allowances || 0)
          ),
          proratedBasicSalary: formatCurrency(prorated.basicSalary),
          proratedAllowances: formatCurrency(prorated.allowances),
        });
      } else {
        let weightedBasic = new Decimal(0);
        let weightedAllowances = new Decimal(0);

        for (const interval of activeIntervals) {
          const revBasic = AccountingMath.from(interval.rev.fixedSalary);
          const revAllowances = AccountingMath.from((interval.rev as any).allowances || 0);
          const rawBasicShare = revBasic.times(interval.days).dividedBy(calendarDaysInMonth);
          const rawAllowancesShare = revAllowances
            .times(interval.days)
            .dividedBy(calendarDaysInMonth);
          weightedBasic = weightedBasic.plus(rawBasicShare);
          weightedAllowances = weightedAllowances.plus(rawAllowancesShare);

          salaryIntervalsSummary.push({
            revisionId: String(interval.rev.id ?? ''),
            effectiveFrom: formatUtcDateOnly(toUtcDateOnly(interval.rev.effectiveFrom)),
            effectiveTo: interval.rev.effectiveTo
              ? formatUtcDateOnly(toUtcDateOnly(interval.rev.effectiveTo))
              : null,
            appliedStartDate: formatUtcDateOnly(interval.revStart),
            appliedEndDate: formatUtcDateOnly(interval.revEnd),
            days: interval.days,
            monthlyBasicSalary: formatCurrency(revBasic),
            monthlyAllowances: formatCurrency(revAllowances),
            proratedBasicSalary: formatCurrency(rawBasicShare),
            proratedAllowances: formatCurrency(rawAllowancesShare),
          });
        }

        proratedBasicSalary = roundCurrency(weightedBasic);
        proratedAllowances = roundCurrency(weightedAllowances);
      }

      const overtimePay = new Decimal(0);
      const totalProratedSalary = roundCurrency(proratedBasicSalary.plus(proratedAllowances));

      // 9. Reconcile LeaveService (authoritative monthly excess-leave & short-hours deductions)
      const leaveSummary = await LeaveService.getMonthlyLeaveSummary(
        actor,
        {
          employeeId: employee.id,
          year: periodYear,
          month: periodMonth,
        },
        tx
      );

      if (leaveSummary.financialRedacted) {
        throw new FinalSettlementCalculationError(
          'Cannot calculate final settlement: financial leave deductions are redacted for this actor.',
          403,
          'FINANCIAL_DATA_REDACTED'
        );
      }

      const excessLeaveDeduction = roundCurrency(
        AccountingMath.from(leaveSummary.excessLeaveDeduction || 0)
      );
      const shortHoursDeduction = roundCurrency(
        AccountingMath.from(leaveSummary.shortHoursDeduction || 0)
      );
      const totalLeaveAndAttendanceDeductions = roundCurrency(
        excessLeaveDeduction.plus(shortHoursDeduction)
      );

      if (Array.isArray(leaveSummary.warnings)) {
        for (const w of leaveSummary.warnings) {
          warnings.push(w);
        }
      }

      // 10. Verify unpaid absence breakdown strictly clipped to [dateOfJoining, lastWorkingDate]
      //     (Informational verification only — NEVER double-deducted on top of LeaveService)
      const unpaidAbsenceResult = await UnpaidAbsenceService.calculateEmployeeUnpaidDays({
        companyId: actor.companyId,
        employeeId: employee.id,
        startDate: periodStartUtc,
        endDate: periodEndUtc,
        dateOfJoining: dateOfJoiningUtc,
        lastWorkingDate: lastWorkingDateUtc,
        tx,
      });

      const unpaidAbsenceVerification: CalculatedUnpaidAbsenceVerification = {
        totalUnpaidDays: unpaidAbsenceResult.totalUnpaidDays,
        calendarDaysInPeriod: unpaidAbsenceResult.calendarDaysInPeriod,
        clippedLeaveCount: unpaidAbsenceResult.clippedLeaveCount,
        breakdown: unpaidAbsenceResult.breakdown
          .slice()
          .sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source))
          .map((item) => ({
            date: item.date,
            units: item.units.toFixed(2),
            source: item.source,
            notes: item.notes,
          })),
        monetaryDeductionApplied: '0.00',
        note: 'Unpaid absence days are reconciled for audit verification only; monetary deductions come exclusively from LeaveService to prevent double-deduction of the same calendar dates.',
      };

      if (
        AccountingMath.gt(unpaidAbsenceResult.totalUnpaidDays, 0) &&
        AccountingMath.eq(excessLeaveDeduction, 0) &&
        AccountingMath.eq(shortHoursDeduction, 0)
      ) {
        warnings.push(
          `Detected ${unpaidAbsenceResult.totalUnpaidDays.toFixed(2)} unpaid absence day(s) in [${formatUtcDateOnly(eligibleStartUtc)}, ${formatUtcDateOnly(eligibleEndUtc)}] with 0.00 LeaveService deduction. Finance should verify leave allowance and absence policy classification before approval.`
        );
      }

      // 11. Read signed Employee Main Ledger balance directly from AccountLedger + effective JournalLines
      //     (NEVER reconstruct by re-summing payslips)
      const journalLines = await tx.journalLine.findMany({
        where: {
          companyId: actor.companyId,
          ledgerId: employeeLedger.id,
          journal: {
            companyId: actor.companyId,
            status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
          },
        },
        include: {
          journal: {
            select: {
              id: true,
              companyId: true,
              voucherNumber: true,
              idempotencyKey: true,
              entryDate: true,
              status: true,
              reversalOfId: true,
              createdAt: true,
              payslips: { select: { id: true }, take: 1 },
            },
          },
        },
        orderBy: [
          { journal: { entryDate: 'asc' } },
          { journal: { voucherNumber: 'asc' } },
          { lineNumber: 'asc' },
          { id: 'asc' },
        ],
      });

      const openingBalance = roundCurrency(AccountingMath.from(employeeLedger.openingBalance || 0));
      const openingBalanceType: 'DEBIT' | 'CREDIT' =
        employeeLedger.openingBalanceType === 'CREDIT' ? 'CREDIT' : 'DEBIT';

      let totalDebit = openingBalanceType === 'DEBIT' ? openingBalance : new Decimal(0);
      let totalCredit = openingBalanceType === 'CREDIT' ? openingBalance : new Decimal(0);
      let effectiveJournalLineCount = 0;
      let reversedJournalLineCount = 0;
      let postLastWorkingDateJournalLineCount = 0;
      let resignationMonthPayrollDetected = false;

      for (const jl of journalLines || []) {
        // Defense-in-depth tenant & status verification
        if (jl.companyId && jl.companyId !== actor.companyId) {
          continue;
        }
        if (jl.journal?.companyId && jl.journal.companyId !== actor.companyId) {
          continue;
        }
        if (jl.journal?.status && !EFFECTIVE_JOURNAL_STATUSES.includes(jl.journal.status)) {
          continue;
        }

        const lineDebit = AccountingMath.from(jl.debit || 0);
        const lineCredit = AccountingMath.from(jl.credit || 0);
        totalDebit = totalDebit.plus(lineDebit);
        totalCredit = totalCredit.plus(lineCredit);
        effectiveJournalLineCount += 1;

        if (jl.journal?.status === 'REVERSED') {
          reversedJournalLineCount += 1;
        }
        if (jl.journal?.entryDate) {
          const entryDateUtc = toUtcDateOnly(jl.journal.entryDate);
          if (!isNaN(entryDateUtc.getTime())) {
            if (entryDateUtc.getTime() > lastWorkingDateUtc.getTime()) {
              postLastWorkingDateJournalLineCount += 1;
            }
            const idemKey =
              typeof jl.journal?.idempotencyKey === 'string'
                ? jl.journal.idempotencyKey.trim()
                : '';
            const isPayrollJournal =
              idemKey.startsWith('PAYROLL-') ||
              (Array.isArray(jl.journal?.payslips) && jl.journal.payslips.length > 0);
            if (
              jl.journal?.status === 'POSTED' &&
              isPayrollJournal &&
              !jl.journal?.reversalOfId &&
              entryDateUtc.getTime() >= periodStartUtc.getTime() &&
              entryDateUtc.getTime() <= periodEndUtc.getTime()
            ) {
              resignationMonthPayrollDetected = true;
            }
          }
        }
      }

      totalDebit = roundCurrency(totalDebit);
      totalCredit = roundCurrency(totalCredit);

      const isNormalDebit = AccountingReportService.isNormalDebit(groupRootType);
      const normalSide: 'DEBIT' | 'CREDIT' = isNormalDebit ? 'DEBIT' : 'CREDIT';
      const signedNaturalBalance = roundCurrency(
        isNormalDebit ? totalDebit.minus(totalCredit) : totalCredit.minus(totalDebit)
      );
      // Company-to-employee payable perspective: CREDIT > DEBIT => company owes employee (+)
      const payableBalance = roundCurrency(totalCredit.minus(totalDebit));

      if (postLastWorkingDateJournalLineCount > 0) {
        warnings.push(
          `Employee main ledger contains ${postLastWorkingDateJournalLineCount} effective journal line(s) posted after lastWorkingDate (${formatUtcDateOnly(lastWorkingDateUtc)}). Finance should verify these entries before approval.`
        );
      }

      if (resignationMonthPayrollDetected) {
        warnings.push(
          `Detected POSTED PAYROLL journal entry on employee main ledger within the resignation month (${periodYear}-${String(periodMonth).padStart(2, '0')}). Confirm resignation-month payroll is not double-accrued.`
        );
      }

      const ledgerSnapshot: CalculatedLedgerSnapshot = {
        ledgerId: employeeLedger.id,
        ledgerCode: employeeLedger.code ?? null,
        ledgerName: employeeLedger.name,
        groupRootType,
        paymentClassification: employeeLedger.paymentClassification ?? null,
        currency,
        openingBalance,
        openingBalanceType,
        effectiveJournalLineCount,
        reversedJournalLineCount,
        postLastWorkingDateJournalLineCount,
        totalDebit,
        totalCredit,
        normalSide,
        signedNaturalBalance,
        payableBalance,
        formatted: {
          openingBalance: formatCurrency(openingBalance),
          totalDebit: formatCurrency(totalDebit),
          totalCredit: formatCurrency(totalCredit),
          signedNaturalBalance: formatCurrency(signedNaturalBalance),
          payableBalance: formatCurrency(payableBalance),
        },
      };

      // 12. Validate explicit Finance-selected PaymentVoucher advance recoveries
      //     (Pooled EMPLOYEE_ADVANCE ledgers are NEVER automatically recovered.
      //      PaymentVoucher FOR SHARE locks were already acquired in Level-1 order above.)
      const advanceRecoveries: CalculatedAdvanceRecoverySummary[] = [];

      if (sortedRecoveries.length > 0) {
        if (typeof tx.paymentVoucher?.findFirst !== 'function') {
          throw new FinalSettlementCalculationError(
            'PaymentVoucher repository is unavailable to validate selected advance recoveries.',
            500,
            'ADVANCE_VALIDATION_UNAVAILABLE'
          );
        }
        if (typeof tx.finalSettlementAdvanceRecovery?.findMany !== 'function') {
          throw new FinalSettlementCalculationError(
            'FinalSettlementAdvanceRecovery repository is unavailable to verify prior recoveries.',
            500,
            'ADVANCE_VALIDATION_UNAVAILABLE'
          );
        }

        for (const req of sortedRecoveries) {
          let requestedAmount: Decimal;
          try {
            requestedAmount = roundCurrency(AccountingMath.from(req.recoveryAmount));
          } catch {
            throw new FinalSettlementCalculationError(
              `Invalid recovery amount supplied for payment voucher '${req.paymentVoucherId}'.`,
              400,
              'INVALID_ADVANCE_RECOVERY_AMOUNT'
            );
          }

          if (!requestedAmount.isFinite() || AccountingMath.lte(requestedAmount, 0)) {
            throw new FinalSettlementCalculationError(
              `Advance recovery amount for payment voucher '${req.paymentVoucherId}' must be strictly greater than zero.`,
              400,
              'INVALID_ADVANCE_RECOVERY_AMOUNT'
            );
          }

          const voucher = await tx.paymentVoucher.findFirst({
            where: {
              id: req.paymentVoucherId,
              companyId: actor.companyId,
            },
            include: {
              paidToLedger: {
                select: {
                  id: true,
                  name: true,
                  employeeId: true,
                  paymentClassification: true,
                },
              },
              advanceLedger: {
                select: {
                  id: true,
                  name: true,
                  employeeId: true,
                  paymentClassification: true,
                },
              },
              lines: {
                include: {
                  ledger: {
                    select: {
                      id: true,
                      name: true,
                      employeeId: true,
                      paymentClassification: true,
                    },
                  },
                  advanceLedger: {
                    select: {
                      id: true,
                      name: true,
                      employeeId: true,
                      paymentClassification: true,
                    },
                  },
                },
                orderBy: [{ lineNumber: 'asc' }, { id: 'asc' }],
              },
            },
          });

          if (!voucher) {
            throw new FinalSettlementCalculationError(
              `Selected advance payment voucher '${req.paymentVoucherId}' was not found in this company.`,
              404,
              'ADVANCE_VOUCHER_NOT_FOUND'
            );
          }

          if (voucher.status !== 'POSTED') {
            throw new FinalSettlementCalculationError(
              `Selected advance payment voucher '${voucher.voucherNumber}' is in status '${voucher.status}'. Only POSTED payment vouchers may be recovered in F&F.`,
              400,
              'ADVANCE_VOUCHER_NOT_POSTED'
            );
          }

          const voucherAmountSnapshot = roundCurrency(AccountingMath.from(voucher.amount));
          if (AccountingMath.lte(voucherAmountSnapshot, 0)) {
            throw new FinalSettlementCalculationError(
              `Selected advance payment voucher '${voucher.voucherNumber}' has a non-positive amount.`,
              400,
              'INVALID_ADVANCE_VOUCHER'
            );
          }

          // Reject ordinary SALARY_EMPLOYEE payouts unconditionally as advance recovery
          if (voucher.category === 'SALARY_EMPLOYEE') {
            throw new FinalSettlementCalculationError(
              `Cannot recover payment voucher '${voucher.voucherNumber}': ordinary SALARY_EMPLOYEE payment vouchers cannot be recovered as salary advances in F&F.`,
              400,
              'SALARY_VOUCHER_NOT_ADVANCE'
            );
          }

          const isAdvanceCategory = voucher.category === 'EMPLOYEE_ADVANCE';
          if (voucher.currency && voucher.currency.toUpperCase() !== currency.toUpperCase()) {
            throw new FinalSettlementCalculationError(
              `Currency mismatch: Payment voucher '${voucher.voucherNumber}' currency (${voucher.currency}) does not match Final Settlement currency (${currency}).`,
              400,
              'CURRENCY_MISMATCH'
            );
          }

          const voucherDateUtc = toUtcDateOnly(voucher.voucherDate);
          const voucherDateStr = isNaN(voucherDateUtc.getTime())
            ? String(voucher.voucherDate)
            : formatUtcDateOnly(voucherDateUtc);

          // Phase 5E-C2-B: Explicit EmployeeAdvanceAllocation attribution path (supports pooled
          // EMPLOYEE_ADVANCE ledgers cleanly via approved allocation records).
          if (req.normalizedAllocationId) {
            if (typeof tx.employeeAdvanceAllocation?.findFirst !== 'function') {
              throw new FinalSettlementCalculationError(
                'EmployeeAdvanceAllocation repository is unavailable to validate selected advance allocation.',
                500,
                'ADVANCE_VALIDATION_UNAVAILABLE'
              );
            }

            const allocation = await tx.employeeAdvanceAllocation.findFirst({
              where: {
                id: req.normalizedAllocationId,
                companyId: actor.companyId,
              },
              include: {
                advanceLedger: {
                  select: {
                    id: true,
                    companyId: true,
                    name: true,
                    employeeId: true,
                    paymentClassification: true,
                    isActive: true,
                    currency: true,
                  },
                },
              },
            });

            if (!allocation) {
              throw new FinalSettlementCalculationError(
                `Selected advance allocation '${req.normalizedAllocationId}' was not found in this company.`,
                404,
                'ADVANCE_ALLOCATION_NOT_FOUND'
              );
            }

            if (allocation.paymentVoucherId !== voucher.id) {
              throw new FinalSettlementCalculationError(
                `Advance allocation '${allocation.id}' does not belong to payment voucher '${voucher.voucherNumber}'.`,
                400,
                'ADVANCE_ALLOCATION_VOUCHER_MISMATCH'
              );
            }

            if (allocation.employeeId !== employee.id) {
              throw new FinalSettlementCalculationError(
                `Advance allocation '${allocation.id}' does not belong to employee ${employeeLabel}.`,
                400,
                'ADVANCE_ALLOCATION_EMPLOYEE_MISMATCH'
              );
            }

            if (
              allocation.status !== 'APPROVED' &&
              allocation.status !== 'PARTIALLY_RECOVERED'
            ) {
              throw new FinalSettlementCalculationError(
                `Advance allocation '${allocation.id}' in status '${allocation.status}' is not eligible for recovery. Only APPROVED or PARTIALLY_RECOVERED allocations may be recovered.`,
                409,
                'ALLOCATION_NOT_RECOVERABLE'
              );
            }

            if (
              allocation.currency &&
              allocation.currency.toUpperCase() !== currency.toUpperCase()
            ) {
              throw new FinalSettlementCalculationError(
                `Currency mismatch: Advance allocation '${allocation.id}' currency (${allocation.currency}) does not match Final Settlement currency (${currency}).`,
                400,
                'CURRENCY_MISMATCH'
              );
            }

            const advLedger = allocation.advanceLedger;
            if (
              !advLedger ||
              advLedger.paymentClassification !== 'EMPLOYEE_ADVANCE' ||
              advLedger.isActive === false
            ) {
              throw new FinalSettlementCalculationError(
                `Advance allocation '${allocation.id}' does not reference an active EMPLOYEE_ADVANCE ledger.`,
                400,
                'INVALID_ADVANCE_LEDGER'
              );
            }

            if (advLedger.currency && advLedger.currency.toUpperCase() !== currency.toUpperCase()) {
              throw new FinalSettlementCalculationError(
                `Currency mismatch: Advance ledger '${advLedger.name}' currency (${advLedger.currency}) does not match Final Settlement currency (${currency}).`,
                400,
                'CURRENCY_MISMATCH'
              );
            }

            const allocatedAmount = roundCurrency(AccountingMath.from(allocation.allocatedAmount));
            const alreadyAppliedRecovered = roundCurrency(
              AccountingMath.from(allocation.recoveredAmount || 0)
            );
            const allocationRemaining = roundCurrency(
              AccountingMath.from(allocation.remainingAmount)
            );

            // Also reserve against any OTHER unposted active settlements referencing this allocation
            const otherPendingAllocRecoveries = await tx.finalSettlementAdvanceRecovery.findMany({
              where: {
                companyId: actor.companyId,
                advanceAllocationId: allocation.id,
                ...(input.finalSettlementId
                  ? { finalSettlementId: { not: input.finalSettlementId } }
                  : {}),
                finalSettlement: {
                  status: {
                    in: [
                      FinalSettlementStatus.DRAFT,
                      FinalSettlementStatus.CALCULATED,
                      FinalSettlementStatus.ACCOUNTS_APPROVED,
                    ],
                  },
                },
              },
              select: {
                recoveryAmount: true,
              },
            });

            let pendingReservedAmount = new Decimal(0);
            for (const pr of otherPendingAllocRecoveries || []) {
              pendingReservedAmount = pendingReservedAmount.plus(
                AccountingMath.from(pr.recoveryAmount || 0)
              );
            }
            pendingReservedAmount = roundCurrency(pendingReservedAmount);

            const effectiveRemainingBefore = roundCurrency(
              allocationRemaining.minus(pendingReservedAmount)
            );

            if (
              AccountingMath.gt(requestedAmount, voucherAmountSnapshot) ||
              AccountingMath.gt(requestedAmount, effectiveRemainingBefore)
            ) {
              throw new FinalSettlementCalculationError(
                `Advance recovery (${formatCurrency(requestedAmount)}) for allocation '${allocation.id}' exceeds remaining recoverable allocation balance (${formatCurrency(Decimal.max(0, effectiveRemainingBefore))}).`,
                400,
                'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE'
              );
            }

            const remainingRecoverableAfter = roundCurrency(
              effectiveRemainingBefore.minus(requestedAmount)
            );

            advanceRecoveries.push({
              paymentVoucherId: voucher.id,
              advanceAllocationId: allocation.id,
              voucherNumber: voucher.voucherNumber,
              voucherDate: voucherDateStr,
              advanceLedgerId: advLedger.id,
              advanceLedgerName: advLedger.name,
              advanceLedgerClassification: advLedger.paymentClassification ?? null,
              attributionBasis: 'ADVANCE_ALLOCATION',
              voucherAmountSnapshot,
              employeeAttributedAmount: allocatedAmount,
              alreadyRecoveredAmount: roundCurrency(
                alreadyAppliedRecovered.plus(pendingReservedAmount)
              ),
              remainingRecoverableBefore: effectiveRemainingBefore,
              recoveryAmount: requestedAmount,
              remainingRecoverableAfter,
              notes: req.notes?.trim() || null,
              formatted: {
                voucherAmountSnapshot: formatCurrency(voucherAmountSnapshot),
                employeeAttributedAmount: formatCurrency(allocatedAmount),
                alreadyRecoveredAmount: formatCurrency(
                  roundCurrency(alreadyAppliedRecovered.plus(pendingReservedAmount))
                ),
                remainingRecoverableBefore: formatCurrency(effectiveRemainingBefore),
                recoveryAmount: formatCurrency(requestedAmount),
                remainingRecoverableAfter: formatCurrency(remainingRecoverableAfter),
              },
            });
            continue;
          }

          // Strict attribution: reject pooled EMPLOYEE_ADVANCE ledgers, cross-employee vouchers,
          // and non-advance vouchers where advance intent cannot be proven from category or ledger classification.
          let employeeAttributedAmount = new Decimal(0);
          let resolvedAdvanceLedger: any = null;
          let attributionBasis: CalculatedAdvanceRecoverySummary['attributionBasis'] | null = null;
          let sawPooledAdvance = false;
          let sawOwnedNonAdvance = false;

          const lines = Array.isArray(voucher.lines) ? voucher.lines : [];
          if (lines.length > 0) {
            for (const line of lines) {
              const advLed = line.advanceLedger;
              const mainLed = line.ledger;
              if (
                isPooledAdvanceLedger(advLed, employee.id) ||
                isPooledAdvanceLedger(mainLed, employee.id)
              ) {
                sawPooledAdvance = true;
                continue;
              }
              const advClassifiedOwned = isAdvanceLedgerOwnedByEmployee(advLed, employee.id);
              const mainClassifiedOwned = isAdvanceLedgerOwnedByEmployee(mainLed, employee.id);
              const advOwned = isLedgerExclusivelyOwnedByEmployee(advLed, employee);
              const mainOwned = isLedgerExclusivelyOwnedByEmployee(mainLed, employee);

              if (
                advClassifiedOwned ||
                mainClassifiedOwned ||
                (isAdvanceCategory && (advOwned || mainOwned))
              ) {
                employeeAttributedAmount = employeeAttributedAmount.plus(
                  AccountingMath.from(line.amount || 0)
                );
                if (!resolvedAdvanceLedger) {
                  resolvedAdvanceLedger = advClassifiedOwned
                    ? advLed
                    : mainClassifiedOwned
                    ? mainLed
                    : advOwned
                    ? advLed
                    : mainLed;
                }
                attributionBasis = 'LINE_ALLOCATION';
              } else if (advOwned || mainOwned) {
                sawOwnedNonAdvance = true;
              }
            }
          } else {
            const headerAdv = voucher.advanceLedger;
            const headerPaidTo = voucher.paidToLedger;

            if (
              isPooledAdvanceLedger(headerAdv, employee.id) ||
              isPooledAdvanceLedger(headerPaidTo, employee.id)
            ) {
              sawPooledAdvance = true;
            } else if (isAdvanceLedgerOwnedByEmployee(headerAdv, employee.id)) {
              employeeAttributedAmount = voucherAmountSnapshot;
              resolvedAdvanceLedger = headerAdv;
              attributionBasis = 'HEADER_ADVANCE_LEDGER';
            } else if (isAdvanceLedgerOwnedByEmployee(headerPaidTo, employee.id)) {
              employeeAttributedAmount = voucherAmountSnapshot;
              resolvedAdvanceLedger = headerPaidTo;
              attributionBasis = 'HEADER_PAID_TO_LEDGER';
            } else if (isAdvanceCategory && isLedgerExclusivelyOwnedByEmployee(headerAdv, employee)) {
              employeeAttributedAmount = voucherAmountSnapshot;
              resolvedAdvanceLedger = headerAdv;
              attributionBasis = 'HEADER_ADVANCE_LEDGER';
            } else if (isAdvanceCategory && isLedgerExclusivelyOwnedByEmployee(headerPaidTo, employee)) {
              employeeAttributedAmount = voucherAmountSnapshot;
              resolvedAdvanceLedger = headerPaidTo;
              attributionBasis = 'HEADER_PAID_TO_LEDGER';
            } else if (
              isLedgerExclusivelyOwnedByEmployee(headerAdv, employee) ||
              isLedgerExclusivelyOwnedByEmployee(headerPaidTo, employee)
            ) {
              sawOwnedNonAdvance = true;
            }
          }

          employeeAttributedAmount = roundCurrency(employeeAttributedAmount);

          if (sawPooledAdvance && AccountingMath.lte(employeeAttributedAmount, 0)) {
            throw new FinalSettlementCalculationError(
              `Cannot recover payment voucher '${voucher.voucherNumber}': voucher references a pooled EMPLOYEE_ADVANCE ledger without individual employee attribution. Pooled advance ledgers must never be automatically recovered in F&F.`,
              400,
              'POOLED_ADVANCE_NOT_RECOVERABLE'
            );
          }

          if (sawOwnedNonAdvance && AccountingMath.lte(employeeAttributedAmount, 0)) {
            throw new FinalSettlementCalculationError(
              `Cannot recover payment voucher '${voucher.voucherNumber}': voucher category '${voucher.category}' and linked ledger classification do not prove salary advance intent. Advance recovery cannot be inferred solely from employee ledger ownership.`,
              400,
              'ADVANCE_INTENT_NOT_PROVEN'
            );
          }

          if (
            !resolvedAdvanceLedger ||
            !attributionBasis ||
            AccountingMath.lte(employeeAttributedAmount, 0)
          ) {
            throw new FinalSettlementCalculationError(
              `Cannot recover payment voucher '${voucher.voucherNumber}': voucher cannot be verified as belonging exclusively to employee ${employeeLabel}.`,
              400,
              'ADVANCE_VOUCHER_EMPLOYEE_MISMATCH'
            );
          }

          // Check existing active recoveries scoped strictly to (company, employee, advanceLedgerId, paymentVoucherId)
          // so another employee's recovery on a multi-employee voucher never reduces this employee's allocation.
          const priorEmployeeRecoveries = await tx.finalSettlementAdvanceRecovery.findMany({
            where: {
              companyId: actor.companyId,
              paymentVoucherId: voucher.id,
              advanceLedgerId: resolvedAdvanceLedger.id,
              ...(input.finalSettlementId
                ? { finalSettlementId: { not: input.finalSettlementId } }
                : {}),
              finalSettlement: {
                employeeId: employee.id,
                status: {
                  notIn: [FinalSettlementStatus.CANCELLED, FinalSettlementStatus.REVERSED],
                },
              },
            },
            select: {
              recoveryAmount: true,
              finalSettlementId: true,
              advanceLedgerId: true,
            },
          });

          let alreadyRecoveredAmount = new Decimal(0);
          for (const pr of priorEmployeeRecoveries || []) {
            alreadyRecoveredAmount = alreadyRecoveredAmount.plus(
              AccountingMath.from(pr.recoveryAmount || 0)
            );
          }
          alreadyRecoveredAmount = roundCurrency(alreadyRecoveredAmount);

          // Voucher-total guard across ALL active settlements referencing this paymentVoucherId
          const priorAllVoucherRecoveries = await tx.finalSettlementAdvanceRecovery.findMany({
            where: {
              companyId: actor.companyId,
              paymentVoucherId: voucher.id,
              ...(input.finalSettlementId
                ? { finalSettlementId: { not: input.finalSettlementId } }
                : {}),
              finalSettlement: {
                status: {
                  notIn: [FinalSettlementStatus.CANCELLED, FinalSettlementStatus.REVERSED],
                },
              },
            },
            select: {
              recoveryAmount: true,
              finalSettlementId: true,
              advanceLedgerId: true,
            },
          });

          let alreadyRecoveredVoucherTotal = new Decimal(0);
          for (const pr of priorAllVoucherRecoveries || []) {
            alreadyRecoveredVoucherTotal = alreadyRecoveredVoucherTotal.plus(
              AccountingMath.from(pr.recoveryAmount || 0)
            );
          }
          alreadyRecoveredVoucherTotal = roundCurrency(alreadyRecoveredVoucherTotal);

          const remainingByEmployeeAllocation = roundCurrency(
            employeeAttributedAmount.minus(alreadyRecoveredAmount)
          );
          const remainingByVoucherTotal = roundCurrency(
            voucherAmountSnapshot.minus(alreadyRecoveredVoucherTotal)
          );
          const remainingRecoverableBefore = Decimal.min(
            remainingByEmployeeAllocation,
            remainingByVoucherTotal
          );

          if (AccountingMath.gt(requestedAmount, voucherAmountSnapshot)) {
            throw new FinalSettlementCalculationError(
              `Advance recovery (${formatCurrency(requestedAmount)}) for voucher '${voucher.voucherNumber}' exceeds voucher amount (${formatCurrency(voucherAmountSnapshot)}).`,
              400,
              'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE'
            );
          }

          if (AccountingMath.gt(requestedAmount, remainingByEmployeeAllocation)) {
            throw new FinalSettlementCalculationError(
              `Advance recovery (${formatCurrency(requestedAmount)}) for voucher '${voucher.voucherNumber}' exceeds remaining employee-allocated recoverable balance (${formatCurrency(Decimal.max(0, remainingByEmployeeAllocation))}). Already recovered for this employee/ledger: ${formatCurrency(alreadyRecoveredAmount)}.`,
              400,
              'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE'
            );
          }

          if (AccountingMath.gt(requestedAmount, remainingByVoucherTotal)) {
            throw new FinalSettlementCalculationError(
              `Advance recovery (${formatCurrency(requestedAmount)}) for voucher '${voucher.voucherNumber}' exceeds remaining total voucher balance (${formatCurrency(Decimal.max(0, remainingByVoucherTotal))}). Already recovered across voucher: ${formatCurrency(alreadyRecoveredVoucherTotal)}.`,
              400,
              'ADVANCE_RECOVERY_EXCEEDS_AVAILABLE'
            );
          }

          const remainingRecoverableAfter = roundCurrency(
            remainingRecoverableBefore.minus(requestedAmount)
          );

          advanceRecoveries.push({
            paymentVoucherId: voucher.id,
            advanceAllocationId: null,
            voucherNumber: voucher.voucherNumber,
            voucherDate: voucherDateStr,
            advanceLedgerId: resolvedAdvanceLedger.id,
            advanceLedgerName: resolvedAdvanceLedger.name,
            advanceLedgerClassification: resolvedAdvanceLedger.paymentClassification ?? null,
            attributionBasis,
            voucherAmountSnapshot,
            employeeAttributedAmount,
            alreadyRecoveredAmount,
            remainingRecoverableBefore,
            recoveryAmount: requestedAmount,
            remainingRecoverableAfter,
            notes: req.notes?.trim() || null,
            formatted: {
              voucherAmountSnapshot: formatCurrency(voucherAmountSnapshot),
              employeeAttributedAmount: formatCurrency(employeeAttributedAmount),
              alreadyRecoveredAmount: formatCurrency(alreadyRecoveredAmount),
              remainingRecoverableBefore: formatCurrency(remainingRecoverableBefore),
              recoveryAmount: formatCurrency(requestedAmount),
              remainingRecoverableAfter: formatCurrency(remainingRecoverableAfter),
            },
          });
        }
      }

      // 13. Build deterministic itemized lines (every line amount strictly > 0 per DB CHECK constraint)
      const lines: CalculatedSettlementLine[] = [];
      let nextLineNumber = 1;
      const pushLine = (entry: Omit<CalculatedSettlementLine, 'lineNumber' | 'formattedAmount'>) => {
        const rounded = roundCurrency(entry.amount);
        if (AccountingMath.lte(rounded, 0)) return;
        lines.push({
          ...entry,
          lineNumber: nextLineNumber++,
          amount: rounded,
          formattedAmount: formatCurrency(rounded),
        });
      };

      // Earnings: prorated salary & allowances
      pushLine({
        lineType: FinalSettlementLineType.PRORATED_SALARY,
        description: `Prorated salary for ${periodYear}-${String(periodMonth).padStart(2, '0')} (${eligibleDays}/${calendarDaysInMonth} calendar days)`,
        ledgerId: employeeLedger.id,
        isDeduction: false,
        amount: proratedBasicSalary,
        sourceEntityType: 'EMPLOYEE',
        sourceEntityId: employee.id,
        metadata: {
          periodStartDate: formatUtcDateOnly(eligibleStartUtc),
          periodEndDate: formatUtcDateOnly(eligibleEndUtc),
          eligibleDays,
          calendarDaysInMonth,
          intervalCount: salaryIntervalsSummary.length,
        },
      });

      pushLine({
        lineType: FinalSettlementLineType.EARNING_ALLOWANCE,
        description: `Prorated allowances for ${periodYear}-${String(periodMonth).padStart(2, '0')} (${eligibleDays}/${calendarDaysInMonth} calendar days)`,
        ledgerId: employeeLedger.id,
        isDeduction: false,
        amount: proratedAllowances,
        sourceEntityType: 'EMPLOYEE',
        sourceEntityId: employee.id,
      });

      // Prior signed Employee Main Ledger balance (source of truth from AccountLedger + JournalLines)
      if (AccountingMath.gt(payableBalance, 0)) {
        pushLine({
          lineType: FinalSettlementLineType.OTHER_EARNING,
          description: `Prior unpaid payable balance from Employee Main Ledger (${employeeLedger.name})`,
          ledgerId: employeeLedger.id,
          isDeduction: false,
          amount: payableBalance,
          sourceEntityType: 'ACCOUNT_LEDGER',
          sourceEntityId: employeeLedger.id,
          metadata: {
            openingBalance: formatCurrency(openingBalance),
            openingBalanceType,
            totalDebit: formatCurrency(totalDebit),
            totalCredit: formatCurrency(totalCredit),
            signedNaturalBalance: formatCurrency(signedNaturalBalance),
          },
        });
      }

      // Deductions: authoritative LeaveService reconciliation (no double deduction)
      pushLine({
        lineType: FinalSettlementLineType.UNPAID_LEAVE_DEDUCTION,
        description: `Excess / unpaid leave deduction for ${periodYear}-${String(periodMonth).padStart(2, '0')} (${leaveSummary.monthlyExcessLeaveDays ?? 0} excess day(s))`,
        ledgerId: employeeLedger.id,
        isDeduction: true,
        amount: excessLeaveDeduction,
        sourceEntityType: 'EMPLOYEE',
        sourceEntityId: employee.id,
        metadata: {
          monthlyLeaveAllowance: leaveSummary.monthlyLeaveAllowance ?? 0,
          monthApprovedDays: leaveSummary.monthApprovedDays ?? 0,
          monthlyExcessLeaveDays: leaveSummary.monthlyExcessLeaveDays ?? 0,
        },
      });

      pushLine({
        lineType: FinalSettlementLineType.ABSENCE_DEDUCTION,
        description: `Short-hours / attendance deduction for ${periodYear}-${String(periodMonth).padStart(2, '0')} (${leaveSummary.shortTimeHours ?? 0}h short)`,
        ledgerId: employeeLedger.id,
        isDeduction: true,
        amount: shortHoursDeduction,
        sourceEntityType: 'EMPLOYEE',
        sourceEntityId: employee.id,
        metadata: {
          shortTimeHours: leaveSummary.shortTimeHours ?? 0,
          extraTimeHoursInformationalOnly: leaveSummary.extraTimeHours ?? 0,
        },
      });

      // Negative prior signed Employee Main Ledger balance (employee owes company / excess paid)
      if (AccountingMath.lt(payableBalance, 0)) {
        pushLine({
          lineType: FinalSettlementLineType.OTHER_DEDUCTION,
          description: `Prior excess paid / debit balance from Employee Main Ledger (${employeeLedger.name})`,
          ledgerId: employeeLedger.id,
          isDeduction: true,
          amount: payableBalance.abs(),
          sourceEntityType: 'ACCOUNT_LEDGER',
          sourceEntityId: employeeLedger.id,
          metadata: {
            openingBalance: formatCurrency(openingBalance),
            openingBalanceType,
            totalDebit: formatCurrency(totalDebit),
            totalCredit: formatCurrency(totalCredit),
            signedNaturalBalance: formatCurrency(signedNaturalBalance),
          },
        });
      }

      // Explicit selected voucher-level advance recoveries (tracked separately in advanceRecoveryTotal)
      for (const adv of advanceRecoveries) {
        pushLine({
          lineType: FinalSettlementLineType.ADVANCE_RECOVERY,
          description: adv.advanceAllocationId
            ? `Explicit advance recovery from Payment Voucher ${adv.voucherNumber} (Allocation ${adv.advanceAllocationId})`
            : `Explicit advance recovery from Payment Voucher ${adv.voucherNumber}`,
          ledgerId: adv.advanceLedgerId,
          isDeduction: true,
          amount: adv.recoveryAmount,
          sourceEntityType: adv.advanceAllocationId ? 'EMPLOYEE_ADVANCE_ALLOCATION' : 'PAYMENT_VOUCHER',
          sourceEntityId: adv.advanceAllocationId ?? adv.paymentVoucherId,
          metadata: {
            voucherNumber: adv.voucherNumber,
            voucherDate: adv.voucherDate,
            paymentVoucherId: adv.paymentVoucherId,
            advanceAllocationId: adv.advanceAllocationId,
            attributionBasis: adv.attributionBasis,
            voucherAmountSnapshot: adv.formatted.voucherAmountSnapshot,
            alreadyRecoveredAmount: adv.formatted.alreadyRecoveredAmount,
          },
        });
      }

      // 14. Exact totals, H-6 Employee Ledger Separation, and outcome classification (NO clamping)
      const separated = computeLedgerSeparationTotals({
        lines,
        priorLedgerBalanceSnapshot: payableBalance,
        decimals: 2,
      });

      const grossEarnings = separated.grossEarnings;
      const totalDeductions = separated.totalDeductions;
      const advanceRecoveryTotal = separated.advanceRecoveryTotal;
      const priorLedgerBalanceSnapshot = separated.priorLedgerBalanceSnapshot;
      const newEarningsTotal = separated.newEarningsTotal;
      const newDeductionsTotal = separated.newDeductionsTotal;
      const netSettlementAmount = separated.netSettlementAmount;

      let outcome: SettlementOutcomeClassification;
      let dbOutcome: FinalSettlementOutcome;
      let netPayableAmount: Decimal;
      let recoverableInitialAmount: Decimal;

      if (AccountingMath.gt(netSettlementAmount, 0)) {
        outcome = 'POSITIVE';
        dbOutcome = FinalSettlementOutcome.PAYABLE;
        netPayableAmount = netSettlementAmount;
        recoverableInitialAmount = new Decimal(0);
      } else if (AccountingMath.lt(netSettlementAmount, 0)) {
        outcome = 'NEGATIVE';
        dbOutcome = FinalSettlementOutcome.RECOVERABLE;
        netPayableAmount = new Decimal(0);
        recoverableInitialAmount = netSettlementAmount.abs();
      } else {
        outcome = 'ZERO';
        dbOutcome = FinalSettlementOutcome.ZERO;
        netPayableAmount = new Decimal(0);
        recoverableInitialAmount = new Decimal(0);
      }

      // Defense-in-depth parity assertion matching FinalSettlement_net_math_chk
      const mathCheck = grossEarnings.minus(totalDeductions).minus(advanceRecoveryTotal);
      if (!mathCheck.equals(netSettlementAmount)) {
        throw new FinalSettlementCalculationError(
          `Internal final settlement math invariant failure: ${formatDbAmount(mathCheck)} !== ${formatDbAmount(netSettlementAmount)}.`,
          500,
          'SETTLEMENT_MATH_INVARIANT_FAILED'
        );
      }

      const sortedWarnings = Array.from(new Set(warnings)).sort((a, b) => a.localeCompare(b));

      return {
        companyId: actor.companyId,
        branchId: employee.branchId ?? null,
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        fullName: employee.fullName,
        employmentStatus: 'EXITED',
        previousEmployeeId: employee.previousEmployeeId ?? null,
        ledgerId: employeeLedger.id,
        currency,
        finalSettlementId: existingSettlement?.id ?? null,

        dateOfJoining: formatUtcDateOnly(dateOfJoiningUtc),
        resignationDate: resignationDateStr,
        lastWorkingDate: formatUtcDateOnly(lastWorkingDateUtc),
        periodYear,
        periodMonth,
        periodStartDate: formatUtcDateOnly(periodStartUtc),
        periodEndDate: formatUtcDateOnly(periodEndUtc),
        eligibleStartDate: formatUtcDateOnly(eligibleStartUtc),
        eligibleEndDate: formatUtcDateOnly(eligibleEndUtc),
        calendarDaysInMonth,
        eligibleDays,
        isFullMonthWorked,

        policyFlags,

        sourceSnapshot: {
          salaryIntervals: salaryIntervalsSummary,
          ledgerSnapshot,
          selectedAdvanceVoucherIds: advanceRecoveries.map((a) => a.paymentVoucherId),
          leaveSummarySource: {
            year: periodYear,
            month: periodMonth,
            monthlyLeaveAllowance: leaveSummary.monthlyLeaveAllowance ?? 0,
            monthApprovedDays: leaveSummary.monthApprovedDays ?? 0,
            monthlyExcessLeaveDays: leaveSummary.monthlyExcessLeaveDays ?? 0,
            shortTimeHours: leaveSummary.shortTimeHours ?? 0,
            extraTimeHours: leaveSummary.extraTimeHours ?? 0,
            incompleteAttendanceCount: leaveSummary.incompleteAttendanceCount ?? 0,
          },
          unpaidAbsenceSummarySource: {
            totalUnpaidDays: unpaidAbsenceResult.totalUnpaidDays.toFixed(2),
            clippedLeaveCount: unpaidAbsenceResult.clippedLeaveCount,
          },
        },

        salaryComponents: {
          proratedBasicSalary,
          proratedAllowances,
          overtimePay,
          totalProratedSalary,
          formatted: {
            proratedBasicSalary: formatCurrency(proratedBasicSalary),
            proratedAllowances: formatCurrency(proratedAllowances),
            overtimePay: formatCurrency(overtimePay),
            totalProratedSalary: formatCurrency(totalProratedSalary),
          },
        },

        leaveReconciliation: {
          year: periodYear,
          month: periodMonth,
          monthlyLeaveAllowance: leaveSummary.monthlyLeaveAllowance ?? 0,
          monthApprovedDays: leaveSummary.monthApprovedDays ?? 0,
          monthlyExcessLeaveDays: leaveSummary.monthlyExcessLeaveDays ?? 0,
          excessLeaveDeduction,
          shortHoursDeduction,
          shortTimeHours: leaveSummary.shortTimeHours ?? 0,
          extraTimeHours: leaveSummary.extraTimeHours ?? 0,
          incompleteAttendanceCount: leaveSummary.incompleteAttendanceCount ?? 0,
          deductionSource: 'LEAVE_SERVICE_RECONCILED',
          doubleDeductionPrevented: true,
          warnings: Array.isArray(leaveSummary.warnings) ? [...leaveSummary.warnings] : [],
          formatted: {
            excessLeaveDeduction: formatCurrency(excessLeaveDeduction),
            shortHoursDeduction: formatCurrency(shortHoursDeduction),
            totalLeaveAndAttendanceDeductions: formatCurrency(totalLeaveAndAttendanceDeductions),
          },
        },

        unpaidAbsenceVerification,
        ledgerSnapshot,
        advanceRecoveries,
        lines,

        grossEarnings,
        totalDeductions,
        advanceRecoveryTotal,
        priorLedgerBalanceSnapshot,
        newEarningsTotal,
        newDeductionsTotal,
        netSettlementAmount,
        netPayableAmount,
        recoverableInitialAmount,
        outcome,
        dbOutcome,

        formatted: {
          grossEarnings: formatCurrency(grossEarnings),
          totalDeductions: formatCurrency(totalDeductions),
          advanceRecoveryTotal: formatCurrency(advanceRecoveryTotal),
          priorLedgerBalanceSnapshot: formatCurrency(priorLedgerBalanceSnapshot),
          newEarningsTotal: formatCurrency(newEarningsTotal),
          newDeductionsTotal: formatCurrency(newDeductionsTotal),
          netSettlementAmount: formatCurrency(netSettlementAmount),
          netPayableAmount: formatCurrency(netPayableAmount),
          recoverableInitialAmount: formatCurrency(recoverableInitialAmount),
        },

        warnings: sortedWarnings,
        calculatedAt: calculatedAtDate.toISOString(),
        readOnly: true,
        accountingSideEffects: false,
      };
    });
  }
}
