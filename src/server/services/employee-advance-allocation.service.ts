/**
 * CoreERP Phase 5E-B2-B: Employee Advance Allocation Service
 *
 * Manages explicit employee-level attribution of POSTED `EMPLOYEE_ADVANCE` PaymentVouchers
 * (including pooled `EMPLOYEE_ADVANCE` asset ledgers) while preserving:
 * - Single Employee employment record isolation (never traverses `previousEmployeeId`).
 * - Exact Decimal(18, 4) arithmetic (no floating-point conversion).
 * - Canonical deadlock-free lock order:
 *     PaymentVoucher -> EmployeeAdvanceAllocation -> Employee -> AccountLedger -> CompanyBankAccount
 * - Four-eyes approval (creator !== approver) with conditional atomic transitions.
 * - Mandatory non-blank reasons for release and void, blocking both after any recovery.
 * - Fail-closed company isolation, BranchScopePolicy enforcement, and BRANCH_ADMIN redaction.
 * - Atomic AuditService logging within the same database transaction.
 *
 * Phase 5E-C Boundary:
 * This service does NOT post Final Settlements, modify Payroll, or create JournalEntries.
 * It exports typed read-only eligibility queries and pure Decimal state-transition helpers
 * for future Phase 5E-C recovery and reversal integration.
 */

import { EmployeeAdvanceAllocationStatus, FinalSettlementStatus, Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import {
  AdvanceAllocationEmployeeLookupResponse,
  AdvanceAllocationEmployeeOption,
  AuthUser,
  CreateEmployeeAdvanceAllocationRequest,
  EligibleAdvanceVoucherLineOption,
  EligibleAdvanceVoucherOption,
  EmployeeAdvanceAllocationAuditEntry,
  EmployeeAdvanceAllocationDetail,
  EmployeeAdvanceAllocationItem,
  EmployeeAdvanceAllocationLinkedRecovery,
} from '../../shared/types.js';
import { Decimal } from '../accounting/decimal-math.js';
import { AuditService } from './audit.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import {
  isCanonicalUuid,
  isPgUniqueViolation,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export const ADVANCE_ALLOCATION_AUDIT_ENTITY = 'EmployeeAdvanceAllocation';

export const ACTIVE_ADVANCE_ALLOCATION_STATUSES: readonly EmployeeAdvanceAllocationStatus[] = [
  EmployeeAdvanceAllocationStatus.DRAFT,
  EmployeeAdvanceAllocationStatus.APPROVED,
  EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
  EmployeeAdvanceAllocationStatus.RECOVERED,
] as const;

export const RECOVERABLE_ADVANCE_ALLOCATION_STATUSES: readonly EmployeeAdvanceAllocationStatus[] = [
  EmployeeAdvanceAllocationStatus.APPROVED,
  EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
] as const;

const ACTIVE_ALLOCATION_STATUS_SET = new Set<string>(ACTIVE_ADVANCE_ALLOCATION_STATUSES);
const RELEASABLE_OR_VOIDABLE_STATUSES: readonly EmployeeAdvanceAllocationStatus[] = [
  EmployeeAdvanceAllocationStatus.DRAFT,
  EmployeeAdvanceAllocationStatus.APPROVED,
] as const;
const INACTIVE_SETTLEMENT_STATUSES: readonly FinalSettlementStatus[] = [
  FinalSettlementStatus.CANCELLED,
  FinalSettlementStatus.REVERSED,
] as const;
const INACTIVE_SETTLEMENT_STATUS_SET = new Set<string>(INACTIVE_SETTLEMENT_STATUSES);

const ZERO_DEC = new Decimal(0);
const STRICT_DECIMAL_4DP_REGEX = /^\d+(?:\.\d{1,4})?$/;
const MAX_REASON_LENGTH = 1000;
const MAX_NOTES_LENGTH = 2000;

export class EmployeeAdvanceAllocationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'EmployeeAdvanceAllocationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ListEmployeeAdvanceAllocationsFilters {
  status?: EmployeeAdvanceAllocationStatus | string;
  employeeId?: string;
  paymentVoucherId?: string;
  paymentVoucherLineId?: string;
  advanceLedgerId?: string;
  branchId?: string;
  search?: string;
}

// ============================================================================
// Phase 5E-C Integration Boundary Contracts (Pure & Read-Only)
// ============================================================================

export interface AdvanceAllocationRecoverySnapshot {
  id: string;
  status: EmployeeAdvanceAllocationStatus;
  allocatedAmount: Decimal | string;
  recoveredAmount: Decimal | string;
  remainingAmount: Decimal | string;
}

export interface AdvanceAllocationStateTransitionResult {
  nextStatus: EmployeeAdvanceAllocationStatus;
  nextRecoveredAmount: Decimal;
  nextRemainingAmount: Decimal;
  formatted: {
    recoveredAmount: string;
    remainingAmount: string;
  };
}

/**
 * Pure Phase 5E-C boundary helper: computes the next allocation state when applying a positive
 * recovery amount. Does NOT perform any database write or settlement posting.
 */
export function computeRecoveryStateTransition(
  current: AdvanceAllocationRecoverySnapshot,
  recoveryDeltaRaw: Decimal | string
): AdvanceAllocationStateTransitionResult {
  if (
    current.status !== EmployeeAdvanceAllocationStatus.APPROVED &&
    current.status !== EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED
  ) {
    throw new EmployeeAdvanceAllocationError(
      `Allocation '${current.id}' in status '${current.status}' is not eligible for recovery. Only APPROVED or PARTIALLY_RECOVERED allocations may be recovered.`,
      409,
      'ALLOCATION_NOT_RECOVERABLE'
    );
  }

  const allocated = parseExactPositiveDecimal(current.allocatedAmount, 'allocatedAmount');
  const recovered = parseExactNonNegativeDecimal(current.recoveredAmount, 'recoveredAmount');
  const remaining = parseExactNonNegativeDecimal(current.remainingAmount, 'remainingAmount');
  const delta = parseExactPositiveDecimal(recoveryDeltaRaw, 'recoveryAmount');

  if (!allocated.minus(recovered).equals(remaining)) {
    throw new EmployeeAdvanceAllocationError(
      `Allocation '${current.id}' has inconsistent balance state (remainingAmount != allocatedAmount - recoveredAmount).`,
      409,
      'ALLOCATION_BALANCE_INCONSISTENT'
    );
  }

  if (delta.greaterThan(remaining)) {
    throw new EmployeeAdvanceAllocationError(
      `Recovery amount (${formatDecimal4(delta)}) exceeds remaining allocation balance (${formatDecimal4(remaining)}).`,
      400,
      'RECOVERY_EXCEEDS_ALLOCATION_REMAINING'
    );
  }

  const nextRecovered = recovered.plus(delta).toDecimalPlaces(4);
  const nextRemaining = allocated.minus(nextRecovered).toDecimalPlaces(4);
  const nextStatus = nextRemaining.isZero()
    ? EmployeeAdvanceAllocationStatus.RECOVERED
    : EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED;

  return {
    nextStatus,
    nextRecoveredAmount: nextRecovered,
    nextRemainingAmount: nextRemaining,
    formatted: {
      recoveredAmount: formatDecimal4(nextRecovered),
      remainingAmount: formatDecimal4(nextRemaining),
    },
  };
}

/**
 * Pure Phase 5E-C boundary helper: computes the next allocation state when reversing a previously
 * applied recovery amount. Does NOT perform any database write or journal reversal.
 */
export function computeReversalStateTransition(
  current: AdvanceAllocationRecoverySnapshot,
  reversalAmountRaw: Decimal | string
): AdvanceAllocationStateTransitionResult {
  if (
    current.status !== EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED &&
    current.status !== EmployeeAdvanceAllocationStatus.RECOVERED
  ) {
    throw new EmployeeAdvanceAllocationError(
      `Allocation '${current.id}' in status '${current.status}' has no applied recovery to reverse.`,
      409,
      'ALLOCATION_REVERSAL_INVALID_STATUS'
    );
  }

  const allocated = parseExactPositiveDecimal(current.allocatedAmount, 'allocatedAmount');
  const recovered = parseExactNonNegativeDecimal(current.recoveredAmount, 'recoveredAmount');
  const reversal = parseExactPositiveDecimal(reversalAmountRaw, 'reversalAmount');

  if (reversal.greaterThan(recovered)) {
    throw new EmployeeAdvanceAllocationError(
      `Reversal amount (${formatDecimal4(reversal)}) exceeds recovered allocation balance (${formatDecimal4(recovered)}).`,
      400,
      'REVERSAL_EXCEEDS_RECOVERED'
    );
  }

  const nextRecovered = recovered.minus(reversal).toDecimalPlaces(4);
  const nextRemaining = allocated.minus(nextRecovered).toDecimalPlaces(4);
  const nextStatus = nextRecovered.isZero()
    ? EmployeeAdvanceAllocationStatus.APPROVED
    : EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED;

  return {
    nextStatus,
    nextRecoveredAmount: nextRecovered,
    nextRemainingAmount: nextRemaining,
    formatted: {
      recoveredAmount: formatDecimal4(nextRecovered),
      remainingAmount: formatDecimal4(nextRemaining),
    },
  };
}

// ============================================================================
// Exact Decimal & Validation Helpers
// ============================================================================

