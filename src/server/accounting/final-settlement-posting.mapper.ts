import { FinalSettlementLineType, FinalSettlementOutcome } from '@prisma/client';
import { AccountingMath, Decimal } from './decimal-math.js';
import { AccountRootType, PaymentLedgerClassification } from '../../shared/types.js';
import { assertLedgerBalanceSeparationInvariant } from '../security/final-settlement-safety.policy.js';

export const FINAL_SETTLEMENT_RECOVERABLE_LEDGER_SETTING_KEY =
  'FINAL_SETTLEMENT_RECOVERABLE_LEDGER_ID';
export const PAYROLL_EXPENSE_LEDGER_SETTING_KEY = 'PAYROLL_EXPENSE_LEDGER_ID';
export const PAYROLL_DEDUCTIONS_LEDGER_SETTING_KEY = 'PAYROLL_DEDUCTIONS_LEDGER_ID';

export class FinalSettlementPostingMapperError extends Error {
  statusCode: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'FINAL_SETTLEMENT_POSTING_MAPPING_ERROR',
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'FinalSettlementPostingMapperError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface PostingLedgerDescriptor {
  id: string;
  companyId: string;
  name: string;
  code?: string | null;
  currency: string;
  isActive: boolean;
  employeeId?: string | null;
  paymentClassification?: PaymentLedgerClassification | string | null;
  rootType: AccountRootType | string;
}

export interface PostingSettlementHeaderInput {
  id: string;
  companyId: string;
  settlementNumber: string;
  employeeId: string;
  currency: string;
  outcome: FinalSettlementOutcome | string;
  priorLedgerBalanceSnapshot: Decimal | string | number;
  newEarningsTotal: Decimal | string | number;
  newDeductionsTotal: Decimal | string | number;
  grossEarnings: Decimal | string | number;
  totalDeductions: Decimal | string | number;
  advanceRecoveryTotal: Decimal | string | number;
  netSettlementAmount: Decimal | string | number;
  netPayableAmount: Decimal | string | number;
  recoverableInitialAmount: Decimal | string | number;
  employeePayableLedgerId: string | null;
}

export interface PostingSettlementLineInput {
  lineNumber: number;
  lineType: FinalSettlementLineType | string;
  description: string;
  ledgerId: string | null;
  isDeduction: boolean;
  amount: Decimal | string | number;
  sourceEntityType: string | null;
  sourceEntityId: string | null;
}

export interface PostingAdvanceRecoveryInput {
  id?: string;
  paymentVoucherId: string;
  voucherNumber?: string | null;
  advanceAllocationId?: string | null;
  advanceLedgerId: string;
  recoveryAmount: Decimal | string | number;
}

export interface MappedFinalSettlementJournalLine {
  ledgerId: string;
  debit: string;
  credit: string;
  description: string;
}

export type FinalSettlementPostingMode =
  | 'PURE_ZERO_NO_JOURNAL'
  | 'PRIOR_BALANCE_ONLY_PAYABLE_NO_JOURNAL'
  | 'JOURNAL_POSTING';

export interface FinalSettlementPostingPlan {
  mode: FinalSettlementPostingMode;
  targetStatus: 'SETTLED' | 'POSTED';
  requiresJournal: boolean;
  journalLines: MappedFinalSettlementJournalLine[];
  totalDebit: Decimal;
  totalCredit: Decimal;
  expectedEmployeeLedgerClosingBalance: Decimal;
  recoverableLedgerIdToPersist: string | null;
}

const SUPPORTED_NEW_EARNING_TYPES = new Set<string>([
  FinalSettlementLineType.PRORATED_SALARY,
  FinalSettlementLineType.EARNING_ALLOWANCE,
]);

const SUPPORTED_NEW_DEDUCTION_TYPES = new Set<string>([
  FinalSettlementLineType.UNPAID_LEAVE_DEDUCTION,
  FinalSettlementLineType.ABSENCE_DEDUCTION,
]);

function round4(value: Decimal): Decimal {
  return value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
}

function normalizeCurrency(code: string | null | undefined): string {
  return (code || '').trim().toUpperCase();
}

function assertLedgerTenantAndCurrency(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  expectedCurrency: string,
  roleLabel: string,
  errorCode: string
): asserts ledger is PostingLedgerDescriptor {
  if (!ledger || ledger.companyId !== companyId) {
    throw new FinalSettlementPostingMapperError(
      `${roleLabel} ledger is missing or does not belong to this company.`,
      400,
      errorCode
    );
  }
  if (!ledger.isActive) {
    throw new FinalSettlementPostingMapperError(
      `${roleLabel} ledger "${ledger.name}" is inactive and cannot be used for Final Settlement posting.`,
      400,
      errorCode
    );
  }
  if (normalizeCurrency(ledger.currency) !== normalizeCurrency(expectedCurrency)) {
    throw new FinalSettlementPostingMapperError(
      `Currency mismatch: ${roleLabel} ledger "${ledger.name}" currency (${ledger.currency}) does not match Final Settlement currency (${expectedCurrency}).`,
      400,
      'CURRENCY_MISMATCH',
      {
        roleLabel,
        ledgerId: ledger.id,
        ledgerCurrency: ledger.currency,
        settlementCurrency: expectedCurrency,
      }
    );
  }
}

