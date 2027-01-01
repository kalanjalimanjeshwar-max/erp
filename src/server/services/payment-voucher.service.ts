/**
 * CoreERP Phase 2: General Payment Voucher Service
 *
 * Implements enterprise-grade, general-purpose outgoing Payment Vouchers with:
 * - Strict 1-to-1 Paid To Ledger (exactly ONE paidToLedgerId per voucher)
 * - Category-first explicit ledger classification (ZERO ledger-name substring matching)
 * - Zero automatic ledger creation; reuses existing active tenant-scoped ledgers
 * - Mandatory Bank/Cash GL mapping validation (blocks unmapped bank accounts; no fallback)
 * - Authoritative outstanding balance computation from posted/reversed journal lines
 * - Explicit Excess Payment policy (excess over payable outstanding recorded as Advance / On Account)
 * - Controlled lifecycle: DRAFT -> APPROVED -> POSTED (-> REVERSED via JournalService.reverseJournal)
 * - Four-eyes approval enforcement (creator cannot approve their own voucher)
 * - Centralized DocumentSequenceService numbering (PV-YYYY-00001) respecting fiscalYearStartMonth
 * - Atomic PostgreSQL transactions, fail-closed FOR UPDATE row locks, conditional status updates,
 *   idempotency verification, FiscalPeriod lock enforcement, and tamper-evident AuditService logs.
 */