function toDecimalExact(value: unknown): Decimal | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Decimal) {
    return value.isFinite() ? value : null;
  }
  if (typeof value === 'object' && typeof (value as { toFixed?: unknown }).toFixed === 'function') {
    try {
      const str = (value as { toFixed: () => string }).toFixed();
      if (!/^-?\d+(?:\.\d+)?$/.test(str)) return null;
      const d = new Decimal(str);
      return d.isFinite() ? d : null;
    } catch {
      return null;
    }
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    try {
      const d = new Decimal(trimmed);
      return d.isFinite() ? d : null;
    } catch {
      return null;
    }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    try {
      const d = new Decimal(String(value));
      return d.isFinite() ? d : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseExactPositiveDecimal(raw: unknown, fieldName: string): Decimal {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!STRICT_DECIMAL_4DP_REGEX.test(trimmed)) {
      throw new EmployeeAdvanceAllocationError(
        `Invalid '${fieldName}': must be a positive decimal with at most 4 decimal places.`,
        400,
        'INVALID_AMOUNT'
      );
    }
    const d = new Decimal(trimmed);
    if (!d.isFinite() || !d.greaterThan(0)) {
      throw new EmployeeAdvanceAllocationError(
        `Invalid '${fieldName}': must be strictly greater than zero.`,
        400,
        'INVALID_AMOUNT'
      );
    }
    return d.toDecimalPlaces(4);
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new EmployeeAdvanceAllocationError(
        `Invalid '${fieldName}': must be a finite positive decimal.`,
        400,
        'INVALID_AMOUNT'
      );
    }
    const str = String(raw);
    if (!STRICT_DECIMAL_4DP_REGEX.test(str)) {
      throw new EmployeeAdvanceAllocationError(
        `Invalid '${fieldName}': must be a positive decimal with at most 4 decimal places.`,
        400,
        'INVALID_AMOUNT'
      );
    }
    const d = new Decimal(str);
    if (!d.greaterThan(0)) {
      throw new EmployeeAdvanceAllocationError(
        `Invalid '${fieldName}': must be strictly greater than zero.`,
        400,
        'INVALID_AMOUNT'
      );
    }
    return d.toDecimalPlaces(4);
  }

  const parsed = toDecimalExact(raw);
  if (!parsed || !parsed.greaterThan(0)) {
    throw new EmployeeAdvanceAllocationError(
      `Invalid '${fieldName}': must be strictly greater than zero.`,
      400,
      'INVALID_AMOUNT'
    );
  }
  if (parsed.decimalPlaces() > 4) {
    throw new EmployeeAdvanceAllocationError(
      `Invalid '${fieldName}': supports at most 4 decimal places.`,
      400,
      'INVALID_AMOUNT'
    );
  }
  return parsed.toDecimalPlaces(4);
}

function parseExactNonNegativeDecimal(raw: unknown, fieldName: string): Decimal {
  const parsed = toDecimalExact(raw);
  if (!parsed || parsed.lessThan(0)) {
    throw new EmployeeAdvanceAllocationError(
      `Invalid '${fieldName}': must be a non-negative decimal.`,
      400,
      'INVALID_AMOUNT'
    );
  }
  if (parsed.decimalPlaces() > 4) {
    throw new EmployeeAdvanceAllocationError(
      `Invalid '${fieldName}': supports at most 4 decimal places.`,
      400,
      'INVALID_AMOUNT'
    );
  }
  return parsed.toDecimalPlaces(4);
}

function requireStoredDecimal(raw: unknown, fieldName: string, context?: string): Decimal {
  const parsed = toDecimalExact(raw);
  if (!parsed) {
    const scope = context ? ` (${context})` : '';
    throw new EmployeeAdvanceAllocationError(
      `Malformed stored decimal value for '${fieldName}'${scope}.`,
      500,
      'INVALID_STORED_AMOUNT'
    );
  }
  return parsed.toDecimalPlaces(4);
}

function requireStoredPositiveDecimal(raw: unknown, fieldName: string, context?: string): Decimal {
  const parsed = requireStoredDecimal(raw, fieldName, context);
  if (!parsed.greaterThan(0)) {
    const scope = context ? ` (${context})` : '';
    throw new EmployeeAdvanceAllocationError(
      `Invalid stored value for '${fieldName}'${scope}: expected strictly positive decimal.`,
      500,
      'INVALID_STORED_AMOUNT'
    );
  }
  return parsed;
}

function requireStoredNonNegativeDecimal(
  raw: unknown,
  fieldName: string,
  context?: string
): Decimal {
  const parsed = requireStoredDecimal(raw, fieldName, context);
  if (parsed.lessThan(0)) {
    const scope = context ? ` (${context})` : '';
    throw new EmployeeAdvanceAllocationError(
      `Invalid stored value for '${fieldName}'${scope}: expected non-negative decimal.`,
      500,
      'INVALID_STORED_AMOUNT'
    );
  }
  return parsed;
}

function formatDecimal4(value: Decimal | string | number | Prisma.Decimal, fieldName = 'amount'): string {
  const d = requireStoredDecimal(value, fieldName);
  return d.toFixed(4);
}

function toPrismaDecimal(value: Decimal): Prisma.Decimal {
  return new Prisma.Decimal(value.toFixed(4));
}

function formatDateOnly(value: Date | string): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const str = String(value);
  return str.length >= 10 ? str.slice(0, 10) : str;
}

function formatTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function normalizeMandatoryReason(raw: unknown, errorCode: string, label: string): string {
  if (typeof raw !== 'string') {
    throw new EmployeeAdvanceAllocationError(
      `A non-empty ${label} reason is required.`,
      400,
      errorCode
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new EmployeeAdvanceAllocationError(
      `A non-empty ${label} reason is required.`,
      400,
      errorCode
    );
  }
  if (trimmed.length > MAX_REASON_LENGTH) {
    throw new EmployeeAdvanceAllocationError(
      `${label} reason cannot exceed ${MAX_REASON_LENGTH} characters.`,
      400,
      errorCode
    );
  }
  return trimmed;
}

function normalizeOptionalNotes(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new EmployeeAdvanceAllocationError('Notes must be a string.', 400, 'INVALID_NOTES');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_NOTES_LENGTH) {
    throw new EmployeeAdvanceAllocationError(
      `Notes cannot exceed ${MAX_NOTES_LENGTH} characters.`,
      400,
      'INVALID_NOTES'
    );
  }
  return trimmed;
}

function assertActorContext(actor: AuthUser | null | undefined): {
  companyId: string;
  userId: string;
} {
  const userId = actor?.userId || actor?.id;
  if (!actor || !actor.companyId || !userId) {
    throw new EmployeeAdvanceAllocationError(
      'Authenticated company user context is required.',
      401,
      'UNAUTHORIZED'
    );
  }
  if (!isCanonicalUuid(actor.companyId) || !isCanonicalUuid(userId)) {
    throw new EmployeeAdvanceAllocationError(
      'Invalid authenticated company or user identifier.',
      400,
      'INVALID_UUID'
    );
  }
  if (actor.role === 'EMPLOYEE') {
    throw new EmployeeAdvanceAllocationError(
      'Employees are not authorized to access employee advance allocations.',
      403,
      'FORBIDDEN'
    );
  }
  return { companyId: actor.companyId, userId };
}

function assertCompanyWideFinanceMutation(actor: AuthUser, actionDescription: string): void {
  BranchScopePolicy.assertCompanyWideOnly(actor, actionDescription);
}

function isValidStatus(value: string): value is EmployeeAdvanceAllocationStatus {
  return (
    value === 'DRAFT' ||
    value === 'APPROVED' ||
    value === 'PARTIALLY_RECOVERED' ||
    value === 'RECOVERED' ||
    value === 'RELEASED' ||
    value === 'VOIDED'
  );
}