/**
 * Pure predicate matching PostgreSQL `FinalSettlement_posted_journal_chk` pure-ZERO branch:
 * genuinely zero-activity ZERO settlement transitions directly to SETTLED with no GL journal.
 */
export function isPureZeroFinalSettlement(settlement: {
  outcome: string;
  priorLedgerBalanceSnapshot: Decimal | string | number;
  grossEarnings: Decimal | string | number;
  totalDeductions: Decimal | string | number;
  advanceRecoveryTotal: Decimal | string | number;
  newEarningsTotal: Decimal | string | number;
  newDeductionsTotal: Decimal | string | number;
  netSettlementAmount: Decimal | string | number;
  netPayableAmount: Decimal | string | number;
  recoverableInitialAmount: Decimal | string | number;
}): boolean {
  return (
    settlement.outcome === FinalSettlementOutcome.ZERO &&
    AccountingMath.isZero(AccountingMath.from(settlement.priorLedgerBalanceSnapshot)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.grossEarnings)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.totalDeductions)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.advanceRecoveryTotal)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.newEarningsTotal)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.newDeductionsTotal)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.netSettlementAmount)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.netPayableAmount)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.recoverableInitialAmount))
  );
}

/**
 * Pure predicate matching Phase 5E-C2-B `FinalSettlement_posted_journal_chk` prior-balance-only
 * PAYABLE branch: positive balance already sits on Employee Main Ledger with zero new earnings,
 * zero new deductions, and zero advance recoveries -> transitions to POSTED with NO new GL journal.
 */
export function isPriorBalanceOnlyPayableSettlement(settlement: {
  outcome: string;
  priorLedgerBalanceSnapshot: Decimal | string | number;
  grossEarnings: Decimal | string | number;
  totalDeductions: Decimal | string | number;
  advanceRecoveryTotal: Decimal | string | number;
  newEarningsTotal: Decimal | string | number;
  newDeductionsTotal: Decimal | string | number;
  netSettlementAmount: Decimal | string | number;
  netPayableAmount: Decimal | string | number;
  recoverableInitialAmount: Decimal | string | number;
}): boolean {
  const prior = AccountingMath.from(settlement.priorLedgerBalanceSnapshot);
  return (
    settlement.outcome === FinalSettlementOutcome.PAYABLE &&
    AccountingMath.gt(prior, 0) &&
    AccountingMath.isZero(AccountingMath.from(settlement.newEarningsTotal)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.newDeductionsTotal)) &&
    AccountingMath.isZero(AccountingMath.from(settlement.advanceRecoveryTotal)) &&
    AccountingMath.from(settlement.grossEarnings).equals(prior) &&
    AccountingMath.isZero(AccountingMath.from(settlement.totalDeductions)) &&
    AccountingMath.from(settlement.netSettlementAmount).equals(prior) &&
    AccountingMath.from(settlement.netPayableAmount).equals(prior) &&
    AccountingMath.isZero(AccountingMath.from(settlement.recoverableInitialAmount))
  );
}

/**
 * Validates Payroll Expense ledger for Final Settlement posting (mirrors PayrollService).
 */
export function validateFinalSettlementPayrollExpenseLedger(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  expectedCurrency: string
): asserts ledger is PostingLedgerDescriptor {
  assertLedgerTenantAndCurrency(
    ledger,
    companyId,
    expectedCurrency,
    'Payroll Expense',
    'INVALID_PAYROLL_EXPENSE_LEDGER'
  );
  if (ledger.rootType !== 'EXPENSE') {
    throw new FinalSettlementPostingMapperError(
      `Payroll Expense ledger "${ledger.name}" must belong to an EXPENSE account group (found ${ledger.rootType}).`,
      400,
      'INVALID_PAYROLL_EXPENSE_LEDGER'
    );
  }
  if (ledger.employeeId) {
    throw new FinalSettlementPostingMapperError(
      `Cannot use employee subledger "${ledger.name}" as the Payroll Expense ledger.`,
      400,
      'INVALID_PAYROLL_EXPENSE_LEDGER'
    );
  }
  if ((ledger.paymentClassification ?? null) !== null) {
    throw new FinalSettlementPostingMapperError(
      `Payroll Expense ledger "${ledger.name}" cannot carry Payment Voucher classification "${ledger.paymentClassification}". Use a dedicated unclassified Payroll Expense ledger.`,
      400,
      'PAYROLL_EXPENSE_CLASSIFICATION_CONFLICT'
    );
  }
}

/**
 * Validates optional Payroll Deductions ledger for Final Settlement posting (mirrors PayrollService).
 */