import { prisma } from '../db/client.js';
import {
  AccountRootType,
  AuthUser,
  CompanyBankAccountItem,
  ContraEligibleLedgerItem,
  CreatePaymentVoucherRequest,
  PaymentLedgerClassification,
  PaymentMethod,
  PaymentVoucherCategory,
  PaymentVoucherEligibleLedgerItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
  PaymentVoucherLineInput,
  PaymentVoucherLineItem,
  PaymentVoucherSourceAccountItem,
  PaymentVoucherStatus,
  UpdatePaymentVoucherRequest,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import { AuditService } from './audit.service.js';
import { CoaService } from './coa.service.js';
import { CompanyBankAccountService } from './company-bank-account.service.js';
import { CompanyService } from './company.service.js';
import { ContraService } from './contra.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { EncryptionService } from '../security/encryption.service.js';
import {
  acquireFinalSettlementUpdateLockSafely,
  isCanonicalUuid,
  isPgUniqueViolation,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';
import {
  evaluatePayrollExpenseProtectionFromContext,
  loadPayrollExpenseProtectionContext,
  matchesPayrollExpenseAutoDiscoveryName,
} from '../accounting/payroll-ledger-guard.js';
import { isPriorBalanceOnlyPayableSettlement } from '../accounting/final-settlement-posting.mapper.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import { PermissionService } from './permission.service.js';
import { shouldRedactFinalSettlementFinancials } from '../security/final-settlement-safety.policy.js';
import { PAYMENT_VOUCHER_CATEGORY_LABELS } from '../../shared/payment-classification.js';

const VALID_CATEGORIES = new Set<PaymentVoucherCategory>([
  'SALARY_EMPLOYEE',
  'PURCHASE_ITEM',
  'SUPPLIER_VENDOR',
  'EXPENSE_PAYMENT',
  'EMPLOYEE_ADVANCE',
  'OTHER_LEDGER',
]);

const VALID_PAYMENT_METHODS = new Set<PaymentMethod>([
  'CASH',
  'BANK_TRANSFER',
  'CHEQUE',
  'CREDIT_CARD',
  'OTHER',
]);

const VALID_STATUSES = new Set<PaymentVoucherStatus>([
  'DRAFT',
  'APPROVED',
  'POSTED',
  'REVERSED',
  'CANCELLED',
]);

const LEDGER_ELIGIBILITY_INCLUDE = {
  group: { select: { name: true, rootType: true } },
  employee: { select: { id: true, companyId: true, ledgerId: true } },
} as const;

const PAYMENT_VOUCHER_INCLUDE = {
  paidToLedger: {
    include: LEDGER_ELIGIBILITY_INCLUDE,
  },
  advanceLedger: {
    include: {
      group: { select: { name: true, rootType: true } },
    },
  },
  bankAccount: {
    select: {
      id: true,
      bankName: true,
      accountHolderName: true,
      accountNumber: true,
      currency: true,
      isActive: true,
      ledgerId: true,
    },
  },
  paymentFromLedger: {
    select: {
      id: true,
      code: true,
      name: true,
      isActive: true,
    },
  },
  journalEntry: {
    select: {
      id: true,
      voucherNumber: true,
      status: true,
    },
  },
  reversalJournalEntry: {
    select: {
      id: true,
      voucherNumber: true,
      status: true,
    },
  },
  finalSettlement: {
    select: {
      id: true,
      settlementNumber: true,
      status: true,
      outcome: true,
      employeeId: true,
      branchId: true,
      currency: true,
      postingDate: true,
      employeePayableLedgerId: true,
      employee: {
        select: {
          branchId: true,
        },
      },
    },
  },
  createdByUser: { select: { fullName: true } },
  approvedByUser: { select: { fullName: true } },
  postedByUser: { select: { fullName: true } },
  reversedByUser: { select: { fullName: true } },
  lines: {
    orderBy: { lineNumber: 'asc' },
    include: {
      ledger: { include: LEDGER_ELIGIBILITY_INCLUDE },
      advanceLedger: {
        include: {
          group: { select: { name: true, rootType: true } },
        },
      },
    },
  },
} as const;

interface NormalizedPaymentLineInput {
  lineNumber: number;
  ledgerId: string;
  amount: Decimal;
  description: string | null;
  referenceNumber: string | null;
  advanceLedgerId: string | null;
  requestedSettlementAmount: Decimal | null;
  requestedExcessAdvanceAmount: Decimal | null;
}

interface ComputedPaymentLineSplit {
  lineNumber: number;
  ledger: CandidateLedgerRecord;
  amount: Decimal;
  description: string | null;
  referenceNumber: string | null;
  supportsOutstanding: boolean;
  outstandingBalanceSnapshot: Decimal | null;
  settlementAmount: Decimal;
  excessAdvanceAmount: Decimal;
  validatedAdvanceLedgerId: string | null;
}

interface EligibilityContext {
  companyId: string;
  payrollPayableLedgerId: string | null;
  payrollExpenseLedgerId: string | null;
  postedPayrollExpenseLedgerIds: Set<string>;
  bankMappedLedgerIds: Set<string>;
  customerReceivableLedgerIds: Set<string>;
}

interface CandidateLedgerEmployeeRef {
  id: string;
  companyId?: string;
  ledgerId?: string | null;
}

interface CandidateLedgerRecord {
  id: string;
  companyId: string;
  groupId: string;
  code: string | null;
  name: string;
  currency: string;
  isActive: boolean;
  openingBalance: any;
  openingBalanceType: 'DEBIT' | 'CREDIT';
  employeeId: string | null;
  employee?: CandidateLedgerEmployeeRef | null;
  paymentClassification?: PaymentLedgerClassification | null;
  group: {
    name: string;
    rootType: AccountRootType;
  };
}

function createHttpError(message: string, statusCode: number, code?: string): Error {
  const err = new Error(message);
  (err as { statusCode?: number; code?: string }).statusCode = statusCode;
  if (code) {
    (err as { statusCode?: number; code?: string }).code = code;
  }
  return err;
}

export class PaymentVoucherService {
  private static normalizeOptionalText(value?: string | null): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private static safeMaskBankAccountNumber(rawAccountNumber?: string | null): string | null {
    if (!rawAccountNumber) return null;
    try {
      const plain = EncryptionService.decrypt(rawAccountNumber);
      return EncryptionService.maskAccountNumber(plain);
    } catch {
      return EncryptionService.maskAccountNumber(rawAccountNumber);
    }
  }

  /**
   * Validates Payment Voucher payload shape.
   * Rejects deprecated/malformed multi-ledger fields (`paidToLedgerIds`, `allocations`,
   * array `paidToLedgerId`), while supporting canonical Phase 5B `lines[]` (1..N debit lines)
   * as well as backward-compatible single-ledger `paidToLedgerId` + `amount`.
   */
  private static validatePayloadShape(rawInput: unknown): void {
    if (!rawInput || typeof rawInput !== 'object') {
      throw createHttpError('Invalid payment voucher payload.', 400, 'VALIDATION_ERROR');
    }
    const body = rawInput as Record<string, unknown>;
    if (
      body.paidToLedgerIds !== undefined ||
      body.allocations !== undefined ||
      Array.isArray(body.paidToLedgerId)
    ) {
      throw createHttpError(
        'Invalid multi-ledger field format. Use canonical `lines` array or a single `paidToLedgerId`.',
        400,
        'SINGLE_LEDGER_REQUIRED'
      );
    }
  }

  /**
   * Validates optional explicit `settlementAmount` / `excessAdvanceAmount` pair on a line.
   * Rejects half-null combinations and ensures `settlementAmount + excessAdvanceAmount === amount`.
   */
  private static validateOptionalLineSettlementPair(
    rawLine: PaymentVoucherLineInput,
    lineAmount: Decimal,
    lineNumber: number
  ): {
    requestedSettlementAmount: Decimal | null;
    requestedExcessAdvanceAmount: Decimal | null;
  } {
    const hasSettlement =
      rawLine.settlementAmount !== undefined &&
      rawLine.settlementAmount !== null &&
      String(rawLine.settlementAmount).trim() !== '';
    const hasExcess =
      rawLine.excessAdvanceAmount !== undefined &&
      rawLine.excessAdvanceAmount !== null &&
      String(rawLine.excessAdvanceAmount).trim() !== '';

    if (hasSettlement !== hasExcess) {
      throw createHttpError(
        `Line ${lineNumber}: Both settlementAmount and excessAdvanceAmount must be provided together, or both omitted.`,
        400,
        'INVALID_SETTLEMENT_SPLIT'
      );
    }

    if (!hasSettlement && !hasExcess) {
      return {
        requestedSettlementAmount: null,
        requestedExcessAdvanceAmount: null,
      };
    }

    const settlement = AccountingMath.from(rawLine.settlementAmount as string | number).toDecimalPlaces(4);
    const excess = AccountingMath.from(rawLine.excessAdvanceAmount as string | number).toDecimalPlaces(4);

    if (AccountingMath.lt(settlement, 0) || AccountingMath.lt(excess, 0)) {
      throw createHttpError(
        `Line ${lineNumber}: settlementAmount and excessAdvanceAmount cannot be negative.`,
        400,
        'INVALID_SETTLEMENT_SPLIT'
      );
    }

    if (!AccountingMath.equals(settlement.plus(excess).toDecimalPlaces(4), lineAmount)) {
      throw createHttpError(
        `Line ${lineNumber}: settlementAmount (${AccountingMath.format(settlement)}) + excessAdvanceAmount (${AccountingMath.format(excess)}) must equal line amount (${AccountingMath.format(lineAmount)}).`,
        400,
        'INVALID_SETTLEMENT_SPLIT'
      );
    }

    return {
      requestedSettlementAmount: settlement,
      requestedExcessAdvanceAmount: excess,
    };
  }

  /**
   * Normalizes and validates an explicit `lines[]` array into canonical Decimal(18,4) line inputs.
   */
  private static normalizeExplicitLines(
    rawLines: PaymentVoucherLineInput[],
    declaredHeaderAmount?: string | number | null
  ): { lines: NormalizedPaymentLineInput[]; totalAmount: Decimal } {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw createHttpError(
        'At least one payment allocation line is required when `lines` is provided.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const normalized: NormalizedPaymentLineInput[] = [];
    let totalAmount = new Decimal(0);

    for (let idx = 0; idx < rawLines.length; idx++) {
      const rawLine = rawLines[idx];
      const lineNumber = idx + 1;

      if (!rawLine || typeof rawLine !== 'object') {
        throw createHttpError(`Line ${lineNumber}: Invalid line object.`, 400, 'VALIDATION_ERROR');
      }
      if (!isCanonicalUuid(rawLine.ledgerId)) {
        throw createHttpError(
          `Line ${lineNumber}: Valid ledgerId (UUID) is required.`,
          400,
          'INVALID_LEDGER_ID'
        );
      }

      const lineAmount = AccountingMath.from(rawLine.amount).toDecimalPlaces(4);
      if (!AccountingMath.gt(lineAmount, 0)) {
        throw createHttpError(
          `Line ${lineNumber}: Payment line amount must be greater than zero.`,
          400,
          'INVALID_AMOUNT'
        );
      }

      const description = this.normalizeOptionalText(rawLine.description);
      if (description && description.length > 512) {
        throw createHttpError(
          `Line ${lineNumber}: Line narration/description cannot exceed 512 characters.`,
          400,
          'VALIDATION_ERROR'
        );
      }

      const referenceNumber = this.normalizeOptionalText(rawLine.referenceNumber);
      if (referenceNumber && referenceNumber.length > 128) {
        throw createHttpError(
          `Line ${lineNumber}: Line referenceNumber cannot exceed 128 characters.`,
          400,
          'VALIDATION_ERROR'
        );
      }

      const advanceLedgerId = this.normalizeOptionalText(rawLine.advanceLedgerId);
      if (advanceLedgerId && !isCanonicalUuid(advanceLedgerId)) {
        throw createHttpError(
          `Line ${lineNumber}: Valid advanceLedgerId (UUID) is required when provided.`,
          400,
          'INVALID_ADVANCE_LEDGER_ID'
        );
      }

      const { requestedSettlementAmount, requestedExcessAdvanceAmount } =
        this.validateOptionalLineSettlementPair(rawLine, lineAmount, lineNumber);

      totalAmount = totalAmount.plus(lineAmount).toDecimalPlaces(4);
      normalized.push({
        lineNumber,
        ledgerId: rawLine.ledgerId,
        amount: lineAmount,
        description,
        referenceNumber,
        advanceLedgerId,
        requestedSettlementAmount,
        requestedExcessAdvanceAmount,
      });
    }

    if (
      declaredHeaderAmount !== undefined &&
      declaredHeaderAmount !== null &&
      String(declaredHeaderAmount).trim() !== ''
    ) {
      const declared = AccountingMath.from(declaredHeaderAmount).toDecimalPlaces(4);
      if (!AccountingMath.equals(declared, totalAmount)) {
        throw createHttpError(
          `Header amount (${AccountingMath.format(declared)}) does not match exact sum of payment lines (${AccountingMath.format(totalAmount)}).`,
          400,
          'AMOUNT_MISMATCH'
        );
      }
    }

    return { lines: normalized, totalAmount };
  }

  private static validateCategory(category: unknown): PaymentVoucherCategory {
    if (typeof category !== 'string' || !VALID_CATEGORIES.has(category as PaymentVoucherCategory)) {
      throw createHttpError(
        `Invalid payment category "${String(category)}". Must be one of: ${Array.from(VALID_CATEGORIES).join(', ')}.`,
        400,
        'INVALID_PAYMENT_CATEGORY'
      );
    }
    return category as PaymentVoucherCategory;
  }

  private static validatePaymentMethod(method: unknown): PaymentMethod {
    if (typeof method !== 'string' || !VALID_PAYMENT_METHODS.has(method as PaymentMethod)) {
      throw createHttpError(
        `Invalid payment method "${String(method)}". Must be one of: ${Array.from(VALID_PAYMENT_METHODS).join(', ')}.`,
        400,
        'INVALID_PAYMENT_METHOD'
      );
    }
    return method as PaymentMethod;
  }

  private static validateStatus(status: unknown): PaymentVoucherStatus {
    if (typeof status !== 'string' || !VALID_STATUSES.has(status as PaymentVoucherStatus)) {
      throw createHttpError(
        `Invalid payment voucher status "${String(status)}". Must be one of: ${Array.from(VALID_STATUSES).join(', ')}.`,
        400,
        'INVALID_PAYMENT_STATUS'
      );
    }
    return status as PaymentVoucherStatus;
  }

  private static assertValidVoucherId(id: unknown): string {
    if (!isCanonicalUuid(id)) {
      throw createHttpError('Valid Payment Voucher ID (UUID) is required.', 400, 'INVALID_VOUCHER_ID');
    }
    return id;
  }

  public static isAutoDiscoveredPayrollExpenseLedger(
    rootType: AccountRootType | undefined,
    ledgerName: string | undefined | null
  ): boolean {
    return rootType === 'EXPENSE' && matchesPayrollExpenseAutoDiscoveryName(ledgerName);
  }

  /**
   * Loads tenant-scoped authoritative payroll expense protection context (CompanySetting +
   * posted payroll journal debit history) and linked bank/customer ledgers.
   */
  private static async loadEligibilityContext(
    companyId: string,
    txClient: any = prisma
  ): Promise<EligibilityContext> {
    const [payrollCtx, bankAccounts, customers] = await Promise.all([
      loadPayrollExpenseProtectionContext(companyId, txClient),
      typeof txClient.companyBankAccount?.findMany === 'function'
        ? txClient.companyBankAccount.findMany({
            where: { companyId, ledgerId: { not: null } },
            select: { ledgerId: true },
          })
        : Promise.resolve([]),
      typeof txClient.customer?.findMany === 'function'
        ? txClient.customer.findMany({
            where: { companyId, receivableLedgerId: { not: null } },
            select: { receivableLedgerId: true },
          })
        : Promise.resolve([]),
    ]);

    const bankMappedLedgerIds = new Set<string>(
      (bankAccounts || [])
        .map((b: any) => b.ledgerId)
        .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    );

    const customerReceivableLedgerIds = new Set<string>(
      (customers || [])
        .map((c: any) => c.receivableLedgerId)
        .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    );

    return {
      companyId,
      payrollPayableLedgerId: payrollCtx.configuredPayrollPayableLedgerId,
      payrollExpenseLedgerId: payrollCtx.configuredPayrollExpenseLedgerId,
      postedPayrollExpenseLedgerIds: payrollCtx.postedPayrollExpenseLedgerIds,
      bankMappedLedgerIds,
      customerReceivableLedgerIds,
    };
  }

  /**
   * Determines whether a ledger supports an authoritative payable outstanding balance
   * under the selected Payment Voucher category.
   */
  public static supportsOutstandingBalance(
    category: PaymentVoucherCategory,
    rootType: AccountRootType,
    classification?: PaymentLedgerClassification | null
  ): boolean {
    if (rootType !== 'LIABILITY') {
      return false;
    }
    switch (category) {
      case 'SALARY_EMPLOYEE':
      case 'SUPPLIER_VENDOR':
        return true;
      case 'PURCHASE_ITEM':
        return classification === 'PURCHASE_PAYABLE';
      case 'OTHER_LEDGER':
        return classification === 'OTHER_PAYABLE';
      case 'EXPENSE_PAYMENT':
      case 'EMPLOYEE_ADVANCE':
      default:
        return false;
    }
  }

  /**
   * Returns CREDIT / DEBIT / ZERO classification for a signed LIABILITY balance
   * where positive = CREDIT payable and negative = DEBIT carry-forward.
   */
  public static getSignedBalanceType(balance: Decimal): 'CREDIT' | 'DEBIT' | 'ZERO' {
    if (AccountingMath.gt(balance, 0)) return 'CREDIT';
    if (AccountingMath.lt(balance, 0)) return 'DEBIT';
    return 'ZERO';
  }

  /**
   * Batch 5B Decisions 2 & 5 — Null-tolerant individual Employee Main Ledger ownership verifier.
   *
   * An AccountLedger qualifies as an individual Employee Main Ledger eligible for continuous
   * direct DEBIT settlement ONLY when:
   * - Same company, active, group.rootType === 'LIABILITY', paymentClassification === 'EMPLOYEE_PAYABLE'
   * - NOT the pooled company-level Payroll Payable control ledger (ctx.payrollPayableLedgerId)
   * - Linked Employee relation exists with Employee.ledgerId === AccountLedger.id and same companyId
   * - AccountLedger.employeeId is NULL OR equals Employee.id (rejects cross-employee conflicts)
   */
  public static evaluateEmployeeMainLedgerOwnership(
    ledger: CandidateLedgerRecord,
    ctx: EligibilityContext
  ): {
    isIndividualEmployeeMainLedger: boolean;
    ownerEmployeeId: string | null;
    conflictReason?: string;
  } {
    const linkedEmployee = ledger.employee ?? null;

    if (linkedEmployee) {
      if (linkedEmployee.companyId !== undefined && linkedEmployee.companyId !== ctx.companyId) {
        return {
          isIndividualEmployeeMainLedger: false,
          ownerEmployeeId: null,
          conflictReason: `Ledger "${ledger.name}" is linked to an employee from another company.`,
        };
      }
      if (linkedEmployee.ledgerId !== undefined && linkedEmployee.ledgerId !== ledger.id) {
        return {
          isIndividualEmployeeMainLedger: false,
          ownerEmployeeId: null,
          conflictReason: `Ledger "${ledger.name}" has an inconsistent Employee.ledgerId linkage.`,
        };
      }
      if (ledger.employeeId && ledger.employeeId !== linkedEmployee.id) {
        return {
          isIndividualEmployeeMainLedger: false,
          ownerEmployeeId: null,
          conflictReason: `Ledger "${ledger.name}" has a cross-employee ownership conflict between AccountLedger.employeeId and Employee.ledgerId.`,
        };
      }

      const isPooledControlLedger =
        ctx.payrollPayableLedgerId !== null && ledger.id === ctx.payrollPayableLedgerId;
      if (
        ledger.companyId === ctx.companyId &&
        ledger.isActive &&
        ledger.group?.rootType === 'LIABILITY' &&
        ledger.paymentClassification === 'EMPLOYEE_PAYABLE' &&
        !isPooledControlLedger
      ) {
        return {
          isIndividualEmployeeMainLedger: true,
          ownerEmployeeId: linkedEmployee.id,
        };
      }

      return {
        isIndividualEmployeeMainLedger: false,
        ownerEmployeeId: linkedEmployee.id,
      };
    }

    // No Employee row has Employee.ledgerId === ledger.id.
    // If AccountLedger.employeeId is populated without a matching Employee.ledgerId, reject as cross-employee/orphaned linkage.
    if (ledger.employeeId) {
      return {
        isIndividualEmployeeMainLedger: false,
        ownerEmployeeId: null,
        conflictReason: `Ledger "${ledger.name}" has AccountLedger.employeeId set without a matching Employee.ledgerId ownership link.`,
      };
    }

    // Pooled company-level Payroll Payable or legacy shared company-level EMPLOYEE_PAYABLE ledger (NOT an individual Employee Main Ledger)
    return {
      isIndividualEmployeeMainLedger: false,
      ownerEmployeeId: null,
    };
  }

  /**
   * Explicit, deterministic eligibility evaluator (ZERO ledger-name substring matching).
   * Uses only explicit schema attributes: `isActive`, `companyId`, `group.rootType`,
   * `employee` relation (`Employee.ledgerId`), `employeeId`, `paymentClassification`,
   * `CompanySetting` payroll ledger links, `CompanyBankAccount.ledgerId`, and `Customer.receivableLedgerId`.
   */
  public static evaluateLedgerEligibility(
    ledger: CandidateLedgerRecord,
    category: PaymentVoucherCategory,
    ctx: EligibilityContext
  ): { eligible: boolean; reason?: string } {
    if (!ledger || ledger.companyId !== ctx.companyId) {
      return { eligible: false, reason: 'Ledger does not belong to the active company.' };
    }
    if (!ledger.isActive) {
      return { eligible: false, reason: `Ledger "${ledger.name}" is inactive.` };
    }
    if (ctx.bankMappedLedgerIds.has(ledger.id)) {
      return {
        eligible: false,
        reason: `Ledger "${ledger.name}" is mapped as a Company Bank/Cash account. Use Contra Voucher for internal cash/bank transfers.`,
      };
    }
    if (
      ledger.group?.rootType === 'ASSET' &&
      ContraService.classifyAccountType(ledger.name, ledger.group?.name, {
        isMappedActiveBank: false,
        paymentClassification: ledger.paymentClassification ?? null,
        isCustomerReceivable: ctx.customerReceivableLedgerIds.has(ledger.id),
      }) === 'CASH'
    ) {
      return {
        eligible: false,
        reason: `Ledger "${ledger.name}" is a Cash account. Use Contra Voucher for internal cash/bank transfers.`,
      };
    }
    if (ctx.customerReceivableLedgerIds.has(ledger.id)) {
      return {
        eligible: false,
        reason: `Ledger "${ledger.name}" is a Customer Receivable ledger and cannot be selected as a Payment Voucher destination.`,
      };
    }
    const payrollProtection = evaluatePayrollExpenseProtectionFromContext({
      ledgerId: ledger.id,
      ledgerName: ledger.name,
      rootType: ledger.group?.rootType,
      context: {
        configuredPayrollExpenseLedgerId: ctx.payrollExpenseLedgerId,
        configuredPayrollPayableLedgerId: ctx.payrollPayableLedgerId,
        postedPayrollExpenseLedgerIds: ctx.postedPayrollExpenseLedgerIds,
      },
    });
    if (payrollProtection.protected) {
      return {
        eligible: false,
        reason:
          payrollProtection.reason ||
          `Ledger "${ledger.name}" is a Payroll Salary Expense ledger and must never be debited directly in a Payment Voucher. Pay the Employee Payable liability ledger instead.`,
      };
    }

    const rootType = ledger.group?.rootType;
    const classification = ledger.paymentClassification ?? null;

    switch (category) {
      case 'SALARY_EMPLOYEE': {
        if (rootType !== 'LIABILITY') {
          return {
            eligible: false,
            reason: `Salary / Employee Payment requires an active Employee Payable LIABILITY ledger (selected ledger "${ledger.name}" is ${rootType}). Do not debit Expense ledgers for salary payments.`,
          };
        }
        const ownership = this.evaluateEmployeeMainLedgerOwnership(ledger, ctx);
        if (ownership.conflictReason) {
          return {
            eligible: false,
            reason: ownership.conflictReason,
          };
        }
        const isPooledPayrollPayable =
          ctx.payrollPayableLedgerId !== null && ledger.id === ctx.payrollPayableLedgerId;
        const isSharedEmployeePayable =
          classification === 'EMPLOYEE_PAYABLE' && !ledger.employee && !ledger.employeeId;
        if (
          !ownership.isIndividualEmployeeMainLedger &&
          !isPooledPayrollPayable &&
          !isSharedEmployeePayable
        ) {
          return {
            eligible: false,
            reason: `Ledger "${ledger.name}" is not a valid active EMPLOYEE_PAYABLE Employee Main Ledger or configured Payroll Payable ledger.`,
          };
        }
        return { eligible: true };
      }

      case 'SUPPLIER_VENDOR': {
        if (rootType !== 'LIABILITY' || classification !== 'SUPPLIER_PAYABLE') {
          return {
            eligible: false,
            reason: `Supplier / Vendor Payment requires an active LIABILITY ledger classified as SUPPLIER_PAYABLE in Chart of Accounts.`,
          };
        }
        return { eligible: true };
      }

      case 'PURCHASE_ITEM': {
        const isPurchasePayable =
          rootType === 'LIABILITY' && classification === 'PURCHASE_PAYABLE';
        const isPurchaseDirect =
          (rootType === 'ASSET' || rootType === 'EXPENSE') &&
          classification === 'PURCHASE_DIRECT';
        if (!isPurchasePayable && !isPurchaseDirect) {
          return {
            eligible: false,
            reason: `Purchase / Item Payment requires an active ledger explicitly classified as PURCHASE_PAYABLE (Liability) or PURCHASE_DIRECT (Asset/Expense) in Chart of Accounts.`,
          };
        }
        return { eligible: true };
      }

      case 'EXPENSE_PAYMENT': {
        if (rootType !== 'EXPENSE') {
          return {
            eligible: false,
            reason: `Expense Payment requires an active EXPENSE ledger (selected ledger "${ledger.name}" is ${rootType}).`,
          };
        }
        if (classification !== 'OPERATING_EXPENSE') {
          return {
            eligible: false,
            reason: `Direct Expense Payment requires an active EXPENSE ledger explicitly classified as OPERATING_EXPENSE in Chart of Accounts (selected ledger "${ledger.name}" has classification "${classification || 'Unclassified'}").`,
          };
        }
        return { eligible: true };
      }

      case 'EMPLOYEE_ADVANCE': {
        if (rootType !== 'ASSET' || classification !== 'EMPLOYEE_ADVANCE') {
          return {
            eligible: false,
            reason: `Employee Advance requires a separate active ASSET ledger classified as EMPLOYEE_ADVANCE in Chart of Accounts.`,
          };
        }
        return { eligible: true };
      }

      case 'OTHER_LEDGER': {
        if (rootType === 'INCOME') {
          return {
            eligible: false,
            reason: `Income ledgers are not permitted as Payment Voucher destinations.`,
          };
        }
        const isOtherPayable =
          rootType === 'LIABILITY' && classification === 'OTHER_PAYABLE';
        const isOtherEligible = classification === 'OTHER_PAYMENT_ELIGIBLE';
        if (!isOtherPayable && !isOtherEligible) {
          return {
            eligible: false,
            reason: `Other Ledger Payment requires an active ledger explicitly classified as OTHER_PAYABLE or OTHER_PAYMENT_ELIGIBLE in Chart of Accounts.`,
          };
        }
        return { eligible: true };
      }
    }
  }

  /**
   * Evaluates whether an active ASSET ledger is eligible to record Excess Payment
   * as Advance / On Account for the given payable category.
   */
  public static evaluateAdvanceLedgerEligibility(
    ledger: CandidateLedgerRecord,
    category: PaymentVoucherCategory,
    ctx: EligibilityContext,
    paymentFromLedgerId?: string
  ): { eligible: boolean; reason?: string } {
    if (!ledger || ledger.companyId !== ctx.companyId) {
      return { eligible: false, reason: 'Advance / On Account ledger not found in this company.' };
    }
    if (!ledger.isActive) {
      return { eligible: false, reason: `Advance ledger "${ledger.name}" is inactive.` };
    }
    if (ledger.group?.rootType !== 'ASSET') {
      return {
        eligible: false,
        reason: `Advance / On Account ledger "${ledger.name}" must be an active ASSET ledger (found ${ledger.group?.rootType || 'UNKNOWN'}).`,
      };
    }
    if (
      ctx.bankMappedLedgerIds.has(ledger.id) ||
      (paymentFromLedgerId && ledger.id === paymentFromLedgerId) ||
      ContraService.classifyAccountType(ledger.name, ledger.group?.name, {
        isMappedActiveBank: false,
        paymentClassification: ledger.paymentClassification ?? null,
        isCustomerReceivable: ctx.customerReceivableLedgerIds.has(ledger.id),
      }) === 'CASH'
    ) {
      return {
        eligible: false,
        reason: `Bank/Cash ledger "${ledger.name}" cannot be used as an Advance / On Account ledger.`,
      };
    }
    if (ctx.customerReceivableLedgerIds.has(ledger.id)) {
      return {
        eligible: false,
        reason: `Customer Receivable ledger "${ledger.name}" cannot be used as an Advance / On Account ledger.`,
      };
    }

    const classification = ledger.paymentClassification ?? null;
    if (category === 'SALARY_EMPLOYEE') {
      // Batch 5B Decision 3: EMPLOYEE_ADVANCE is completely decoupled from SALARY_EMPLOYEE.
      // Salary payments debit the Employee Main Ledger directly without an Employee Advance split ledger.
      return {
        eligible: false,
        reason:
          'Salary / Employee payments post directly to the Employee Main Ledger without an Employee Advance split ledger. Use standalone Employee Advance only for non-salary advances.',
      };
    }

    if (classification !== 'VENDOR_ADVANCE' && classification !== 'OTHER_PAYMENT_ELIGIBLE') {
      return {
        eligible: false,
        reason: `Excess payable payment must be recorded to an active ASSET ledger classified as VENDOR_ADVANCE (or OTHER_PAYMENT_ELIGIBLE Asset).`,
      };
    }
    return { eligible: true };
  }

  /**
   * Computes exact signed LIABILITY payable balance for a ledger strictly from
   * openingBalance + POSTED/REVERSED journal lines (positive = CREDIT payable,
   * negative = DEBIT carry-forward, zero = settled).
   */
  public static async getLedgerSignedPayableBalance(
    companyId: string,
    ledgerId: string,
    txClient: any = prisma
  ): Promise<Decimal> {
    const ledger = await txClient.accountLedger.findFirst({
      where: { id: ledgerId, companyId },
      include: { group: { select: { rootType: true } } },
    });

    if (!ledger) {
      throw createHttpError('Target ledger not found in this company.', 404, 'LEDGER_NOT_FOUND');
    }

    let openingDebit = new Decimal(0);
    let openingCredit = new Decimal(0);
    const openingAmt = AccountingMath.from(ledger.openingBalance || 0);
    if (ledger.openingBalanceType === 'DEBIT') {
      openingDebit = openingAmt;
    } else {
      openingCredit = openingAmt;
    }

    let sumDebit = new Decimal(0);
    let sumCredit = new Decimal(0);

    if (typeof txClient.journalLine?.aggregate === 'function') {
      const agg = await txClient.journalLine.aggregate({
        where: {
          companyId,
          ledgerId,
          journal: {
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
          },
        },
        _sum: {
          debit: true,
          credit: true,
        },
      });
      sumDebit = AccountingMath.from(agg?._sum?.debit || 0);
      sumCredit = AccountingMath.from(agg?._sum?.credit || 0);
    } else if (typeof txClient.journalLine?.findMany === 'function') {
      const lines = await txClient.journalLine.findMany({
        where: {
          companyId,
          ledgerId,
          journal: {
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
          },
        },
        select: { debit: true, credit: true },
      });
      for (const line of lines || []) {
        sumDebit = sumDebit.plus(AccountingMath.from(line.debit || 0));
        sumCredit = sumCredit.plus(AccountingMath.from(line.credit || 0));
      }
    }

    // For LIABILITY (normal CREDIT): signed net credit = (openingCredit + totalCredit) - (openingDebit + totalDebit)
    return openingCredit.plus(sumCredit).minus(openingDebit.plus(sumDebit)).toDecimalPlaces(4);
  }

  /**
   * Computes authoritative non-negative payable outstanding balance (LIABILITY credit balance)
   * strictly from openingBalance + POSTED/REVERSED journal lines (clamped to >= 0).
   */
  public static async getLedgerOutstandingBalance(
    companyId: string,
    ledgerId: string,
    txClient: any = prisma
  ): Promise<Decimal> {
    const netCredit = await this.getLedgerSignedPayableBalance(companyId, ledgerId, txClient);
    if (AccountingMath.lte(netCredit, 0)) {
      return new Decimal(0);
    }
    return netCredit.toDecimalPlaces(4);
  }

  /**
   * Computes exact signed payable balances for a batch of ledger IDs in one aggregate query.
   * Positive = CREDIT payable, negative = DEBIT carry-forward, zero = settled.
   */
  private static async getBatchSignedPayableBalances(
    companyId: string,
    ledgers: CandidateLedgerRecord[],
    txClient: any = prisma
  ): Promise<Map<string, Decimal>> {
    const result = new Map<string, Decimal>();
    if (ledgers.length === 0) return result;

    const ledgerIds = ledgers.map((l) => l.id);
    const debitMap = new Map<string, Decimal>();
    const creditMap = new Map<string, Decimal>();

    if (typeof txClient.journalLine?.groupBy === 'function') {
      const grouped = await txClient.journalLine.groupBy({
        by: ['ledgerId'],
        where: {
          companyId,
          ledgerId: { in: ledgerIds },
          journal: {
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
          },
        },
        _sum: {
          debit: true,
          credit: true,
        },
      });
      for (const row of grouped || []) {
        debitMap.set(row.ledgerId, AccountingMath.from(row._sum?.debit || 0));
        creditMap.set(row.ledgerId, AccountingMath.from(row._sum?.credit || 0));
      }
    } else if (typeof txClient.journalLine?.findMany === 'function') {
      const lines = await txClient.journalLine.findMany({
        where: {
          companyId,
          ledgerId: { in: ledgerIds },
          journal: {
            companyId,
            status: { in: ['POSTED', 'REVERSED'] },
          },
        },
        select: { ledgerId: true, debit: true, credit: true },
      });
      for (const line of lines || []) {
        debitMap.set(
          line.ledgerId,
          (debitMap.get(line.ledgerId) || new Decimal(0)).plus(AccountingMath.from(line.debit || 0))
        );
        creditMap.set(
          line.ledgerId,
          (creditMap.get(line.ledgerId) || new Decimal(0)).plus(AccountingMath.from(line.credit || 0))
        );
      }
    }

    for (const l of ledgers) {
      const opening = AccountingMath.from(l.openingBalance || 0);
      const openDr = l.openingBalanceType === 'DEBIT' ? opening : new Decimal(0);
      const openCr = l.openingBalanceType === 'CREDIT' ? opening : new Decimal(0);
      const dr = debitMap.get(l.id) || new Decimal(0);
      const cr = creditMap.get(l.id) || new Decimal(0);
      const netCredit = openCr.plus(cr).minus(openDr.plus(dr)).toDecimalPlaces(4);
      result.set(l.id, netCredit);
    }

    return result;
  }

  /**
   * Computes the total unpaid liability currently reserved by open ACCOUNTS_APPROVED Expense Claims
   * on a given payable ledger. Those claims MUST be reimbursed via ExpenseClaimService.recordPayment()
   * so the same employee reimbursement payable cannot be paid twice.
   */
  public static async getOpenExpenseClaimReservedAmount(
    companyId: string,
    ledgerId: string,
    txClient: any = prisma
  ): Promise<{ reservedAmount: Decimal; openClaimCount: number }> {
    if (typeof txClient.expenseClaim?.aggregate === 'function') {
      const agg = await txClient.expenseClaim.aggregate({
        where: {
          companyId,
          payableLedgerId: ledgerId,
          status: 'ACCOUNTS_APPROVED',
        },
        _sum: { totalAmount: true },
        _count: { _all: true },
      });
      const reservedAmount = AccountingMath.from(agg?._sum?.totalAmount || 0).toDecimalPlaces(4);
      const openClaimCount = Number(agg?._count?._all || 0);
      return {
        reservedAmount: AccountingMath.gt(reservedAmount, 0) ? reservedAmount : new Decimal(0),
        openClaimCount,
      };
    }

    if (typeof txClient.expenseClaim?.findMany === 'function') {
      const claims = await txClient.expenseClaim.findMany({
        where: {
          companyId,
          payableLedgerId: ledgerId,
          status: 'ACCOUNTS_APPROVED',
        },
        select: { totalAmount: true },
      });
      let sum = new Decimal(0);
      for (const claim of claims || []) {
        sum = sum.plus(AccountingMath.from(claim.totalAmount || 0));
      }
      return {
        reservedAmount: AccountingMath.gt(sum, 0) ? sum.toDecimalPlaces(4) : new Decimal(0),
        openClaimCount: (claims || []).length,
      };
    }

    return { reservedAmount: new Decimal(0), openClaimCount: 0 };
  }

  /**
   * Batch computes open ACCOUNTS_APPROVED Expense Claim reservations across candidate payable ledgers.
   */
  private static async getBatchOpenExpenseClaimReservedAmounts(
    companyId: string,
    ledgerIds: string[],
    txClient: any = prisma
  ): Promise<Map<string, Decimal>> {
    const result = new Map<string, Decimal>();
    if (ledgerIds.length === 0) return result;

    if (typeof txClient.expenseClaim?.groupBy === 'function') {
      const grouped = await txClient.expenseClaim.groupBy({
        by: ['payableLedgerId'],
        where: {
          companyId,
          payableLedgerId: { in: ledgerIds },
          status: 'ACCOUNTS_APPROVED',
        },
        _sum: { totalAmount: true },
      });
      for (const row of grouped || []) {
        if (row.payableLedgerId) {
          const sum = AccountingMath.from(row._sum?.totalAmount || 0).toDecimalPlaces(4);
          if (AccountingMath.gt(sum, 0)) {
            result.set(row.payableLedgerId, sum);
          }
        }
      }
      return result;
    }

    if (typeof txClient.expenseClaim?.findMany === 'function') {
      const claims = await txClient.expenseClaim.findMany({
        where: {
          companyId,
          payableLedgerId: { in: ledgerIds },
          status: 'ACCOUNTS_APPROVED',
        },
        select: { payableLedgerId: true, totalAmount: true },
      });
      for (const claim of claims || []) {
        if (!claim.payableLedgerId) continue;
        const next = (result.get(claim.payableLedgerId) || new Decimal(0))
          .plus(AccountingMath.from(claim.totalAmount || 0))
          .toDecimalPlaces(4);
        result.set(claim.payableLedgerId, next);
      }
    }

    return result;
  }

  /**
   * Lists eligible existing active ledgers for a selected Payment Voucher category,
   * along with authoritative outstanding balances (where applicable) and eligible
   * Advance / On Account asset ledgers for excess payment handling.
   */
  public static async getEligibleLedgers(
    companyId: string,
    rawCategory: PaymentVoucherCategory
  ): Promise<PaymentVoucherEligibleLedgersResponse> {
    const category = this.validateCategory(rawCategory);
    const ctx = await this.loadEligibilityContext(companyId, prisma);

    const allActiveLedgers = (await prisma.accountLedger.findMany({
      where: { companyId, isActive: true },
      include: LEDGER_ELIGIBILITY_INCLUDE,
      orderBy: [{ code: 'asc' }, { name: 'asc' }],
    })) as CandidateLedgerRecord[];

    const eligibleLedgers = allActiveLedgers.filter(
      (l) => this.evaluateLedgerEligibility(l, category, ctx).eligible
    );

    const payableLedgers = eligibleLedgers.filter((l) =>
      this.supportsOutstandingBalance(category, l.group.rootType, l.paymentClassification ?? null)
    );
    const [signedBalanceMap, reservedClaimMap] = await Promise.all([
      this.getBatchSignedPayableBalances(companyId, payableLedgers, prisma),
      this.getBatchOpenExpenseClaimReservedAmounts(
        companyId,
        payableLedgers.map((l) => l.id),
        prisma
      ),
    ]);

    const ledgers: PaymentVoucherEligibleLedgerItem[] = eligibleLedgers.map((l) => {
      const supportsOutstanding = this.supportsOutstandingBalance(
        category,
        l.group.rootType,
        l.paymentClassification ?? null
      );
      const ownership = this.evaluateEmployeeMainLedgerOwnership(l, ctx);
      const isEmployeeMainLedger = ownership.isIndividualEmployeeMainLedger;
      const allowsContinuousDebit = category === 'SALARY_EMPLOYEE' && isEmployeeMainLedger;

      const signedGl = supportsOutstanding ? signedBalanceMap.get(l.id) ?? new Decimal(0) : null;
      const reserved = supportsOutstanding ? reservedClaimMap.get(l.id) ?? new Decimal(0) : new Decimal(0);
      const effectiveSigned =
        signedGl !== null ? signedGl.minus(reserved).toDecimalPlaces(4) : null;
      const availableBal =
        effectiveSigned !== null
          ? AccountingMath.gt(effectiveSigned, 0)
            ? effectiveSigned
            : new Decimal(0)
          : null;
      const balanceType = effectiveSigned !== null ? this.getSignedBalanceType(effectiveSigned) : undefined;
      const absBal = effectiveSigned !== null ? effectiveSigned.abs().toDecimalPlaces(4) : null;

      let outstandingBalanceLabel = 'Not Applicable';
      if (supportsOutstanding && effectiveSigned !== null && absBal !== null) {
        if (allowsContinuousDebit) {
          outstandingBalanceLabel =
            balanceType === 'DEBIT'
              ? `${AccountingMath.format(absBal)} DR`
              : balanceType === 'CREDIT'
                ? `${AccountingMath.format(absBal)} CR`
                : '0.0000';
        } else {
          outstandingBalanceLabel = AccountingMath.format(availableBal ?? new Decimal(0));
        }
      }

      return {
        id: l.id,
        code: l.code,
        name: l.name,
        groupId: l.groupId,
        groupName: l.group.name,
        rootType: l.group.rootType,
        currency: l.currency,
        employeeId: ownership.ownerEmployeeId ?? l.employeeId,
        isEmployeeMainLedger,
        allowsContinuousDebit,
        paymentClassification: l.paymentClassification ?? null,
        supportsOutstandingBalance: supportsOutstanding,
        outstandingBalance: availableBal !== null ? AccountingMath.format(availableBal) : null,
        outstandingBalanceLabel,
        netPayableBalance: effectiveSigned !== null ? AccountingMath.format(effectiveSigned) : null,
        currentBalance: absBal !== null ? AccountingMath.format(absBal) : null,
        currentBalanceType: balanceType,
        reservedExpenseClaimAmount: AccountingMath.gt(reserved, 0)
          ? AccountingMath.format(reserved)
          : null,
      };
    });

    const advanceLedgers = allActiveLedgers
      .filter((l) => this.evaluateAdvanceLedgerEligibility(l, category, ctx).eligible)
      .map((l) => ({
        id: l.id,
        code: l.code,
        name: l.name,
        groupName: l.group.name,
        paymentClassification: l.paymentClassification ?? null,
      }));

    // Phase 6: Include tenant-scoped eligible Cash ledgers & active mapped Bank accounts
    // directly in Payment Voucher eligible-ledgers response so PAYMENT_VOUCHER:VIEW users
    // do not depend on COMPANY:VIEW to populate the Payment From dropdown.
    let cashLedgers: ContraEligibleLedgerItem[] = [];
    let defaultCashLedgerId: string | null = null;
    let activeBankAccounts: CompanyBankAccountItem[] = [];
    const paymentSources: PaymentVoucherSourceAccountItem[] = [];
    const seenCashLedgerIds = new Set<string>();
    const seenBankAccountIds = new Set<string>();

    try {
      const contraEligible = await ContraService.getEligibleLedgers(companyId);
      if (contraEligible && Array.isArray(contraEligible.cashLedgers)) {
        cashLedgers = contraEligible.cashLedgers.filter((item) => {
          if (!item?.id || seenCashLedgerIds.has(item.id)) return false;
          seenCashLedgerIds.add(item.id);
          return true;
        });
        defaultCashLedgerId =
          contraEligible.defaultCashLedgerId ??
          cashLedgers.find((c) => c.isDefaultCash)?.id ??
          cashLedgers[0]?.id ??
          null;
      }
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') {
        console.warn('[PAYMENT_VOUCHER] Failed to load eligible Cash ledgers:', err);
      }
      // Minimal test mocks without full ContraService delegates fall back cleanly below
    }

    try {
      if (typeof (prisma as any)?.companyBankAccount?.findMany === 'function') {
        const listedBanks = await prisma.companyBankAccount.findMany({
          where: { companyId, isActive: true },
          include: {
            ledger: {
              select: {
                id: true,
                code: true,
                name: true,
                isActive: true,
              },
            },
          },
          orderBy: [{ isDefault: 'desc' }, { bankName: 'asc' }],
        });
        if (Array.isArray(listedBanks)) {
          activeBankAccounts = listedBanks
            .filter((b: any) => {
              if (!b?.id || b.isActive === false || seenBankAccountIds.has(b.id)) return false;
              seenBankAccountIds.add(b.id);
              return true;
            })
            .map((b: any): CompanyBankAccountItem => ({
              id: b.id,
              companyId: b.companyId || companyId,
              bankName: b.bankName || '',
              accountHolderName: b.accountHolderName || '',
              accountNumber: this.safeMaskBankAccountNumber(b.accountNumber) || '',
              routingCode: null,
              branchName: b.branchName ?? null,
              swiftBic: null,
              iban: null,
              upiId: null,
              accountType: b.accountType ?? null,
              currency: b.currency || 'USD',
              isDefault: Boolean(b.isDefault),
              isActive: true,
              showOnInvoices: Boolean(b.showOnInvoices),
              showOnQuotations: Boolean(b.showOnQuotations),
              ledgerId: b.ledger?.isActive !== false ? (b.ledgerId ?? null) : null,
              ledgerCode: b.ledger?.isActive !== false ? (b.ledger?.code ?? null) : null,
              ledgerName: b.ledger?.isActive !== false ? (b.ledger?.name ?? null) : null,
              createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : String(b.createdAt || ''),
              updatedAt: b.updatedAt instanceof Date ? b.updatedAt.toISOString() : String(b.updatedAt || ''),
            }));
        }
      }
    } catch {
      // Minimal test mocks without full companyBankAccount delegates fall back cleanly
    }

    for (const c of cashLedgers) {
      paymentSources.push({
        id: c.id,
        sourceType: 'CASH',
        bankAccountId: null,
        ledgerId: c.id,
        ledgerCode: c.code ?? null,
        ledgerName: c.name,
        groupName: c.groupName,
        bankName: null,
        accountHolderName: null,
        accountNumber: null,
        accountType: 'CASH',
        currency: null,
        isDefault: Boolean(c.isDefaultCash),
        isDefaultCash: Boolean(c.isDefaultCash),
        isMapped: true,
      });
    }

    for (const b of activeBankAccounts) {
      paymentSources.push({
        id: b.id,
        sourceType: 'BANK',
        bankAccountId: b.id,
        ledgerId: b.ledgerId ?? null,
        ledgerCode: b.ledgerCode ?? null,
        ledgerName: b.ledgerName || b.bankName,
        groupName: null,
        bankName: b.bankName,
        accountHolderName: b.accountHolderName,
        accountNumber: b.accountNumber,
        accountType: b.accountType ?? null,
        currency: b.currency ?? null,
        isDefault: Boolean(b.isDefault),
        isDefaultCash: false,
        isMapped: Boolean(b.ledgerId),
      });
    }

    return {
      category,
      ledgers,
      advanceLedgers,
      paymentSources,
      cashLedgers,
      bankAccounts: activeBankAccounts,
      defaultCashLedgerId,
    };
  }

  /**
   * Resolves and validates the CompanyBankAccount and its mandatory mapped active Cash/Bank GL ledger.
   * NEVER falls back to another ledger and NEVER auto-creates a ledger.
   */
  private static async resolveValidatedBankAccount(
    companyId: string,
    bankAccountId: string,
    paidToLedgerIds: string | string[],
    txClient: any
  ): Promise<{
    bankAccount: any;
    paymentFromLedgerId: string;
  }> {
    if (!isCanonicalUuid(bankAccountId)) {
      throw createHttpError('Valid bankAccountId (UUID) is required.', 400, 'INVALID_BANK_ACCOUNT_ID');
    }

    const bankAccount = await txClient.companyBankAccount.findFirst({
      where: { id: bankAccountId, companyId },
      include: {
        ledger: {
          include: { group: { select: { name: true, rootType: true } } },
        },
      },
    });

    if (!bankAccount) {
      throw createHttpError(
        'Selected Payment From Bank/Cash account was not found in this company.',
        404,
        'BANK_ACCOUNT_NOT_FOUND'
      );
    }

    if (!bankAccount.isActive) {
      throw createHttpError(
        `Bank/Cash account "${bankAccount.bankName}" is inactive and cannot be used for payments.`,
        400,
        'BANK_ACCOUNT_INACTIVE'
      );
    }

    if (!bankAccount.ledgerId) {
      throw createHttpError(
        `Bank/Cash account "${bankAccount.bankName}" is not mapped to an active General Ledger account. Map it to an active Cash/Bank GL ledger in Company Settings before recording payments.`,
        400,
        'BANK_ACCOUNT_GL_UNMAPPED'
      );
    }

    // Reuse Phase 1 bank-to-GL eligibility validator (active, tenant-owned, ASSET, non-receivable)
    const validatedLedgerId = await CompanyBankAccountService.validateBankLedgerMapping(
      companyId,
      bankAccount.ledgerId,
      txClient
    );

    if (!validatedLedgerId) {
      throw createHttpError(
        `Bank/Cash account "${bankAccount.bankName}" has no valid mapped General Ledger account.`,
        400,
        'BANK_ACCOUNT_GL_UNMAPPED'
      );
    }

    const targetIds = Array.isArray(paidToLedgerIds) ? paidToLedgerIds : [paidToLedgerIds];
    if (targetIds.includes(validatedLedgerId)) {
      throw createHttpError(
        'Payment From Bank/Cash GL ledger cannot be the same as a Paid To Ledger. Use Contra Voucher for internal Cash/Bank transfers.',
        400,
        'SELF_PAYMENT_NOT_ALLOWED'
      );
    }

    return { bankAccount, paymentFromLedgerId: validatedLedgerId };
  }

  private static isBankOnlyPaymentMethod(method: PaymentMethod): boolean {
    return method === 'BANK_TRANSFER' || method === 'CHEQUE' || method === 'CREDIT_CARD';
  }

  /**
   * Validates an active, tenant-scoped Cash ASSET ledger as a direct Cash payment source
   * (without requiring a CompanyBankAccount link). Rejects inactive ledgers, non-ASSET
   * ledgers, classified payment destination ledgers, mapped Bank ledgers, Customer AR
   * ledgers, and self-payment against any Paid To Ledger.
   */
  private static async resolveValidatedCashLedger(
    companyId: string,
    paymentFromLedgerId: string,
    paidToLedgerIds: string | string[],
    txClient: any
  ): Promise<{
    cashLedger: any;
    paymentFromLedgerId: string;
  }> {
    if (!isCanonicalUuid(paymentFromLedgerId)) {
      throw createHttpError(
        'Valid Cash paymentFromLedgerId (UUID) is required for Cash payments.',
        400,
        'INVALID_CASH_LEDGER_ID'
      );
    }

    const cashLedger = await txClient.accountLedger.findFirst({
      where: { id: paymentFromLedgerId, companyId },
      include: { group: { select: { name: true, rootType: true } } },
    });

    if (!cashLedger || cashLedger.companyId !== companyId) {
      throw createHttpError(
        'Selected Payment From Cash Ledger was not found in this company.',
        404,
        'CASH_LEDGER_NOT_FOUND'
      );
    }

    if (!cashLedger.isActive) {
      throw createHttpError(
        `Cash Ledger "${cashLedger.name}" is inactive and cannot be used as a payment source.`,
        400,
        'CASH_LEDGER_INACTIVE'
      );
    }

    if (cashLedger.group?.rootType !== 'ASSET') {
      throw createHttpError(
        `Payment From Cash Ledger "${cashLedger.name}" must be an active ASSET ledger (found ${cashLedger.group?.rootType || 'UNKNOWN'}).`,
        400,
        'INVALID_CASH_LEDGER'
      );
    }

    if (cashLedger.paymentClassification !== null && cashLedger.paymentClassification !== undefined) {
      throw createHttpError(
        `Ledger "${cashLedger.name}" has payment classification "${cashLedger.paymentClassification}" and cannot be used as a Cash payment source.`,
        400,
        'INVALID_CASH_LEDGER'
      );
    }

    if (typeof txClient?.companyBankAccount?.findFirst === 'function') {
      const mappedBank = await txClient.companyBankAccount.findFirst({
        where: { companyId, ledgerId: cashLedger.id, isActive: true },
        select: { id: true, bankName: true },
      });
      if (mappedBank) {
        throw createHttpError(
          `Ledger "${cashLedger.name}" is mapped to Bank Account "${mappedBank.bankName}" and cannot be used for Cash payments. Select an eligible Cash ledger or switch Payment Method to Bank Transfer / Cheque / Credit Card.`,
          400,
          'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN'
        );
      }
    }

    if (typeof txClient?.customer?.findFirst === 'function') {
      const mappedCustomer = await txClient.customer.findFirst({
        where: { companyId, receivableLedgerId: cashLedger.id },
        select: { id: true, name: true },
      });
      if (mappedCustomer) {
        throw createHttpError(
          `Customer Receivable ledger "${cashLedger.name}" cannot be used as a Cash payment source.`,
          400,
          'INVALID_CASH_LEDGER'
        );
      }
    }

    const accountType = ContraService.classifyAccountType(
      cashLedger.name,
      cashLedger.group?.name,
      {
        isMappedActiveBank: false,
        paymentClassification: cashLedger.paymentClassification ?? null,
        isCustomerReceivable: false,
      }
    );

    if (accountType !== 'CASH') {
      throw createHttpError(
        `Ledger "${cashLedger.name}" is not classified as an eligible Cash ledger and cannot be used as a Cash payment source.`,
        400,
        'INVALID_CASH_LEDGER'
      );
    }

    const targetIds = Array.isArray(paidToLedgerIds) ? paidToLedgerIds : [paidToLedgerIds];
    if (targetIds.includes(cashLedger.id)) {
      throw createHttpError(
        'Payment From Cash Ledger cannot be the same as a Paid To Ledger. Use Contra Voucher for internal Cash/Bank transfers.',
        400,
        'SELF_PAYMENT_NOT_ALLOWED'
      );
    }

    return { cashLedger, paymentFromLedgerId: cashLedger.id };
  }

  /**
   * Payment-method-aware source resolver for Payment Vouchers (Phase 6):
   * - CASH: requires an active eligible Cash ASSET ledger (bankAccountId = null); rejects Bank sources.
   * - BANK_TRANSFER / CHEQUE / CREDIT_CARD: requires an active mapped CompanyBankAccount; rejects Cash-only ledgers.
   * - OTHER: accepts either an active mapped CompanyBankAccount OR an active eligible Cash ASSET ledger.
   *
   * `allowHistoricalCashBankLink` is ONLY enabled for approving/posting pre-Phase-6 CASH drafts
   * that were persisted with a non-null `bankAccountId` before this migration.
   */
  private static async resolveValidatedPaymentSource(params: {
    companyId: string;
    paymentMethod: PaymentMethod;
    bankAccountId: string | null;
    paymentFromLedgerId: string | null;
    paidToLedgerIds: string | string[];
    txClient: any;
    allowHistoricalCashBankLink?: boolean;
  }): Promise<{
    bankAccount: any | null;
    cashLedger: any | null;
    paymentFromLedgerId: string;
    sourceLabel: string;
    sourceCurrency: string | null;
  }> {
    const {
      companyId,
      paymentMethod,
      bankAccountId,
      paymentFromLedgerId,
      paidToLedgerIds,
      txClient,
      allowHistoricalCashBankLink = false,
    } = params;

    if (paymentMethod === 'CASH') {
      if (bankAccountId) {
        if (allowHistoricalCashBankLink) {
          const { bankAccount, paymentFromLedgerId: mappedLedgerId } =
            await this.resolveValidatedBankAccount(
              companyId,
              bankAccountId,
              paidToLedgerIds,
              txClient
            );
          return {
            bankAccount,
            cashLedger: null,
            paymentFromLedgerId: mappedLedgerId,
            sourceLabel: bankAccount.bankName,
            sourceCurrency: bankAccount.currency || null,
          };
        }
        throw createHttpError(
          'Bank accounts cannot be used for Cash payments. Select an eligible active Cash ledger (such as Cash) or switch Payment Method to Bank Transfer / Cheque / Credit Card.',
          400,
          'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN'
        );
      }

      if (!paymentFromLedgerId) {
        throw createHttpError(
          'An active eligible Cash Ledger is required for Cash payments.',
          400,
          'CASH_LEDGER_REQUIRED'
        );
      }

      const { cashLedger, paymentFromLedgerId: resolvedCashId } =
        await this.resolveValidatedCashLedger(
          companyId,
          paymentFromLedgerId,
          paidToLedgerIds,
          txClient
        );

      return {
        bankAccount: null,
        cashLedger,
        paymentFromLedgerId: resolvedCashId,
        sourceLabel: cashLedger.name,
        sourceCurrency: cashLedger.currency || null,
      };
    }

    if (this.isBankOnlyPaymentMethod(paymentMethod)) {
      if (!bankAccountId) {
        throw createHttpError(
          `A mapped active Company Bank Account is required for ${paymentMethod} payments. Cash-only ledgers cannot be used for Bank payment modes.`,
          400,
          'BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD'
        );
      }

      const { bankAccount, paymentFromLedgerId: mappedLedgerId } =
        await this.resolveValidatedBankAccount(
          companyId,
          bankAccountId,
          paidToLedgerIds,
          txClient
        );

      if (paymentFromLedgerId && paymentFromLedgerId !== mappedLedgerId) {
        throw createHttpError(
          `Provided paymentFromLedgerId does not match the General Ledger mapped to bank account "${bankAccount.bankName}".`,
          400,
          'CONFLICTING_PAYMENT_SOURCE_LEDGER'
        );
      }

      return {
        bankAccount,
        cashLedger: null,
        paymentFromLedgerId: mappedLedgerId,
        sourceLabel: bankAccount.bankName,
        sourceCurrency: bankAccount.currency || null,
      };
    }

    // OTHER payment method: permit either an active mapped Bank Account OR an active eligible Cash Ledger
    if (bankAccountId) {
      const { bankAccount, paymentFromLedgerId: mappedLedgerId } =
        await this.resolveValidatedBankAccount(
          companyId,
          bankAccountId,
          paidToLedgerIds,
          txClient
        );
      if (paymentFromLedgerId && paymentFromLedgerId !== mappedLedgerId) {
        throw createHttpError(
          `Provided paymentFromLedgerId does not match the General Ledger mapped to bank account "${bankAccount.bankName}".`,
          400,
          'CONFLICTING_PAYMENT_SOURCE_LEDGER'
        );
      }
      return {
        bankAccount,
        cashLedger: null,
        paymentFromLedgerId: mappedLedgerId,
        sourceLabel: bankAccount.bankName,
        sourceCurrency: bankAccount.currency || null,
      };
    }

    if (paymentFromLedgerId) {
      const { cashLedger, paymentFromLedgerId: resolvedCashId } =
        await this.resolveValidatedCashLedger(
          companyId,
          paymentFromLedgerId,
          paidToLedgerIds,
          txClient
        );
      return {
        bankAccount: null,
        cashLedger,
        paymentFromLedgerId: resolvedCashId,
        sourceLabel: cashLedger.name,
        sourceCurrency: cashLedger.currency || null,
      };
    }

    throw createHttpError(
      'Select an active mapped Bank Account or an active eligible Cash Ledger for Payment From.',
      400,
      'PAYMENT_SOURCE_REQUIRED'
    );
  }

  /**
   * Acquires canonical deadlock-free FOR SHARE locks on referenced AccountLedger rows
   * (strict ascending UUID order) BEFORE locking CompanyBankAccount FOR SHARE (AUDIT-MED-3).
   *
   * Conflict semantics under PostgreSQL READ COMMITTED:
   * - Strictly conflicts with `FOR UPDATE` in CompanyBankAccountService (bank remap/deactivate/delete),
   *   CoaService (reclassification/rootType/deactivation), and PayrollService.postPeriod(), eliminating
   *   phantom-insert races while allowing concurrent non-mutating voucher creations on the same bank account.
   * - Preserves the exact global lock DAG:
   *   [PaymentVoucher FOR UPDATE (if existing)] -> AccountLedger (sorted UUID) -> CompanyBankAccount (when non-null).
   */
  private static async acquireCanonicalReferenceShareLocks(params: {
    tx: any;
    companyId: string;
    paidToLedgerId?: string | null;
    paidToLedgerIds?: Array<string | null | undefined>;
    advanceLedgerId?: string | null;
    advanceLedgerIds?: Array<string | null | undefined>;
    bankAccountId?: string | null;
    knownPaymentFromLedgerId?: string | null;
  }): Promise<{ lockedLedgerIds: string[] }> {
    const {
      tx,
      companyId,
      paidToLedgerId,
      paidToLedgerIds,
      advanceLedgerId,
      advanceLedgerIds,
      bankAccountId,
      knownPaymentFromLedgerId,
    } = params;

    // Non-locking peek of bankAccount.ledgerId so ALL AccountLedger rows can be locked
    // in strict sorted canonical UUID order BEFORE CompanyBankAccount.
    let candidateBankLedgerId: string | null = null;
    if (isCanonicalUuid(bankAccountId) && typeof tx.companyBankAccount?.findFirst === 'function') {
      const peekedBank = await tx.companyBankAccount.findFirst({
        where: { id: bankAccountId, companyId },
        select: { id: true, ledgerId: true },
      });
      candidateBankLedgerId = peekedBank?.ledgerId || null;
    }

    const ledgerIdsToLock = Array.from(
      new Set(
        [
          paidToLedgerId,
          ...(paidToLedgerIds || []),
          advanceLedgerId,
          ...(advanceLedgerIds || []),
          candidateBankLedgerId,
          knownPaymentFromLedgerId,
        ].filter((lid): lid is string => isCanonicalUuid(lid))
      )
    ).sort();

    for (const lid of ledgerIdsToLock) {
      await lockAccountingRowForShare(tx, 'AccountLedger', companyId, lid);
    }

    if (isCanonicalUuid(bankAccountId)) {
      await lockAccountingRowForShare(tx, 'CompanyBankAccount', companyId, bankAccountId);
    }

    return { lockedLedgerIds: ledgerIdsToLock };
  }

  /**
   * Computes payable settlement vs excess advance split and validates advanceLedgerId when excess > 0.
   */
  private static async computePaymentSplit(params: {
    companyId: string;
    category: PaymentVoucherCategory;
    paidToLedger: CandidateLedgerRecord;
    paymentFromLedgerId: string;
    amount: Decimal;
    advanceLedgerId?: string | null;
    ctx: EligibilityContext;
    txClient: any;
  }): Promise<{
    supportsOutstanding: boolean;
    outstandingBalance: Decimal | null;
    settlementAmount: Decimal;
    excessAdvanceAmount: Decimal;
    validatedAdvanceLedgerId: string | null;
  }> {
    const {
      companyId,
      category,
      paidToLedger,
      paymentFromLedgerId,
      amount,
      advanceLedgerId,
      ctx,
      txClient,
    } = params;

    const supportsOutstanding = this.supportsOutstandingBalance(
      category,
      paidToLedger.group.rootType,
      paidToLedger.paymentClassification ?? null
    );

    if (!supportsOutstanding) {
      if (advanceLedgerId) {
        throw createHttpError(
          `Advance / On Account split ledger is only applicable to payable categories with an outstanding balance.`,
          400,
          'ADVANCE_LEDGER_NOT_APPLICABLE'
        );
      }
      return {
        supportsOutstanding: false,
        outstandingBalance: null,
        settlementAmount: amount,
        excessAdvanceAmount: new Decimal(0),
        validatedAdvanceLedgerId: null,
      };
    }

    // Batch 5B Decisions 2 & 3: SALARY_EMPLOYEE continuous Employee Main Ledger settlement
    // - Completely decoupled from EMPLOYEE_ADVANCE (never split excess to an Advance Asset ledger)
    // - Individual Employee Main Ledgers permit direct continuous DEBIT (including excess over credit / zero / already-DEBIT)
    // - Pooled company-level Payroll Payable & shared legacy ledgers NEVER permit continuous DEBIT
    // - Legacy open ACCOUNTS_APPROVED Expense Claims remain reserved so they cannot be double-paid
    if (category === 'SALARY_EMPLOYEE') {
      const normalizedSalaryAdvanceId = this.normalizeOptionalText(advanceLedgerId);
      if (normalizedSalaryAdvanceId) {
        throw createHttpError(
          'Salary / Employee payments post directly to the Employee Main Ledger and do not use an Employee Advance split ledger. Use standalone Employee Advance only for non-salary advances.',
          400,
          'ADVANCE_LEDGER_NOT_APPLICABLE'
        );
      }

      const [signedGlBalance, { reservedAmount: reservedExpenseClaimAmount, openClaimCount }] =
        await Promise.all([
          this.getLedgerSignedPayableBalance(companyId, paidToLedger.id, txClient),
          this.getOpenExpenseClaimReservedAmount(companyId, paidToLedger.id, txClient),
        ]);

      const ownership = this.evaluateEmployeeMainLedgerOwnership(paidToLedger, ctx);
      const availableNonClaimCredit = AccountingMath.gt(signedGlBalance, reservedExpenseClaimAmount)
        ? signedGlBalance.minus(reservedExpenseClaimAmount).toDecimalPlaces(4)
        : new Decimal(0);

      if (ownership.isIndividualEmployeeMainLedger) {
        // Preserve reservation ONLY for legacy open ACCOUNTS_APPROVED claims that can still be
        // separately reimbursed via ExpenseClaimService.recordPayment().
        // Batch 5B CREDITED_TO_LEDGER claims have reservedExpenseClaimAmount === 0 and settle together with salary.
        if (
          AccountingMath.gt(reservedExpenseClaimAmount, 0) &&
          AccountingMath.gt(amount, availableNonClaimCredit)
        ) {
          throw createHttpError(
            `Ledger "${paidToLedger.name}" has ${AccountingMath.format(reservedExpenseClaimAmount)} reserved across ${openClaimCount || 1} open legacy ACCOUNTS_APPROVED Expense Claim(s). Settle legacy Expense Claims through Expense Claims → Record Payment before paying above the available non-claim balance (${AccountingMath.format(availableNonClaimCredit)}).`,
            409,
            'EXPENSE_CLAIM_PAYABLE_RESERVED'
          );
        }

        const signedSnapshot = signedGlBalance.minus(reservedExpenseClaimAmount).toDecimalPlaces(4);
        return {
          supportsOutstanding: true,
          outstandingBalance: signedSnapshot,
          settlementAmount: amount,
          excessAdvanceAmount: new Decimal(0),
          validatedAdvanceLedgerId: null,
        };
      }

      // Pooled company-level Payroll Payable control ledger or shared legacy EMPLOYEE_PAYABLE ledger:
      // NEVER permit continuous DEBIT (excess over available credit balance is strictly blocked).
      if (AccountingMath.gt(amount, availableNonClaimCredit)) {
        if (AccountingMath.gt(reservedExpenseClaimAmount, 0)) {
          throw createHttpError(
            `Ledger "${paidToLedger.name}" has ${AccountingMath.format(reservedExpenseClaimAmount)} reserved across ${openClaimCount || 1} open legacy ACCOUNTS_APPROVED Expense Claim(s). Settle approved Expense Claims through Expense Claims → Record Payment. Available non-claim payable balance: ${AccountingMath.format(availableNonClaimCredit)}.`,
            409,
            'EXPENSE_CLAIM_PAYABLE_RESERVED'
          );
        }
        throw createHttpError(
          `Payment amount (${AccountingMath.format(amount)}) exceeds the available credit balance (${AccountingMath.format(availableNonClaimCredit)}) on pooled/shared Payroll Payable ledger "${paidToLedger.name}". Continuous debit balances are permitted only on individual Employee Main Ledgers.`,
          400,
          'POOLED_PAYROLL_DEBIT_NOT_ALLOWED'
        );
      }

      return {
        supportsOutstanding: true,
        outstandingBalance: availableNonClaimCredit,
        settlementAmount: amount,
        excessAdvanceAmount: new Decimal(0),
        validatedAdvanceLedgerId: null,
      };
    }

    const glOutstandingBalance = await this.getLedgerOutstandingBalance(
      companyId,
      paidToLedger.id,
      txClient
    );

    // Cross-module safeguard (HIGH-2):
    // Open ACCOUNTS_APPROVED Expense Claims accrued to this payable ledger MUST be settled
    // through ExpenseClaimService.recordPayment() so reimbursement payables can never be paid twice.
    const { reservedAmount: reservedExpenseClaimAmount, openClaimCount } =
      await this.getOpenExpenseClaimReservedAmount(companyId, paidToLedger.id, txClient);

    const outstandingBalance = AccountingMath.gt(glOutstandingBalance, reservedExpenseClaimAmount)
      ? glOutstandingBalance.minus(reservedExpenseClaimAmount).toDecimalPlaces(4)
      : new Decimal(0);

    let settlementAmount = amount;
    let excessAdvanceAmount = new Decimal(0);

    // Cap payable settlement at available unreserved payable balance so open ACCOUNTS_APPROVED
    // Expense Claims are NEVER consumed by a Payment Voucher (Defect 2B).
    if (AccountingMath.gt(amount, outstandingBalance)) {
      settlementAmount = outstandingBalance;
      excessAdvanceAmount = amount.minus(outstandingBalance).toDecimalPlaces(4);
    }

    let validatedAdvanceLedgerId: string | null = null;
    const normalizedAdvanceId = this.normalizeOptionalText(advanceLedgerId);

    if (AccountingMath.gt(excessAdvanceAmount, 0)) {
      if (!normalizedAdvanceId) {
        if (AccountingMath.gt(reservedExpenseClaimAmount, 0)) {
          throw createHttpError(
            `Ledger "${paidToLedger.name}" has ${AccountingMath.format(reservedExpenseClaimAmount)} reserved across ${openClaimCount || 1} open ACCOUNTS_APPROVED Expense Claim(s). Settle approved Expense Claims through Expense Claims → Record Payment, or select an eligible Advance / On Account Asset ledger to route the excess (${AccountingMath.format(excessAdvanceAmount)}) without consuming reserved claim funds. Available non-claim payable balance: ${AccountingMath.format(outstandingBalance)}.`,
            409,
            'EXPENSE_CLAIM_PAYABLE_RESERVED'
          );
        }
        throw createHttpError(
          `Payment amount (${AccountingMath.format(amount)}) exceeds the current outstanding payable balance (${AccountingMath.format(outstandingBalance)}) by ${AccountingMath.format(excessAdvanceAmount)}. Select an active Advance / On Account Asset ledger to record the excess.`,
          400,
          'EXCESS_PAYMENT_ADVANCE_LEDGER_REQUIRED'
        );
      }
      if (!isCanonicalUuid(normalizedAdvanceId)) {
        throw createHttpError(
          'Valid advanceLedgerId (UUID) is required for excess payment.',
          400,
          'INVALID_ADVANCE_LEDGER_ID'
        );
      }
      if (normalizedAdvanceId === paidToLedger.id) {
        throw createHttpError(
          'Advance / On Account ledger must be a separate Asset ledger and cannot be the same as the Paid To Payable ledger.',
          400,
          'INVALID_ADVANCE_LEDGER'
        );
      }

      const advanceLedger = (await txClient.accountLedger.findFirst({
        where: { id: normalizedAdvanceId, companyId },
        include: { group: { select: { name: true, rootType: true } } },
      })) as CandidateLedgerRecord | null;

      if (!advanceLedger) {
        throw createHttpError(
          'Selected Advance / On Account ledger was not found in this company.',
          404,
          'ADVANCE_LEDGER_NOT_FOUND'
        );
      }

      const advCheck = this.evaluateAdvanceLedgerEligibility(
        advanceLedger,
        category,
        ctx,
        paymentFromLedgerId
      );
      if (!advCheck.eligible) {
        throw createHttpError(
          advCheck.reason || 'Selected Advance / On Account ledger is not eligible.',
          400,
          'INELIGIBLE_ADVANCE_LEDGER'
        );
      }
      validatedAdvanceLedgerId = advanceLedger.id;
    } else if (normalizedAdvanceId) {
      // Allow pre-attaching a valid advance ledger on draft (in case outstanding changes before posting)
      if (!isCanonicalUuid(normalizedAdvanceId)) {
        throw createHttpError(
          'Valid advanceLedgerId (UUID) is required when provided.',
          400,
          'INVALID_ADVANCE_LEDGER_ID'
        );
      }
      const advanceLedger = (await txClient.accountLedger.findFirst({
        where: { id: normalizedAdvanceId, companyId },
        include: { group: { select: { name: true, rootType: true } } },
      })) as CandidateLedgerRecord | null;

      if (!advanceLedger) {
        throw createHttpError(
          'Selected Advance / On Account ledger was not found in this company.',
          404,
          'ADVANCE_LEDGER_NOT_FOUND'
        );
      }

      const advCheck = this.evaluateAdvanceLedgerEligibility(
        advanceLedger,
        category,
        ctx,
        paymentFromLedgerId
      );
      if (!advCheck.eligible) {
        throw createHttpError(
          advCheck.reason || 'Selected Advance / On Account ledger is not eligible.',
          400,
          'INELIGIBLE_ADVANCE_LEDGER'
        );
      }
      validatedAdvanceLedgerId = advanceLedger.id;
    }

    return {
      supportsOutstanding: true,
      outstandingBalance,
      settlementAmount,
      excessAdvanceAmount,
      validatedAdvanceLedgerId,
    };
  }

  /**
   * Resolves all line ledgers (re-fetched under lock), validates every line's eligibility,
   * and evaluates cumulative payable balance & excess-advance splits in lineNumber order.
   *
   * Guarantees:
   * - Every line is validated with evaluateLedgerEligibility (blocks Payroll Salary Expense,
   *   inactive ledgers, bank/cash accounts, customer AR, cross-employee conflicts).
   * - Repeated appearances of the same payable ledger within one voucher share ONE cumulative
   *   remaining-balance tracker so the same payable credit is never settled twice.
   * - Open ACCOUNTS_APPROVED Expense Claim reservations are protected across cumulative lines.
   * - Batch 5B SALARY_EMPLOYEE decoupling: individual Employee Main Ledgers allow continuous DEBIT;
   *   pooled Payroll Payable blocks excess; EMPLOYEE_ADVANCE split ledger is strictly forbidden.
   * - Optional explicit line settlementAmount/excessAdvanceAmount pairs must agree with
   *   authoritative splits.
   */
  private static async computeMultiLinePaymentSplits(params: {
    companyId: string;
    category: PaymentVoucherCategory;
    lines: NormalizedPaymentLineInput[];
    paymentFromLedgerId: string;
    ctx: EligibilityContext;
    txClient: any;
    isLegacySingleLine?: boolean;
  }): Promise<{
    lineSplits: ComputedPaymentLineSplit[];
    totalAmount: Decimal;
    totalSettlementAmount: Decimal;
    totalExcessAdvanceAmount: Decimal;
    headerSupportsOutstanding: boolean;
    headerOutstandingSnapshot: Decimal | null;
    headerPaidToLedgerId: string | null;
    headerAdvanceLedgerId: string | null;
  }> {
    const {
      companyId,
      category,
      lines,
      paymentFromLedgerId,
      ctx,
      txClient,
      isLegacySingleLine = false,
    } = params;

    // Fetch and cache every unique destination ledger under lock
    const ledgerMap = new Map<string, CandidateLedgerRecord>();
    for (const line of lines) {
      if (ledgerMap.has(line.ledgerId)) continue;
      const found = (await txClient.accountLedger.findFirst({
        where: { id: line.ledgerId, companyId },
        include: LEDGER_ELIGIBILITY_INCLUDE,
      })) as CandidateLedgerRecord | null;
      if (!found) {
        throw createHttpError(
          lines.length > 1
            ? `Line ${line.lineNumber}: Selected Paid To Ledger was not found in this company.`
            : 'Selected Paid To Ledger was not found in this company.',
          404,
          'LEDGER_NOT_FOUND'
        );
      }
      const eligibility = this.evaluateLedgerEligibility(found, category, ctx);
      if (!eligibility.eligible) {
        throw createHttpError(
          eligibility.reason ||
            `Selected ledger "${found.name}" is not eligible for ${PAYMENT_VOUCHER_CATEGORY_LABELS[category]}.`,
          400,
          'INELIGIBLE_LEDGER'
        );
      }
      ledgerMap.set(line.ledgerId, found);
    }

    // Preserve exact legacy single-ledger split execution path when single line & no explicit lines array
    if (isLegacySingleLine && lines.length === 1) {
      const single = lines[0];
      const ledger = ledgerMap.get(single.ledgerId)!;
      const split = await this.computePaymentSplit({
        companyId,
        category,
        paidToLedger: ledger,
        paymentFromLedgerId,
        amount: single.amount,
        advanceLedgerId: single.advanceLedgerId,
        ctx,
        txClient,
      });
      return {
        lineSplits: [
          {
            lineNumber: 1,
            ledger,
            amount: single.amount,
            description: single.description,
            referenceNumber: single.referenceNumber,
            supportsOutstanding: split.supportsOutstanding,
            outstandingBalanceSnapshot: split.outstandingBalance,
            settlementAmount: split.settlementAmount,
            excessAdvanceAmount: split.excessAdvanceAmount,
            validatedAdvanceLedgerId: split.validatedAdvanceLedgerId,
          },
        ],
        totalAmount: single.amount,
        totalSettlementAmount: split.settlementAmount,
        totalExcessAdvanceAmount: split.excessAdvanceAmount,
        headerSupportsOutstanding: split.supportsOutstanding,
        headerOutstandingSnapshot: split.outstandingBalance,
        headerPaidToLedgerId: ledger.id,
        headerAdvanceLedgerId: split.validatedAdvanceLedgerId,
      };
    }

    // Track per-ledger cumulative payable state across repeated lines in this voucher
    const salaryLedgerState = new Map<
      string,
      { remainingSigned: Decimal; reservedAmount: Decimal; openClaimCount: number }
    >();
    const payableLedgerState = new Map<
      string,
      { remainingAvailable: Decimal; reservedAmount: Decimal; openClaimCount: number }
    >();
    const initialSnapshotByLedger = new Map<string, Decimal>();

    const lineSplits: ComputedPaymentLineSplit[] = [];
    let totalAmount = new Decimal(0);
    let totalSettlementAmount = new Decimal(0);
    let totalExcessAdvanceAmount = new Decimal(0);
    let anySupportsOutstanding = false;

    for (const line of lines) {
      const ledger = ledgerMap.get(line.ledgerId)!;
      const supportsOutstanding = this.supportsOutstandingBalance(
        category,
        ledger.group.rootType,
        ledger.paymentClassification ?? null
      );

      let outstandingSnapshot: Decimal | null = null;
      let settlementAmount = line.amount;
      let excessAdvanceAmount = new Decimal(0);
      let validatedAdvanceLedgerId: string | null = null;

      if (!supportsOutstanding) {
        if (line.advanceLedgerId) {
          throw createHttpError(
            `Line ${line.lineNumber}: Advance / On Account split ledger is only applicable to payable categories with an outstanding balance.`,
            400,
            'ADVANCE_LEDGER_NOT_APPLICABLE'
          );
        }
      } else if (category === 'SALARY_EMPLOYEE') {
        anySupportsOutstanding = true;
        if (line.advanceLedgerId) {
          throw createHttpError(
            `Line ${line.lineNumber}: Salary / Employee payments post directly to the Employee Main Ledger and do not use an Employee Advance split ledger. Use standalone Employee Advance only for non-salary advances.`,
            400,
            'ADVANCE_LEDGER_NOT_APPLICABLE'
          );
        }

        let state = salaryLedgerState.get(ledger.id);
        if (!state) {
          const [signedGlBalance, { reservedAmount, openClaimCount }] = await Promise.all([
            this.getLedgerSignedPayableBalance(companyId, ledger.id, txClient),
            this.getOpenExpenseClaimReservedAmount(companyId, ledger.id, txClient),
          ]);
          state = {
            remainingSigned: signedGlBalance,
            reservedAmount,
            openClaimCount,
          };
          salaryLedgerState.set(ledger.id, state);
          initialSnapshotByLedger.set(
            ledger.id,
            signedGlBalance.minus(reservedAmount).toDecimalPlaces(4)
          );
        }

        const ownership = this.evaluateEmployeeMainLedgerOwnership(ledger, ctx);
        const availableNonClaimCredit = AccountingMath.gt(
          state.remainingSigned,
          state.reservedAmount
        )
          ? state.remainingSigned.minus(state.reservedAmount).toDecimalPlaces(4)
          : new Decimal(0);

        if (ownership.isIndividualEmployeeMainLedger) {
          if (
            AccountingMath.gt(state.reservedAmount, 0) &&
            AccountingMath.gt(line.amount, availableNonClaimCredit)
          ) {
            throw createHttpError(
              `Line ${line.lineNumber}: Ledger "${ledger.name}" has ${AccountingMath.format(state.reservedAmount)} reserved across ${state.openClaimCount || 1} open legacy ACCOUNTS_APPROVED Expense Claim(s). Settle legacy Expense Claims through Expense Claims → Record Payment before paying above the available non-claim balance (${AccountingMath.format(availableNonClaimCredit)}).`,
              409,
              'EXPENSE_CLAIM_PAYABLE_RESERVED'
            );
          }
          outstandingSnapshot = state.remainingSigned
            .minus(state.reservedAmount)
            .toDecimalPlaces(4);
          state.remainingSigned = state.remainingSigned.minus(line.amount).toDecimalPlaces(4);
        } else {
          if (AccountingMath.gt(line.amount, availableNonClaimCredit)) {
            if (AccountingMath.gt(state.reservedAmount, 0)) {
              throw createHttpError(
                `Line ${line.lineNumber}: Ledger "${ledger.name}" has ${AccountingMath.format(state.reservedAmount)} reserved across ${state.openClaimCount || 1} open legacy ACCOUNTS_APPROVED Expense Claim(s). Available non-claim payable balance: ${AccountingMath.format(availableNonClaimCredit)}.`,
                409,
                'EXPENSE_CLAIM_PAYABLE_RESERVED'
              );
            }
            throw createHttpError(
              `Line ${line.lineNumber}: Payment amount (${AccountingMath.format(line.amount)}) exceeds remaining available credit balance (${AccountingMath.format(availableNonClaimCredit)}) on pooled/shared Payroll Payable ledger "${ledger.name}". Continuous debit balances are permitted only on individual Employee Main Ledgers.`,
              400,
              'POOLED_PAYROLL_DEBIT_NOT_ALLOWED'
            );
          }
          outstandingSnapshot = availableNonClaimCredit;
          state.remainingSigned = state.remainingSigned.minus(line.amount).toDecimalPlaces(4);
        }

        settlementAmount = line.amount;
        excessAdvanceAmount = new Decimal(0);
        validatedAdvanceLedgerId = null;
      } else {
        anySupportsOutstanding = true;
        let state = payableLedgerState.get(ledger.id);
        if (!state) {
          const [glOutstandingBalance, { reservedAmount, openClaimCount }] = await Promise.all([
            this.getLedgerOutstandingBalance(companyId, ledger.id, txClient),
            this.getOpenExpenseClaimReservedAmount(companyId, ledger.id, txClient),
          ]);
          const initialAvailable = AccountingMath.gt(glOutstandingBalance, reservedAmount)
            ? glOutstandingBalance.minus(reservedAmount).toDecimalPlaces(4)
            : new Decimal(0);
          state = {
            remainingAvailable: initialAvailable,
            reservedAmount,
            openClaimCount,
          };
          payableLedgerState.set(ledger.id, state);
          initialSnapshotByLedger.set(ledger.id, initialAvailable);
        }

        outstandingSnapshot = state.remainingAvailable;
        if (AccountingMath.gt(line.amount, state.remainingAvailable)) {
          settlementAmount = state.remainingAvailable;
          excessAdvanceAmount = line.amount.minus(state.remainingAvailable).toDecimalPlaces(4);
        } else {
          settlementAmount = line.amount;
          excessAdvanceAmount = new Decimal(0);
        }

        state.remainingAvailable = state.remainingAvailable
          .minus(settlementAmount)
          .toDecimalPlaces(4);

        const normalizedAdvanceId = line.advanceLedgerId;
        if (AccountingMath.gt(excessAdvanceAmount, 0)) {
          if (!normalizedAdvanceId) {
            if (AccountingMath.gt(state.reservedAmount, 0)) {
              throw createHttpError(
                `Line ${line.lineNumber}: Ledger "${ledger.name}" has ${AccountingMath.format(state.reservedAmount)} reserved across ${state.openClaimCount || 1} open ACCOUNTS_APPROVED Expense Claim(s). Available non-claim payable balance: ${AccountingMath.format(outstandingSnapshot)}.`,
                409,
                'EXPENSE_CLAIM_PAYABLE_RESERVED'
              );
            }
            throw createHttpError(
              `Line ${line.lineNumber}: Payment amount (${AccountingMath.format(line.amount)}) exceeds remaining outstanding payable balance (${AccountingMath.format(outstandingSnapshot)}) by ${AccountingMath.format(excessAdvanceAmount)}. Select an active Advance / On Account Asset ledger to record the excess.`,
              400,
              'EXCESS_PAYMENT_ADVANCE_LEDGER_REQUIRED'
            );
          }
          if (normalizedAdvanceId === ledger.id) {
            throw createHttpError(
              `Line ${line.lineNumber}: Advance / On Account ledger must be a separate Asset ledger and cannot be the same as the Paid To Payable ledger.`,
              400,
              'INVALID_ADVANCE_LEDGER'
            );
          }
          const advanceLedger = (await txClient.accountLedger.findFirst({
            where: { id: normalizedAdvanceId, companyId },
            include: { group: { select: { name: true, rootType: true } } },
          })) as CandidateLedgerRecord | null;
          if (!advanceLedger) {
            throw createHttpError(
              `Line ${line.lineNumber}: Selected Advance / On Account ledger was not found in this company.`,
              404,
              'ADVANCE_LEDGER_NOT_FOUND'
            );
          }
          const advCheck = this.evaluateAdvanceLedgerEligibility(
            advanceLedger,
            category,
            ctx,
            paymentFromLedgerId
          );
          if (!advCheck.eligible) {
            throw createHttpError(
              advCheck.reason || `Line ${line.lineNumber}: Selected Advance / On Account ledger is not eligible.`,
              400,
              'INELIGIBLE_ADVANCE_LEDGER'
            );
          }
          validatedAdvanceLedgerId = advanceLedger.id;
        } else if (normalizedAdvanceId) {
          if (normalizedAdvanceId === ledger.id) {
            throw createHttpError(
              `Line ${line.lineNumber}: Advance / On Account ledger cannot be the same as the Paid To Payable ledger.`,
              400,
              'INVALID_ADVANCE_LEDGER'
            );
          }
          const advanceLedger = (await txClient.accountLedger.findFirst({
            where: { id: normalizedAdvanceId, companyId },
            include: { group: { select: { name: true, rootType: true } } },
          })) as CandidateLedgerRecord | null;
          if (!advanceLedger) {
            throw createHttpError(
              `Line ${line.lineNumber}: Selected Advance / On Account ledger was not found in this company.`,
              404,
              'ADVANCE_LEDGER_NOT_FOUND'
            );
          }
          const advCheck = this.evaluateAdvanceLedgerEligibility(
            advanceLedger,
            category,
            ctx,
            paymentFromLedgerId
          );
          if (!advCheck.eligible) {
            throw createHttpError(
              advCheck.reason || `Line ${line.lineNumber}: Selected Advance / On Account ledger is not eligible.`,
              400,
              'INELIGIBLE_ADVANCE_LEDGER'
            );
          }
          validatedAdvanceLedgerId = advanceLedger.id;
        }
      }

      if (
        line.requestedSettlementAmount !== null &&
        line.requestedExcessAdvanceAmount !== null
      ) {
        if (
          !AccountingMath.equals(line.requestedSettlementAmount, settlementAmount) ||
          !AccountingMath.equals(line.requestedExcessAdvanceAmount, excessAdvanceAmount)
        ) {
          throw createHttpError(
            `Line ${line.lineNumber}: Provided settlement/excess split (${AccountingMath.format(line.requestedSettlementAmount)} / ${AccountingMath.format(line.requestedExcessAdvanceAmount)}) does not match authoritative payable split (${AccountingMath.format(settlementAmount)} / ${AccountingMath.format(excessAdvanceAmount)}).`,
            400,
            'SETTLEMENT_SPLIT_MISMATCH'
          );
        }
      }

      totalAmount = totalAmount.plus(line.amount).toDecimalPlaces(4);
      totalSettlementAmount = totalSettlementAmount.plus(settlementAmount).toDecimalPlaces(4);
      totalExcessAdvanceAmount = totalExcessAdvanceAmount.plus(excessAdvanceAmount).toDecimalPlaces(4);

      lineSplits.push({
        lineNumber: line.lineNumber,
        ledger,
        amount: line.amount,
        description: line.description,
        referenceNumber: line.referenceNumber,
        supportsOutstanding,
        outstandingBalanceSnapshot: outstandingSnapshot,
        settlementAmount,
        excessAdvanceAmount,
        validatedAdvanceLedgerId,
      });
    }

    let headerOutstandingSnapshot: Decimal | null = null;
    if (anySupportsOutstanding) {
      headerOutstandingSnapshot =
        lineSplits.length === 1
          ? lineSplits[0].outstandingBalanceSnapshot
          : Array.from(initialSnapshotByLedger.values())
              .reduce((acc, val) => acc.plus(val), new Decimal(0))
              .toDecimalPlaces(4);
    }

    const headerPaidToLedgerId = lineSplits.length === 1 ? lineSplits[0].ledger.id : null;
    const headerAdvanceLedgerId =
      lineSplits.length === 1 ? lineSplits[0].validatedAdvanceLedgerId : null;

    return {
      lineSplits,
      totalAmount,
      totalSettlementAmount,
      totalExcessAdvanceAmount,
      headerSupportsOutstanding: anySupportsOutstanding,
      headerOutstandingSnapshot,
      headerPaidToLedgerId,
      headerAdvanceLedgerId,
    };
  }

  /**
   * Maps a Prisma PaymentVoucher record into the API DTO.
   * For historical vouchers with zero child PaymentVoucherLine rows, synthesizes a single
   * canonical line from the header fields so all consumers see a consistent structure.
   */
  private static mapVoucher(
    record: any,
    liveOutstandingBalance?: Decimal | null,
    liveSignedBalance?: Decimal | null
  ): PaymentVoucherItem {
    const rawLines: any[] = Array.isArray(record.lines) ? record.lines : [];
    const mappedLines: PaymentVoucherLineItem[] =
      rawLines.length > 0
        ? rawLines.map((line: any, idx: number) => {
            const lineSnapshot =
              line.outstandingBalanceSnapshot !== null &&
              line.outstandingBalanceSnapshot !== undefined
                ? AccountingMath.from(line.outstandingBalanceSnapshot).toDecimalPlaces(4)
                : null;
            return {
              id: line.id,
              paymentVoucherId: line.paymentVoucherId ?? record.id,
              lineNumber: line.lineNumber ?? idx + 1,
              ledgerId: line.ledgerId,
              ledgerCode: line.ledger?.code ?? null,
              ledgerName: line.ledger?.name || '',
              ledgerRootType: line.ledger?.group?.rootType as AccountRootType | undefined,
              ledgerClassification: (line.ledger?.paymentClassification ?? null) as
                | PaymentLedgerClassification
                | null,
              amount: AccountingMath.format(line.amount),
              description: line.description ?? null,
              referenceNumber: line.referenceNumber ?? null,
              advanceLedgerId: line.advanceLedgerId ?? null,
              advanceLedgerCode: line.advanceLedger?.code ?? null,
              advanceLedgerName: line.advanceLedger?.name ?? null,
              outstandingBalanceSnapshot:
                lineSnapshot !== null ? AccountingMath.format(lineSnapshot) : null,
              settlementAmount:
                line.settlementAmount !== null && line.settlementAmount !== undefined
                  ? AccountingMath.format(line.settlementAmount)
                  : null,
              excessAdvanceAmount:
                line.excessAdvanceAmount !== null && line.excessAdvanceAmount !== undefined
                  ? AccountingMath.format(line.excessAdvanceAmount)
                  : null,
            };
          })
        : record.paidToLedgerId
          ? [
              {
                id: `legacy-line-${record.id}`,
                paymentVoucherId: record.id,
                lineNumber: 1,
                ledgerId: record.paidToLedgerId,
                ledgerCode: record.paidToLedger?.code ?? null,
                ledgerName: record.paidToLedger?.name || '',
                ledgerRootType: record.paidToLedger?.group?.rootType as AccountRootType | undefined,
                ledgerClassification: (record.paidToLedger?.paymentClassification ?? null) as
                  | PaymentLedgerClassification
                  | null,
                amount: AccountingMath.format(record.amount),
                description: record.narration ?? null,
                referenceNumber: record.referenceNumber ?? null,
                advanceLedgerId: record.advanceLedgerId ?? null,
                advanceLedgerCode: record.advanceLedger?.code ?? null,
                advanceLedgerName: record.advanceLedger?.name ?? null,
                outstandingBalanceSnapshot:
                  record.outstandingBalanceSnapshot !== null &&
                  record.outstandingBalanceSnapshot !== undefined
                    ? AccountingMath.format(record.outstandingBalanceSnapshot)
                    : null,
                settlementAmount:
                  record.settlementAmount !== null && record.settlementAmount !== undefined
                    ? AccountingMath.format(record.settlementAmount)
                    : null,
                excessAdvanceAmount:
                  record.excessAdvanceAmount !== null && record.excessAdvanceAmount !== undefined
                    ? AccountingMath.format(record.excessAdvanceAmount)
                    : null,
              },
            ]
          : [];

    const isMultiLine = mappedLines.length > 1;
    const rootType = record.paidToLedger?.group?.rootType as AccountRootType | undefined;
    const classification = (record.paidToLedger?.paymentClassification ?? null) as
      | PaymentLedgerClassification
      | null;
    const isHistorical = record.status === 'POSTED' || record.status === 'REVERSED';
    const supportsOutstanding = isHistorical
      ? record.outstandingBalanceSnapshot !== null && record.outstandingBalanceSnapshot !== undefined
      : rootType
        ? this.supportsOutstandingBalance(record.category, rootType, classification)
        : mappedLines.some((l) =>
            l.ledgerRootType
              ? this.supportsOutstandingBalance(
                  record.category,
                  l.ledgerRootType,
                  l.ledgerClassification ?? null
                )
              : false
          ) ||
          (record.outstandingBalanceSnapshot !== null &&
            record.outstandingBalanceSnapshot !== undefined);

    const linkedEmployee = record.paidToLedger?.employee ?? null;
    const ownerEmployeeId =
      linkedEmployee && (!record.paidToLedger?.employeeId || record.paidToLedger.employeeId === linkedEmployee.id)
        ? linkedEmployee.id
        : record.paidToLedger?.employeeId ?? null;
    const isContinuousEmployeeLedger =
      record.category === 'SALARY_EMPLOYEE' &&
      rootType === 'LIABILITY' &&
      classification === 'EMPLOYEE_PAYABLE' &&
      Boolean(linkedEmployee && linkedEmployee.ledgerId === record.paidToLedgerId);

    const snapshotDecimal =
      record.outstandingBalanceSnapshot !== null && record.outstandingBalanceSnapshot !== undefined
        ? AccountingMath.from(record.outstandingBalanceSnapshot).toDecimalPlaces(4)
        : null;

    const payeeName = this.normalizeOptionalText(record.payeeName);
    const derivedPaidToLedgerName =
      record.paidToLedger?.name ||
      (isMultiLine
        ? payeeName
          ? `${payeeName} (${mappedLines.length} ledgers)`
          : `${mappedLines[0]?.ledgerName || 'Multiple Ledgers'} (+${mappedLines.length - 1} more)`
        : mappedLines[0]?.ledgerName || '');

    return {
      id: record.id,
      companyId: record.companyId,
      branchId: record.branchId ?? null,
      voucherNumber: record.voucherNumber,
      voucherDate:
        record.voucherDate instanceof Date
          ? record.voucherDate.toISOString().split('T')[0]
          : String(record.voucherDate).slice(0, 10),
      category: record.category,
      payeeName,
      paidToLedgerId: record.paidToLedgerId ?? null,
      paidToLedgerCode: record.paidToLedger?.code ?? (mappedLines.length === 1 ? mappedLines[0].ledgerCode ?? null : null),
      paidToLedgerName: derivedPaidToLedgerName,
      paidToLedgerRootType: rootType,
      paidToLedgerClassification: classification,
      paidToLedgerEmployeeId: ownerEmployeeId,
      isContinuousEmployeeLedger,
      advanceLedgerId: record.advanceLedgerId ?? null,
      advanceLedgerCode: record.advanceLedger?.code ?? null,
      advanceLedgerName: record.advanceLedger?.name ?? null,
      bankAccountId: record.bankAccountId ?? null,
      bankAccountName: record.bankAccount?.bankName || '',
      bankAccountMaskedNumber: record.bankAccount?.accountNumber
        ? this.safeMaskBankAccountNumber(record.bankAccount.accountNumber)
        : null,
      paymentFromLedgerId: record.paymentFromLedgerId,
      paymentFromLedgerCode: record.paymentFromLedger?.code ?? null,
      paymentFromLedgerName: record.paymentFromLedger?.name || '',
      currency: record.currency,
      amount: AccountingMath.format(record.amount),
      supportsOutstandingBalance: supportsOutstanding,
      outstandingBalanceSnapshot: snapshotDecimal !== null ? AccountingMath.format(snapshotDecimal) : null,
      outstandingBalanceSnapshotType:
        snapshotDecimal !== null ? this.getSignedBalanceType(snapshotDecimal) : undefined,
      currentOutstandingBalance:
        supportsOutstanding && liveOutstandingBalance !== undefined && liveOutstandingBalance !== null
          ? AccountingMath.format(liveOutstandingBalance)
          : null,
      currentSignedBalance:
        supportsOutstanding && liveSignedBalance !== undefined && liveSignedBalance !== null
          ? AccountingMath.format(liveSignedBalance)
          : null,
      currentBalanceType:
        supportsOutstanding && liveSignedBalance !== undefined && liveSignedBalance !== null
          ? this.getSignedBalanceType(liveSignedBalance)
          : undefined,
      settlementAmount:
        record.settlementAmount !== null && record.settlementAmount !== undefined
          ? AccountingMath.format(record.settlementAmount)
          : null,
      excessAdvanceAmount:
        record.excessAdvanceAmount !== null && record.excessAdvanceAmount !== undefined
          ? AccountingMath.format(record.excessAdvanceAmount)
          : null,
      paymentMethod: record.paymentMethod,
      referenceNumber: record.referenceNumber ?? null,
      narration: record.narration,
      lines: mappedLines,
      lineCount: mappedLines.length,
      status: record.status,
      idempotencyKey: record.idempotencyKey ?? null,
      fiscalPeriodId: record.fiscalPeriodId ?? null,
      finalSettlementId: record.finalSettlementId ?? null,
      finalSettlementNumber: record.finalSettlement?.settlementNumber ?? null,
      journalEntryId: record.journalEntryId ?? null,
      journalVoucherNumber: record.journalEntry?.voucherNumber ?? null,
      reversalJournalEntryId: record.reversalJournalEntryId ?? null,
      reversalJournalVoucherNumber: record.reversalJournalEntry?.voucherNumber ?? null,
      createdByUserId: record.createdByUserId,
      createdByUserName: record.createdByUser?.fullName ?? null,
      approvedByUserId: record.approvedByUserId ?? null,
      approvedByUserName: record.approvedByUser?.fullName ?? null,
      approvedAt: record.approvedAt
        ? record.approvedAt instanceof Date
          ? record.approvedAt.toISOString()
          : record.approvedAt
        : null,
      postedByUserId: record.postedByUserId ?? null,
      postedByUserName: record.postedByUser?.fullName ?? null,
      postedAt: record.postedAt
        ? record.postedAt instanceof Date
          ? record.postedAt.toISOString()
          : record.postedAt
        : null,
      reversedByUserId: record.reversedByUserId ?? null,
      reversedByUserName: record.reversedByUser?.fullName ?? null,
      reversedAt: record.reversedAt
        ? record.reversedAt instanceof Date
          ? record.reversedAt.toISOString()
          : record.reversedAt
        : null,
      reversalReason: record.reversalReason ?? null,
      createdAt:
        record.createdAt instanceof Date ? record.createdAt.toISOString() : record.createdAt,
      updatedAt:
        record.updatedAt instanceof Date ? record.updatedAt.toISOString() : record.updatedAt,
    };
  }

  /**
   * Verifies that an existing PaymentVoucher found for an idempotencyKey matches the
   * canonical business payload of the incoming create request (single or multi-line).
   */
  public static assertIdempotentPayloadMatches(
    existing: PaymentVoucherItem,
    expected: {
      voucherDate: string;
      category: PaymentVoucherCategory;
      payeeName?: string | null;
      paidToLedgerId: string | null;
      advanceLedgerId: string | null;
      bankAccountId: string | null;
      paymentFromLedgerId?: string | null;
      amount: Decimal;
      paymentMethod: PaymentMethod;
      referenceNumber: string | null;
      narration: string;
      finalSettlementId?: string | null;
      lines?: Array<{
        ledgerId: string;
        amount: Decimal;
        description: string | null;
        referenceNumber: string | null;
        advanceLedgerId: string | null;
      }>;
    }
  ): void {
    let linesMatch = true;
    if (expected.lines && expected.lines.length > 0) {
      const existingLines = existing.lines || [];
      if (existingLines.length !== expected.lines.length) {
        linesMatch = false;
      } else {
        for (let i = 0; i < expected.lines.length; i++) {
          const el = existingLines[i];
          const exp = expected.lines[i];
          if (
            el.ledgerId !== exp.ledgerId ||
            !AccountingMath.equals(AccountingMath.from(el.amount), exp.amount) ||
            (el.advanceLedgerId ?? null) !== exp.advanceLedgerId ||
            this.normalizeOptionalText(el.referenceNumber) !== exp.referenceNumber ||
            (expected.lines.length > 1 &&
              this.normalizeOptionalText(el.description) !== exp.description)
          ) {
            linesMatch = false;
            break;
          }
        }
      }
    }

    const matches =
      existing.voucherDate === expected.voucherDate &&
      existing.category === expected.category &&
      this.normalizeOptionalText(existing.payeeName) ===
        this.normalizeOptionalText(expected.payeeName) &&
      (existing.paidToLedgerId ?? null) === expected.paidToLedgerId &&
      (existing.advanceLedgerId ?? null) === expected.advanceLedgerId &&
      (existing.bankAccountId ?? null) === (expected.bankAccountId ?? null) &&
      (!expected.paymentFromLedgerId ||
        existing.paymentFromLedgerId === expected.paymentFromLedgerId) &&
      (existing.finalSettlementId ?? null) === (expected.finalSettlementId ?? null) &&
      AccountingMath.equals(AccountingMath.from(existing.amount ?? 0), expected.amount) &&
      existing.paymentMethod === expected.paymentMethod &&
      this.normalizeOptionalText(existing.referenceNumber) === expected.referenceNumber &&
      this.normalizeOptionalText(existing.narration) ===
        this.normalizeOptionalText(expected.narration) &&
      linesMatch;

    if (!matches) {
      throw createHttpError(
        'Idempotency key has already been used with a different Payment Voucher payload.',
        409,
        'IDEMPOTENCY_KEY_CONFLICT'
      );
    }
  }

  private static async assertFinalSettlementPayoutPermission(
    actor: AuthUser,
    action: 'VIEW' | 'EDIT' | 'APPROVE',
    operationDescription: string
  ): Promise<void> {
    const allowed = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'FINAL_SETTLEMENT',
      action
    );
    if (!allowed) {
      throw createHttpError(
        `Permission denied: FINAL_SETTLEMENT:${action} is required to ${operationDescription}.`,
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }
  }

  private static resolveEffectiveVoucherBranchId(record: any): string | null {
    return (
      record?.branchId ??
      record?.finalSettlement?.branchId ??
      record?.finalSettlement?.employee?.branchId ??
      null
    );
  }

  private static redactVoucherFinancials(item: PaymentVoucherItem): PaymentVoucherItem {
    return {
      ...item,
      paidToLedgerId: null,
      paidToLedgerCode: null,
      paidToLedgerName: '',
      advanceLedgerId: null,
      advanceLedgerCode: null,
      advanceLedgerName: null,
      bankAccountId: null,
      bankAccountName: '',
      bankAccountMaskedNumber: null,
      paymentFromLedgerId: null,
      paymentFromLedgerCode: null,
      paymentFromLedgerName: '',
      amount: null,
      financialRedacted: true,
      outstandingBalanceSnapshot: null,
      outstandingBalanceSnapshotType: undefined,
      currentOutstandingBalance: null,
      currentSignedBalance: null,
      currentBalanceType: undefined,
      settlementAmount: null,
      excessAdvanceAmount: null,
      lines: [],
    };
  }

  /**
   * Lists tenant-scoped Payment Vouchers with optional filters.
   * When `actor` is provided, enforces branch scope, FINAL_SETTLEMENT:VIEW parity
   * for F&F-linked payout vouchers, and financial redaction for restricted roles (H-01).
   */
  public static async listPaymentVouchers(
    companyId: string,
    filters?: {
      status?: PaymentVoucherStatus;
      category?: PaymentVoucherCategory;
      paidToLedgerId?: string;
      bankAccountId?: string;
      finalSettlementId?: string;
      branchId?: string;
      fromDate?: string;
      toDate?: string;
      search?: string;
    },
    actor?: AuthUser
  ): Promise<PaymentVoucherItem[]> {
    const where: any = { companyId };
    const andClauses: any[] = [];

    const branchScope = actor
      ? BranchScopePolicy.resolveReadScope(actor, filters?.branchId)
      : null;

    if (filters?.status !== undefined && String(filters.status).trim() !== '') {
      where.status = this.validateStatus(String(filters.status).trim());
    }
    if (filters?.category !== undefined && String(filters.category).trim() !== '') {
      where.category = this.validateCategory(String(filters.category).trim());
    }
    if (filters?.paidToLedgerId !== undefined && String(filters.paidToLedgerId).trim() !== '') {
      const ledgerId = String(filters.paidToLedgerId).trim();
      if (!isCanonicalUuid(ledgerId)) {
        throw createHttpError('Valid paidToLedgerId (UUID) is required.', 400, 'INVALID_LEDGER_ID');
      }
      andClauses.push({
        OR: [{ paidToLedgerId: ledgerId }, { lines: { some: { ledgerId } } }],
      });
    }
    if (filters?.bankAccountId !== undefined && String(filters.bankAccountId).trim() !== '') {
      const bankAccountId = String(filters.bankAccountId).trim();
      if (!isCanonicalUuid(bankAccountId)) {
        throw createHttpError(
          'Valid bankAccountId (UUID) is required.',
          400,
          'INVALID_BANK_ACCOUNT_ID'
        );
      }
      where.bankAccountId = bankAccountId;
    }
    if (
      filters?.finalSettlementId !== undefined &&
      String(filters.finalSettlementId).trim() !== ''
    ) {
      const finalSettlementId = String(filters.finalSettlementId).trim();
      if (!isCanonicalUuid(finalSettlementId)) {
        throw createHttpError(
          'Valid finalSettlementId (UUID) is required.',
          400,
          'INVALID_FINAL_SETTLEMENT_ID'
        );
      }
      if (actor) {
        await this.assertFinalSettlementPayoutPermission(
          actor,
          'VIEW',
          'list Final Settlement payout vouchers'
        );
      }
      where.finalSettlementId = finalSettlementId;
    }

    if (branchScope && (!branchScope.isCompanyWide || branchScope.scopedBranchIds !== null)) {
      const branchFilterVal = BranchScopePolicy.buildBranchIdFilterValue(branchScope);
      if (branchFilterVal !== undefined) {
        andClauses.push({
          OR: [
            { branchId: branchFilterVal },
            {
              AND: [
                { branchId: null },
                {
                  finalSettlement: {
                    OR: [
                      { branchId: branchFilterVal },
                      { employee: { branchId: branchFilterVal } },
                    ],
                  },
                },
              ],
            },
          ],
        });
      }
    }

    if (filters?.fromDate || filters?.toDate) {
      where.voucherDate = {};
      if (filters.fromDate) {
        where.voucherDate.gte = parseCalendarDate(filters.fromDate, 'fromDate').startOfDayUtc;
      }
      if (filters.toDate) {
        where.voucherDate.lte = parseCalendarDate(filters.toDate, 'toDate').startOfDayUtc;
      }
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      andClauses.push({
        OR: [
          { voucherNumber: { contains: term, mode: 'insensitive' } },
          { payeeName: { contains: term, mode: 'insensitive' } },
          { narration: { contains: term, mode: 'insensitive' } },
          { referenceNumber: { contains: term, mode: 'insensitive' } },
          { paidToLedger: { name: { contains: term, mode: 'insensitive' } } },
          { bankAccount: { bankName: { contains: term, mode: 'insensitive' } } },
          { paymentFromLedger: { name: { contains: term, mode: 'insensitive' } } },
          {
            lines: {
              some: {
                OR: [
                  { description: { contains: term, mode: 'insensitive' } },
                  { referenceNumber: { contains: term, mode: 'insensitive' } },
                  { ledger: { name: { contains: term, mode: 'insensitive' } } },
                ],
              },
            },
          },
        ],
      });
    }

    if (andClauses.length === 1) {
      where.OR = andClauses[0].OR;
    } else if (andClauses.length > 1) {
      where.AND = andClauses;
    }

    let records = await prisma.paymentVoucher.findMany({
      where,
      include: PAYMENT_VOUCHER_INCLUDE,
      orderBy: [{ voucherDate: 'desc' }, { createdAt: 'desc' }],
    });

    if (branchScope && (!branchScope.isCompanyWide || branchScope.scopedBranchIds !== null)) {
      const allowedSet = new Set(branchScope.scopedBranchIds ?? []);
      records = records.filter((r) => {
        const effectiveBranchId = this.resolveEffectiveVoucherBranchId(r);
        return effectiveBranchId !== null && allowedSet.has(effectiveBranchId);
      });
    }

    if (actor && !filters?.finalSettlementId && records.some((r) => Boolean(r.finalSettlementId))) {
      const canViewFinalSettlement = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'FINAL_SETTLEMENT',
        'VIEW'
      );
      if (!canViewFinalSettlement) {
        records = records.filter((r) => !r.finalSettlementId);
      }
    }

    const redactFinancials = Boolean(actor && shouldRedactFinalSettlementFinancials(actor));
    return records.map((r) => {
      const mapped = this.mapVoucher(r);
      return redactFinancials ? this.redactVoucherFinancials(mapped) : mapped;
    });
  }

  /**
   * Retrieves a single tenant-scoped Payment Voucher by ID, including live outstanding balance
   * when applicable for single-ledger payable vouchers.
   * When `actor` is provided, enforces branch scope, FINAL_SETTLEMENT:VIEW parity
   * for F&F-linked vouchers, and financial redaction for restricted roles (H-01).
   */
  public static async getPaymentVoucherById(
    companyId: string,
    id: string,
    txClient: any = prisma,
    actor?: AuthUser
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);

    const record = await txClient.paymentVoucher.findUnique({
      where: { id },
      include: PAYMENT_VOUCHER_INCLUDE,
    });

    if (!record || record.companyId !== companyId) {
      throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
    }

    if (actor) {
      BranchScopePolicy.assertCanAccessRecordBranch(
        actor,
        this.resolveEffectiveVoucherBranchId(record),
        { action: 'READ', resourceName: 'payment voucher' }
      );
      if (record.finalSettlementId) {
        await this.assertFinalSettlementPayoutPermission(
          actor,
          'VIEW',
          'view a Final Settlement payout voucher'
        );
      }
      if (shouldRedactFinalSettlementFinancials(actor)) {
        return this.redactVoucherFinancials(this.mapVoucher(record, null, null));
      }
    }

    let liveOutstanding: Decimal | null = null;
    let liveSigned: Decimal | null = null;
    const isHistorical = record.status === 'POSTED' || record.status === 'REVERSED';
    const rootType = record.paidToLedger?.group?.rootType as AccountRootType | undefined;
    const shouldLoadLiveBalance =
      Boolean(record.paidToLedgerId) &&
      (isHistorical
        ? record.outstandingBalanceSnapshot !== null && record.outstandingBalanceSnapshot !== undefined
        : Boolean(
            rootType &&
              this.supportsOutstandingBalance(
                record.category,
                rootType,
                record.paidToLedger?.paymentClassification ?? null
              )
          ));
    if (shouldLoadLiveBalance && record.paidToLedgerId) {
      const [signedGlBal, { reservedAmount }] = await Promise.all([
        this.getLedgerSignedPayableBalance(companyId, record.paidToLedgerId, txClient),
        this.getOpenExpenseClaimReservedAmount(companyId, record.paidToLedgerId, txClient),
      ]);
      liveSigned = signedGlBal.minus(reservedAmount).toDecimalPlaces(4);
      liveOutstanding = AccountingMath.gt(liveSigned, 0) ? liveSigned : new Decimal(0);
    }

    return this.mapVoucher(record, liveOutstanding, liveSigned);
  }

  /**
   * Creates a new Payment Voucher in DRAFT status.
   * Allocates PV voucher number atomically via DocumentSequenceService inside the transaction.
   */
  private static normalizeCalendarDateStr(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString().split('T')[0];
    const str = String(value).trim();
    return /^\d{4}-\d{2}-\d{2}/.test(str) ? str.slice(0, 10) : null;
  }

  private static assertFinalSettlementPayoutShape(params: {
    category: PaymentVoucherCategory;
    lines: NormalizedPaymentLineInput[];
  }): void {
    if (params.category !== 'SALARY_EMPLOYEE') {
      throw createHttpError(
        'Final Settlement payouts must use payment category SALARY_EMPLOYEE.',
        400,
        'FINAL_SETTLEMENT_PAYOUT_CATEGORY_INVALID'
      );
    }
    if (params.lines.length !== 1) {
      throw createHttpError(
        'Final Settlement payouts must have exactly one debit line targeting the employee payable ledger.',
        400,
        'FINAL_SETTLEMENT_SINGLE_LINE_REQUIRED'
      );
    }
    if (params.lines[0].advanceLedgerId) {
      throw createHttpError(
        'Final Settlement payouts cannot use an advance split ledger or create excess advance.',
        400,
        'ADVANCE_LEDGER_NOT_APPLICABLE'
      );
    }
    if (
      params.lines[0].requestedExcessAdvanceAmount !== null &&
      !AccountingMath.isZero(params.lines[0].requestedExcessAdvanceAmount)
    ) {
      throw createHttpError(
        'Final Settlement payouts cannot carry excess advance or an advance split ledger.',
        400,
        'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN'
      );
    }
  }

  /**
   * Loads and validates a FinalSettlement under its already-acquired FOR UPDATE row lock
   * for payout creation, draft editing, approval, or posting (Phase 5E-C2-C2).
   */
  private static async loadAndValidateFinalSettlementForPayout(params: {
    tx: any;
    companyId: string;
    finalSettlementId: string;
    category: PaymentVoucherCategory;
    lines: NormalizedPaymentLineInput[];
    voucherDateStr: string;
    voucherCurrency: string | null;
    paidToLedgerRecord?: CandidateLedgerRecord | null;
    amount: Decimal;
    excludeVoucherId?: string;
    enforceReservationCap: boolean;
  }): Promise<{
    settlement: any;
    netPayable: Decimal;
    settledPaid: Decimal;
    reservedAmount: Decimal;
    remainingUnreserved: Decimal;
  }> {
    this.assertFinalSettlementPayoutShape({
      category: params.category,
      lines: params.lines,
    });

    const settlement = await params.tx.finalSettlement.findFirst({
      where: { id: params.finalSettlementId, companyId: params.companyId },
    });

    if (!settlement) {
      throw createHttpError(
        `Final settlement '${params.finalSettlementId}' was not found in this company.`,
        404,
        'FINAL_SETTLEMENT_NOT_FOUND'
      );
    }

    if (settlement.outcome !== 'PAYABLE') {
      throw createHttpError(
        `Only PAYABLE Final Settlements can receive payout vouchers (current outcome: ${settlement.outcome}).`,
        409,
        'FINAL_SETTLEMENT_NOT_PAYABLE'
      );
    }

    if (settlement.status !== 'POSTED') {
      throw createHttpError(
        `Only POSTED Final Settlements can receive payout vouchers (current status: ${settlement.status}).`,
        409,
        'FINAL_SETTLEMENT_INVALID_STATUS'
      );
    }

    // Valid prior-balance-only PAYABLE settlements intentionally have journalEntryId === null
    if (!settlement.journalEntryId) {
      const isValidPriorBalanceOnly = isPriorBalanceOnlyPayableSettlement({
        outcome: settlement.outcome,
        priorLedgerBalanceSnapshot: settlement.priorLedgerBalanceSnapshot ?? 0,
        grossEarnings: settlement.grossEarnings ?? 0,
        totalDeductions: settlement.totalDeductions ?? 0,
        advanceRecoveryTotal: settlement.advanceRecoveryTotal ?? 0,
        newEarningsTotal: settlement.newEarningsTotal ?? 0,
        newDeductionsTotal: settlement.newDeductionsTotal ?? 0,
        netSettlementAmount: settlement.netSettlementAmount ?? 0,
        netPayableAmount: settlement.netPayableAmount ?? 0,
        recoverableInitialAmount: settlement.recoverableInitialAmount ?? 0,
      });
      if (!isValidPriorBalanceOnly) {
        throw createHttpError(
          `Final settlement ${settlement.settlementNumber} is missing its posting journal entry and cannot be paid out.`,
          409,
          'FINAL_SETTLEMENT_MISSING_JOURNAL'
        );
      }
    }

    // Decision D4: payout voucherDate cannot precede FinalSettlement.postingDate
    const fsPostingDateStr = this.normalizeCalendarDateStr(settlement.postingDate);
    if (!fsPostingDateStr) {
      throw createHttpError(
        `Final settlement ${settlement.settlementNumber} is missing a valid postingDate.`,
        409,
        'FINAL_SETTLEMENT_MISSING_POSTING_DATE'
      );
    }
    if (params.voucherDateStr < fsPostingDateStr) {
      throw createHttpError(
        `Payout voucherDate (${params.voucherDateStr}) cannot precede Final Settlement postingDate (${fsPostingDateStr}).`,
        400,
        'PAYOUT_DATE_BEFORE_SETTLEMENT_POSTING_DATE'
      );
    }

    const targetLedgerId = params.lines[0].ledgerId;
    if (!settlement.employeePayableLedgerId || targetLedgerId !== settlement.employeePayableLedgerId) {
      throw createHttpError(
        `Payout paidToLedgerId must match Final Settlement ${settlement.settlementNumber} employeePayableLedgerId.`,
        400,
        'FINAL_SETTLEMENT_LEDGER_MISMATCH'
      );
    }

    if (params.paidToLedgerRecord) {
      const ledgerEmployeeId =
        params.paidToLedgerRecord.employee?.id ?? params.paidToLedgerRecord.employeeId ?? null;
      if (ledgerEmployeeId && ledgerEmployeeId !== settlement.employeeId) {
        throw createHttpError(
          `Selected employee payable ledger does not belong to Final Settlement ${settlement.settlementNumber} employee.`,
          400,
          'FINAL_SETTLEMENT_EMPLOYEE_MISMATCH'
        );
      }
    }

    const fsCurrency =
      typeof settlement.currency === 'string' ? settlement.currency.trim().toUpperCase() : null;
    const pvCurrency =
      typeof params.voucherCurrency === 'string'
        ? params.voucherCurrency.trim().toUpperCase()
        : null;
    if (fsCurrency && pvCurrency && pvCurrency !== fsCurrency) {
      throw createHttpError(
        `Payout currency (${pvCurrency}) must match Final Settlement ${settlement.settlementNumber} currency (${fsCurrency}).`,
        400,
        'FINAL_SETTLEMENT_CURRENCY_MISMATCH'
      );
    }

    const netPayable = AccountingMath.from(settlement.netPayableAmount ?? 0).toDecimalPlaces(4);
    const settledPaid = AccountingMath.from(settlement.settledPaidAmount ?? 0).toDecimalPlaces(4);

    if (!AccountingMath.gt(params.amount, 0)) {
      throw createHttpError('Payout amount must be greater than zero.', 400, 'INVALID_AMOUNT');
    }

    const activeReservedVouchers = await params.tx.paymentVoucher.findMany({
      where: {
        companyId: params.companyId,
        finalSettlementId: settlement.id,
        status: { in: ['DRAFT', 'APPROVED'] },
        ...(params.excludeVoucherId ? { id: { not: params.excludeVoucherId } } : {}),
      },
      select: { id: true, amount: true },
    });

    const reservedAmount = (activeReservedVouchers || [])
      .reduce(
        (acc: Decimal, row: { amount: Decimal | string | number }) =>
          acc.plus(AccountingMath.from(row.amount)),
        new Decimal(0)
      )
      .toDecimalPlaces(4);

    const remainingUnreserved = netPayable.minus(settledPaid).minus(reservedAmount).toDecimalPlaces(4);

    if (params.enforceReservationCap) {
      if (params.amount.gt(remainingUnreserved)) {
        throw createHttpError(
          `Payout amount (${AccountingMath.format(params.amount)}) exceeds remaining unreserved payable balance (${AccountingMath.format(remainingUnreserved)}) for Final Settlement ${settlement.settlementNumber} (net payable ${AccountingMath.format(netPayable)}, already paid ${AccountingMath.format(settledPaid)}, reserved in DRAFT/APPROVED payouts ${AccountingMath.format(reservedAmount)}).`,
          409,
          'FINAL_SETTLEMENT_PAYOUT_EXCEEDS_REMAINING'
        );
      }
    } else if (settledPaid.plus(params.amount).gt(netPayable)) {
      const remainingToPay = netPayable.minus(settledPaid).toDecimalPlaces(4);
      throw createHttpError(
        `Payout amount (${AccountingMath.format(params.amount)}) exceeds remaining payable balance (${AccountingMath.format(remainingToPay)}) for Final Settlement ${settlement.settlementNumber}.`,
        409,
        'FINAL_SETTLEMENT_PAYOUT_EXCEEDS_REMAINING'
      );
    }

    return {
      settlement,
      netPayable,
      settledPaid,
      reservedAmount,
      remainingUnreserved,
    };
  }

  public static async createPaymentVoucher(
    actor: AuthUser,
    input: CreatePaymentVoucherRequest,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.validatePayloadShape(input);

    const actorUserId = actor.userId || actor.id;
    const category = this.validateCategory(input.category);
    const paymentMethod = this.validatePaymentMethod(input.paymentMethod);
    const parsedDate = parseCalendarDate(input.voucherDate, 'voucherDate');
    const narration = (input.narration || '').trim();
    const referenceNumber = this.normalizeOptionalText(input.referenceNumber);
    const payeeName = this.normalizeOptionalText(input.payeeName);
    const idempotencyKey = this.normalizeOptionalText(input.idempotencyKey);
    const rawFinalSettlementId = this.normalizeOptionalText(input.finalSettlementId);

    if (rawFinalSettlementId) {
      if (!isCanonicalUuid(rawFinalSettlementId)) {
        throw createHttpError(
          'Valid finalSettlementId (UUID) is required.',
          400,
          'INVALID_FINAL_SETTLEMENT_ID'
        );
      }
      BranchScopePolicy.assertCompanyWideOnly(actor, 'create Final Settlement payout vouchers');
      await this.assertFinalSettlementPayoutPermission(
        actor,
        'EDIT',
        'create a Final Settlement payout voucher'
      );
    }

    if (!narration) {
      throw createHttpError('Narration is required for a Payment Voucher.', 400, 'VALIDATION_ERROR');
    }
    if (idempotencyKey && idempotencyKey.length > 64) {
      throw createHttpError('idempotencyKey cannot exceed 64 characters.', 400, 'VALIDATION_ERROR');
    }
    if (referenceNumber && referenceNumber.length > 128) {
      throw createHttpError('referenceNumber cannot exceed 128 characters.', 400, 'VALIDATION_ERROR');
    }
    if (payeeName && payeeName.length > 128) {
      throw createHttpError('payeeName cannot exceed 128 characters.', 400, 'VALIDATION_ERROR');
    }
    const rawBankAccountId = this.normalizeOptionalText(input.bankAccountId);
    const rawPaymentFromLedgerId = this.normalizeOptionalText(input.paymentFromLedgerId);

    if (rawBankAccountId && !isCanonicalUuid(rawBankAccountId)) {
      throw createHttpError('Valid bankAccountId (UUID) is required.', 400, 'INVALID_BANK_ACCOUNT_ID');
    }
    if (rawPaymentFromLedgerId && !isCanonicalUuid(rawPaymentFromLedgerId)) {
      throw createHttpError(
        'Valid paymentFromLedgerId (UUID) is required.',
        400,
        'INVALID_CASH_LEDGER_ID'
      );
    }
    if (paymentMethod === 'CASH' && rawBankAccountId) {
      throw createHttpError(
        'Bank accounts cannot be used for Cash payments. Select an eligible active Cash ledger (such as Cash) or switch Payment Method to Bank Transfer / Cheque / Credit Card.',
        400,
        'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN'
      );
    }
    if (this.isBankOnlyPaymentMethod(paymentMethod) && !rawBankAccountId) {
      throw createHttpError(
        `A mapped active Company Bank Account is required for ${paymentMethod} payments. Cash-only ledgers cannot be used for Bank payment modes.`,
        400,
        rawPaymentFromLedgerId ? 'BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD' : 'INVALID_BANK_ACCOUNT_ID'
      );
    }
    if (paymentMethod === 'OTHER' && !rawBankAccountId && !rawPaymentFromLedgerId) {
      throw createHttpError(
        'Select an active mapped Bank Account or an active eligible Cash Ledger for Payment From.',
        400,
        'PAYMENT_SOURCE_REQUIRED'
      );
    }

    const hasExplicitLines = input.lines !== undefined;
    let normalizedLines: NormalizedPaymentLineInput[];
    let amount: Decimal;

    if (hasExplicitLines) {
      const parsedLines = this.normalizeExplicitLines(input.lines!, input.amount);
      normalizedLines = parsedLines.lines;
      amount = parsedLines.totalAmount;
    } else {
      if (!isCanonicalUuid(input.paidToLedgerId)) {
        throw createHttpError('Valid paidToLedgerId (UUID) is required.', 400, 'INVALID_LEDGER_ID');
      }
      amount = AccountingMath.from(input.amount as string | number).toDecimalPlaces(4);
      if (!AccountingMath.gt(amount, 0)) {
        throw createHttpError('Payment amount must be greater than zero.', 400, 'INVALID_AMOUNT');
      }
      const normalizedAdvanceId = this.normalizeOptionalText(input.advanceLedgerId);
      normalizedLines = [
        {
          lineNumber: 1,
          ledgerId: input.paidToLedgerId,
          amount,
          description: null,
          referenceNumber: null,
          advanceLedgerId: normalizedAdvanceId,
          requestedSettlementAmount: null,
          requestedExcessAdvanceAmount: null,
        },
      ];
    }

    if (rawFinalSettlementId) {
      this.assertFinalSettlementPayoutShape({
        category,
        lines: normalizedLines,
      });
    }

    const expectedIdempotentPayload = {
      voucherDate: parsedDate.dateStr,
      category,
      payeeName,
      paidToLedgerId: normalizedLines.length === 1 ? normalizedLines[0].ledgerId : null,
      advanceLedgerId: normalizedLines.length === 1 ? normalizedLines[0].advanceLedgerId : null,
      bankAccountId: rawBankAccountId,
      paymentFromLedgerId: rawPaymentFromLedgerId,
      finalSettlementId: rawFinalSettlementId,
      amount,
      paymentMethod,
      referenceNumber,
      narration,
      lines: hasExplicitLines
        ? normalizedLines.map((l) => ({
            ledgerId: l.ledgerId,
            amount: l.amount,
            description: l.description,
            referenceNumber: l.referenceNumber,
            advanceLedgerId: l.advanceLedgerId,
          }))
        : undefined,
    };

    try {
      return await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // 1. Idempotency pre-check inside transaction
          if (idempotencyKey) {
            const existing = await tx.paymentVoucher.findFirst({
              where: { companyId: actor.companyId, idempotencyKey },
              include: PAYMENT_VOUCHER_INCLUDE,
            });
            if (existing) {
              const existingDto = this.mapVoucher(existing);
              this.assertIdempotentPayloadMatches(existingDto, expectedIdempotentPayload);
              return existingDto;
            }
          }

          // 1b. Global Lock DAG (L4): Acquire FinalSettlement FOR UPDATE BEFORE reference share locks
          //     and DocumentNumberSequence to strictly serialize against reverseSettlement (F-C2B-04).
          if (rawFinalSettlementId) {
            await acquireFinalSettlementUpdateLockSafely(
              tx,
              prisma,
              actor.companyId,
              rawFinalSettlementId
            );
          }

          // 2. Validate fiscal period for voucherDate
          const fiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
            actor.companyId,
            parsedDate.startOfDayUtc,
            null,
            tx
          );

          // 2b. For CASH without explicit paymentFromLedgerId, resolve the company Default Cash Ledger
          let effectivePaymentFromLedgerId = rawPaymentFromLedgerId;
          if (paymentMethod === 'CASH' && !effectivePaymentFromLedgerId) {
            const defaultCash = await CoaService.ensureDefaultCashLedger(actor.companyId, tx).catch(
              (err) => {
                if (process.env.NODE_ENV !== 'test') {
                  console.warn('[PAYMENT_VOUCHER] Failed to ensure default Cash ledger on create:', err);
                }
                return null;
              }
            );
            effectivePaymentFromLedgerId =
              defaultCash?.id ??
              (await CoaService.getDefaultCashLedgerId(actor.companyId, tx).catch(() => null));
          }

          // 3. Acquire canonical deadlock-free FOR SHARE locks (AUDIT-MED-3 & Phase 6):
          //    AccountLedger(s) [all line ledgers, line advances, bank/cash GL in sorted UUID order] -> CompanyBankAccount (when non-null)
          const { lockedLedgerIds } = await this.acquireCanonicalReferenceShareLocks({
            tx,
            companyId: actor.companyId,
            paidToLedgerIds: normalizedLines.map((l) => l.ledgerId),
            advanceLedgerIds: normalizedLines.map((l) => l.advanceLedgerId),
            bankAccountId: rawBankAccountId,
            knownPaymentFromLedgerId: effectivePaymentFromLedgerId,
          });

          // 4. Load eligibility context and validate all freshly locked destination ledgers
          const ctx = await this.loadEligibilityContext(actor.companyId, tx);
          const uniqueLedgerIds = Array.from(new Set(normalizedLines.map((l) => l.ledgerId)));
          const firstLedgerRecords: CandidateLedgerRecord[] = [];
          for (const lid of uniqueLedgerIds) {
            const ledgerRec = (await tx.accountLedger.findFirst({
              where: { id: lid, companyId: actor.companyId },
              include: LEDGER_ELIGIBILITY_INCLUDE,
            })) as CandidateLedgerRecord | null;
            if (!ledgerRec) {
              throw createHttpError(
                'Selected Paid To Ledger was not found in this company.',
                404,
                'LEDGER_NOT_FOUND'
              );
            }
            const eligibility = this.evaluateLedgerEligibility(ledgerRec, category, ctx);
            if (!eligibility.eligible) {
              throw createHttpError(
                eligibility.reason ||
                  `Selected ledger "${ledgerRec.name}" is not eligible for ${PAYMENT_VOUCHER_CATEGORY_LABELS[category]}.`,
                400,
                'INELIGIBLE_LEDGER'
              );
            }
            firstLedgerRecords.push(ledgerRec);
          }

          // 5. Validate freshly locked Payment From Bank/Cash Source & mandatory GL mapping
          const resolvedSource = await this.resolveValidatedPaymentSource({
            companyId: actor.companyId,
            paymentMethod,
            bankAccountId: rawBankAccountId,
            paymentFromLedgerId: effectivePaymentFromLedgerId,
            paidToLedgerIds: uniqueLedgerIds,
            txClient: tx,
          });
          const paymentFromLedgerId = resolvedSource.paymentFromLedgerId;

          // If bankAccount.ledgerId changed concurrently between non-locking peek and lock acquisition,
          // trigger outer transaction retry so the updated bank GL ledger is locked in canonical order.
          if (isCanonicalUuid(paymentFromLedgerId) && !lockedLedgerIds.includes(paymentFromLedgerId)) {
            const retryErr = new Error(
              'Payment source General Ledger mapping changed concurrently; retrying transaction.'
            );
            (retryErr as { code?: string }).code = 'P2034';
            throw retryErr;
          }

          // 6. Compute authoritative outstanding balance & excess advance split(s) under lock
          const multiSplit = await this.computeMultiLinePaymentSplits({
            companyId: actor.companyId,
            category,
            lines: normalizedLines,
            paymentFromLedgerId,
            ctx,
            txClient: tx,
            isLegacySingleLine: !hasExplicitLines,
          });

          const currency =
            resolvedSource.sourceCurrency ||
            firstLedgerRecords[0]?.currency ||
            (await CompanyService.getBaseCurrency(actor.companyId, tx));

          // 6b. Enforce Final Settlement payout rules & DRAFT/APPROVED reservations under lock
          if (rawFinalSettlementId) {
            if (
              !AccountingMath.isZero(multiSplit.totalExcessAdvanceAmount) ||
              multiSplit.headerAdvanceLedgerId !== null
            ) {
              throw createHttpError(
                'Final Settlement payouts cannot carry excess advance or an advance split ledger.',
                400,
                'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN'
              );
            }
            await this.loadAndValidateFinalSettlementForPayout({
              tx,
              companyId: actor.companyId,
              finalSettlementId: rawFinalSettlementId,
              category,
              lines: normalizedLines,
              voucherDateStr: parsedDate.dateStr,
              voucherCurrency: currency,
              paidToLedgerRecord: firstLedgerRecords[0] ?? null,
              amount: multiSplit.totalAmount,
              enforceReservationCap: true,
            });
          }

          // 7. Allocate voucher number atomically via DocumentSequenceService (respects fiscalYearStartMonth)
          const sequence = await DocumentSequenceService.allocateNextNumber(
            actor.companyId,
            'PAYMENT_VOUCHER',
            {
              date: parsedDate.startOfDayUtc,
              tx,
            }
          );

          // 8. Create DRAFT Payment Voucher (persist PaymentVoucherLine rows when explicit `lines` provided)
          const createData: any = {
            companyId: actor.companyId,
            voucherNumber: sequence.formattedNumber,
            voucherDate: parsedDate.startOfDayUtc,
            category,
            paidToLedgerId: multiSplit.headerPaidToLedgerId,
            advanceLedgerId: multiSplit.headerAdvanceLedgerId,
            bankAccountId: resolvedSource.bankAccount?.id ?? null,
            paymentFromLedgerId,
            currency,
            amount: multiSplit.totalAmount.toString(),
            outstandingBalanceSnapshot:
              multiSplit.headerOutstandingSnapshot !== null
                ? multiSplit.headerOutstandingSnapshot.toString()
                : null,
            settlementAmount: multiSplit.totalSettlementAmount.toString(),
            excessAdvanceAmount: multiSplit.totalExcessAdvanceAmount.toString(),
            paymentMethod,
            referenceNumber,
            narration,
            status: 'DRAFT',
            idempotencyKey,
            fiscalPeriodId,
            finalSettlementId: rawFinalSettlementId,
            createdByUserId: actorUserId,
          };

          if (payeeName !== null) {
            createData.payeeName = payeeName;
          }

          if (hasExplicitLines) {
            createData.lines = {
              create: multiSplit.lineSplits.map((ls) => ({
                companyId: actor.companyId,
                lineNumber: ls.lineNumber,
                ledgerId: ls.ledger.id,
                amount: ls.amount.toString(),
                description: ls.description,
                referenceNumber: ls.referenceNumber,
                advanceLedgerId: ls.validatedAdvanceLedgerId,
                outstandingBalanceSnapshot:
                  ls.outstandingBalanceSnapshot !== null
                    ? ls.outstandingBalanceSnapshot.toString()
                    : null,
                settlementAmount: ls.settlementAmount.toString(),
                excessAdvanceAmount: ls.excessAdvanceAmount.toString(),
              })),
            };
          }

          const created = await tx.paymentVoucher.create({
            data: createData,
            include: PAYMENT_VOUCHER_INCLUDE,
          });

          // 9. Atomic audit log
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'PAYMENT_VOUCHER_CREATED',
              entity: 'PaymentVoucher',
              entityId: created.id,
              severity: 'INFO',
              correlationId,
              metadata: {
                voucherNumber: created.voucherNumber,
                voucherDate: parsedDate.dateStr,
                category,
                payeeName,
                paidToLedgerId: multiSplit.headerPaidToLedgerId,
                paidToLedgerName:
                  multiSplit.lineSplits.length === 1
                    ? multiSplit.lineSplits[0].ledger.name
                    : `${multiSplit.lineSplits.length} ledgers`,
                lineCount: multiSplit.lineSplits.length,
                bankAccountId: resolvedSource.bankAccount?.id ?? null,
                paymentFromLedgerId,
                amount: AccountingMath.format(multiSplit.totalAmount),
                settlementAmount: AccountingMath.format(multiSplit.totalSettlementAmount),
                excessAdvanceAmount: AccountingMath.format(multiSplit.totalExcessAdvanceAmount),
                advanceLedgerId: multiSplit.headerAdvanceLedgerId,
                finalSettlementId: rawFinalSettlementId,
              },
            },
            tx
          );

          return this.mapVoucher(created, multiSplit.headerOutstandingSnapshot);
        })
      );
    } catch (err: any) {
      // Concurrent idempotency recovery after outer tx rollback (prevents 25P02)
      if (idempotencyKey && isPgUniqueViolation(err)) {
        const existing = await prisma.paymentVoucher.findFirst({
          where: { companyId: actor.companyId, idempotencyKey },
          include: PAYMENT_VOUCHER_INCLUDE,
        });
        if (existing) {
          const existingDto = this.mapVoucher(existing);
          this.assertIdempotentPayloadMatches(existingDto, expectedIdempotentPayload);
          return existingDto;
        }
      }
      throw err;
    }
  }

  /**
   * Edits an existing DRAFT Payment Voucher.
   * Strictly blocks edits on APPROVED, POSTED, REVERSED, or CANCELLED vouchers.
   */
  public static async updatePaymentVoucher(
    actor: AuthUser,
    id: string,
    input: UpdatePaymentVoucherRequest,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    this.validatePayloadShape(input);
    const actorUserId = actor.userId || actor.id;

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const existing = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!existing || existing.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (existing.status === 'POSTED' || existing.status === 'REVERSED') {
          throw createHttpError(
            `Payment voucher ${existing.voucherNumber} is ${existing.status} and is immutable. Use reversal to correct posted vouchers.`,
            400,
            'PAYMENT_VOUCHER_IMMUTABLE'
          );
        }

        if (existing.status !== 'DRAFT') {
          throw createHttpError(
            `Only DRAFT payment vouchers can be edited (current status: ${existing.status}).`,
            400,
            'INVALID_STATUS_TRANSITION'
          );
        }

        // Phase 5E-C2-C2: PaymentVoucher.finalSettlementId is strictly immutable after creation.
        const existingFinalSettlementId = existing.finalSettlementId ?? null;
        if (input.finalSettlementId !== undefined) {
          const requestedFinalSettlementId = this.normalizeOptionalText(input.finalSettlementId);
          if (requestedFinalSettlementId !== existingFinalSettlementId) {
            throw createHttpError(
              'PaymentVoucher.finalSettlementId is immutable after creation and cannot be added, removed, or changed.',
              400,
              'FINAL_SETTLEMENT_ID_IMMUTABLE'
            );
          }
        }
        if (existingFinalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'edit Final Settlement payout vouchers');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'EDIT',
            'edit a Final Settlement payout voucher'
          );
        }

        const existingLines: any[] = Array.isArray(existing.lines) ? existing.lines : [];
        const existingHasChildLines = existingLines.length > 0;
        const hasExplicitLines = input.lines !== undefined;

        const nextCategory =
          input.category !== undefined ? this.validateCategory(input.category) : existing.category;
        const nextDate =
          input.voucherDate !== undefined
            ? parseCalendarDate(input.voucherDate, 'voucherDate')
            : parseCalendarDate(existing.voucherDate.toISOString().split('T')[0], 'voucherDate');
        const nextPaymentMethod =
          input.paymentMethod !== undefined
            ? this.validatePaymentMethod(input.paymentMethod)
            : existing.paymentMethod;
        const explicitBankProvided = input.bankAccountId !== undefined;
        const explicitLedgerProvided = input.paymentFromLedgerId !== undefined;

        let nextBankAccountId: string | null = explicitBankProvided
          ? this.normalizeOptionalText(input.bankAccountId)
          : (existing.bankAccountId ?? null);
        let nextPaymentFromLedgerId: string | null = explicitLedgerProvided
          ? this.normalizeOptionalText(input.paymentFromLedgerId)
          : (existing.paymentFromLedgerId ?? null);

        // Switching to CASH without sending a bankAccountId cleanly detaches any prior bankAccountId
        if (nextPaymentMethod === 'CASH' && !explicitBankProvided) {
          nextBankAccountId = null;
        }
        // Switching to a Bank-only mode with a new bankAccountId clears stale Cash paymentFromLedgerId
        if (
          this.isBankOnlyPaymentMethod(nextPaymentMethod) &&
          explicitBankProvided &&
          !explicitLedgerProvided
        ) {
          nextPaymentFromLedgerId = null;
        }
        // Switching OTHER to a Bank account clears stale Cash paymentFromLedgerId; switching to Cash clears bank
        if (nextPaymentMethod === 'OTHER') {
          if (explicitBankProvided && nextBankAccountId && !explicitLedgerProvided) {
            nextPaymentFromLedgerId = null;
          } else if (explicitLedgerProvided && nextPaymentFromLedgerId && !explicitBankProvided) {
            nextBankAccountId = null;
          }
        }

        const nextNarration =
          input.narration !== undefined ? (input.narration || '').trim() : existing.narration;
        const nextReference =
          input.referenceNumber !== undefined
            ? this.normalizeOptionalText(input.referenceNumber)
            : existing.referenceNumber;
        const nextPayeeName =
          input.payeeName !== undefined
            ? this.normalizeOptionalText(input.payeeName)
            : existing.payeeName ?? null;

        if (!nextNarration) {
          throw createHttpError('Narration cannot be empty.', 400, 'VALIDATION_ERROR');
        }
        if (nextReference && nextReference.length > 128) {
          throw createHttpError('referenceNumber cannot exceed 128 characters.', 400, 'VALIDATION_ERROR');
        }
        if (nextPayeeName && nextPayeeName.length > 128) {
          throw createHttpError('payeeName cannot exceed 128 characters.', 400, 'VALIDATION_ERROR');
        }
        if (nextBankAccountId && !isCanonicalUuid(nextBankAccountId)) {
          throw createHttpError('Valid bankAccountId (UUID) is required.', 400, 'INVALID_BANK_ACCOUNT_ID');
        }
        if (nextPaymentFromLedgerId && !isCanonicalUuid(nextPaymentFromLedgerId)) {
          throw createHttpError(
            'Valid paymentFromLedgerId (UUID) is required.',
            400,
            'INVALID_CASH_LEDGER_ID'
          );
        }
        if (nextPaymentMethod === 'CASH' && nextBankAccountId) {
          throw createHttpError(
            'Bank accounts cannot be used for Cash payments. Select an eligible active Cash ledger (such as Cash) or switch Payment Method to Bank Transfer / Cheque / Credit Card.',
            400,
            'CASH_PAYMENT_BANK_SOURCE_FORBIDDEN'
          );
        }
        if (this.isBankOnlyPaymentMethod(nextPaymentMethod) && !nextBankAccountId) {
          throw createHttpError(
            `A mapped active Company Bank Account is required for ${nextPaymentMethod} payments. Cash-only ledgers cannot be used for Bank payment modes.`,
            400,
            'BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD'
          );
        }

        let normalizedLines: NormalizedPaymentLineInput[];
        let isLegacySingleLine = false;

        if (hasExplicitLines) {
          const parsedLines = this.normalizeExplicitLines(input.lines!, input.amount);
          normalizedLines = parsedLines.lines;
        } else if (existingLines.length > 1 && input.paidToLedgerId === undefined) {
          normalizedLines = existingLines.map((el: any, idx: number) => ({
            lineNumber: idx + 1,
            ledgerId: el.ledgerId,
            amount: AccountingMath.from(el.amount).toDecimalPlaces(4),
            description: this.normalizeOptionalText(el.description),
            referenceNumber: this.normalizeOptionalText(el.referenceNumber),
            advanceLedgerId:
              nextCategory === 'SALARY_EMPLOYEE'
                ? null
                : this.normalizeOptionalText(el.advanceLedgerId),
            requestedSettlementAmount: null,
            requestedExcessAdvanceAmount: null,
          }));
          if (input.amount !== undefined) {
            const declared = AccountingMath.from(input.amount).toDecimalPlaces(4);
            const sum = normalizedLines
              .reduce((acc, l) => acc.plus(l.amount), new Decimal(0))
              .toDecimalPlaces(4);
            if (!AccountingMath.equals(declared, sum)) {
              throw createHttpError(
                `Header amount (${AccountingMath.format(declared)}) does not match sum of existing lines (${AccountingMath.format(sum)}). Supply updated \`lines\` when changing line amounts.`,
                400,
                'AMOUNT_MISMATCH'
              );
            }
          }
        } else {
          isLegacySingleLine = !existingHasChildLines;
          const nextPaidToLedgerId =
            input.paidToLedgerId !== undefined
              ? input.paidToLedgerId
              : existing.paidToLedgerId || existingLines[0]?.ledgerId;
          if (!isCanonicalUuid(nextPaidToLedgerId)) {
            throw createHttpError('Valid paidToLedgerId (UUID) is required.', 400, 'INVALID_LEDGER_ID');
          }
          const nextAmount =
            input.amount !== undefined
              ? AccountingMath.from(input.amount).toDecimalPlaces(4)
              : AccountingMath.from(existing.amount).toDecimalPlaces(4);
          if (!AccountingMath.gt(nextAmount, 0)) {
            throw createHttpError('Payment amount must be greater than zero.', 400, 'INVALID_AMOUNT');
          }
          const nextAdvanceLedgerId =
            input.advanceLedgerId !== undefined
              ? this.normalizeOptionalText(input.advanceLedgerId)
              : existing.advanceLedgerId ?? existingLines[0]?.advanceLedgerId ?? null;
          normalizedLines = [
            {
              lineNumber: 1,
              ledgerId: nextPaidToLedgerId,
              amount: nextAmount,
              description: existingLines[0]?.description ?? null,
              referenceNumber: existingLines[0]?.referenceNumber ?? null,
              advanceLedgerId: nextAdvanceLedgerId,
              requestedSettlementAmount: null,
              requestedExcessAdvanceAmount: null,
            },
          ];
        }

        // Global Lock DAG (L1 -> L4): lock FinalSettlement FOR UPDATE before reference share locks
        if (existingFinalSettlementId) {
          this.assertFinalSettlementPayoutShape({
            category: nextCategory,
            lines: normalizedLines,
          });
          await acquireFinalSettlementUpdateLockSafely(
            tx,
            prisma,
            actor.companyId,
            existingFinalSettlementId
          );
        }

        const fiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
          actor.companyId,
          nextDate.startOfDayUtc,
          null,
          tx
        );

        // If updating to CASH with no Cash ledger yet, resolve company Default Cash Ledger
        if (nextPaymentMethod === 'CASH' && !nextPaymentFromLedgerId) {
          const defaultCash = await CoaService.ensureDefaultCashLedger(actor.companyId, tx).catch(
            (err) => {
              if (process.env.NODE_ENV !== 'test') {
                console.warn('[PAYMENT_VOUCHER] Failed to ensure default Cash ledger on update:', err);
              }
              return null;
            }
          );
          nextPaymentFromLedgerId =
            defaultCash?.id ??
            (await CoaService.getDefaultCashLedgerId(actor.companyId, tx).catch(() => null));
        }

        // Acquire canonical deadlock-free FOR SHARE locks AFTER PaymentVoucher FOR UPDATE (AUDIT-MED-3 & Phase 6):
        // PaymentVoucher -> AccountLedger(s) [sorted UUID] -> CompanyBankAccount (when non-null)
        const { lockedLedgerIds } = await this.acquireCanonicalReferenceShareLocks({
          tx,
          companyId: actor.companyId,
          paidToLedgerIds: normalizedLines.map((l) => l.ledgerId),
          advanceLedgerIds: normalizedLines.map((l) => l.advanceLedgerId),
          bankAccountId: nextBankAccountId,
          knownPaymentFromLedgerId: nextPaymentFromLedgerId || existing.paymentFromLedgerId,
        });

        const ctx = await this.loadEligibilityContext(actor.companyId, tx);
        const uniqueLedgerIds = Array.from(new Set(normalizedLines.map((l) => l.ledgerId)));
        const fetchedLedgers = new Map<string, CandidateLedgerRecord>();
        for (const lid of uniqueLedgerIds) {
          const ledgerRec = (await tx.accountLedger.findFirst({
            where: { id: lid, companyId: actor.companyId },
            include: LEDGER_ELIGIBILITY_INCLUDE,
          })) as CandidateLedgerRecord | null;
          if (!ledgerRec) {
            throw createHttpError(
              'Selected Paid To Ledger was not found in this company.',
              404,
              'LEDGER_NOT_FOUND'
            );
          }
          const eligibility = this.evaluateLedgerEligibility(ledgerRec, nextCategory, ctx);
          if (!eligibility.eligible) {
            throw createHttpError(
              eligibility.reason || 'Selected ledger is not eligible for this payment category.',
              400,
              'INELIGIBLE_LEDGER'
            );
          }
          fetchedLedgers.set(lid, ledgerRec);
        }

        const resolvedSource = await this.resolveValidatedPaymentSource({
          companyId: actor.companyId,
          paymentMethod: nextPaymentMethod,
          bankAccountId: nextBankAccountId,
          paymentFromLedgerId: nextPaymentFromLedgerId,
          paidToLedgerIds: uniqueLedgerIds,
          txClient: tx,
        });
        const paymentFromLedgerId = resolvedSource.paymentFromLedgerId;

        if (isCanonicalUuid(paymentFromLedgerId) && !lockedLedgerIds.includes(paymentFromLedgerId)) {
          const retryErr = new Error(
            'Payment source General Ledger mapping changed concurrently; retrying transaction.'
          );
          (retryErr as { code?: string }).code = 'P2034';
          throw retryErr;
        }

        // MEDIUM-1 & Batch 5B: Auto-clear stale advanceLedgerId when a PATCH switches a single-line draft
        // to a non-payable category/ledger OR to SALARY_EMPLOYEE without explicitly resending advanceLedgerId.
        if (!hasExplicitLines && normalizedLines.length === 1 && input.advanceLedgerId === undefined) {
          const targetLedger = fetchedLedgers.get(normalizedLines[0].ledgerId)!;
          const nextSupportsOutstanding = this.supportsOutstandingBalance(
            nextCategory,
            targetLedger.group.rootType,
            targetLedger.paymentClassification ?? null
          );
          if (!nextSupportsOutstanding || nextCategory === 'SALARY_EMPLOYEE') {
            normalizedLines[0].advanceLedgerId = null;
          }
        }

        const multiSplit = await this.computeMultiLinePaymentSplits({
          companyId: actor.companyId,
          category: nextCategory,
          lines: normalizedLines,
          paymentFromLedgerId,
          ctx,
          txClient: tx,
          isLegacySingleLine,
        });

        const firstLedger = fetchedLedgers.get(normalizedLines[0].ledgerId);
        const nextCurrency = resolvedSource.sourceCurrency || firstLedger?.currency || existing.currency;

        if (existingFinalSettlementId) {
          if (
            !AccountingMath.isZero(multiSplit.totalExcessAdvanceAmount) ||
            multiSplit.headerAdvanceLedgerId !== null
          ) {
            throw createHttpError(
              'Final Settlement payouts cannot carry excess advance or an advance split ledger.',
              400,
              'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN'
            );
          }
          await this.loadAndValidateFinalSettlementForPayout({
            tx,
            companyId: actor.companyId,
            finalSettlementId: existingFinalSettlementId,
            category: nextCategory,
            lines: normalizedLines,
            voucherDateStr: nextDate.dateStr,
            voucherCurrency: nextCurrency,
            paidToLedgerRecord: firstLedger ?? null,
            amount: multiSplit.totalAmount,
            excludeVoucherId: existing.id,
            enforceReservationCap: true,
          });
        }

        const updateData: any = {
          voucherDate: nextDate.startOfDayUtc,
          category: nextCategory,
          paidToLedgerId: multiSplit.headerPaidToLedgerId,
          advanceLedgerId: multiSplit.headerAdvanceLedgerId,
          bankAccountId: resolvedSource.bankAccount?.id ?? null,
          paymentFromLedgerId,
          currency: nextCurrency,
          amount: multiSplit.totalAmount.toString(),
          outstandingBalanceSnapshot:
            multiSplit.headerOutstandingSnapshot !== null
              ? multiSplit.headerOutstandingSnapshot.toString()
              : null,
          settlementAmount: multiSplit.totalSettlementAmount.toString(),
          excessAdvanceAmount: multiSplit.totalExcessAdvanceAmount.toString(),
          paymentMethod: nextPaymentMethod,
          referenceNumber: nextReference,
          narration: nextNarration,
          fiscalPeriodId,
        };

        if (input.payeeName !== undefined) {
          updateData.payeeName = nextPayeeName;
        }

        const updatedCount = await tx.paymentVoucher.updateMany({
          where: { id: existing.id, companyId: actor.companyId, status: 'DRAFT' },
          data: updateData,
        });

        if (updatedCount.count !== 1) {
          throw createHttpError(
            'Payment voucher was modified concurrently and is no longer in DRAFT status.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        // Sync child PaymentVoucherLine rows ONLY when explicit lines were submitted or voucher already had child lines
        if (hasExplicitLines || existingHasChildLines) {
          await tx.paymentVoucherLine.deleteMany({
            where: { paymentVoucherId: existing.id, companyId: actor.companyId },
          });
          if (hasExplicitLines || multiSplit.lineSplits.length > 1) {
            const lineRows = multiSplit.lineSplits.map((ls) => ({
              companyId: actor.companyId,
              paymentVoucherId: existing.id,
              lineNumber: ls.lineNumber,
              ledgerId: ls.ledger.id,
              amount: ls.amount.toString(),
              description: ls.description,
              referenceNumber: ls.referenceNumber,
              advanceLedgerId: ls.validatedAdvanceLedgerId,
              outstandingBalanceSnapshot:
                ls.outstandingBalanceSnapshot !== null
                  ? ls.outstandingBalanceSnapshot.toString()
                  : null,
              settlementAmount: ls.settlementAmount.toString(),
              excessAdvanceAmount: ls.excessAdvanceAmount.toString(),
            }));
            if (typeof tx.paymentVoucherLine?.createMany === 'function') {
              await tx.paymentVoucherLine.createMany({ data: lineRows });
            } else {
              for (const row of lineRows) {
                await tx.paymentVoucherLine.create({ data: row });
              }
            }
          }
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_UPDATED',
            entity: 'PaymentVoucher',
            entityId: existing.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              voucherNumber: existing.voucherNumber,
              category: nextCategory,
              payeeName: nextPayeeName,
              paidToLedgerId: multiSplit.headerPaidToLedgerId,
              lineCount: multiSplit.lineSplits.length,
              bankAccountId: resolvedSource.bankAccount?.id ?? null,
              paymentFromLedgerId: resolvedSource.paymentFromLedgerId,
              amount: AccountingMath.format(multiSplit.totalAmount),
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, existing.id, tx);
      })
    );
  }

  /**
   * Approves a DRAFT Payment Voucher (DRAFT -> APPROVED).
   * Strictly enforces four-eyes control: creator cannot approve their own voucher.
   */
  public static async approvePaymentVoucher(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    const actorUserId = actor.userId || actor.id;
    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const voucher = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!voucher || voucher.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (voucher.status !== 'DRAFT') {
          throw createHttpError(
            `Only DRAFT payment vouchers can be approved (current status: ${voucher.status}).`,
            400,
            'INVALID_STATUS_TRANSITION'
          );
        }

        // Four-eyes control: creator cannot approve their own payment voucher
        if (voucher.createdByUserId === actorUserId) {
          throw createHttpError(
            'Four-eyes control violation: The user who created a Payment Voucher cannot approve their own voucher.',
            403,
            'FOUR_EYES_VIOLATION'
          );
        }

        const existingLines: any[] = Array.isArray(voucher.lines) ? voucher.lines : [];
        const hasPersistedLines = existingLines.length > 0;
        const effectiveLines: NormalizedPaymentLineInput[] = hasPersistedLines
          ? existingLines.map((el: any, idx: number) => ({
              lineNumber: el.lineNumber ?? idx + 1,
              ledgerId: el.ledgerId,
              amount: AccountingMath.from(el.amount).toDecimalPlaces(4),
              description: this.normalizeOptionalText(el.description),
              referenceNumber: this.normalizeOptionalText(el.referenceNumber),
              advanceLedgerId: this.normalizeOptionalText(el.advanceLedgerId),
              requestedSettlementAmount: null,
              requestedExcessAdvanceAmount: null,
            }))
          : [
              {
                lineNumber: 1,
                ledgerId: voucher.paidToLedgerId,
                amount: AccountingMath.from(voucher.amount).toDecimalPlaces(4),
                description: null,
                referenceNumber: null,
                advanceLedgerId: this.normalizeOptionalText(voucher.advanceLedgerId),
                requestedSettlementAmount: null,
                requestedExcessAdvanceAmount: null,
              },
            ];

        // Global Lock DAG (L1 -> L4): lock FinalSettlement FOR UPDATE before reference share locks
        const linkedFinalSettlementId = voucher.finalSettlementId ?? null;
        if (linkedFinalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'approve Final Settlement payout vouchers');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'APPROVE',
            'approve a Final Settlement payout voucher'
          );
          this.assertFinalSettlementPayoutShape({
            category: voucher.category,
            lines: effectiveLines,
          });
          await acquireFinalSettlementUpdateLockSafely(
            tx,
            prisma,
            actor.companyId,
            linkedFinalSettlementId
          );
        }

        // Acquire canonical deadlock-free FOR SHARE locks AFTER PaymentVoucher FOR UPDATE (AUDIT-MED-3):
        // PaymentVoucher -> AccountLedger(s) [all line ledgers, line advances, paymentFrom/bank GL in sorted UUID order] -> CompanyBankAccount
        const { lockedLedgerIds } = await this.acquireCanonicalReferenceShareLocks({
          tx,
          companyId: actor.companyId,
          paidToLedgerIds: effectiveLines.map((l) => l.ledgerId),
          advanceLedgerIds: effectiveLines.map((l) => l.advanceLedgerId),
          bankAccountId: voucher.bankAccountId,
          knownPaymentFromLedgerId: voucher.paymentFromLedgerId,
        });

        // Revalidate fiscal period, ledger eligibility, bank GL mapping, and excess advance requirement under lock
        const fiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
          actor.companyId,
          voucher.voucherDate,
          null,
          tx
        );

        const ctx = await this.loadEligibilityContext(actor.companyId, tx);
        const uniqueLedgerIds = Array.from(new Set(effectiveLines.map((l) => l.ledgerId)));
        for (const lid of uniqueLedgerIds) {
          const freshLedger = (await tx.accountLedger.findFirst({
            where: { id: lid, companyId: actor.companyId },
            include: LEDGER_ELIGIBILITY_INCLUDE,
          })) as CandidateLedgerRecord | null;
          if (!freshLedger) {
            throw createHttpError(
              'Paid To Ledger was not found in this company.',
              404,
              'LEDGER_NOT_FOUND'
            );
          }
          const eligibility = this.evaluateLedgerEligibility(freshLedger, voucher.category, ctx);
          if (!eligibility.eligible) {
            throw createHttpError(
              eligibility.reason || 'Paid To Ledger is no longer eligible for this payment category.',
              400,
              'INELIGIBLE_LEDGER'
            );
          }
        }

        const resolvedSource = await this.resolveValidatedPaymentSource({
          companyId: actor.companyId,
          paymentMethod: voucher.paymentMethod,
          bankAccountId: voucher.bankAccountId ?? null,
          paymentFromLedgerId: voucher.paymentFromLedgerId ?? null,
          paidToLedgerIds: uniqueLedgerIds,
          txClient: tx,
          allowHistoricalCashBankLink: true,
        });
        const paymentFromLedgerId = resolvedSource.paymentFromLedgerId;

        if (isCanonicalUuid(paymentFromLedgerId) && !lockedLedgerIds.includes(paymentFromLedgerId)) {
          const retryErr = new Error(
            'Payment source General Ledger mapping changed concurrently; retrying transaction.'
          );
          (retryErr as { code?: string }).code = 'P2034';
          throw retryErr;
        }

        const multiSplit = await this.computeMultiLinePaymentSplits({
          companyId: actor.companyId,
          category: voucher.category,
          lines: effectiveLines,
          paymentFromLedgerId,
          ctx,
          txClient: tx,
          isLegacySingleLine: !hasPersistedLines,
        });

        if (linkedFinalSettlementId) {
          if (
            !AccountingMath.isZero(multiSplit.totalExcessAdvanceAmount) ||
            multiSplit.headerAdvanceLedgerId !== null
          ) {
            throw createHttpError(
              'Final Settlement payouts cannot carry excess advance or an advance split ledger.',
              400,
              'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN'
            );
          }
          const approveLedgerRec = (await tx.accountLedger.findFirst({
            where: { id: effectiveLines[0].ledgerId, companyId: actor.companyId },
            include: LEDGER_ELIGIBILITY_INCLUDE,
          })) as CandidateLedgerRecord | null;
          const voucherDateStr = this.normalizeCalendarDateStr(voucher.voucherDate) ?? '';
          await this.loadAndValidateFinalSettlementForPayout({
            tx,
            companyId: actor.companyId,
            finalSettlementId: linkedFinalSettlementId,
            category: voucher.category,
            lines: effectiveLines,
            voucherDateStr,
            voucherCurrency: voucher.currency,
            paidToLedgerRecord: approveLedgerRec,
            amount: multiSplit.totalAmount,
            excludeVoucherId: voucher.id,
            enforceReservationCap: true,
          });
        }

        const updated = await tx.paymentVoucher.updateMany({
          where: { id: voucher.id, companyId: actor.companyId, status: 'DRAFT' },
          data: {
            status: 'APPROVED',
            paymentFromLedgerId,
            fiscalPeriodId,
            outstandingBalanceSnapshot:
              multiSplit.headerOutstandingSnapshot !== null
                ? multiSplit.headerOutstandingSnapshot.toString()
                : null,
            settlementAmount: multiSplit.totalSettlementAmount.toString(),
            excessAdvanceAmount: multiSplit.totalExcessAdvanceAmount.toString(),
            approvedByUserId: actorUserId,
            approvedAt: now,
          },
        });

        if (updated.count !== 1) {
          throw createHttpError(
            'Payment voucher was concurrently approved or modified.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        if (hasPersistedLines && typeof tx.paymentVoucherLine?.update === 'function') {
          for (let i = 0; i < existingLines.length; i++) {
            const existingLine = existingLines[i];
            const splitLine = multiSplit.lineSplits[i];
            if (existingLine?.id && splitLine) {
              await tx.paymentVoucherLine.update({
                where: { id: existingLine.id },
                data: {
                  advanceLedgerId: splitLine.validatedAdvanceLedgerId,
                  outstandingBalanceSnapshot:
                    splitLine.outstandingBalanceSnapshot !== null
                      ? splitLine.outstandingBalanceSnapshot.toString()
                      : null,
                  settlementAmount: splitLine.settlementAmount.toString(),
                  excessAdvanceAmount: splitLine.excessAdvanceAmount.toString(),
                },
              });
            }
          }
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_APPROVED',
            entity: 'PaymentVoucher',
            entityId: voucher.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              voucherNumber: voucher.voucherNumber,
              createdByUserId: voucher.createdByUserId,
              approvedByUserId: actorUserId,
              lineCount: multiSplit.lineSplits.length,
              amount: AccountingMath.format(multiSplit.totalAmount),
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, voucher.id, tx);
      })
    );
  }

  /**
   * Returns an APPROVED Payment Voucher back to DRAFT (APPROVED -> DRAFT) so it can be edited
   * (e.g., attaching an Advance / On Account ledger or fixing a bank account) and re-approved
   * under full four-eyes control.
   */
  public static async returnToDraft(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) {
      throw createHttpError(
        'A reason is required to return an approved Payment Voucher to DRAFT.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const actorUserId = actor.userId || actor.id;

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const voucher = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!voucher || voucher.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (voucher.status === 'POSTED' || voucher.status === 'REVERSED') {
          throw createHttpError(
            `Payment voucher ${voucher.voucherNumber} is ${voucher.status} and cannot be returned to DRAFT. Use reversal for posted vouchers.`,
            400,
            'PAYMENT_VOUCHER_IMMUTABLE'
          );
        }

        if (voucher.status !== 'APPROVED') {
          throw createHttpError(
            `Only APPROVED payment vouchers can be returned to DRAFT (current status: ${voucher.status}).`,
            400,
            'INVALID_STATUS_TRANSITION'
          );
        }

        if (voucher.finalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'return Final Settlement payout vouchers to draft');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'APPROVE',
            'return a Final Settlement payout voucher to draft'
          );
        }

        const updated = await tx.paymentVoucher.updateMany({
          where: { id: voucher.id, companyId: actor.companyId, status: 'APPROVED' },
          data: {
            status: 'DRAFT',
            approvedByUserId: null,
            approvedAt: null,
          },
        });

        if (updated.count !== 1) {
          throw createHttpError(
            'Payment voucher was modified concurrently and is no longer APPROVED.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_RETURNED_TO_DRAFT',
            entity: 'PaymentVoucher',
            entityId: voucher.id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: voucher.voucherNumber,
              previousStatus: 'APPROVED',
              previousApprovedByUserId: voucher.approvedByUserId,
              reason: trimmedReason,
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, voucher.id, tx);
      })
    );
  }

  /**
   * Cancels an unposted Payment Voucher (DRAFT | APPROVED -> CANCELLED) with a mandatory audit reason.
   * Posted and reversed vouchers can NEVER be cancelled.
   */
  public static async cancelPaymentVoucher(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) {
      throw createHttpError(
        'A cancellation reason is required to cancel a Payment Voucher.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const actorUserId = actor.userId || actor.id;

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const voucher = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!voucher || voucher.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (voucher.status === 'CANCELLED') {
          throw createHttpError(
            `Payment voucher ${voucher.voucherNumber} is already CANCELLED.`,
            409,
            'PAYMENT_VOUCHER_ALREADY_CANCELLED'
          );
        }

        if (voucher.status === 'POSTED' || voucher.status === 'REVERSED') {
          throw createHttpError(
            `Payment voucher ${voucher.voucherNumber} is ${voucher.status} and cannot be cancelled. Use reversal to correct posted vouchers.`,
            400,
            'PAYMENT_VOUCHER_IMMUTABLE'
          );
        }

        if (voucher.status !== 'DRAFT' && voucher.status !== 'APPROVED') {
          throw createHttpError(
            `Only DRAFT or APPROVED payment vouchers can be cancelled (current status: ${voucher.status}).`,
            400,
            'INVALID_STATUS_TRANSITION'
          );
        }

        if (voucher.finalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'cancel Final Settlement payout vouchers');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'APPROVE',
            'cancel a Final Settlement payout voucher'
          );
        }

        const updated = await tx.paymentVoucher.updateMany({
          where: {
            id: voucher.id,
            companyId: actor.companyId,
            status: { in: ['DRAFT', 'APPROVED'] },
          },
          data: {
            status: 'CANCELLED',
            approvedByUserId: null,
            approvedAt: null,
            reversalReason: trimmedReason,
          },
        });

        if (updated.count !== 1) {
          throw createHttpError(
            'Payment voucher was modified concurrently and could not be cancelled.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_CANCELLED',
            entity: 'PaymentVoucher',
            entityId: voucher.id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: voucher.voucherNumber,
              previousStatus: voucher.status,
              reason: trimmedReason,
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, voucher.id, tx);
      })
    );
  }

  /**
   * Posts an APPROVED Payment Voucher atomically to the General Ledger via JournalService.createJournal.
   *
   * Guarantees:
   * - Only APPROVED vouchers with valid four-eyes approval can be posted.
   * - Fail-closed FOR UPDATE row locks in deterministic order:
   *   PaymentVoucher -> AccountLedger (when payable) -> CompanyBankAccount
   *   serialize concurrent postings, bank account edits/deactivations, and expense-claim settlements.
   * - Re-validates FiscalPeriod lock, active ledgers, and Bank/Cash GL mapping under lock.
   * - Splits excess payment over payable outstanding balance to the validated Advance / On Account Asset ledger.
   * - Single atomic transaction: if journal posting or status transition fails, everything rolls back.
   */
  public static async postPaymentVoucher(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    const actorUserId = actor.userId || actor.id;
    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        // 1. Lock PaymentVoucher row first (ordered lock acquisition)
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const voucher = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!voucher || voucher.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (voucher.status === 'POSTED') {
          throw createHttpError(
            `Payment voucher ${voucher.voucherNumber} has already been posted (Journal: ${voucher.journalEntry?.voucherNumber || voucher.journalEntryId}). Duplicate posting is not permitted.`,
            409,
            'PAYMENT_VOUCHER_ALREADY_POSTED'
          );
        }

        if (voucher.status !== 'APPROVED') {
          throw createHttpError(
            `Only APPROVED payment vouchers can be posted (current status: ${voucher.status}).`,
            400,
            'PAYMENT_VOUCHER_NOT_APPROVED'
          );
        }

        // Defense-in-depth four-eyes check
        if (!voucher.approvedByUserId || voucher.approvedByUserId === voucher.createdByUserId) {
          throw createHttpError(
            'Payment voucher lacks valid independent four-eyes approval and cannot be posted.',
            403,
            'FOUR_EYES_VIOLATION'
          );
        }

        const existingLines: any[] = Array.isArray(voucher.lines) ? voucher.lines : [];
        const hasPersistedLines = existingLines.length > 0;
        const effectiveLines: NormalizedPaymentLineInput[] = hasPersistedLines
          ? existingLines.map((el: any, idx: number) => ({
              lineNumber: el.lineNumber ?? idx + 1,
              ledgerId: el.ledgerId,
              amount: AccountingMath.from(el.amount).toDecimalPlaces(4),
              description: this.normalizeOptionalText(el.description),
              referenceNumber: this.normalizeOptionalText(el.referenceNumber),
              advanceLedgerId: this.normalizeOptionalText(el.advanceLedgerId),
              requestedSettlementAmount: null,
              requestedExcessAdvanceAmount: null,
            }))
          : [
              {
                lineNumber: 1,
                ledgerId: voucher.paidToLedgerId,
                amount: AccountingMath.from(voucher.amount).toDecimalPlaces(4),
                description: null,
                referenceNumber: null,
                advanceLedgerId: this.normalizeOptionalText(voucher.advanceLedgerId),
                requestedSettlementAmount: null,
                requestedExcessAdvanceAmount: null,
              },
            ];

        // Global Lock DAG (L1 -> L4): lock FinalSettlement FOR UPDATE before AccountLedger locks
        const linkedFinalSettlementId = voucher.finalSettlementId ?? null;
        if (linkedFinalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'post Final Settlement payout vouchers');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'APPROVE',
            'post a Final Settlement payout voucher'
          );
          // Phase 5E-C2-D (L-03): Maker cannot post their own Final Settlement payout
          // (Approver and Poster may be the same person, provided both differ from Maker)
          if (voucher.createdByUserId === actorUserId) {
            throw createHttpError(
              'Separation of duties violation: The user who created a Final Settlement payout cannot post it.',
              403,
              'FOUR_EYES_VIOLATION'
            );
          }
          this.assertFinalSettlementPayoutShape({
            category: voucher.category,
            lines: effectiveLines,
          });
          await acquireFinalSettlementUpdateLockSafely(
            tx,
            prisma,
            actor.companyId,
            linkedFinalSettlementId
          );
        }

        // 2. Acquire deterministic deadlock-free locks (HIGH-1C & Defect 3B & Phase 5B):
        //    PaymentVoucher -> (FinalSettlement) -> AccountLedger(s) [sorted canonical UUID] -> CompanyBankAccount
        const ledgerIdsToLock = Array.from(
          new Set(
            [
              voucher.paidToLedgerId,
              voucher.advanceLedgerId,
              voucher.paymentFromLedgerId,
              ...effectiveLines.map((l) => l.ledgerId),
              ...effectiveLines.map((l) => l.advanceLedgerId),
            ].filter(
              (lid): lid is string => typeof lid === 'string' && lid.trim().length > 0
            )
          )
        ).sort();

        for (const ledgerIdToLock of ledgerIdsToLock) {
          await lockAccountingRowForUpdate(
            tx,
            'AccountLedger',
            actor.companyId,
            ledgerIdToLock
          );
        }

        // Lock CompanyBankAccount after all AccountLedger locks ONLY when bankAccountId is present
        // (Cash vouchers have bankAccountId = null and already locked paymentFromLedgerId above)
        if (isCanonicalUuid(voucher.bankAccountId)) {
          await lockAccountingRowForUpdate(
            tx,
            'CompanyBankAccount',
            actor.companyId,
            voucher.bankAccountId
          );
        }

        // 3. Re-fetch all destination ledgers AFTER acquiring AccountLedger FOR UPDATE locks (Defect 3B).
        const uniqueLedgerIds = Array.from(new Set(effectiveLines.map((l) => l.ledgerId)));
        const freshLedgerMap = new Map<string, CandidateLedgerRecord>();
        for (const lid of uniqueLedgerIds) {
          const freshLedger = (await tx.accountLedger.findFirst({
            where: { id: lid, companyId: actor.companyId },
            include: LEDGER_ELIGIBILITY_INCLUDE,
          })) as CandidateLedgerRecord | null;
          if (!freshLedger) {
            throw createHttpError(
              'Paid To Ledger was not found in this company.',
              404,
              'LEDGER_NOT_FOUND'
            );
          }
          freshLedgerMap.set(lid, freshLedger);
        }

        // 4. Revalidate fiscal period (rejects CLOSED / LOCKED / overlapping / missing periods)
        const fiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
          actor.companyId,
          voucher.voucherDate,
          null,
          tx
        );

        // 5. Revalidate every freshly locked destination ledger's eligibility under lock
        const ctx = await this.loadEligibilityContext(actor.companyId, tx);
        for (const freshLedger of freshLedgerMap.values()) {
          const eligibility = this.evaluateLedgerEligibility(
            freshLedger,
            voucher.category,
            ctx
          );
          if (!eligibility.eligible) {
            throw createHttpError(
              eligibility.reason || 'Paid To Ledger is no longer active or eligible for posting.',
              400,
              'INELIGIBLE_LEDGER'
            );
          }
        }

        // 6. Revalidate Payment From source under lock:
        //    - Bank-linked vouchers (bankAccountId != null): preserve AUDIT-LOW-3, HIGH-1C, NEW-3 checks
        //    - Cash-ledger vouchers (bankAccountId == null): revalidate active Cash ASSET ledger under AccountLedger FOR UPDATE
        let paymentFromLedgerId: string;
        let paymentSourceLabel: string;

        if (voucher.bankAccountId) {
          const lockedBankSnapshot = await tx.companyBankAccount.findFirst({
            where: { id: voucher.bankAccountId, companyId: actor.companyId },
            select: { id: true, bankName: true, isActive: true, ledgerId: true, currency: true },
          });

          if (!lockedBankSnapshot) {
            throw createHttpError(
              'Selected Payment From Bank/Cash account was not found in this company.',
              404,
              'BANK_ACCOUNT_NOT_FOUND'
            );
          }

          if (lockedBankSnapshot.ledgerId !== voucher.paymentFromLedgerId) {
            throw createHttpError(
              `Bank account "${lockedBankSnapshot.bankName}" General Ledger mapping changed after four-eyes approval. Return this voucher to DRAFT and re-approve before posting.`,
              409,
              'BANK_ACCOUNT_GL_CHANGED_AFTER_APPROVAL'
            );
          }

          // NEW-3: Revalidate bank account currency under CompanyBankAccount FOR UPDATE lock
          const lockedBankCurrency =
            typeof lockedBankSnapshot.currency === 'string'
              ? lockedBankSnapshot.currency.trim().toUpperCase()
              : null;
          const voucherCurrency =
            typeof voucher.currency === 'string'
              ? voucher.currency.trim().toUpperCase()
              : null;
          if (lockedBankCurrency && voucherCurrency && lockedBankCurrency !== voucherCurrency) {
            throw createHttpError(
              `Bank account "${lockedBankSnapshot.bankName}" currency (${lockedBankCurrency}) does not match Payment Voucher currency (${voucherCurrency}). Return this voucher to DRAFT and align bank account or currency before posting.`,
              409,
              'BANK_ACCOUNT_CURRENCY_MISMATCH'
            );
          }

          const { bankAccount: freshBankAccount, paymentFromLedgerId: resolvedBankLedgerId } =
            await this.resolveValidatedBankAccount(
              actor.companyId,
              voucher.bankAccountId,
              uniqueLedgerIds,
              tx
            );
          paymentFromLedgerId = resolvedBankLedgerId;
          paymentSourceLabel = freshBankAccount.bankName;
        } else {
          if (this.isBankOnlyPaymentMethod(voucher.paymentMethod)) {
            throw createHttpError(
              `A mapped active Company Bank Account is required for ${voucher.paymentMethod} payments. Return this voucher to DRAFT and select a valid Bank Account before posting.`,
              400,
              'BANK_ACCOUNT_REQUIRED_FOR_PAYMENT_METHOD'
            );
          }

          const { cashLedger: freshCashLedger, paymentFromLedgerId: resolvedCashLedgerId } =
            await this.resolveValidatedCashLedger(
              actor.companyId,
              voucher.paymentFromLedgerId,
              uniqueLedgerIds,
              tx
            );

          const lockedCashCurrency =
            typeof freshCashLedger.currency === 'string'
              ? freshCashLedger.currency.trim().toUpperCase()
              : null;
          const voucherCurrency =
            typeof voucher.currency === 'string'
              ? voucher.currency.trim().toUpperCase()
              : null;
          if (lockedCashCurrency && voucherCurrency && lockedCashCurrency !== voucherCurrency) {
            throw createHttpError(
              `Cash Ledger "${freshCashLedger.name}" currency (${lockedCashCurrency}) does not match Payment Voucher currency (${voucherCurrency}). Return this voucher to DRAFT and align currency before posting.`,
              409,
              'CASH_LEDGER_CURRENCY_MISMATCH'
            );
          }

          paymentFromLedgerId = resolvedCashLedgerId;
          paymentSourceLabel = freshCashLedger.name;
        }

        // 7. Recompute authoritative outstanding balance & excess advance split(s) under lock
        const multiSplit = await this.computeMultiLinePaymentSplits({
          companyId: actor.companyId,
          category: voucher.category,
          lines: effectiveLines,
          paymentFromLedgerId,
          ctx,
          txClient: tx,
          isLegacySingleLine: !hasPersistedLines,
        });

        // 7b. Authoritative Final Settlement payout check under FOR UPDATE lock
        const voucherDateStr = this.normalizeCalendarDateStr(voucher.voucherDate) ?? '';
        const fsPostCheck = linkedFinalSettlementId
          ? await (() => {
              if (
                !AccountingMath.isZero(multiSplit.totalExcessAdvanceAmount) ||
                multiSplit.headerAdvanceLedgerId !== null
              ) {
                throw createHttpError(
                  'Final Settlement payouts cannot carry excess advance or an advance split ledger.',
                  400,
                  'FINAL_SETTLEMENT_EXCESS_ADVANCE_FORBIDDEN'
                );
              }
              return this.loadAndValidateFinalSettlementForPayout({
                tx,
                companyId: actor.companyId,
                finalSettlementId: linkedFinalSettlementId,
                category: voucher.category,
                lines: effectiveLines,
                voucherDateStr,
                voucherCurrency: voucher.currency,
                paidToLedgerRecord: freshLedgerMap.get(effectiveLines[0].ledgerId) ?? null,
                amount: multiSplit.totalAmount,
                excludeVoucherId: voucher.id,
                enforceReservationCap: false,
              });
            })()
          : null;

        // 8. Build strictly balanced double-entry journal lines using freshly locked entities
        const categoryLabel =
          PAYMENT_VOUCHER_CATEGORY_LABELS[voucher.category as PaymentVoucherCategory] ||
          voucher.category;
        const journalLines: Array<{
          ledgerId: string;
          debit: string;
          credit: string;
          description: string;
        }> = [];

        if (!hasPersistedLines && multiSplit.lineSplits.length === 1) {
          const singleSplit = multiSplit.lineSplits[0];
          if (singleSplit.supportsOutstanding) {
            if (AccountingMath.gt(singleSplit.settlementAmount, 0)) {
              journalLines.push({
                ledgerId: singleSplit.ledger.id,
                debit: AccountingMath.format(singleSplit.settlementAmount),
                credit: '0.0000',
                description: `${voucher.voucherNumber} — ${categoryLabel} settlement (${singleSplit.ledger.name})`,
              });
            }
            if (
              AccountingMath.gt(singleSplit.excessAdvanceAmount, 0) &&
              singleSplit.validatedAdvanceLedgerId
            ) {
              journalLines.push({
                ledgerId: singleSplit.validatedAdvanceLedgerId,
                debit: AccountingMath.format(singleSplit.excessAdvanceAmount),
                credit: '0.0000',
                description: `${voucher.voucherNumber} — Excess payment recorded as Advance / On Account`,
              });
            }
          } else {
            journalLines.push({
              ledgerId: singleSplit.ledger.id,
              debit: AccountingMath.format(singleSplit.amount),
              credit: '0.0000',
              description: `${voucher.voucherNumber} — ${categoryLabel} (${singleSplit.ledger.name})`,
            });
          }
        } else {
          for (const ls of multiSplit.lineSplits) {
            const lineContext = [
              ls.description,
              ls.referenceNumber ? `Ref: ${ls.referenceNumber}` : null,
            ]
              .filter(Boolean)
              .join(' | ');
            const suffix = lineContext ? ` — ${lineContext}` : '';
            const lineTag = multiSplit.lineSplits.length > 1 ? ` [Line ${ls.lineNumber}]` : '';

            if (ls.supportsOutstanding) {
              if (AccountingMath.gt(ls.settlementAmount, 0)) {
                journalLines.push({
                  ledgerId: ls.ledger.id,
                  debit: AccountingMath.format(ls.settlementAmount),
                  credit: '0.0000',
                  description: `${voucher.voucherNumber}${lineTag} — ${categoryLabel} settlement (${ls.ledger.name})${suffix}`,
                });
              }
              if (AccountingMath.gt(ls.excessAdvanceAmount, 0) && ls.validatedAdvanceLedgerId) {
                journalLines.push({
                  ledgerId: ls.validatedAdvanceLedgerId,
                  debit: AccountingMath.format(ls.excessAdvanceAmount),
                  credit: '0.0000',
                  description: `${voucher.voucherNumber}${lineTag} — Excess payment recorded as Advance / On Account${suffix}`,
                });
              }
            } else {
              journalLines.push({
                ledgerId: ls.ledger.id,
                debit: AccountingMath.format(ls.amount),
                credit: '0.0000',
                description: `${voucher.voucherNumber}${lineTag} — ${categoryLabel} (${ls.ledger.name})${suffix}`,
              });
            }
          }
        }

        journalLines.push({
          ledgerId: paymentFromLedgerId,
          debit: '0.0000',
          credit: AccountingMath.format(multiSplit.totalAmount),
          description: `${voucher.voucherNumber} — Paid via ${paymentSourceLabel} (${voucher.paymentMethod})${voucher.referenceNumber ? ` Ref: ${voucher.referenceNumber}` : ''}`,
        });

        // 9. Post balanced journal entry through CoreERP's single JournalService engine
        const postedJournal = await JournalService.createJournal(
          actor,
          {
            entryDate: voucherDateStr,
            fiscalPeriodId,
            narration: `Payment Voucher ${voucher.voucherNumber} (${categoryLabel}): ${voucher.narration}`,
            reference: voucher.referenceNumber
              ? `${voucher.voucherNumber} | ${voucher.referenceNumber}`
              : voucher.voucherNumber,
            idempotencyKey: `PV_POST:${voucher.id}`,
            autoPost: true,
            lines: journalLines,
          },
          correlationId,
          tx,
          createTrustedInternalJournalContext('PAYMENT_VOUCHER')
        );

        // 10. Conditional atomic state transition APPROVED -> POSTED
        const updated = await tx.paymentVoucher.updateMany({
          where: {
            id: voucher.id,
            companyId: actor.companyId,
            status: 'APPROVED',
          },
          data: {
            status: 'POSTED',
            paymentFromLedgerId,
            fiscalPeriodId,
            journalEntryId: postedJournal.id,
            outstandingBalanceSnapshot:
              multiSplit.headerOutstandingSnapshot !== null
                ? multiSplit.headerOutstandingSnapshot.toString()
                : null,
            settlementAmount: multiSplit.totalSettlementAmount.toString(),
            excessAdvanceAmount: multiSplit.totalExcessAdvanceAmount.toString(),
            postedByUserId: actorUserId,
            postedAt: now,
          },
        });

        if (updated.count !== 1) {
          throw createHttpError(
            'Payment voucher was concurrently posted or modified. Transaction rolled back.',
            409,
            'CONCURRENT_POST_CONFLICT'
          );
        }

        if (hasPersistedLines && typeof tx.paymentVoucherLine?.update === 'function') {
          for (let i = 0; i < existingLines.length; i++) {
            const existingLine = existingLines[i];
            const splitLine = multiSplit.lineSplits[i];
            if (existingLine?.id && splitLine) {
              await tx.paymentVoucherLine.update({
                where: { id: existingLine.id },
                data: {
                  advanceLedgerId: splitLine.validatedAdvanceLedgerId,
                  outstandingBalanceSnapshot:
                    splitLine.outstandingBalanceSnapshot !== null
                      ? splitLine.outstandingBalanceSnapshot.toString()
                      : null,
                  settlementAmount: splitLine.settlementAmount.toString(),
                  excessAdvanceAmount: splitLine.excessAdvanceAmount.toString(),
                },
              });
            }
          }
        }

        // 10b. Atomically update FinalSettlement.settledPaidAmount (and POSTED -> SETTLED when fully paid)
        if (fsPostCheck) {
          const nextSettledPaid = fsPostCheck.settledPaid
            .plus(multiSplit.totalAmount)
            .toDecimalPlaces(4);
          const isFullyPaid = AccountingMath.equals(nextSettledPaid, fsPostCheck.netPayable);
          const fsUpdated = await tx.finalSettlement.updateMany({
            where: {
              id: fsPostCheck.settlement.id,
              companyId: actor.companyId,
              status: 'POSTED',
              outcome: 'PAYABLE',
              settledPaidAmount: fsPostCheck.settlement.settledPaidAmount,
            },
            data: {
              settledPaidAmount: nextSettledPaid.toFixed(4),
              status: isFullyPaid ? 'SETTLED' : 'POSTED',
              settledAt: isFullyPaid ? now : null,
            },
          });
          if (fsUpdated.count !== 1) {
            throw createHttpError(
              'Final Settlement was modified concurrently during payout posting. Transaction rolled back.',
              409,
              'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
            );
          }

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'FINAL_SETTLEMENT_PAYOUT_POSTED',
              entity: 'FinalSettlement',
              entityId: fsPostCheck.settlement.id,
              severity: 'INFO',
              correlationId,
              metadata: {
                settlementNumber: fsPostCheck.settlement.settlementNumber,
                paymentVoucherId: voucher.id,
                voucherNumber: voucher.voucherNumber,
                journalEntryId: postedJournal.id,
                amount: AccountingMath.format(multiSplit.totalAmount),
                previousSettledPaidAmount: AccountingMath.format(fsPostCheck.settledPaid),
                newSettledPaidAmount: AccountingMath.format(nextSettledPaid),
                netPayableAmount: AccountingMath.format(fsPostCheck.netPayable),
                newSettlementStatus: isFullyPaid ? 'SETTLED' : 'POSTED',
              },
            },
            tx
          );
        }

        // 11. Atomic audit log inside the same transaction
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_POSTED',
            entity: 'PaymentVoucher',
            entityId: voucher.id,
            severity: 'INFO',
            correlationId,
            metadata: {
              voucherNumber: voucher.voucherNumber,
              journalEntryId: postedJournal.id,
              journalVoucherNumber: postedJournal.voucherNumber,
              category: voucher.category,
              payeeName: voucher.payeeName ?? null,
              paidToLedgerId: voucher.paidToLedgerId,
              lineCount: multiSplit.lineSplits.length,
              paymentFromLedgerId,
              amount: AccountingMath.format(multiSplit.totalAmount),
              settlementAmount: AccountingMath.format(multiSplit.totalSettlementAmount),
              excessAdvanceAmount: AccountingMath.format(multiSplit.totalExcessAdvanceAmount),
              advanceLedgerId: multiSplit.headerAdvanceLedgerId,
              finalSettlementId: linkedFinalSettlementId,
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, voucher.id, tx);
      })
    );
  }

  /**
   * Reverses a POSTED Payment Voucher atomically by delegating to JournalService.reverseJournal.
   * Posted vouchers are never edited or deleted; reversal creates an inverse posted journal entry.
   */
  public static async reversePaymentVoucher(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    this.assertValidVoucherId(id);
    const trimmedReason = (reason || '').trim();
    if (!trimmedReason) {
      throw createHttpError(
        'A reversal reason is required to reverse a posted Payment Voucher.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const actorUserId = actor.userId || actor.id;
    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', actor.companyId, id);

        const voucher = await tx.paymentVoucher.findUnique({
          where: { id },
          include: PAYMENT_VOUCHER_INCLUDE,
        });

        if (!voucher || voucher.companyId !== actor.companyId) {
          throw createHttpError('Payment voucher not found in this company.', 404, 'NOT_FOUND');
        }

        if (voucher.status === 'REVERSED') {
          throw createHttpError(
            `Payment voucher ${voucher.voucherNumber} has already been reversed.`,
            409,
            'PAYMENT_VOUCHER_ALREADY_REVERSED'
          );
        }

        if (voucher.status !== 'POSTED' || !voucher.journalEntryId) {
          throw createHttpError(
            `Only POSTED payment vouchers can be reversed (current status: ${voucher.status}).`,
            400,
            'INVALID_STATUS_TRANSITION'
          );
        }

        // Phase 5E-C2-B: Check the more specific FinalSettlementAdvanceRecovery guard first
        // so callers see PAYMENT_VOUCHER_HAS_ACTIVE_FINAL_SETTLEMENT_RECOVERY whenever an
        // active (non-CANCELLED, non-REVERSED) Final Settlement references this voucher
        // (covers both header-level employee-owned vouchers and allocation-backed recoveries).
        // Safe lock order: PaymentVoucher FOR UPDATE is already held above.
        if (typeof tx.finalSettlementAdvanceRecovery?.findFirst === 'function') {
          const activeFinalSettlementRecovery =
            await tx.finalSettlementAdvanceRecovery.findFirst({
              where: {
                companyId: actor.companyId,
                paymentVoucherId: voucher.id,
                finalSettlement: {
                  companyId: actor.companyId,
                  status: {
                    notIn: ['CANCELLED', 'REVERSED'],
                  },
                },
              },
              select: {
                id: true,
                finalSettlement: {
                  select: {
                    id: true,
                    settlementNumber: true,
                    status: true,
                  },
                },
              },
            });

          if (activeFinalSettlementRecovery?.finalSettlement) {
            throw createHttpError(
              `Cannot reverse payment voucher ${voucher.voucherNumber} while it is referenced by active Final Settlement ${activeFinalSettlementRecovery.finalSettlement.settlementNumber} (${activeFinalSettlementRecovery.finalSettlement.status}). Cancel or reverse the Final Settlement first.`,
              409,
              'PAYMENT_VOUCHER_HAS_ACTIVE_FINAL_SETTLEMENT_RECOVERY'
            );
          }
        }

        // H-1: Block reversal while any active EmployeeAdvanceAllocation references this voucher.
        // Safe lock order: PaymentVoucher FOR UPDATE is already held above, matching
        // EmployeeAdvanceAllocationService (PaymentVoucher -> EmployeeAdvanceAllocation).
        if (typeof tx.employeeAdvanceAllocation?.findFirst === 'function') {
          const activeAllocation = await tx.employeeAdvanceAllocation.findFirst({
            where: {
              companyId: actor.companyId,
              paymentVoucherId: voucher.id,
              status: {
                in: ['DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED'],
              },
            },
            select: {
              id: true,
              status: true,
            },
          });

          if (activeAllocation) {
            throw createHttpError(
              `Cannot reverse payment voucher ${voucher.voucherNumber} while active employee advance allocation (${activeAllocation.status}) exists. Release, void, or reverse linked recoveries first.`,
              409,
              'PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS'
            );
          }
        }

        // Phase 5E-C2-C2: Strict SoD (D2) + Global Lock DAG (L1 -> L4 -> L6 -> L7) for F&F payouts
        const linkedFinalSettlementId = voucher.finalSettlementId ?? null;
        let linkedFsForReversal: any = null;
        let reversalVoucherAmount = new Decimal(0);
        let reversalCurrentSettledPaid = new Decimal(0);
        let reversalNetPayable = new Decimal(0);
        if (linkedFinalSettlementId) {
          BranchScopePolicy.assertCompanyWideOnly(actor, 'reverse Final Settlement payout vouchers');
          await this.assertFinalSettlementPayoutPermission(
            actor,
            'APPROVE',
            'reverse a Final Settlement payout voucher'
          );
          // Phase 5E-C2-D (L-03): Strict three-person SoD for F&F payout reversal
          // Maker, Approver/Poster, and Reverser must be distinct users (Approver and Poster may be the same user)
          if (!voucher.approvedByUserId || !voucher.postedByUserId) {
            throw createHttpError(
              'Separation of duties violation: Final Settlement payout lacks complete approval/posting actor metadata required for reversal.',
              403,
              'FOUR_EYES_VIOLATION'
            );
          }
          if (
            voucher.createdByUserId === actorUserId ||
            voucher.approvedByUserId === actorUserId ||
            voucher.postedByUserId === actorUserId
          ) {
            throw createHttpError(
              'Separation of duties violation: A Final Settlement payout can only be reversed by a user distinct from the creator, approver, and poster.',
              403,
              'FOUR_EYES_VIOLATION'
            );
          }
          await acquireFinalSettlementUpdateLockSafely(
            tx,
            prisma,
            actor.companyId,
            linkedFinalSettlementId
          );
          linkedFsForReversal = await tx.finalSettlement.findFirst({
            where: { id: linkedFinalSettlementId, companyId: actor.companyId },
          });
          if (!linkedFsForReversal) {
            throw createHttpError(
              `Final settlement '${linkedFinalSettlementId}' was not found in this company.`,
              404,
              'FINAL_SETTLEMENT_NOT_FOUND'
            );
          }
          if (linkedFsForReversal.outcome !== 'PAYABLE') {
            throw createHttpError(
              `Linked Final Settlement ${linkedFsForReversal.settlementNumber} is not PAYABLE.`,
              409,
              'FINAL_SETTLEMENT_NOT_PAYABLE'
            );
          }
          if (
            linkedFsForReversal.status !== 'POSTED' &&
            linkedFsForReversal.status !== 'SETTLED'
          ) {
            throw createHttpError(
              `Cannot reverse payout while linked Final Settlement ${linkedFsForReversal.settlementNumber} is in status ${linkedFsForReversal.status}.`,
              409,
              'FINAL_SETTLEMENT_INVALID_STATUS'
            );
          }
          reversalVoucherAmount = AccountingMath.from(voucher.amount).toDecimalPlaces(4);
          reversalCurrentSettledPaid = AccountingMath.from(
            linkedFsForReversal.settledPaidAmount ?? 0
          ).toDecimalPlaces(4);
          reversalNetPayable = AccountingMath.from(
            linkedFsForReversal.netPayableAmount ?? 0
          ).toDecimalPlaces(4);
          if (reversalCurrentSettledPaid.lt(reversalVoucherAmount)) {
            throw createHttpError(
              `Cannot reverse payout of ${AccountingMath.format(reversalVoucherAmount)}: Final Settlement ${linkedFsForReversal.settlementNumber} only records ${AccountingMath.format(reversalCurrentSettledPaid)} paid.`,
              409,
              'FINAL_SETTLEMENT_SETTLED_AMOUNT_UNDERFLOW'
            );
          }
        }

        // Delegate accounting reversal to JournalService inside the same transaction
        const { reversal } = await JournalService.reverseJournal(
          actor,
          voucher.journalEntryId,
          `Payment Voucher ${voucher.voucherNumber} Reversal: ${trimmedReason}`,
          correlationId,
          tx,
          createTrustedInternalJournalContext('PAYMENT_VOUCHER')
        );

        const updated = await tx.paymentVoucher.updateMany({
          where: {
            id: voucher.id,
            companyId: actor.companyId,
            status: 'POSTED',
          },
          data: {
            status: 'REVERSED',
            reversalJournalEntryId: reversal.id,
            reversedByUserId: actorUserId,
            reversedAt: now,
            reversalReason: trimmedReason,
          },
        });

        if (updated.count !== 1) {
          throw createHttpError(
            'Payment voucher was concurrently reversed. Transaction rolled back.',
            409,
            'CONCURRENT_REVERSAL_CONFLICT'
          );
        }

        if (linkedFsForReversal) {
          const nextSettledPaid = reversalCurrentSettledPaid
            .minus(reversalVoucherAmount)
            .toDecimalPlaces(4);
          const revertToPosted =
            linkedFsForReversal.status === 'SETTLED' &&
            nextSettledPaid.lt(reversalNetPayable);
          const fsUpdated = await tx.finalSettlement.updateMany({
            where: {
              id: linkedFsForReversal.id,
              companyId: actor.companyId,
              status: linkedFsForReversal.status,
              outcome: 'PAYABLE',
              settledPaidAmount: linkedFsForReversal.settledPaidAmount,
            },
            data: {
              settledPaidAmount: nextSettledPaid.toFixed(4),
              status: revertToPosted ? 'POSTED' : linkedFsForReversal.status,
              settledAt: revertToPosted ? null : linkedFsForReversal.settledAt,
            },
          });
          if (fsUpdated.count !== 1) {
            throw createHttpError(
              'Final Settlement was modified concurrently during payout reversal. Transaction rolled back.',
              409,
              'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
            );
          }

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'FINAL_SETTLEMENT_PAYOUT_REVERSED',
              entity: 'FinalSettlement',
              entityId: linkedFsForReversal.id,
              severity: 'WARN',
              correlationId,
              metadata: {
                settlementNumber: linkedFsForReversal.settlementNumber,
                paymentVoucherId: voucher.id,
                voucherNumber: voucher.voucherNumber,
                reversalJournalEntryId: reversal.id,
                amount: AccountingMath.format(reversalVoucherAmount),
                previousSettledPaidAmount: AccountingMath.format(reversalCurrentSettledPaid),
                newSettledPaidAmount: AccountingMath.format(nextSettledPaid),
                newSettlementStatus: revertToPosted ? 'POSTED' : linkedFsForReversal.status,
                reason: trimmedReason,
                createdByUserId: voucher.createdByUserId,
                approvedByUserId: voucher.approvedByUserId,
                postedByUserId: voucher.postedByUserId,
                reversedByUserId: actorUserId,
              },
            },
            tx
          );
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'PAYMENT_VOUCHER_REVERSED',
            entity: 'PaymentVoucher',
            entityId: voucher.id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: voucher.voucherNumber,
              originalJournalEntryId: voucher.journalEntryId,
              reversalJournalEntryId: reversal.id,
              reversalJournalVoucherNumber: reversal.voucherNumber,
              reason: trimmedReason,
              finalSettlementId: linkedFinalSettlementId,
              ...(linkedFinalSettlementId
                ? {
                    createdByUserId: voucher.createdByUserId,
                    approvedByUserId: voucher.approvedByUserId,
                    postedByUserId: voucher.postedByUserId,
                    reversedByUserId: actorUserId,
                  }
                : {}),
            },
          },
          tx
        );

        return this.getPaymentVoucherById(actor.companyId, voucher.id, tx);
      })
    );
  }
}