const ALLOCATION_INCLUDE = {
  employee: {
    select: {
      id: true,
      employeeCode: true,
      fullName: true,
      status: true,
      branchId: true,
      previousEmployeeId: true,
    },
  },
  paymentVoucher: {
    select: {
      id: true,
      voucherNumber: true,
      voucherDate: true,
      status: true,
      category: true,
      currency: true,
      amount: true,
      branchId: true,
      advanceLedgerId: true,
      paidToLedgerId: true,
    },
  },
  paymentVoucherLine: {
    select: {
      id: true,
      paymentVoucherId: true,
      lineNumber: true,
      ledgerId: true,
      advanceLedgerId: true,
      amount: true,
    },
  },
  advanceLedger: {
    select: {
      id: true,
      code: true,
      name: true,
      employeeId: true,
      paymentClassification: true,
    },
  },
  createdByUser: { select: { id: true, fullName: true } },
  approvedByUser: { select: { id: true, fullName: true } },
  releasedByUser: { select: { id: true, fullName: true } },
  voidedByUser: { select: { id: true, fullName: true } },
  finalSettlementRecoveries: {
    select: {
      id: true,
      finalSettlementId: true,
      recoveryAmount: true,
      notes: true,
      createdAt: true,
      finalSettlement: {
        select: {
          id: true,
          settlementNumber: true,
          status: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' as const },
  },
} as const;

function mapAllocationToItem(
  row: any,
  options: { redactFinancials: boolean }
): EmployeeAdvanceAllocationItem {
  const redact = options.redactFinancials;
  const recoveries: any[] = Array.isArray(row.finalSettlementRecoveries)
    ? row.finalSettlementRecoveries
    : [];
  const activeRecoveryCount = recoveries.filter(
    (rec) =>
      rec?.finalSettlement?.status && !INACTIVE_SETTLEMENT_STATUS_SET.has(rec.finalSettlement.status)
  ).length;

  return {
    id: row.id,
    companyId: row.companyId,
    employeeId: row.employeeId,
    employeeCode: row.employee?.employeeCode ?? '',
    employeeName: row.employee?.fullName ?? '',
    employeeStatus: row.employee?.status ?? 'ACTIVE',
    employeeBranchId: row.employee?.branchId ?? null,
    employeePreviousEmployeeId: row.employee?.previousEmployeeId ?? null,
    paymentVoucherId: row.paymentVoucherId,
    voucherNumber: row.paymentVoucher?.voucherNumber ?? '',
    voucherDate: row.paymentVoucher?.voucherDate
      ? formatDateOnly(row.paymentVoucher.voucherDate)
      : '',
    voucherStatus: row.paymentVoucher?.status ?? 'POSTED',
    voucherCategory: row.paymentVoucher?.category ?? 'EMPLOYEE_ADVANCE',
    voucherBranchId: row.paymentVoucher?.branchId ?? null,
    paymentVoucherLineId: row.paymentVoucherLineId ?? null,
    paymentVoucherLineNumber: row.paymentVoucherLine?.lineNumber ?? null,
    advanceLedgerId: row.advanceLedgerId,
    advanceLedgerCode: row.advanceLedger?.code ?? null,
    advanceLedgerName: row.advanceLedger?.name ?? '',
    advanceLedgerEmployeeId: row.advanceLedger?.employeeId ?? null,
    isPooledAdvanceLedger: row.advanceLedger?.employeeId === null || row.advanceLedger?.employeeId === undefined,
    currency: String(row.currency || row.paymentVoucher?.currency || 'USD')
      .trim()
      .toUpperCase(),
    allocatedAmount: redact ? null : formatDecimal4(row.allocatedAmount),
    recoveredAmount: redact ? null : formatDecimal4(row.recoveredAmount),
    remainingAmount: redact ? null : formatDecimal4(row.remainingAmount),
    ...(redact ? { financialRedacted: true } : {}),
    status: row.status,
    notes: row.notes ?? null,
    createdByUserId: row.createdByUserId,
    createdByUserName: row.createdByUser?.fullName ?? null,
    approvedByUserId: row.approvedByUserId ?? null,
    approvedByUserName: row.approvedByUser?.fullName ?? null,
    approvedAt: formatTimestamp(row.approvedAt),
    releasedByUserId: row.releasedByUserId ?? null,
    releasedByUserName: row.releasedByUser?.fullName ?? null,
    releasedAt: formatTimestamp(row.releasedAt),
    releaseReason: row.releaseReason ?? null,
    voidedByUserId: row.voidedByUserId ?? null,
    voidedByUserName: row.voidedByUser?.fullName ?? null,
    voidedAt: formatTimestamp(row.voidedAt),
    voidReason: row.voidReason ?? null,
    activeRecoveryCount,
    createdAt: formatTimestamp(row.createdAt) ?? new Date().toISOString(),
    updatedAt: formatTimestamp(row.updatedAt) ?? new Date().toISOString(),
  };
}

export function sumAllocatedAmounts(rows: Array<{ allocatedAmount: unknown }>): Decimal {
  let total = ZERO_DEC;
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    const amt = requireStoredPositiveDecimal(
      row?.allocatedAmount,
      'allocatedAmount',
      `allocation row index ${idx}`
    );
    total = total.plus(amt);
  }
  return total.toDecimalPlaces(4);
}

export class EmployeeAdvanceAllocationService {
  /**
   * Lists eligible POSTED EMPLOYEE_ADVANCE payment vouchers with live active allocated
   * and available capacity per voucher header and per line (company-wide Finance only).
   */
  static async listEligibleVouchers(actor: AuthUser): Promise<EligibleAdvanceVoucherOption[]> {
    const { companyId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'view eligible advance payment vouchers');

    const vouchers = await prisma.paymentVoucher.findMany({
      where: {
        companyId,
        status: 'POSTED',
        category: 'EMPLOYEE_ADVANCE',
      },
      include: {
        advanceLedger: {
          select: {
            id: true,
            code: true,
            name: true,
            employeeId: true,
            paymentClassification: true,
            isActive: true,
            currency: true,
          },
        },
        paidToLedger: {
          select: {
            id: true,
            code: true,
            name: true,
            employeeId: true,
            paymentClassification: true,
            isActive: true,
            currency: true,
          },
        },
        lines: {
          orderBy: { lineNumber: 'asc' },
          include: {
            ledger: {
              select: {
                id: true,
                code: true,
                name: true,
                employeeId: true,
                paymentClassification: true,
                isActive: true,
                currency: true,
              },
            },
            advanceLedger: {
              select: {
                id: true,
                code: true,
                name: true,
                employeeId: true,
                paymentClassification: true,
                isActive: true,
                currency: true,
              },
            },
          },
        },
      },
      orderBy: [{ voucherDate: 'desc' }, { createdAt: 'desc' }],
    });

    if (vouchers.length === 0) {
      return [];
    }

    const voucherIds = vouchers.map((v) => v.id);
    const activeAllocations = await prisma.employeeAdvanceAllocation.findMany({
      where: {
        companyId,
        paymentVoucherId: { in: voucherIds },
        status: { in: [...ACTIVE_ADVANCE_ALLOCATION_STATUSES] },
      },
      select: {
        paymentVoucherId: true,
        paymentVoucherLineId: true,
        allocatedAmount: true,
      },
    });

    const allocatedByVoucher = new Map<string, Decimal>();
    const allocatedByLine = new Map<string, Decimal>();
    for (const alloc of activeAllocations) {
      const amt = requireStoredPositiveDecimal(
        alloc.allocatedAmount,
        'allocatedAmount',
        `voucher ${alloc.paymentVoucherId}`
      );
      allocatedByVoucher.set(
        alloc.paymentVoucherId,
        (allocatedByVoucher.get(alloc.paymentVoucherId) ?? ZERO_DEC).plus(amt)
      );
      if (alloc.paymentVoucherLineId) {
        allocatedByLine.set(
          alloc.paymentVoucherLineId,
          (allocatedByLine.get(alloc.paymentVoucherLineId) ?? ZERO_DEC).plus(amt)
        );
      }
    }

    return vouchers.map((v) => {
      const voucherAmount = requireStoredPositiveDecimal(
        v.amount,
        'paymentVoucher.amount',
        v.voucherNumber
      );
      const voucherAllocated = (allocatedByVoucher.get(v.id) ?? ZERO_DEC).toDecimalPlaces(4);
      const voucherAvailable = Decimal.max(ZERO_DEC, voucherAmount.minus(voucherAllocated)).toDecimalPlaces(4);

      const rawLines = v.lines ?? [];
      const hasLines = rawLines.length > 0;
      const headerLedger = hasLines ? null : v.advanceLedger ?? v.paidToLedger ?? null;
      const lines: EligibleAdvanceVoucherLineOption[] = rawLines.map((line) => {
        const effectiveLedger = line.advanceLedger ?? line.ledger;
        const lineAmount = requireStoredPositiveDecimal(
          line.amount,
          'paymentVoucherLine.amount',
          `${v.voucherNumber} line #${line.lineNumber}`
        );
        const lineAllocated = (allocatedByLine.get(line.id) ?? ZERO_DEC).toDecimalPlaces(4);
        const rawLineAvailable = Decimal.max(ZERO_DEC, lineAmount.minus(lineAllocated)).toDecimalPlaces(4);
        const effectiveLineAvailable = Decimal.min(voucherAvailable, rawLineAvailable).toDecimalPlaces(4);
        return {
          id: line.id,
          lineNumber: line.lineNumber,
          ledgerId: effectiveLedger.id,
          ledgerCode: effectiveLedger.code ?? null,
          ledgerName: effectiveLedger.name,
          ledgerEmployeeId: effectiveLedger.employeeId ?? null,
          ledgerIsActive:
            typeof effectiveLedger.isActive === 'boolean' ? effectiveLedger.isActive : true,
          ledgerCurrency: effectiveLedger.currency
            ? String(effectiveLedger.currency).trim().toUpperCase()
            : null,
          isPooledAdvanceLedger: effectiveLedger.employeeId === null,
          amount: formatDecimal4(lineAmount),
          activeAllocated: formatDecimal4(lineAllocated),
          availableAmount: formatDecimal4(effectiveLineAvailable),
          description: line.description ?? null,
        };
      });

      return {
        id: v.id,
        voucherNumber: v.voucherNumber,
        voucherDate: formatDateOnly(v.voucherDate),
        payeeName: v.payeeName ?? null,
        narration: v.narration,
        currency: String(v.currency || 'USD').trim().toUpperCase(),
        amount: formatDecimal4(voucherAmount),
        activeAllocated: formatDecimal4(voucherAllocated),
        availableAmount: formatDecimal4(voucherAvailable),
        headerAdvanceLedgerId: headerLedger?.id ?? null,
        headerAdvanceLedgerCode: headerLedger?.code ?? null,
        headerAdvanceLedgerName: headerLedger?.name ?? null,
        headerAdvanceLedgerEmployeeId: headerLedger?.employeeId ?? null,
        headerAdvanceLedgerIsActive: headerLedger
          ? typeof headerLedger.isActive === 'boolean'
            ? headerLedger.isActive
            : true
          : false,
        headerAdvanceLedgerCurrency: headerLedger?.currency
          ? String(headerLedger.currency).trim().toUpperCase()
          : null,
        isHeaderPooled: headerLedger ? headerLedger.employeeId === null : false,
        hasLines,
        lines,
      };
    });
  }

  /**
   * M-4: Narrowly scoped, server-paginated employee lookup authorized for advance allocation
   * workflows without requiring EMPLOYEE:VIEW. Returns minimal identity fields only (zero
   * personal contact or compensation data) and enforces company and branch isolation.
   */
  static async listAllocationEmployeeOptions(
    actor: AuthUser,
    params?: { search?: string; branchId?: string; page?: number; limit?: number }
  ): Promise<AdvanceAllocationEmployeeLookupResponse> {
    const { companyId } = assertActorContext(actor);
    const branchScope = BranchScopePolicy.resolveReadScope(actor, params?.branchId);

    const parsedPage = Number.isInteger(params?.page) && (params?.page ?? 0) >= 1 ? params!.page! : 1;
    const rawLimit = Number.isInteger(params?.limit) && (params?.limit ?? 0) >= 1 ? params!.limit! : 25;
    const limit = Math.min(rawLimit, 100);
    const skip = (parsedPage - 1) * limit;

    const where: Prisma.EmployeeWhereInput = { companyId };
    const branchFilter = BranchScopePolicy.buildBranchIdFilterValue(branchScope);
    if (branchFilter !== undefined) {
      where.branchId = branchFilter;
    }

    const search = params?.search?.trim();
    if (search) {
      where.OR = [
        { fullName: { contains: search, mode: 'insensitive' } },
        { employeeCode: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        select: {
          id: true,
          employeeCode: true,
          fullName: true,
          status: true,
          branchId: true,
          previousEmployeeId: true,
        },
        orderBy: [{ fullName: 'asc' }, { employeeCode: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
      }),
      prisma.employee.count({ where }),
    ]);

    const items: AdvanceAllocationEmployeeOption[] = rows.map((row) => ({
      id: row.id,
      employeeCode: row.employeeCode,
      fullName: row.fullName,
      status: row.status,
      branchId: row.branchId ?? null,
      previousEmployeeId: row.previousEmployeeId ?? null,
    }));

    return {
      items,
      total,
      page: parsedPage,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Lists employee advance allocations strictly scoped by company (and branch for BRANCH_ADMIN
   * callers, with financial values redacted).
   */
  static async listAllocations(
    actor: AuthUser,
    filters?: ListEmployeeAdvanceAllocationsFilters
  ): Promise<EmployeeAdvanceAllocationItem[]> {
    const { companyId } = assertActorContext(actor);
    const branchScope = BranchScopePolicy.resolveReadScope(actor, filters?.branchId);
    const redactFinancials = actor.role === 'BRANCH_ADMIN';

    const where: Prisma.EmployeeAdvanceAllocationWhereInput = { companyId };

    if (filters?.status && String(filters.status).trim()) {
      const statusStr = String(filters.status).trim().toUpperCase();
      if (!isValidStatus(statusStr)) {
        throw new EmployeeAdvanceAllocationError(
          `Invalid status filter '${statusStr}'.`,
          400,
          'INVALID_STATUS'
        );
      }
      where.status = statusStr;
    }

    if (filters?.employeeId && filters.employeeId.trim()) {
      if (!isCanonicalUuid(filters.employeeId.trim())) {
        throw new EmployeeAdvanceAllocationError(
          'Invalid employeeId filter: canonical UUID required.',
          400,
          'INVALID_UUID'
        );
      }
      where.employeeId = filters.employeeId.trim();
    }

    if (filters?.paymentVoucherId && filters.paymentVoucherId.trim()) {
      if (!isCanonicalUuid(filters.paymentVoucherId.trim())) {
        throw new EmployeeAdvanceAllocationError(
          'Invalid paymentVoucherId filter: canonical UUID required.',
          400,
          'INVALID_UUID'
        );
      }
      where.paymentVoucherId = filters.paymentVoucherId.trim();
    }

    if (filters?.paymentVoucherLineId && filters.paymentVoucherLineId.trim()) {
      if (!isCanonicalUuid(filters.paymentVoucherLineId.trim())) {
        throw new EmployeeAdvanceAllocationError(
          'Invalid paymentVoucherLineId filter: canonical UUID required.',
          400,
          'INVALID_UUID'
        );
      }
      where.paymentVoucherLineId = filters.paymentVoucherLineId.trim();
    }

    if (filters?.advanceLedgerId && filters.advanceLedgerId.trim()) {
      if (!isCanonicalUuid(filters.advanceLedgerId.trim())) {
        throw new EmployeeAdvanceAllocationError(
          'Invalid advanceLedgerId filter: canonical UUID required.',
          400,
          'INVALID_UUID'
        );
      }
      where.advanceLedgerId = filters.advanceLedgerId.trim();
    }

    const branchFilter = BranchScopePolicy.buildBranchIdFilterValue(branchScope);
    if (branchFilter !== undefined) {
      where.employee = { branchId: branchFilter };
    }

    const search = filters?.search?.trim();
    if (search) {
      where.OR = [
        { employee: { fullName: { contains: search, mode: 'insensitive' } } },
        { employee: { employeeCode: { contains: search, mode: 'insensitive' } } },
        { paymentVoucher: { voucherNumber: { contains: search, mode: 'insensitive' } } },
        { advanceLedger: { name: { contains: search, mode: 'insensitive' } } },
        { notes: { contains: search, mode: 'insensitive' } },
      ];
    }

    const rows = await prisma.employeeAdvanceAllocation.findMany({
      where,
      include: ALLOCATION_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    return rows.map((r) => mapAllocationToItem(r, { redactFinancials }));
  }

  /**
   * Retrieves a single allocation with capacity breakdown, linked recoveries, and audit history.
   */
  static async getAllocationById(
    actor: AuthUser,
    id: string
  ): Promise<EmployeeAdvanceAllocationDetail> {
    const { companyId } = assertActorContext(actor);
    if (!isCanonicalUuid(id)) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid allocation id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const redactFinancials = actor.role === 'BRANCH_ADMIN';

    const row = await prisma.employeeAdvanceAllocation.findFirst({
      where: { id, companyId },
      include: ALLOCATION_INCLUDE,
    });

    if (!row) {
      throw new EmployeeAdvanceAllocationError(
        'Employee advance allocation not found in this company.',
        404,
        'NOT_FOUND'
      );
    }

    BranchScopePolicy.assertCanAccessRecordBranch(actor, row.employee?.branchId ?? null, {
      action: 'READ',
      resourceName: 'employee advance allocation',
    });

    const activeOnVoucher = await prisma.employeeAdvanceAllocation.findMany({
      where: {
        companyId,
        paymentVoucherId: row.paymentVoucherId,
        status: { in: [...ACTIVE_ADVANCE_ALLOCATION_STATUSES] },
      },
      select: {
        paymentVoucherLineId: true,
        allocatedAmount: true,
      },
    });

    const voucherAmount = requireStoredPositiveDecimal(
      row.paymentVoucher?.amount,
      'paymentVoucher.amount',
      row.paymentVoucherId
    );
    const voucherAllocated = sumAllocatedAmounts(activeOnVoucher);
    const voucherAvailable = Decimal.max(ZERO_DEC, voucherAmount.minus(voucherAllocated)).toDecimalPlaces(4);

    const lineAmount = row.paymentVoucherLine
      ? requireStoredPositiveDecimal(
          row.paymentVoucherLine.amount,
          'paymentVoucherLine.amount',
          row.paymentVoucherLineId ?? undefined
        )
      : null;
    const lineAllocated = row.paymentVoucherLineId
      ? sumAllocatedAmounts(
          activeOnVoucher.filter((a) => a.paymentVoucherLineId === row.paymentVoucherLineId)
        )
      : null;
    const lineAvailable =
      lineAmount !== null && lineAllocated !== null
        ? Decimal.max(ZERO_DEC, lineAmount.minus(lineAllocated)).toDecimalPlaces(4)
        : null;

    const auditRows = redactFinancials
      ? []
      : await prisma.auditLog.findMany({
          where: {
            companyId,
            entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
            entityId: row.id,
          },
          include: {
            user: {
              select: { id: true, fullName: true, email: true, role: true },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });

    const history: EmployeeAdvanceAllocationAuditEntry[] = auditRows.map((log) => ({
      id: log.id,
      action: log.action,
      severity: log.severity,
      userId: log.userId ?? null,
      userName: log.user?.fullName ?? null,
      userEmail: log.user?.email ?? null,
      userRole: log.user?.role ?? null,
      details: log.details ?? null,
      correlationId: log.correlationId ?? null,
      createdAt: formatTimestamp(log.createdAt) ?? new Date().toISOString(),
    }));

    const linkedRecoveries: EmployeeAdvanceAllocationLinkedRecovery[] = (
      row.finalSettlementRecoveries ?? []
    ).map((rec) => {
      const settlementStatus = rec.finalSettlement?.status ?? FinalSettlementStatus.DRAFT;
      return {
        id: rec.id,
        finalSettlementId: rec.finalSettlementId,
        settlementNumber: rec.finalSettlement?.settlementNumber ?? '',
        settlementStatus,
        isActive: !INACTIVE_SETTLEMENT_STATUS_SET.has(settlementStatus),
        recoveryAmount: redactFinancials ? null : formatDecimal4(rec.recoveryAmount),
        notes: rec.notes ?? null,
        createdAt: formatTimestamp(rec.createdAt) ?? new Date().toISOString(),
      };
    });

    const base = mapAllocationToItem(row, { redactFinancials });
    return {
      ...base,
      capacity: {
        voucherAmount: redactFinancials ? null : formatDecimal4(voucherAmount),
        voucherActiveAllocated: redactFinancials ? null : formatDecimal4(voucherAllocated),
        voucherAvailableToAllocate: redactFinancials ? null : formatDecimal4(voucherAvailable),
        ...(lineAmount !== null && lineAllocated !== null && lineAvailable !== null
          ? {
              lineAmount: redactFinancials ? null : formatDecimal4(lineAmount),
              lineActiveAllocated: redactFinancials ? null : formatDecimal4(lineAllocated),
              lineAvailableToAllocate: redactFinancials ? null : formatDecimal4(lineAvailable),
            }
          : {}),
      },
      linkedRecoveries,
      history,
    };
  }

  /**
   * Read-only Phase 5E-C boundary query: retrieves APPROVED and PARTIALLY_RECOVERED
   * advance allocations for a single Employee employment record (zero previousEmployeeId traversal).
   */
  static async getEligibleAllocationsForSettlement(
    actor: AuthUser,
    employeeId: string,
    txOverride?: any
  ): Promise<EmployeeAdvanceAllocationItem[]> {
    const { companyId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'query settlement-eligible advance allocations');

    if (!isCanonicalUuid(employeeId)) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid employeeId: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const client = txOverride || prisma;
    const rows = await client.employeeAdvanceAllocation.findMany({
      where: {
        companyId,
        employeeId,
        status: { in: [...RECOVERABLE_ADVANCE_ALLOCATION_STATUSES] },
      },
      include: ALLOCATION_INCLUDE,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    return rows.map((r: any) => mapAllocationToItem(r, { redactFinancials: false }));
  }

  /**
   * Creates a new DRAFT EmployeeAdvanceAllocation attributing part or all of a POSTED
   * EMPLOYEE_ADVANCE PaymentVoucher (or specific PaymentVoucherLine) to an explicit Employee.
   *
   * Lock order: PaymentVoucher (FOR UPDATE) -> Employee (FOR SHARE) -> AccountLedger (FOR SHARE).
   */
  static async createAllocation(
    actor: AuthUser,
    input: CreateEmployeeAdvanceAllocationRequest,
    correlationId?: string
  ): Promise<EmployeeAdvanceAllocationItem> {
    const { companyId, userId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'create employee advance allocations');

    if (!input || typeof input !== 'object') {
      throw new EmployeeAdvanceAllocationError(
        'Invalid allocation request payload.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const employeeId = typeof input.employeeId === 'string' ? input.employeeId.trim() : '';
    if (!employeeId || !isCanonicalUuid(employeeId)) {
      throw new EmployeeAdvanceAllocationError(
        'An explicit valid employeeId (UUID) is required to allocate an employee advance.',
        400,
        'EXPLICIT_EMPLOYEE_REQUIRED'
      );
    }

    const paymentVoucherId =
      typeof input.paymentVoucherId === 'string' ? input.paymentVoucherId.trim() : '';
    if (!paymentVoucherId || !isCanonicalUuid(paymentVoucherId)) {
      throw new EmployeeAdvanceAllocationError(
        'A valid paymentVoucherId (UUID) is required.',
        400,
        'INVALID_PAYMENT_VOUCHER_ID'
      );
    }

    const rawLineId =
      input.paymentVoucherLineId === undefined || input.paymentVoucherLineId === null
        ? null
        : typeof input.paymentVoucherLineId === 'string'
          ? input.paymentVoucherLineId.trim() || null
          : '__INVALID__';
    if (rawLineId === '__INVALID__' || (rawLineId !== null && !isCanonicalUuid(rawLineId))) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid paymentVoucherLineId: must be a valid UUID or null.',
        400,
        'INVALID_PAYMENT_VOUCHER_LINE_ID'
      );
    }

    const rawLedgerId =
      input.advanceLedgerId === undefined || input.advanceLedgerId === null
        ? null
        : typeof input.advanceLedgerId === 'string'
          ? input.advanceLedgerId.trim() || null
          : '__INVALID__';
    if (rawLedgerId === '__INVALID__' || (rawLedgerId !== null && !isCanonicalUuid(rawLedgerId))) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid advanceLedgerId: must be a valid UUID or null.',
        400,
        'INVALID_ADVANCE_LEDGER_ID'
      );
    }

    const allocatedAmount = parseExactPositiveDecimal(input.allocatedAmount, 'allocatedAmount');
    const notes = normalizeOptionalNotes(input.notes);

    try {
      return await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx: any) => {
          // 1. Canonical Lock Level 1: PaymentVoucher FOR UPDATE
          await lockAccountingRowForUpdate(tx, 'PaymentVoucher', companyId, paymentVoucherId);

          // 2. Canonical Lock Level 3: Employee FOR SHARE
          await lockAccountingRowForShare(tx, 'Employee', companyId, employeeId);

          const voucher = await tx.paymentVoucher.findFirst({
            where: { id: paymentVoucherId, companyId },
            select: {
              id: true,
              companyId: true,
              voucherNumber: true,
              status: true,
              category: true,
              currency: true,
              amount: true,
              advanceLedgerId: true,
              paidToLedgerId: true,
              lines: {
                select: { id: true },
                take: 1,
              },
            },
          });

          if (!voucher) {
            throw new EmployeeAdvanceAllocationError(
              `Payment voucher '${paymentVoucherId}' was not found in this company.`,
              404,
              'PAYMENT_VOUCHER_NOT_FOUND'
            );
          }

          if (voucher.status !== 'POSTED') {
            throw new EmployeeAdvanceAllocationError(
              `Only POSTED payment vouchers can be allocated (voucher '${voucher.voucherNumber}' is '${voucher.status}').`,
              400,
              'PAYMENT_VOUCHER_NOT_POSTED'
            );
          }

          if (voucher.category !== 'EMPLOYEE_ADVANCE') {
            throw new EmployeeAdvanceAllocationError(
              `Only EMPLOYEE_ADVANCE payment vouchers can be allocated (voucher '${voucher.voucherNumber}' category is '${voucher.category}').`,
              400,
              'INVALID_VOUCHER_CATEGORY'
            );
          }

          const currency = String(voucher.currency || '').trim().toUpperCase();
          if (!currency) {
            throw new EmployeeAdvanceAllocationError(
              `Payment voucher '${voucher.voucherNumber}' has an invalid currency.`,
              400,
              'INVALID_CURRENCY'
            );
          }

          // Strict single Employee employment record check (never traverses previousEmployeeId)
          const employee = await tx.employee.findFirst({
            where: { id: employeeId, companyId },
            select: {
              id: true,
              companyId: true,
              employeeCode: true,
              fullName: true,
              status: true,
              branchId: true,
              previousEmployeeId: true,
            },
          });

          if (!employee) {
            throw new EmployeeAdvanceAllocationError(
              `Employee '${employeeId}' was not found in this company.`,
              404,
              'EMPLOYEE_NOT_FOUND'
            );
          }

          // Determine authoritative ledger and validate line/header parity
          let resolvedLedgerId: string;
          let targetLineAmount: Decimal | null = null;

          if (rawLineId !== null) {
            const line = await tx.paymentVoucherLine.findFirst({
              where: { id: rawLineId, companyId },
              select: {
                id: true,
                companyId: true,
                paymentVoucherId: true,
                lineNumber: true,
                ledgerId: true,
                advanceLedgerId: true,
                amount: true,
              },
            });

            if (!line) {
              throw new EmployeeAdvanceAllocationError(
                `Payment voucher line '${rawLineId}' was not found in this company.`,
                404,
                'PAYMENT_VOUCHER_LINE_NOT_FOUND'
              );
            }

            // CRITICAL: PG migration does not enforce same-voucher line ownership via composite FK.
            if (line.paymentVoucherId !== voucher.id) {
              throw new EmployeeAdvanceAllocationError(
                `Payment voucher line '${rawLineId}' does not belong to payment voucher '${voucher.id}'.`,
                400,
                'VOUCHER_LINE_MISMATCH'
              );
            }

            const expectedLineLedgerId = line.advanceLedgerId ?? line.ledgerId;
            if (!expectedLineLedgerId) {
              throw new EmployeeAdvanceAllocationError(
                `Payment voucher line '${rawLineId}' has no explicit advance ledger.`,
                400,
                'MISSING_LINE_ADVANCE_LEDGER'
              );
            }

            if (rawLedgerId !== null && rawLedgerId !== expectedLineLedgerId) {
              throw new EmployeeAdvanceAllocationError(
                `Specified advanceLedgerId '${rawLedgerId}' does not match payment voucher line ledger '${expectedLineLedgerId}'.`,
                400,
                'ADVANCE_LEDGER_MISMATCH'
              );
            }

            resolvedLedgerId = expectedLineLedgerId;
            targetLineAmount = requireStoredPositiveDecimal(
              line.amount,
              'paymentVoucherLine.amount',
              line.id
            );
          } else {
            // M-2: Multi-line vouchers require explicit line-level attribution (no header mixing)
            const hasVoucherLines =
              (Array.isArray(voucher.lines) && voucher.lines.length > 0) ||
              (typeof tx.paymentVoucherLine?.count === 'function' &&
                (await tx.paymentVoucherLine.count({
                  where: { companyId, paymentVoucherId: voucher.id },
                })) > 0);
            if (hasVoucherLines) {
              throw new EmployeeAdvanceAllocationError(
                `Payment voucher '${voucher.voucherNumber}' has voucher lines. Select a specific paymentVoucherLineId; header-level allocation is not permitted on multi-line vouchers.`,
                400,
                'LINE_SELECTION_REQUIRED'
              );
            }

            // Header-level allocation requires an explicit voucher header ledger (M-1 invariant)
            const expectedHeaderLedgerId = voucher.advanceLedgerId ?? voucher.paidToLedgerId;
            if (!expectedHeaderLedgerId) {
              throw new EmployeeAdvanceAllocationError(
                `Header-level allocation requires an explicit voucher header advanceLedgerId or paidToLedgerId on voucher '${voucher.voucherNumber}'. Select a specific voucher line instead.`,
                400,
                'MISSING_HEADER_ADVANCE_LEDGER'
              );
            }

            if (rawLedgerId !== null && rawLedgerId !== expectedHeaderLedgerId) {
              throw new EmployeeAdvanceAllocationError(
                `Specified advanceLedgerId '${rawLedgerId}' does not match payment voucher header ledger '${expectedHeaderLedgerId}'.`,
                400,
                'ADVANCE_LEDGER_MISMATCH'
              );
            }

            resolvedLedgerId = expectedHeaderLedgerId;
          }

          // 3. Canonical Lock Level 4: AccountLedger FOR SHARE
          await lockAccountingRowForShare(tx, 'AccountLedger', companyId, resolvedLedgerId);

          const advanceLedger = await tx.accountLedger.findFirst({
            where: { id: resolvedLedgerId, companyId },
            select: {
              id: true,
              companyId: true,
              code: true,
              name: true,
              employeeId: true,
              paymentClassification: true,
              isActive: true,
              currency: true,
            },
          });

          if (!advanceLedger) {
            throw new EmployeeAdvanceAllocationError(
              `Advance ledger '${resolvedLedgerId}' was not found in this company.`,
              404,
              'ADVANCE_LEDGER_NOT_FOUND'
            );
          }

          // M-1: Reject inactive advance ledgers under lock
          if (advanceLedger.isActive === false) {
            throw new EmployeeAdvanceAllocationError(
              `Advance ledger '${advanceLedger.name}' is inactive and cannot be used for new allocations.`,
              409,
              'ADVANCE_LEDGER_INACTIVE'
            );
          }

          if (advanceLedger.paymentClassification !== 'EMPLOYEE_ADVANCE') {
            throw new EmployeeAdvanceAllocationError(
              `Ledger '${advanceLedger.name}' is classified as '${advanceLedger.paymentClassification ?? 'NONE'}', not 'EMPLOYEE_ADVANCE'.`,
              400,
              'INVALID_ADVANCE_LEDGER_CLASSIFICATION'
            );
          }

          // M-1: Reject advance ledger currency mismatch against payment voucher currency
          const ledgerCurrency = String(advanceLedger.currency || '').trim().toUpperCase();
          if (!ledgerCurrency || ledgerCurrency !== currency) {
            throw new EmployeeAdvanceAllocationError(
              `Advance ledger '${advanceLedger.name}' currency ('${ledgerCurrency || 'MISSING'}') does not match payment voucher '${voucher.voucherNumber}' currency ('${currency}').`,
              400,
              'ADVANCE_LEDGER_CURRENCY_MISMATCH'
            );
          }

          // Reject cross-employee allocation when the ledger is dedicated to another employment record
          if (advanceLedger.employeeId !== null && advanceLedger.employeeId !== employee.id) {
            throw new EmployeeAdvanceAllocationError(
              `Advance ledger '${advanceLedger.name}' is dedicated to another employee record and cannot be allocated to ${employee.fullName} (${employee.employeeCode}).`,
              400,
              'ADVANCE_LEDGER_EMPLOYEE_MISMATCH'
            );
          }

          // Fetch all active allocations on this voucher under PaymentVoucher FOR UPDATE lock
          const activeAllocations = await tx.employeeAdvanceAllocation.findMany({
            where: {
              companyId,
              paymentVoucherId: voucher.id,
              status: { in: [...ACTIVE_ADVANCE_ALLOCATION_STATUSES] },
            },
            select: {
              id: true,
              employeeId: true,
              paymentVoucherLineId: true,
              allocatedAmount: true,
              status: true,
            },
          });

          // Duplicate active allocation check (mirrors partial unique indexes)
          const duplicate = activeAllocations.find(
            (a: any) =>
              a.employeeId === employee.id &&
              (a.paymentVoucherLineId ?? null) === rawLineId
          );
          if (duplicate) {
            throw new EmployeeAdvanceAllocationError(
              `An active advance allocation already exists for employee ${employee.fullName} (${employee.employeeCode}) on this voucher${rawLineId ? ' line' : ''}.`,
              409,
              'DUPLICATE_ACTIVE_ALLOCATION'
            );
          }

          // Exact Decimal line capacity check
          if (targetLineAmount !== null) {
            const lineExistingTotal = sumAllocatedAmounts(
              activeAllocations.filter((a: any) => a.paymentVoucherLineId === rawLineId)
            );
            const nextLineTotal = lineExistingTotal.plus(allocatedAmount).toDecimalPlaces(4);
            if (nextLineTotal.greaterThan(targetLineAmount)) {
              const available = Decimal.max(ZERO_DEC, targetLineAmount.minus(lineExistingTotal));
              throw new EmployeeAdvanceAllocationError(
                `Allocation amount (${formatDecimal4(allocatedAmount)}) exceeds remaining payment voucher line capacity (${formatDecimal4(available)} of ${formatDecimal4(targetLineAmount)}).`,
                400,
                'EXCEEDS_LINE_CAPACITY'
              );
            }
          }

          // Exact Decimal voucher capacity check
          const voucherAmount = requireStoredPositiveDecimal(
            voucher.amount,
            'paymentVoucher.amount',
            voucher.id
          );
          const voucherExistingTotal = sumAllocatedAmounts(activeAllocations);
          const nextVoucherTotal = voucherExistingTotal.plus(allocatedAmount).toDecimalPlaces(4);
          if (nextVoucherTotal.greaterThan(voucherAmount)) {
            const available = Decimal.max(ZERO_DEC, voucherAmount.minus(voucherExistingTotal));
            throw new EmployeeAdvanceAllocationError(
              `Allocation amount (${formatDecimal4(allocatedAmount)}) exceeds remaining payment voucher capacity (${formatDecimal4(available)} of ${formatDecimal4(voucherAmount)}).`,
              400,
              'EXCEEDS_VOUCHER_CAPACITY'
            );
          }

          const amountDecimal = toPrismaDecimal(allocatedAmount);
          const created = await tx.employeeAdvanceAllocation.create({
            data: {
              companyId,
              employeeId: employee.id,
              paymentVoucherId: voucher.id,
              paymentVoucherLineId: rawLineId,
              advanceLedgerId: advanceLedger.id,
              currency,
              allocatedAmount: amountDecimal,
              recoveredAmount: new Prisma.Decimal('0.0000'),
              remainingAmount: amountDecimal,
              status: EmployeeAdvanceAllocationStatus.DRAFT,
              notes,
              createdByUserId: userId,
            },
            include: ALLOCATION_INCLUDE,
          });

          await AuditService.log(
            {
              companyId,
              userId,
              action: 'EMPLOYEE_ADVANCE_ALLOCATION_CREATED',
              entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
              entityId: created.id,
              severity: 'INFO',
              correlationId: correlationId ?? null,
              metadata: {
                allocationId: created.id,
                employeeId: employee.id,
                employeeCode: employee.employeeCode,
                paymentVoucherId: voucher.id,
                voucherNumber: voucher.voucherNumber,
                paymentVoucherLineId: rawLineId,
                advanceLedgerId: advanceLedger.id,
                isPooledAdvanceLedger: advanceLedger.employeeId === null,
                currency,
                allocatedAmount: formatDecimal4(allocatedAmount),
                status: EmployeeAdvanceAllocationStatus.DRAFT,
                notes,
              },
            },
            tx
          );

          return mapAllocationToItem(created, { redactFinancials: false });
        })
      );
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        throw new EmployeeAdvanceAllocationError(
          'An active advance allocation already exists for this employee on the selected voucher/line.',
          409,
          'DUPLICATE_ACTIVE_ALLOCATION'
        );
      }
      throw err;
    }
  }

  /**
   * Approves a DRAFT EmployeeAdvanceAllocation (DRAFT -> APPROVED) enforcing four-eyes control
   * (creator !== approver) and re-verifying voucher status, ledger parity, and exact capacity.
   *
   * Lock order: PaymentVoucher -> EmployeeAdvanceAllocation -> Employee -> AccountLedger.
   */
  static async approveAllocation(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<EmployeeAdvanceAllocationItem> {
    const { companyId, userId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'approve employee advance allocations');

    if (!isCanonicalUuid(id)) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid allocation id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const peek = await prisma.employeeAdvanceAllocation.findFirst({
      where: { id, companyId },
      select: {
        id: true,
        paymentVoucherId: true,
        employeeId: true,
        advanceLedgerId: true,
      },
    });

    if (!peek) {
      throw new EmployeeAdvanceAllocationError(
        'Employee advance allocation not found in this company.',
        404,
        'NOT_FOUND'
      );
    }

    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        // Canonical lock hierarchy: PaymentVoucher -> EmployeeAdvanceAllocation -> Employee -> AccountLedger
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', companyId, peek.paymentVoucherId);
        await lockAccountingRowForUpdate(tx, 'EmployeeAdvanceAllocation', companyId, peek.id);
        await lockAccountingRowForShare(tx, 'Employee', companyId, peek.employeeId);
        await lockAccountingRowForShare(tx, 'AccountLedger', companyId, peek.advanceLedgerId);

        const allocation = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: peek.id, companyId },
          include: {
            paymentVoucher: {
              select: {
                id: true,
                voucherNumber: true,
                status: true,
                category: true,
                currency: true,
                amount: true,
                advanceLedgerId: true,
                paidToLedgerId: true,
                lines: {
                  select: { id: true },
                  take: 1,
                },
              },
            },
            paymentVoucherLine: {
              select: {
                id: true,
                paymentVoucherId: true,
                ledgerId: true,
                advanceLedgerId: true,
                amount: true,
              },
            },
            advanceLedger: {
              select: {
                id: true,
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
          throw new EmployeeAdvanceAllocationError(
            'Employee advance allocation not found in this company.',
            404,
            'NOT_FOUND'
          );
        }

        if (
          allocation.paymentVoucherId !== peek.paymentVoucherId ||
          allocation.employeeId !== peek.employeeId ||
          allocation.advanceLedgerId !== peek.advanceLedgerId
        ) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation references changed concurrently. Please refresh and try again.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        if (allocation.status !== EmployeeAdvanceAllocationStatus.DRAFT) {
          throw new EmployeeAdvanceAllocationError(
            `Only DRAFT allocations can be approved (current status: '${allocation.status}').`,
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        // Strict four-eyes control: creator cannot approve their own allocation
        if (allocation.createdByUserId === userId) {
          throw new EmployeeAdvanceAllocationError(
            'Four-eyes control violation: The user who created an advance allocation cannot approve their own allocation.',
            403,
            'FOUR_EYES_VIOLATION'
          );
        }

        const allocatedAmount = requireStoredPositiveDecimal(
          allocation.allocatedAmount,
          'allocatedAmount',
          allocation.id
        );
        const recoveredAmount = requireStoredNonNegativeDecimal(
          allocation.recoveredAmount,
          'recoveredAmount',
          allocation.id
        );
        const remainingAmount = requireStoredNonNegativeDecimal(
          allocation.remainingAmount,
          'remainingAmount',
          allocation.id
        );
        if (
          !recoveredAmount.isZero() ||
          !remainingAmount.equals(allocatedAmount)
        ) {
          throw new EmployeeAdvanceAllocationError(
            'DRAFT allocation has invalid amount state and cannot be approved.',
            409,
            'INVALID_ALLOCATION_STATE'
          );
        }

        // Re-verify parent voucher, line, ledger, and currency under lock
        const voucher = allocation.paymentVoucher;
        if (!voucher || voucher.status !== 'POSTED' || voucher.category !== 'EMPLOYEE_ADVANCE') {
          throw new EmployeeAdvanceAllocationError(
            'Parent payment voucher must remain POSTED with category EMPLOYEE_ADVANCE to approve allocation.',
            409,
            'PAYMENT_VOUCHER_INELIGIBLE'
          );
        }

        if (
          String(voucher.currency || '').trim().toUpperCase() !==
          String(allocation.currency || '').trim().toUpperCase()
        ) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation currency no longer matches parent payment voucher currency.',
            409,
            'CURRENCY_MISMATCH'
          );
        }

        if (allocation.paymentVoucherLineId) {
          const line = allocation.paymentVoucherLine;
          if (!line || line.paymentVoucherId !== voucher.id) {
            throw new EmployeeAdvanceAllocationError(
              'Allocation voucher line ownership is invalid.',
              409,
              'VOUCHER_LINE_MISMATCH'
            );
          }
          const expectedLineLedger = line.advanceLedgerId ?? line.ledgerId;
          if (expectedLineLedger !== allocation.advanceLedgerId) {
            throw new EmployeeAdvanceAllocationError(
              'Allocation advance ledger no longer matches payment voucher line ledger.',
              409,
              'ADVANCE_LEDGER_MISMATCH'
            );
          }
        } else {
          // M-2: Reject header-level approval when the parent voucher has lines
          const hasVoucherLines =
            (Array.isArray(voucher.lines) && voucher.lines.length > 0) ||
            (typeof tx.paymentVoucherLine?.count === 'function' &&
              (await tx.paymentVoucherLine.count({
                where: { companyId, paymentVoucherId: voucher.id },
              })) > 0);
          if (hasVoucherLines) {
            throw new EmployeeAdvanceAllocationError(
              `Payment voucher '${voucher.voucherNumber}' has voucher lines. Header-level allocation cannot be approved.`,
              409,
              'LINE_SELECTION_REQUIRED'
            );
          }

          const expectedHeaderLedger = voucher.advanceLedgerId ?? voucher.paidToLedgerId;
          if (!expectedHeaderLedger || expectedHeaderLedger !== allocation.advanceLedgerId) {
            throw new EmployeeAdvanceAllocationError(
              'Allocation advance ledger no longer matches payment voucher header ledger.',
              409,
              'ADVANCE_LEDGER_MISMATCH'
            );
          }
        }

        if (!allocation.advanceLedger) {
          throw new EmployeeAdvanceAllocationError(
            'Advance ledger is missing or no longer accessible.',
            409,
            'ADVANCE_LEDGER_NOT_FOUND'
          );
        }

        // M-1: Revalidate advance ledger active status under lock
        if (allocation.advanceLedger.isActive === false) {
          throw new EmployeeAdvanceAllocationError(
            `Advance ledger '${allocation.advanceLedger.name}' is inactive and allocation cannot be approved.`,
            409,
            'ADVANCE_LEDGER_INACTIVE'
          );
        }

        if (
          allocation.advanceLedger.paymentClassification !== 'EMPLOYEE_ADVANCE' ||
          (allocation.advanceLedger.employeeId !== null &&
            allocation.advanceLedger.employeeId !== allocation.employeeId)
        ) {
          throw new EmployeeAdvanceAllocationError(
            'Advance ledger classification or ownership is no longer valid for this employee.',
            409,
            'ADVANCE_LEDGER_EMPLOYEE_MISMATCH'
          );
        }

        // M-1: Revalidate advance ledger currency against payment voucher currency under lock
        const voucherCurrency = String(voucher.currency || '').trim().toUpperCase();
        const ledgerCurrency = String(allocation.advanceLedger.currency || '').trim().toUpperCase();
        if (!ledgerCurrency || ledgerCurrency !== voucherCurrency) {
          throw new EmployeeAdvanceAllocationError(
            `Advance ledger '${allocation.advanceLedger.name}' currency ('${ledgerCurrency || 'MISSING'}') no longer matches payment voucher currency ('${voucherCurrency}').`,
            409,
            'ADVANCE_LEDGER_CURRENCY_MISMATCH'
          );
        }

        // Re-verify active capacity across voucher & line under lock
        const activeAllocations = await tx.employeeAdvanceAllocation.findMany({
          where: {
            companyId,
            paymentVoucherId: voucher.id,
            status: { in: [...ACTIVE_ADVANCE_ALLOCATION_STATUSES] },
          },
          select: {
            id: true,
            paymentVoucherLineId: true,
            allocatedAmount: true,
          },
        });

        const voucherAmount = requireStoredPositiveDecimal(
          voucher.amount,
          'paymentVoucher.amount',
          voucher.id
        );
        const voucherActiveTotal = sumAllocatedAmounts(activeAllocations);
        if (voucherActiveTotal.greaterThan(voucherAmount)) {
          throw new EmployeeAdvanceAllocationError(
            `Active allocations (${formatDecimal4(voucherActiveTotal)}) exceed payment voucher amount (${formatDecimal4(voucherAmount)}).`,
            409,
            'EXCEEDS_VOUCHER_CAPACITY'
          );
        }

        if (allocation.paymentVoucherLineId && allocation.paymentVoucherLine) {
          const lineAmount = requireStoredPositiveDecimal(
            allocation.paymentVoucherLine.amount,
            'paymentVoucherLine.amount',
            allocation.paymentVoucherLineId
          );
          const lineActiveTotal = sumAllocatedAmounts(
            activeAllocations.filter(
              (a: any) => a.paymentVoucherLineId === allocation.paymentVoucherLineId
            )
          );
          if (lineActiveTotal.greaterThan(lineAmount)) {
            throw new EmployeeAdvanceAllocationError(
              `Active allocations (${formatDecimal4(lineActiveTotal)}) exceed payment voucher line amount (${formatDecimal4(lineAmount)}).`,
              409,
              'EXCEEDS_LINE_CAPACITY'
            );
          }
        }

        // Conditional atomic update preventing concurrent double-approval
        const updatedResult = await tx.employeeAdvanceAllocation.updateMany({
          where: {
            id: allocation.id,
            companyId,
            status: EmployeeAdvanceAllocationStatus.DRAFT,
            createdByUserId: { not: userId },
          },
          data: {
            status: EmployeeAdvanceAllocationStatus.APPROVED,
            approvedByUserId: userId,
            approvedAt: now,
          },
        });

        if (!updatedResult || updatedResult.count !== 1) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation could not be approved because its status changed concurrently.',
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        const fresh = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: allocation.id, companyId },
          include: ALLOCATION_INCLUDE,
        });

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'EMPLOYEE_ADVANCE_ALLOCATION_APPROVED',
            entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
            entityId: allocation.id,
            severity: 'INFO',
            correlationId: correlationId ?? null,
            metadata: {
              allocationId: allocation.id,
              employeeId: allocation.employeeId,
              paymentVoucherId: voucher.id,
              voucherNumber: voucher.voucherNumber,
              paymentVoucherLineId: allocation.paymentVoucherLineId,
              advanceLedgerId: allocation.advanceLedgerId,
              allocatedAmount: formatDecimal4(allocatedAmount),
              previousStatus: EmployeeAdvanceAllocationStatus.DRAFT,
              newStatus: EmployeeAdvanceAllocationStatus.APPROVED,
              createdByUserId: allocation.createdByUserId,
              approvedByUserId: userId,
              approvedAt: now.toISOString(),
            },
          },
          tx
        );

        return mapAllocationToItem(fresh, { redactFinancials: false });
      })
    );
  }

  /**
   * Releases an eligible (DRAFT or APPROVED, zero recovery) allocation with mandatory reason.
   * Rejects any allocation with recoveredAmount > 0 or linked active FinalSettlementAdvanceRecovery rows.
   *
   * Lock order: PaymentVoucher -> EmployeeAdvanceAllocation.
   */
  static async releaseAllocation(
    actor: AuthUser,
    id: string,
    reasonRaw: unknown,
    correlationId?: string
  ): Promise<EmployeeAdvanceAllocationItem> {
    const { companyId, userId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'release employee advance allocations');

    if (!isCanonicalUuid(id)) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid allocation id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const releaseReason = normalizeMandatoryReason(reasonRaw, 'RELEASE_REASON_REQUIRED', 'Release');

    const peek = await prisma.employeeAdvanceAllocation.findFirst({
      where: { id, companyId },
      select: { id: true, paymentVoucherId: true },
    });

    if (!peek) {
      throw new EmployeeAdvanceAllocationError(
        'Employee advance allocation not found in this company.',
        404,
        'NOT_FOUND'
      );
    }

    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', companyId, peek.paymentVoucherId);
        await lockAccountingRowForUpdate(tx, 'EmployeeAdvanceAllocation', companyId, peek.id);

        const allocation = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: peek.id, companyId },
          select: {
            id: true,
            companyId: true,
            employeeId: true,
            paymentVoucherId: true,
            paymentVoucherLineId: true,
            advanceLedgerId: true,
            allocatedAmount: true,
            recoveredAmount: true,
            status: true,
          },
        });

        if (!allocation) {
          throw new EmployeeAdvanceAllocationError(
            'Employee advance allocation not found in this company.',
            404,
            'NOT_FOUND'
          );
        }

        if (allocation.paymentVoucherId !== peek.paymentVoucherId) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation references changed concurrently. Please refresh and try again.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        const recoveredAmount = requireStoredNonNegativeDecimal(
          allocation.recoveredAmount,
          'recoveredAmount',
          allocation.id
        );
        if (recoveredAmount.greaterThan(0)) {
          throw new EmployeeAdvanceAllocationError(
            `Cannot release allocation with recovered amount (${formatDecimal4(recoveredAmount)}). Recoveries must be reversed first.`,
            409,
            'ALLOCATION_HAS_RECOVERY'
          );
        }

        if (!RELEASABLE_OR_VOIDABLE_STATUSES.includes(allocation.status)) {
          throw new EmployeeAdvanceAllocationError(
            `Only DRAFT or APPROVED allocations with zero recovery can be released (current status: '${allocation.status}').`,
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        const activeLinkedRecovery = await tx.finalSettlementAdvanceRecovery.findFirst({
          where: {
            companyId,
            advanceAllocationId: allocation.id,
            finalSettlement: {
              status: { notIn: [...INACTIVE_SETTLEMENT_STATUSES] },
            },
          },
          select: { id: true, finalSettlementId: true },
        });

        if (activeLinkedRecovery) {
          throw new EmployeeAdvanceAllocationError(
            'Cannot release allocation while linked to an active Final Settlement advance recovery record.',
            409,
            'ALLOCATION_HAS_ACTIVE_RECOVERY'
          );
        }

        const updatedResult = await tx.employeeAdvanceAllocation.updateMany({
          where: {
            id: allocation.id,
            companyId,
            status: allocation.status,
            recoveredAmount: new Prisma.Decimal('0.0000'),
          },
          data: {
            status: EmployeeAdvanceAllocationStatus.RELEASED,
            releasedByUserId: userId,
            releasedAt: now,
            releaseReason,
          },
        });

        if (!updatedResult || updatedResult.count !== 1) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation could not be released because its state changed concurrently.',
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        const fresh = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: allocation.id, companyId },
          include: ALLOCATION_INCLUDE,
        });

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'EMPLOYEE_ADVANCE_ALLOCATION_RELEASED',
            entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
            entityId: allocation.id,
            severity: 'WARN',
            correlationId: correlationId ?? null,
            metadata: {
              allocationId: allocation.id,
              employeeId: allocation.employeeId,
              paymentVoucherId: allocation.paymentVoucherId,
              paymentVoucherLineId: allocation.paymentVoucherLineId,
              advanceLedgerId: allocation.advanceLedgerId,
              allocatedAmount: formatDecimal4(allocation.allocatedAmount),
              previousStatus: allocation.status,
              newStatus: EmployeeAdvanceAllocationStatus.RELEASED,
              releasedByUserId: userId,
              releasedAt: now.toISOString(),
              releaseReason,
            },
          },
          tx
        );

        return mapAllocationToItem(fresh, { redactFinancials: false });
      })
    );
  }

  /**
   * Voids an eligible (DRAFT or APPROVED, zero recovery) allocation with mandatory reason.
   * Respects schema's nullable `voidedByUserId`, and rejects any allocation linked to active
   * FinalSettlementAdvanceRecovery rows or with recoveredAmount > 0.
   *
   * Lock order: PaymentVoucher -> EmployeeAdvanceAllocation.
   */
  static async voidAllocation(
    actor: AuthUser,
    id: string,
    reasonRaw: unknown,
    correlationId?: string
  ): Promise<EmployeeAdvanceAllocationItem> {
    const { companyId, userId } = assertActorContext(actor);
    assertCompanyWideFinanceMutation(actor, 'void employee advance allocations');

    if (!isCanonicalUuid(id)) {
      throw new EmployeeAdvanceAllocationError(
        'Invalid allocation id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const voidReason = normalizeMandatoryReason(reasonRaw, 'VOID_REASON_REQUIRED', 'Void');

    const peek = await prisma.employeeAdvanceAllocation.findFirst({
      where: { id, companyId },
      select: { id: true, paymentVoucherId: true },
    });

    if (!peek) {
      throw new EmployeeAdvanceAllocationError(
        'Employee advance allocation not found in this company.',
        404,
        'NOT_FOUND'
      );
    }

    const now = new Date();

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx: any) => {
        await lockAccountingRowForUpdate(tx, 'PaymentVoucher', companyId, peek.paymentVoucherId);
        await lockAccountingRowForUpdate(tx, 'EmployeeAdvanceAllocation', companyId, peek.id);

        const allocation = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: peek.id, companyId },
          select: {
            id: true,
            companyId: true,
            employeeId: true,
            paymentVoucherId: true,
            paymentVoucherLineId: true,
            advanceLedgerId: true,
            allocatedAmount: true,
            recoveredAmount: true,
            status: true,
          },
        });

        if (!allocation) {
          throw new EmployeeAdvanceAllocationError(
            'Employee advance allocation not found in this company.',
            404,
            'NOT_FOUND'
          );
        }

        if (allocation.paymentVoucherId !== peek.paymentVoucherId) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation references changed concurrently. Please refresh and try again.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        const recoveredAmount = requireStoredNonNegativeDecimal(
          allocation.recoveredAmount,
          'recoveredAmount',
          allocation.id
        );
        if (recoveredAmount.greaterThan(0)) {
          throw new EmployeeAdvanceAllocationError(
            `Cannot void allocation with recovered amount (${formatDecimal4(recoveredAmount)}). Recoveries must be reversed first.`,
            409,
            'ALLOCATION_HAS_RECOVERY'
          );
        }

        if (!RELEASABLE_OR_VOIDABLE_STATUSES.includes(allocation.status)) {
          throw new EmployeeAdvanceAllocationError(
            `Only DRAFT or APPROVED allocations with zero recovery can be voided (current status: '${allocation.status}').`,
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        const activeLinkedRecovery = await tx.finalSettlementAdvanceRecovery.findFirst({
          where: {
            companyId,
            advanceAllocationId: allocation.id,
            finalSettlement: {
              status: { notIn: [...INACTIVE_SETTLEMENT_STATUSES] },
            },
          },
          select: { id: true, finalSettlementId: true },
        });

        if (activeLinkedRecovery) {
          throw new EmployeeAdvanceAllocationError(
            'Cannot void allocation while linked to an active Final Settlement advance recovery record.',
            409,
            'ALLOCATION_HAS_ACTIVE_RECOVERY'
          );
        }

        const updatedResult = await tx.employeeAdvanceAllocation.updateMany({
          where: {
            id: allocation.id,
            companyId,
            status: allocation.status,
            recoveredAmount: new Prisma.Decimal('0.0000'),
          },
          data: {
            status: EmployeeAdvanceAllocationStatus.VOIDED,
            voidedByUserId: userId,
            voidedAt: now,
            voidReason,
          },
        });

        if (!updatedResult || updatedResult.count !== 1) {
          throw new EmployeeAdvanceAllocationError(
            'Allocation could not be voided because its state changed concurrently.',
            409,
            'INVALID_STATUS_TRANSITION'
          );
        }

        const fresh = await tx.employeeAdvanceAllocation.findFirst({
          where: { id: allocation.id, companyId },
          include: ALLOCATION_INCLUDE,
        });

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'EMPLOYEE_ADVANCE_ALLOCATION_VOIDED',
            entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
            entityId: allocation.id,
            severity: 'WARN',
            correlationId: correlationId ?? null,
            metadata: {
              allocationId: allocation.id,
              employeeId: allocation.employeeId,
              paymentVoucherId: allocation.paymentVoucherId,
              paymentVoucherLineId: allocation.paymentVoucherLineId,
              advanceLedgerId: allocation.advanceLedgerId,
              allocatedAmount: formatDecimal4(allocation.allocatedAmount),
              previousStatus: allocation.status,
              newStatus: EmployeeAdvanceAllocationStatus.VOIDED,
              voidedByUserId: userId,
              voidedAt: now.toISOString(),
              voidReason,
            },
          },
          tx
        );

        return mapAllocationToItem(fresh, { redactFinancials: false });
      })
    );
  }
}

export { ACTIVE_ALLOCATION_STATUS_SET };