export function validateFinalSettlementDeductionsLedger(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  expectedCurrency: string
): asserts ledger is PostingLedgerDescriptor {
  assertLedgerTenantAndCurrency(
    ledger,
    companyId,
    expectedCurrency,
    'Payroll Deductions',
    'INVALID_PAYROLL_DEDUCTIONS_LEDGER'
  );
  if (ledger.rootType !== 'EXPENSE' && ledger.rootType !== 'LIABILITY') {
    throw new FinalSettlementPostingMapperError(
      `Payroll Deductions ledger "${ledger.name}" must belong to an EXPENSE or LIABILITY account group (found ${ledger.rootType}).`,
      400,
      'INVALID_PAYROLL_DEDUCTIONS_LEDGER'
    );
  }
  if (ledger.employeeId) {
    throw new FinalSettlementPostingMapperError(
      `Cannot use individual employee subledger "${ledger.name}" as the Payroll Deductions ledger.`,
      400,
      'PAYROLL_DEDUCTIONS_EMPLOYEE_SUBLEDGER_FORBIDDEN'
    );
  }
  const classification = ledger.paymentClassification ?? null;
  if (
    (ledger.rootType === 'EXPENSE' && classification !== null) ||
    (ledger.rootType === 'LIABILITY' &&
      classification !== null &&
      classification !== 'OTHER_PAYABLE')
  ) {
    throw new FinalSettlementPostingMapperError(
      `Payroll Deductions ledger "${ledger.name}" has incompatible paymentClassification "${classification}".`,
      400,
      'PAYROLL_DEDUCTIONS_CLASSIFICATION_CONFLICT'
    );
  }
}

/**
 * Validates the Employee Main Payable Ledger (`LIABILITY`, `EMPLOYEE_PAYABLE`, owned by employee).
 */
export function validateFinalSettlementEmployeePayableLedger(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  employeeId: string,
  expectedCurrency: string
): asserts ledger is PostingLedgerDescriptor {
  assertLedgerTenantAndCurrency(
    ledger,
    companyId,
    expectedCurrency,
    'Employee Payable',
    'INVALID_EMPLOYEE_PAYABLE_LEDGER'
  );
  if (ledger.rootType !== 'LIABILITY') {
    throw new FinalSettlementPostingMapperError(
      `Employee Main Ledger "${ledger.name}" must belong to a LIABILITY account group (found ${ledger.rootType}).`,
      400,
      'INVALID_EMPLOYEE_PAYABLE_LEDGER'
    );
  }
  if (ledger.employeeId !== employeeId) {
    throw new FinalSettlementPostingMapperError(
      `Employee Main Ledger "${ledger.name}" does not belong exclusively to the settlement employee.`,
      400,
      'INVALID_EMPLOYEE_PAYABLE_LEDGER'
    );
  }
  if (ledger.paymentClassification !== 'EMPLOYEE_PAYABLE') {
    throw new FinalSettlementPostingMapperError(
      `Employee Main Ledger "${ledger.name}" must be classified as EMPLOYEE_PAYABLE (found ${ledger.paymentClassification ?? 'NONE'}).`,
      400,
      'INVALID_EMPLOYEE_PAYABLE_LEDGER'
    );
  }
}

/**
 * Validates the Company-level Employee Recoverable Control Ledger (`ASSET`, `EMPLOYEE_RECOVERABLE`, unlinked).
 */
export function validateFinalSettlementRecoverableLedger(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  expectedCurrency: string
): asserts ledger is PostingLedgerDescriptor {
  assertLedgerTenantAndCurrency(
    ledger,
    companyId,
    expectedCurrency,
    'Employee Recoverable',
    'INVALID_EMPLOYEE_RECOVERABLE_LEDGER'
  );
  if (ledger.rootType !== 'ASSET') {
    throw new FinalSettlementPostingMapperError(
      `Employee Recoverable ledger "${ledger.name}" must belong to an ASSET account group (found ${ledger.rootType}).`,
      400,
      'INVALID_EMPLOYEE_RECOVERABLE_LEDGER'
    );
  }
  if (ledger.paymentClassification !== 'EMPLOYEE_RECOVERABLE') {
    throw new FinalSettlementPostingMapperError(
      `Employee Recoverable ledger "${ledger.name}" must be classified as EMPLOYEE_RECOVERABLE (found ${ledger.paymentClassification ?? 'NONE'}).`,
      400,
      'INVALID_EMPLOYEE_RECOVERABLE_LEDGER'
    );
  }
  if (ledger.employeeId) {
    throw new FinalSettlementPostingMapperError(
      `Employee Recoverable ledger "${ledger.name}" must be a company-level control asset ledger (employeeId must be null).`,
      400,
      'INVALID_EMPLOYEE_RECOVERABLE_LEDGER'
    );
  }
}

/**
 * Validates an Advance Asset Ledger referenced by a FinalSettlementAdvanceRecovery row.
 */
export function validateFinalSettlementAdvanceLedger(
  ledger: PostingLedgerDescriptor | null | undefined,
  companyId: string,
  employeeId: string,
  expectedCurrency: string,
  hasAdvanceAllocation: boolean
): asserts ledger is PostingLedgerDescriptor {
  assertLedgerTenantAndCurrency(
    ledger,
    companyId,
    expectedCurrency,
    'Employee Advance',
    'INVALID_ADVANCE_LEDGER'
  );
  if (ledger.rootType !== 'ASSET') {
    throw new FinalSettlementPostingMapperError(
      `Employee Advance ledger "${ledger.name}" must belong to an ASSET account group (found ${ledger.rootType}).`,
      400,
      'INVALID_ADVANCE_LEDGER'
    );
  }
  if (ledger.paymentClassification !== 'EMPLOYEE_ADVANCE') {
    throw new FinalSettlementPostingMapperError(
      `Employee Advance ledger "${ledger.name}" must be classified as EMPLOYEE_ADVANCE (found ${ledger.paymentClassification ?? 'NONE'}).`,
      400,
      'INVALID_ADVANCE_LEDGER'
    );
  }
  if (ledger.employeeId && ledger.employeeId !== employeeId) {
    throw new FinalSettlementPostingMapperError(
      `Employee Advance ledger "${ledger.name}" belongs to another employee and cannot be credited in this Final Settlement.`,
      400,
      'ADVANCE_LEDGER_EMPLOYEE_MISMATCH'
    );
  }
  if (!ledger.employeeId && !hasAdvanceAllocation) {
    throw new FinalSettlementPostingMapperError(
      `Pooled Employee Advance ledger "${ledger.name}" cannot be recovered without an explicit approved EmployeeAdvanceAllocation.`,
      400,
      'POOLED_ADVANCE_ALLOCATION_REQUIRED'
    );
  }
}

/**
 * Pure, deterministic Phase 5E-C2-B accounting posting mapper.
 *
 * Enforces:
 * - H-6 Employee Ledger Separation (never re-expenses or re-deducts prior ledger balances).
 * - Fail-closed rejection of unsupported optional line types (LEAVE_ENCASHMENT, NOTICE_PAY,
 *   GRATUITY, NOTICE_RECOVERY, OVERTIME, EXPENSE_REIMBURSEMENT, manual OTHER_EARNING/DEDUCTION).
 * - Exact Debits === Credits verification.
 * - Exact closing balance verification on Employee Main Ledger:
 *     • PAYABLE     -> netPayableAmount
 *     • RECOVERABLE -> 0.0000 (with recoverableInitialAmount debited to EMPLOYEE_RECOVERABLE)
 *     • ZERO        -> 0.0000
 * - Pure ZERO -> targetStatus = SETTLED, requiresJournal = false.
 * - Prior-balance-only PAYABLE -> targetStatus = POSTED, requiresJournal = false.
 * - Activity-offsetting ZERO -> targetStatus = POSTED, requiresJournal = true.
 */
export function buildFinalSettlementPostingPlan(params: {
  settlement: PostingSettlementHeaderInput;
  lines: PostingSettlementLineInput[];
  advanceRecoveries: PostingAdvanceRecoveryInput[];
  employeePayableLedger: PostingLedgerDescriptor;
  payrollExpenseLedger?: PostingLedgerDescriptor | null;
  deductionsLedger?: PostingLedgerDescriptor | null;
  recoverableLedger?: PostingLedgerDescriptor | null;
  advanceLedgersById?: Map<string, PostingLedgerDescriptor>;
}): FinalSettlementPostingPlan {
  const { settlement, lines, advanceRecoveries } = params;

  // 1. Validate H-6 separation math invariants first
  assertLedgerBalanceSeparationInvariant({
    priorLedgerBalanceSnapshot: settlement.priorLedgerBalanceSnapshot,
    newEarningsTotal: settlement.newEarningsTotal,
    newDeductionsTotal: settlement.newDeductionsTotal,
    grossEarnings: settlement.grossEarnings,
    totalDeductions: settlement.totalDeductions,
    advanceRecoveryTotal: settlement.advanceRecoveryTotal,
    netSettlementAmount: settlement.netSettlementAmount,
    decimals: 4,
  });

  // 2. Always validate Employee Main Payable Ledger (same company, active, matching currency, owned)
  validateFinalSettlementEmployeePayableLedger(
    params.employeePayableLedger,
    settlement.companyId,
    settlement.employeeId,
    settlement.currency
  );
  if (
    settlement.employeePayableLedgerId &&
    settlement.employeePayableLedgerId !== params.employeePayableLedger.id
  ) {
    throw new FinalSettlementPostingMapperError(
      'Provided Employee Payable ledger does not match settlement.employeePayableLedgerId.',
      400,
      'INVALID_EMPLOYEE_PAYABLE_LEDGER'
    );
  }

  const prior = round4(AccountingMath.from(settlement.priorLedgerBalanceSnapshot));
  const newEarningsTotal = round4(AccountingMath.from(settlement.newEarningsTotal));
  const newDeductionsTotal = round4(AccountingMath.from(settlement.newDeductionsTotal));
  const advanceRecoveryTotal = round4(AccountingMath.from(settlement.advanceRecoveryTotal));
  const netSettlementAmount = round4(AccountingMath.from(settlement.netSettlementAmount));
  const netPayableAmount = round4(AccountingMath.from(settlement.netPayableAmount));
  const recoverableInitialAmount = round4(AccountingMath.from(settlement.recoverableInitialAmount));

  // Verify outcome <-> sign consistency
  if (
    (settlement.outcome === FinalSettlementOutcome.PAYABLE &&
      (!AccountingMath.gt(netSettlementAmount, 0) ||
        !netPayableAmount.equals(netSettlementAmount) ||
        !AccountingMath.isZero(recoverableInitialAmount))) ||
    (settlement.outcome === FinalSettlementOutcome.RECOVERABLE &&
      (!AccountingMath.lt(netSettlementAmount, 0) ||
        !AccountingMath.isZero(netPayableAmount) ||
        !recoverableInitialAmount.equals(netSettlementAmount.abs()))) ||
    (settlement.outcome === FinalSettlementOutcome.ZERO &&
      (!AccountingMath.isZero(netSettlementAmount) ||
        !AccountingMath.isZero(netPayableAmount) ||
        !AccountingMath.isZero(recoverableInitialAmount)))
  ) {
    throw new FinalSettlementPostingMapperError(
      `Settlement outcome '${settlement.outcome}' is inconsistent with netSettlementAmount (${netSettlementAmount.toFixed(4)}).`,
      400,
      'SETTLEMENT_OUTCOME_MISMATCH'
    );
  }

  // 3. Classify & strictly validate every settlement line (fail closed on unsupported line types)
  const sortedLines = [...lines].sort((a, b) => a.lineNumber - b.lineNumber);
  const newEarningLines: Array<{ line: PostingSettlementLineInput; amount: Decimal }> = [];
  const newDeductionLines: Array<{ line: PostingSettlementLineInput; amount: Decimal }> = [];
  let sumNewEarnings = new Decimal(0);
  let sumNewDeductions = new Decimal(0);
  let sumAdvanceLines = new Decimal(0);
  let sumPriorCreditLines = new Decimal(0);
  let sumPriorDebitLines = new Decimal(0);

  for (const line of sortedLines) {
    const amount = round4(AccountingMath.from(line.amount));
    if (!AccountingMath.gt(amount, 0)) {
      throw new FinalSettlementPostingMapperError(
        `Settlement line #${line.lineNumber} (${line.lineType}) must have a strictly positive amount.`,
        400,
        'INVALID_SETTLEMENT_LINE_AMOUNT'
      );
    }

    if (line.lineType === FinalSettlementLineType.ADVANCE_RECOVERY) {
      if (!line.isDeduction) {
        throw new FinalSettlementPostingMapperError(
          `Settlement line #${line.lineNumber}: ADVANCE_RECOVERY must be marked as a deduction.`,
          400,
          'INVALID_SETTLEMENT_LINE_DIRECTION'
        );
      }
      sumAdvanceLines = round4(sumAdvanceLines.plus(amount));
      continue;
    }

    if (
      line.lineType === FinalSettlementLineType.OTHER_EARNING ||
      line.lineType === FinalSettlementLineType.OTHER_DEDUCTION
    ) {
      if (line.sourceEntityType !== 'ACCOUNT_LEDGER') {
        throw new FinalSettlementPostingMapperError(
          `Unsupported settlement line type '${line.lineType}' without ACCOUNT_LEDGER source on line #${line.lineNumber}. Manual other earnings/deductions have no approved GL mapping in Phase 5E-C2-B.`,
          400,
          'UNSUPPORTED_SETTLEMENT_LINE_TYPE',
          { lineNumber: line.lineNumber, lineType: line.lineType, sourceEntityType: line.sourceEntityType }
        );
      }
      if (line.lineType === FinalSettlementLineType.OTHER_EARNING) {
        if (line.isDeduction) {
          throw new FinalSettlementPostingMapperError(
            `Settlement line #${line.lineNumber}: OTHER_EARNING cannot be marked as a deduction.`,
            400,
            'INVALID_SETTLEMENT_LINE_DIRECTION'
          );
        }
        sumPriorCreditLines = round4(sumPriorCreditLines.plus(amount));
      } else {
        if (!line.isDeduction) {
          throw new FinalSettlementPostingMapperError(
            `Settlement line #${line.lineNumber}: OTHER_DEDUCTION must be marked as a deduction.`,
            400,
            'INVALID_SETTLEMENT_LINE_DIRECTION'
          );
        }
        sumPriorDebitLines = round4(sumPriorDebitLines.plus(amount));
      }
      continue;
    }

    if (SUPPORTED_NEW_EARNING_TYPES.has(line.lineType)) {
      if (line.isDeduction) {
        throw new FinalSettlementPostingMapperError(
          `Settlement line #${line.lineNumber}: earning line type '${line.lineType}' cannot be marked as a deduction.`,
          400,
          'INVALID_SETTLEMENT_LINE_DIRECTION'
        );
      }
      newEarningLines.push({ line, amount });
      sumNewEarnings = round4(sumNewEarnings.plus(amount));
      continue;
    }

    if (SUPPORTED_NEW_DEDUCTION_TYPES.has(line.lineType)) {
      if (!line.isDeduction) {
        throw new FinalSettlementPostingMapperError(
          `Settlement line #${line.lineNumber}: deduction line type '${line.lineType}' must be marked as a deduction.`,
          400,
          'INVALID_SETTLEMENT_LINE_DIRECTION'
        );
      }
      newDeductionLines.push({ line, amount });
      sumNewDeductions = round4(sumNewDeductions.plus(amount));
      continue;
    }

    throw new FinalSettlementPostingMapperError(
      `Unsupported settlement line type '${line.lineType}' on line #${line.lineNumber}. No approved GL posting account mapping exists for this component.`,
      400,
      'UNSUPPORTED_SETTLEMENT_LINE_TYPE',
      { lineNumber: line.lineNumber, lineType: line.lineType }
    );
  }

  // Reconcile line totals against H-6 header buckets
  const expectedPriorCredit = AccountingMath.gt(prior, 0) ? prior : new Decimal(0);
  const expectedPriorDebit = AccountingMath.lt(prior, 0) ? prior.abs() : new Decimal(0);

  if (
    !sumPriorCreditLines.equals(expectedPriorCredit) ||
    !sumPriorDebitLines.equals(expectedPriorDebit)
  ) {
    throw new FinalSettlementPostingMapperError(
      'H-6 line reconciliation failed: ACCOUNT_LEDGER snapshot lines do not match priorLedgerBalanceSnapshot.',
      400,
      'LEDGER_SEPARATION_INVARIANT_FAILED'
    );
  }

  if (!sumNewEarnings.equals(newEarningsTotal)) {
    throw new FinalSettlementPostingMapperError(
      `New earnings lines total (${sumNewEarnings.toFixed(4)}) does not match header newEarningsTotal (${newEarningsTotal.toFixed(4)}).`,
      400,
      'SETTLEMENT_LINES_TOTAL_MISMATCH'
    );
  }

  if (!sumNewDeductions.equals(newDeductionsTotal)) {
    throw new FinalSettlementPostingMapperError(
      `New deductions lines total (${sumNewDeductions.toFixed(4)}) does not match header newDeductionsTotal (${newDeductionsTotal.toFixed(4)}).`,
      400,
      'SETTLEMENT_LINES_TOTAL_MISMATCH'
    );
  }

  if (!sumAdvanceLines.equals(advanceRecoveryTotal)) {
    throw new FinalSettlementPostingMapperError(
      `Advance recovery lines total (${sumAdvanceLines.toFixed(4)}) does not match header advanceRecoveryTotal (${advanceRecoveryTotal.toFixed(4)}).`,
      400,
      'SETTLEMENT_LINES_TOTAL_MISMATCH'
    );
  }

  let sumAdvanceRecoveries = new Decimal(0);
  for (const rec of advanceRecoveries) {
    const amt = round4(AccountingMath.from(rec.recoveryAmount));
    if (!AccountingMath.gt(amt, 0)) {
      throw new FinalSettlementPostingMapperError(
        `Advance recovery record for voucher '${rec.paymentVoucherId}' must have a strictly positive amount.`,
        400,
        'INVALID_ADVANCE_RECOVERY_AMOUNT'
      );
    }
    sumAdvanceRecoveries = round4(sumAdvanceRecoveries.plus(amt));
  }
  if (!sumAdvanceRecoveries.equals(advanceRecoveryTotal)) {
    throw new FinalSettlementPostingMapperError(
      `Persisted FinalSettlementAdvanceRecovery total (${sumAdvanceRecoveries.toFixed(4)}) does not match advanceRecoveryTotal (${advanceRecoveryTotal.toFixed(4)}).`,
      400,
      'ADVANCE_RECOVERY_TOTAL_MISMATCH'
    );
  }

  // 4. Handle approved no-journal cases:
  //    a) Pure ZERO -> transitions directly to SETTLED, zero GL journal
  if (isPureZeroFinalSettlement(settlement)) {
    if (advanceRecoveries.length > 0 || newEarningLines.length > 0 || newDeductionLines.length > 0) {
      throw new FinalSettlementPostingMapperError(
        'Pure ZERO settlement cannot contain earnings, deductions, or advance recoveries.',
        400,
        'INVALID_PURE_ZERO_SETTLEMENT'
      );
    }
    return {
      mode: 'PURE_ZERO_NO_JOURNAL',
      targetStatus: 'SETTLED',
      requiresJournal: false,
      journalLines: [],
      totalDebit: new Decimal(0),
      totalCredit: new Decimal(0),
      expectedEmployeeLedgerClosingBalance: new Decimal(0),
      recoverableLedgerIdToPersist: null,
    };
  }

  //    b) Prior-balance-only PAYABLE -> transitions to POSTED, zero new GL journal
  if (isPriorBalanceOnlyPayableSettlement(settlement)) {
    if (advanceRecoveries.length > 0 || newEarningLines.length > 0 || newDeductionLines.length > 0) {
      throw new FinalSettlementPostingMapperError(
        'Prior-balance-only PAYABLE settlement cannot contain new earnings, deductions, or advance recoveries.',
        400,
        'INVALID_PRIOR_BALANCE_ONLY_SETTLEMENT'
      );
    }
    return {
      mode: 'PRIOR_BALANCE_ONLY_PAYABLE_NO_JOURNAL',
      targetStatus: 'POSTED',
      requiresJournal: false,
      journalLines: [],
      totalDebit: new Decimal(0),
      totalCredit: new Decimal(0),
      expectedEmployeeLedgerClosingBalance: netPayableAmount,
      recoverableLedgerIdToPersist: null,
    };
  }

  // 5. Validate required GL accounts for Journal Posting
  const needsPayrollExpenseLedger =
    AccountingMath.gt(newEarningsTotal, 0) ||
    (AccountingMath.gt(newDeductionsTotal, 0) && !params.deductionsLedger);

  if (needsPayrollExpenseLedger) {
    validateFinalSettlementPayrollExpenseLedger(
      params.payrollExpenseLedger,
      settlement.companyId,
      settlement.currency
    );
  } else if (params.payrollExpenseLedger) {
    validateFinalSettlementPayrollExpenseLedger(
      params.payrollExpenseLedger,
      settlement.companyId,
      settlement.currency
    );
  }

  let effectiveDeductionsLedger: PostingLedgerDescriptor | null = null;
  if (AccountingMath.gt(newDeductionsTotal, 0)) {
    if (params.deductionsLedger) {
      validateFinalSettlementDeductionsLedger(
        params.deductionsLedger,
        settlement.companyId,
        settlement.currency
      );
      effectiveDeductionsLedger = params.deductionsLedger;
    } else {
      effectiveDeductionsLedger = params.payrollExpenseLedger!;
    }
  } else if (params.deductionsLedger) {
    validateFinalSettlementDeductionsLedger(
      params.deductionsLedger,
      settlement.companyId,
      settlement.currency
    );
  }

  let recoverableLedgerIdToPersist: string | null = null;
  if (settlement.outcome === FinalSettlementOutcome.RECOVERABLE) {
    validateFinalSettlementRecoverableLedger(
      params.recoverableLedger,
      settlement.companyId,
      settlement.currency
    );
    recoverableLedgerIdToPersist = params.recoverableLedger.id;
  }

  const advanceLedgerMap = params.advanceLedgersById ?? new Map<string, PostingLedgerDescriptor>();
  for (const rec of advanceRecoveries) {
    const advLedger = advanceLedgerMap.get(rec.advanceLedgerId);
    validateFinalSettlementAdvanceLedger(
      advLedger,
      settlement.companyId,
      settlement.employeeId,
      settlement.currency,
      Boolean(rec.advanceAllocationId)
    );
  }

  // 6. Build exact balanced journal lines (strictly excluding ACCOUNT_LEDGER prior snapshot lines)
  const journalLines: MappedFinalSettlementJournalLine[] = [];
  let empDebits = new Decimal(0);
  let empCredits = new Decimal(0);

  const pushDebit = (ledgerId: string, amount: Decimal, description: string) => {
    const rounded = round4(amount);
    if (!AccountingMath.gt(rounded, 0)) return;
    journalLines.push({
      ledgerId,
      debit: rounded.toFixed(4),
      credit: '0.0000',
      description: description.slice(0, 500),
    });
    if (ledgerId === params.employeePayableLedger.id) {
      empDebits = round4(empDebits.plus(rounded));
    }
  };

  const pushCredit = (ledgerId: string, amount: Decimal, description: string) => {
    const rounded = round4(amount);
    if (!AccountingMath.gt(rounded, 0)) return;
    journalLines.push({
      ledgerId,
      debit: '0.0000',
      credit: rounded.toFixed(4),
      description: description.slice(0, 500),
    });
    if (ledgerId === params.employeePayableLedger.id) {
      empCredits = round4(empCredits.plus(rounded));
    }
  };

  // 6a. New earnings -> Dr Payroll Expense
  for (const { line, amount } of newEarningLines) {
    pushDebit(
      params.payrollExpenseLedger!.id,
      amount,
      `${settlement.settlementNumber} — ${line.description}`
    );
  }

  // 6b. Negative settlement -> Dr EMPLOYEE_RECOVERABLE control asset ledger
  if (settlement.outcome === FinalSettlementOutcome.RECOVERABLE) {
    pushDebit(
      params.recoverableLedger!.id,
      recoverableInitialAmount,
      `${settlement.settlementNumber} — Employee Recoverable balance reclassified from Final Settlement`
    );
  }

  // 6c. New deductions -> Cr Deductions Ledger (or Payroll Expense contra-credit)
  for (const { line, amount } of newDeductionLines) {
    pushCredit(
      effectiveDeductionsLedger!.id,
      amount,
      `${settlement.settlementNumber} — ${line.description}`
    );
  }

  // 6d. Advance recoveries -> Cr Advance Ledger(s)
  const sortedAdvanceRecoveries = [...advanceRecoveries].sort((a, b) => {
    const cmpLedger = a.advanceLedgerId.localeCompare(b.advanceLedgerId);
    if (cmpLedger !== 0) return cmpLedger;
    const cmpVoucher = a.paymentVoucherId.localeCompare(b.paymentVoucherId);
    if (cmpVoucher !== 0) return cmpVoucher;
    return (a.advanceAllocationId || '').localeCompare(b.advanceAllocationId || '');
  });

  for (const rec of sortedAdvanceRecoveries) {
    const amt = round4(AccountingMath.from(rec.recoveryAmount));
    const voucherTag = rec.voucherNumber ? `Voucher ${rec.voucherNumber}` : `Voucher ${rec.paymentVoucherId}`;
    const allocTag = rec.advanceAllocationId ? ` (Allocation ${rec.advanceAllocationId})` : '';
    pushCredit(
      rec.advanceLedgerId,
      amt,
      `${settlement.settlementNumber} — Advance recovery from ${voucherTag}${allocTag}`
    );
  }

  // 6e. Balancing movement on Employee Main Payable Ledger
  if (settlement.outcome === FinalSettlementOutcome.RECOVERABLE) {
    // Reclassifying net negative balance to EMPLOYEE_RECOVERABLE brings Employee Main Ledger to 0.0000:
    // net credit adjustment = -prior
    if (AccountingMath.lt(prior, 0)) {
      pushCredit(
        params.employeePayableLedger.id,
        prior.abs(),
        `${settlement.settlementNumber} — Reclassify prior employee excess-paid balance to Employee Recoverable`
      );
    } else if (AccountingMath.gt(prior, 0)) {
      pushDebit(
        params.employeePayableLedger.id,
        prior,
        `${settlement.settlementNumber} — Apply prior employee payable balance against Final Settlement recoveries`
      );
    }
  } else {
    // PAYABLE or Activity-Offsetting ZERO:
    // Employee Main Ledger changes strictly by delta = newEarningsTotal - newDeductionsTotal - advanceRecoveryTotal
    const delta = round4(newEarningsTotal.minus(newDeductionsTotal).minus(advanceRecoveryTotal));
    if (AccountingMath.gt(delta, 0)) {
      pushCredit(
        params.employeePayableLedger.id,
        delta,
        `${settlement.settlementNumber} — Net new Final Settlement accrual payable to employee`
      );
    } else if (AccountingMath.lt(delta, 0)) {
      pushDebit(
        params.employeePayableLedger.id,
        delta.abs(),
        `${settlement.settlementNumber} — Net Final Settlement deductions/recoveries applied to employee ledger`
      );
    }
  }

  // 7. Defense-in-depth exact Debits === Credits & Employee Main Ledger closing balance proof
  let totalDebit = new Decimal(0);
  let totalCredit = new Decimal(0);
  for (const jl of journalLines) {
    totalDebit = round4(totalDebit.plus(AccountingMath.from(jl.debit)));
    totalCredit = round4(totalCredit.plus(AccountingMath.from(jl.credit)));
  }

  if (journalLines.length < 2 || !AccountingMath.gt(totalDebit, 0) || !totalDebit.equals(totalCredit)) {
    throw new FinalSettlementPostingMapperError(
      `Mapped Final Settlement journal is invalid or out of balance (lines=${journalLines.length}, debit=${totalDebit.toFixed(4)}, credit=${totalCredit.toFixed(4)}).`,
      500,
      'JOURNAL_BALANCE_INVARIANT_FAILED'
    );
  }

  const expectedEmployeeLedgerClosingBalance = round4(prior.plus(empCredits).minus(empDebits));
  const targetClosingBalance =
    settlement.outcome === FinalSettlementOutcome.PAYABLE ? netPayableAmount : new Decimal(0);

  if (!expectedEmployeeLedgerClosingBalance.equals(targetClosingBalance)) {
    throw new FinalSettlementPostingMapperError(
      `Employee Main Ledger closing balance invariant failed: expected ${targetClosingBalance.toFixed(4)} but journal produces ${expectedEmployeeLedgerClosingBalance.toFixed(4)}.`,
      500,
      'EMPLOYEE_LEDGER_CLOSING_BALANCE_INVARIANT_FAILED'
    );
  }

  return {
    mode: 'JOURNAL_POSTING',
    targetStatus: 'POSTED',
    requiresJournal: true,
    journalLines,
    totalDebit,
    totalCredit,
    expectedEmployeeLedgerClosingBalance,
    recoverableLedgerIdToPersist,
  };
}
