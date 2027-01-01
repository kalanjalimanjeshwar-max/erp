import {
  FinalSettlementOutcome,
  FinalSettlementStatus,
  FinalSettlementWriteOffStatus,
  PaymentVoucherStatus,
  ReceiptStatus,
} from '@prisma/client';
import { prisma } from '../db/client.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import {
  FINAL_SETTLEMENT_RECOVERABLE_LEDGER_SETTING_KEY,
  PAYROLL_DEDUCTIONS_LEDGER_SETTING_KEY,
  PAYROLL_EXPENSE_LEDGER_SETTING_KEY,
  PostingLedgerDescriptor,
  buildFinalSettlementPostingPlan,
  isPriorBalanceOnlyPayableSettlement,
  isPureZeroFinalSettlement,
} from '../accounting/final-settlement-posting.mapper.js';
import { findAutoDiscoveredPayrollExpenseLedger } from '../accounting/payroll-ledger-guard.js';
import {
  AuthUser,
  CalculateFinalSettlementRequest,
  CreateFinalSettlementPayoutRequest,
  CreateFinalSettlementRequest,
  FinalSettlementDetail,
  FinalSettlementItem,
  FinalSettlementPayoutsResponse,
  PaymentVoucherItem,
  PostFinalSettlementRequest,
  ReverseFinalSettlementRequest,
} from '../../shared/types.js';
import { AuditService } from './audit.service.js';
import { PermissionService } from './permission.service.js';
import { PaymentVoucherService } from './payment-voucher.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import {
  FinalSettlementCalculationService,
  SelectedAdvanceRecoveryInput,
} from './final-settlement-calculation.service.js';
import {
  computeRecoveryStateTransition,
  computeReversalStateTransition,
} from './employee-advance-allocation.service.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { WorkPolicyService, getLocalCalendarDateStr } from './work-policy.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import {
  CANCELLABLE_FINAL_SETTLEMENT_STATUSES,
  FinalSettlementSafetyError,
  RECALCULATABLE_FINAL_SETTLEMENT_STATUSES,
  assertCanApproveFinalSettlementAccounts,
  assertCanReverseFinalSettlement,
  assertFinalSettlementReadyForPostingGate,
  assertLedgerBalanceSeparationInvariant,
  findConflictingPayrollPayslipForResignationMonth,
  getResignationYearMonth,
  mapFinalSettlementToDetail,
  mapFinalSettlementToItem,
  resolveVerifiedActorIdentity,
  shouldRedactFinalSettlementFinancials,
} from '../security/final-settlement-safety.policy.js';
import {
  acquireEmployeeShareLockSafely,
  acquireEmployeeUpdateLockSafely,
  acquireFinalSettlementUpdateLockSafely,
  extractDbErrorCode,
  isCanonicalUuid,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';
import { formatUtcDateOnly, toUtcDateOnly } from './payroll-calculation.service.js';

export class FinalSettlementServiceError extends FinalSettlementSafetyError {
  constructor(
    message: string,
    statusCode = 400,
    code = 'FINAL_SETTLEMENT_ERROR',
    details?: Record<string, unknown>
  ) {
    super(message, statusCode, code, details);
    this.name = 'FinalSettlementServiceError';
  }
}

const VALID_SETTLEMENT_STATUSES = new Set<string>(Object.values(FinalSettlementStatus));

const SETTLEMENT_INCLUDE = {
  employee: {
    select: {
      id: true,
      employeeCode: true,
      fullName: true,
      status: true,
      branchId: true,
      previousEmployeeId: true,
      resignationDate: true,
      branch: { select: { id: true, code: true, name: true } },
    },
  },
  branch: { select: { id: true, code: true, name: true } },
  employeePayableLedger: { select: { id: true, code: true, name: true } },
  createdByUser: { select: { id: true, fullName: true } },
  accountsApprovedByUser: { select: { id: true, fullName: true } },
  postedByUser: { select: { id: true, fullName: true } },
} as const;

const SETTLEMENT_DETAIL_INCLUDE = {
  ...SETTLEMENT_INCLUDE,
  lines: {
    orderBy: { lineNumber: 'asc' as const },
    include: {
      ledger: { select: { id: true, code: true, name: true } },
    },
  },
} as const;

function isUniqueConstraintError(error: unknown): boolean {
  const code = extractDbErrorCode(error);
  return code === 'P2002' || code === '23505';
}

function getConstraintTargetText(error: unknown): string {
  const err = error as any;
  const parts = [
    err?.message,
    err?.constraint,
    err?.meta?.target,
    err?.meta?.constraint,
    err?.meta?.driverAdapterError?.cause?.constraint?.index,
    err?.meta?.driverAdapterError?.cause?.constraint?.fields,
    err?.meta?.driverAdapterError?.cause?.originalMessage,
  ];
  return parts
    .flat()
    .filter(Boolean)
    .map((x) => String(x))
    .join(' ')
    .toLowerCase();
}

function isPooledAdvanceLedgerRow(ledger: {
  paymentClassification?: string | null;
  employeeId?: string | null;
}): boolean {
  return ledger.paymentClassification === 'EMPLOYEE_ADVANCE' && !ledger.employeeId;
}

function areSortedStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toPostingLedgerDescriptor(ledger: any): PostingLedgerDescriptor {
  return {
    id: ledger.id,
    companyId: ledger.companyId,
    name: ledger.name,
    code: ledger.code ?? null,
    currency: ledger.currency,
    isActive: Boolean(ledger.isActive),
    employeeId: ledger.employeeId ?? null,
    paymentClassification: ledger.paymentClassification ?? null,
    rootType: ledger.group?.rootType ?? 'EXPENSE',
  };
}

function roundCurrency2(value: Decimal): Decimal {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function toJsonSafeSnapshot(calc: Awaited<ReturnType<typeof FinalSettlementCalculationService.calculate>>) {
  return {
    calculatedAt: calc.calculatedAt,
    periodYear: calc.periodYear,
    periodMonth: calc.periodMonth,
    periodStartDate: calc.periodStartDate,
    periodEndDate: calc.periodEndDate,
    eligibleStartDate: calc.eligibleStartDate,
    eligibleEndDate: calc.eligibleEndDate,
    calendarDaysInMonth: calc.calendarDaysInMonth,
    eligibleDays: calc.eligibleDays,
    isFullMonthWorked: calc.isFullMonthWorked,
    currency: calc.currency,
    policyFlags: calc.policyFlags,
    ledgerSeparationH6: {
      priorLedgerBalanceSnapshot: calc.formatted.priorLedgerBalanceSnapshot,
      newEarningsTotal: calc.formatted.newEarningsTotal,
      newDeductionsTotal: calc.formatted.newDeductionsTotal,
      grossEarnings: calc.formatted.grossEarnings,
      totalDeductions: calc.formatted.totalDeductions,
      advanceRecoveryTotal: calc.formatted.advanceRecoveryTotal,
      netSettlementAmount: calc.formatted.netSettlementAmount,
    },
    salaryComponents: calc.salaryComponents.formatted,
    leaveReconciliation: {
      ...calc.leaveReconciliation.formatted,
      monthlyLeaveAllowance: calc.leaveReconciliation.monthlyLeaveAllowance,
      monthApprovedDays: calc.leaveReconciliation.monthApprovedDays,
      monthlyExcessLeaveDays: calc.leaveReconciliation.monthlyExcessLeaveDays,
      shortTimeHours: calc.leaveReconciliation.shortTimeHours,
    },
    ledgerSnapshot: {
      ledgerId: calc.ledgerSnapshot.ledgerId,
      ledgerCode: calc.ledgerSnapshot.ledgerCode,
      ledgerName: calc.ledgerSnapshot.ledgerName,
      groupRootType: calc.ledgerSnapshot.groupRootType,
      ...calc.ledgerSnapshot.formatted,
    },
    selectedAdvanceVoucherIds: calc.sourceSnapshot.selectedAdvanceVoucherIds,
    warnings: calc.warnings,
  };
}

/**
 * CoreERP Phase 5E-C1: Final Settlement Core Safety Plumbing Service.
 *
 * Strictly scoped to pre-posting lifecycle safety plumbing:
 * - Dedicated `FINAL_SETTLEMENT` RBAC enforcement + company/branch isolation + BRANCH_ADMIN redaction.
 * - Single-active-settlement enforcement per employment record (preserving E1/E2/E3 isolation).
 * - Payroll resignation-month duplicate-payment prevention.
 * - Canonical deadlock-free PostgreSQL row locking & retryable interactive transactions.
 * - H-6 Employee Ledger Balance Separation (`priorLedgerBalanceSnapshot`, `newEarningsTotal`, `newDeductionsTotal`).
 * - Three-Person Separation of Duties (Creator != Accounts Approver != Poster).
 * - Atomic in-transaction audit logging (`AuditService.log(..., tx)`).
 *
 * Explicitly does NOT perform GL journal posting, advance recovery posting,
 * recovery receipt processing, write-off processing, or payout/bank settlement (Phase 5E-C2+).
 */
export class FinalSettlementService {
  private static async assertPermission(
    actor: AuthUser,
    action: 'VIEW' | 'CREATE' | 'EDIT' | 'APPROVE' | 'DEACTIVATE' | 'DELETE',
    description: string
  ): Promise<{ companyId: string; userId: string }> {
    const identity = resolveVerifiedActorIdentity(actor, description);

    if (identity.role === 'EMPLOYEE') {
      throw new FinalSettlementServiceError(
        `Employees are not permitted to ${description}.`,
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }

    const allowed = await PermissionService.hasPermission(
      identity.companyId,
      identity.role,
      'FINAL_SETTLEMENT',
      action
    );
    if (!allowed) {
      throw new FinalSettlementServiceError(
        `Permission denied: FINAL_SETTLEMENT:${action} is required to ${description}.`,
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }

    return { companyId: identity.companyId, userId: identity.userId };
  }

  /**
   * Lists Final Settlements strictly scoped by company and branch.
   * For BRANCH_ADMIN callers (if explicitly granted FINAL_SETTLEMENT:VIEW), all financial
   * figures and ledger identifiers are strictly redacted.
   */
  static async listSettlements(
    actor: AuthUser,
    filter?: {
      status?: string;
      employeeId?: string;
      branchId?: string;
      search?: string;
    }
  ): Promise<FinalSettlementItem[]> {
    const { companyId } = await this.assertPermission(actor, 'VIEW', 'list final settlements');

    const branchScope = BranchScopePolicy.resolveReadScope(actor, filter?.branchId);
    const redactFinancials = shouldRedactFinalSettlementFinancials(actor);

    const where: Record<string, any> = {
      companyId,
      ...BranchScopePolicy.buildPrismaBranchWhere(branchScope),
    };

    if (filter?.status) {
      const normalizedStatus = filter.status.trim().toUpperCase();
      if (!VALID_SETTLEMENT_STATUSES.has(normalizedStatus)) {
        throw new FinalSettlementServiceError(
          `Invalid final settlement status filter '${filter.status}'.`,
          400,
          'VALIDATION_ERROR'
        );
      }
      where.status = normalizedStatus;
    }

    if (filter?.employeeId) {
      if (!isCanonicalUuid(filter.employeeId.trim())) {
        throw new FinalSettlementServiceError(
          'Invalid employeeId filter: canonical UUID required.',
          400,
          'INVALID_UUID'
        );
      }
      where.employeeId = filter.employeeId.trim();
    }

    if (filter?.search && filter.search.trim().length > 0) {
      const q = filter.search.trim();
      if (q.length > 200) {
        throw new FinalSettlementServiceError(
          'Search query must not exceed 200 characters.',
          400,
          'VALIDATION_ERROR'
        );
      }
      where.OR = [
        { settlementNumber: { contains: q, mode: 'insensitive' } },
        { employee: { employeeCode: { contains: q, mode: 'insensitive' } } },
        { employee: { fullName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const rows = await prisma.finalSettlement.findMany({
      where,
      include: SETTLEMENT_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    return (rows || []).map((row) => mapFinalSettlementToItem(row, { redactFinancials }));
  }

  /**
   * Fetches a single Final Settlement by ID, strictly scoped to actor's company & branch.
   * For BRANCH_ADMIN callers, financial totals, ledger identifiers, calculationSnapshot,
   * itemized lines, and financial audit history are strictly redacted.
   */
  static async getSettlementById(actor: AuthUser, id: string): Promise<FinalSettlementDetail> {
    const { companyId } = await this.assertPermission(actor, 'VIEW', 'view final settlement details');

    if (!isCanonicalUuid(id)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const row = await prisma.finalSettlement.findFirst({
      where: {
        id,
        companyId,
      },
      include: SETTLEMENT_DETAIL_INCLUDE,
    });

    if (!row) {
      throw new FinalSettlementServiceError(
        `Final settlement '${id}' was not found in this company.`,
        404,
        'FINAL_SETTLEMENT_NOT_FOUND'
      );
    }

    const recordBranchId = row.branchId ?? row.employee?.branchId ?? null;
    BranchScopePolicy.assertCanAccessRecordBranch(actor, recordBranchId, {
      action: 'READ',
      resourceName: 'final settlement',
    });

    const redactFinancials = shouldRedactFinalSettlementFinancials(actor);

    const auditRows = redactFinancials
      ? []
      : await prisma.auditLog.findMany({
          where: {
            companyId,
            entity: 'FinalSettlement',
            entityId: row.id,
          },
          include: {
            user: { select: { id: true, fullName: true, email: true, role: true } },
          },
          orderBy: { createdAt: 'asc' },
        });

    return mapFinalSettlementToDetail(row, auditRows, { redactFinancials });
  }

  /**
   * Creates a new DRAFT Final Settlement for an EXITED employee employment record.
   *
   * Safety guarantees:
   * - Company-wide role required (`BranchScopePolicy.assertCompanyWideOnly`) + `FINAL_SETTLEMENT:CREATE`.
   * - Canonical lock order: `Employee FOR UPDATE` (serializes duplicate creation & payroll/resignation races).
   * - Enforces single active settlement per `(companyId, employeeId)` (E1/E2/E3 strictly isolated).
   * - Blocks creation if an `ACCOUNTS_APPROVED`/`POSTED` PayrollPeriod or `APPROVED`/`PAID` Payslip
   *   already owns this employee's resignation month.
   * - Atomic settlement number allocation (`FNF-YYYY-XXXX`) and atomic in-transaction audit log.
   */
  static async createDraftSettlement(
    actor: AuthUser,
    input: CreateFinalSettlementRequest,
    correlationId?: string
  ): Promise<FinalSettlementItem> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'CREATE',
      'create a final settlement'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'create final settlements');

    if (!input || !isCanonicalUuid(input.employeeId)) {
      throw new FinalSettlementServiceError(
        'A valid canonical UUID employeeId is required to create a final settlement.',
        400,
        'INVALID_EMPLOYEE_ID'
      );
    }

    const employeeId = input.employeeId.trim();
    const idempotencyKey =
      typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim().length > 0
        ? input.idempotencyKey.trim()
        : null;
    if (idempotencyKey && idempotencyKey.length > 64) {
      throw new FinalSettlementServiceError(
        'Idempotency key must not exceed 64 characters.',
        400,
        'VALIDATION_ERROR'
      );
    }
    const notes =
      typeof input.notes === 'string' && input.notes.trim().length > 0
        ? input.notes.trim().slice(0, 2000)
        : null;

    return runWithPgTransactionRetry(async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          // Canonical lock: Employee FOR UPDATE serializes duplicate creation, resignation, and payroll
          await acquireEmployeeUpdateLockSafely(tx, prisma, companyId, employeeId);

          // Idempotency replay check under Employee lock
          if (idempotencyKey) {
            const existingByKey = await tx.finalSettlement.findFirst({
              where: { companyId, idempotencyKey },
              include: SETTLEMENT_INCLUDE,
            });
            if (existingByKey) {
              if (existingByKey.employeeId !== employeeId) {
                throw new FinalSettlementServiceError(
                  `Idempotency key '${idempotencyKey}' is already bound to another employee's final settlement.`,
                  409,
                  'IDEMPOTENCY_KEY_CONFLICT'
                );
              }
              return mapFinalSettlementToItem(existingByKey, { redactFinancials: false });
            }
          }

          const employee = await tx.employee.findFirst({
            where: {
              id: employeeId,
              companyId,
            },
            include: {
              company: { select: { currency: true } },
              ledger: {
                select: {
                  id: true,
                  companyId: true,
                  employeeId: true,
                  currency: true,
                  paymentClassification: true,
                },
              },
            },
          });

          if (!employee) {
            throw new FinalSettlementServiceError(
              `Employee '${employeeId}' was not found in this company.`,
              404,
              'EMPLOYEE_NOT_FOUND'
            );
          }

          if (employee.status !== 'EXITED') {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has status '${employee.status}'. Only EXITED employment records are eligible.`,
              400,
              'EMPLOYEE_NOT_EXITED'
            );
          }

          if (!employee.lastWorkingDate) {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: EXITED employee ${employee.fullName} (${employee.employeeCode}) is missing lastWorkingDate.`,
              400,
              'MISSING_LAST_WORKING_DATE'
            );
          }

          const dateOfJoiningUtc = toUtcDateOnly(employee.dateOfJoining);
          const lastWorkingDateUtc = toUtcDateOnly(employee.lastWorkingDate);
          if (
            isNaN(dateOfJoiningUtc.getTime()) ||
            isNaN(lastWorkingDateUtc.getTime()) ||
            lastWorkingDateUtc.getTime() < dateOfJoiningUtc.getTime()
          ) {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: Employee ${employee.fullName} (${employee.employeeCode}) has invalid employment dates.`,
              400,
              'INVALID_EMPLOYMENT_BOUNDARY'
            );
          }

          if (!employee.ledgerId || !employee.ledger || employee.ledger.companyId !== companyId) {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: Employee ${employee.fullName} (${employee.employeeCode}) must have a valid company-owned Employee Main Ledger (ledgerId).`,
              400,
              'EMPLOYEE_LEDGER_MISSING'
            );
          }

          if (employee.ledger.employeeId && employee.ledger.employeeId !== employee.id) {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: Employee ledger '${employee.ledgerId}' belongs to a different employment record.`,
              400,
              'EMPLOYEE_LEDGER_MISMATCH'
            );
          }

          if (isPooledAdvanceLedgerRow(employee.ledger)) {
            throw new FinalSettlementServiceError(
              'Cannot create final settlement: A pooled EMPLOYEE_ADVANCE ledger cannot be used as the employee main payable ledger.',
              400,
              'POOLED_ADVANCE_LEDGER_INVALID'
            );
          }

          // Enforce single active Final Settlement per employment record (E1/E2/E3 isolated)
          const existingActive = await tx.finalSettlement.findFirst({
            where: {
              companyId,
              employeeId: employee.id,
              status: {
                notIn: [FinalSettlementStatus.CANCELLED, FinalSettlementStatus.REVERSED],
              },
            },
            select: { id: true, settlementNumber: true, status: true },
          });

          if (existingActive) {
            throw new FinalSettlementServiceError(
              `An active Final Settlement (${existingActive.settlementNumber}, status '${existingActive.status}') already exists for employee ${employee.fullName} (${employee.employeeCode}). Cancel or reverse the existing settlement before creating another.`,
              409,
              'ACTIVE_FINAL_SETTLEMENT_EXISTS',
              {
                existingSettlementId: existingActive.id,
                existingSettlementNumber: existingActive.settlementNumber,
                existingStatus: existingActive.status,
              }
            );
          }

          // Derive resignation month anchored strictly on lastWorkingDate
          const ym = getResignationYearMonth(lastWorkingDateUtc)!;
          const periodStartUtc = new Date(Date.UTC(ym.year, ym.month - 1, 1));

          // Payroll duplicate prevention: block if resignation month is already in ACCOUNTS_APPROVED/POSTED payroll or APPROVED/PAID payslip
          const conflictingPayroll = await findConflictingPayrollPayslipForResignationMonth(
            tx,
            companyId,
            employee.id,
            ym.year,
            ym.month
          );
          if (conflictingPayroll) {
            throw new FinalSettlementServiceError(
              `Cannot create final settlement: Resignation month ${ym.year}-${String(ym.month).padStart(2, '0')} for ${employee.fullName} (${employee.employeeCode}) is already included in payroll period '${conflictingPayroll.payrollPeriodName}' (period status: ${conflictingPayroll.payrollPeriodStatus}, payslip status: ${conflictingPayroll.payslipStatus}).`,
              409,
              'RESIGNATION_MONTH_ALREADY_IN_PAYROLL',
              {
                payrollPeriodId: conflictingPayroll.payrollPeriodId,
                payrollPeriodName: conflictingPayroll.payrollPeriodName,
                payrollPeriodStatus: conflictingPayroll.payrollPeriodStatus,
                payslipId: conflictingPayroll.payslipId,
                payslipStatus: conflictingPayroll.payslipStatus,
              }
            );
          }

          const currency = (employee.ledger.currency || employee.company?.currency || 'USD')
            .trim()
            .toUpperCase();

          const seq = await DocumentSequenceService.allocateNextNumber(
            companyId,
            'FINAL_SETTLEMENT',
            { tx, date: lastWorkingDateUtc }
          );

          const zero = new Decimal(0);
          const created = await tx.finalSettlement.create({
            data: {
              companyId,
              employeeId: employee.id,
              settlementNumber: seq.formattedNumber,
              branchId: employee.branchId ?? null,
              employeePayableLedgerId: employee.ledgerId,
              periodStartDate: periodStartUtc,
              lastWorkingDate: lastWorkingDateUtc,
              settlementDate: lastWorkingDateUtc,
              currency,
              status: FinalSettlementStatus.DRAFT,
              outcome: FinalSettlementOutcome.ZERO,
              grossEarnings: zero,
              totalDeductions: zero,
              advanceRecoveryTotal: zero,
              priorLedgerBalanceSnapshot: zero,
              newEarningsTotal: zero,
              newDeductionsTotal: zero,
              netSettlementAmount: zero,
              netPayableAmount: zero,
              recoverableInitialAmount: zero,
              recoverableCollectedAmount: zero,
              recoverableWrittenOffAmount: zero,
              recoverableRemainingAmount: zero,
              createdByUserId: userId,
              idempotencyKey,
              notes,
            },
            include: SETTLEMENT_INCLUDE,
          });

          await AuditService.log(
            {
              companyId,
              userId,
              action: 'FINAL_SETTLEMENT_CREATED',
              entity: 'FinalSettlement',
              entityId: created.id,
              correlationId,
              details: {
                settlementNumber: created.settlementNumber,
                employeeId: employee.id,
                employeeCode: employee.employeeCode,
                previousEmployeeId: employee.previousEmployeeId ?? null,
                branchId: employee.branchId ?? null,
                lastWorkingDate: formatUtcDateOnly(lastWorkingDateUtc),
                periodYear: ym.year,
                periodMonth: ym.month,
                currency,
                status: created.status,
              },
            },
            tx
          );

          return mapFinalSettlementToItem(created, { redactFinancials: false });
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const target = getConstraintTargetText(error);
          if (target.includes('idempotency')) {
            throw new FinalSettlementServiceError(
              'A final settlement with this idempotency key already exists.',
              409,
              'IDEMPOTENCY_KEY_CONFLICT'
            );
          }
          if (target.includes('settlementnumber') || target.includes('settlement_number')) {
            throw new FinalSettlementServiceError(
              'A final settlement with this settlement number already exists.',
              409,
              'SETTLEMENT_NUMBER_CONFLICT'
            );
          }
          if (
            target.includes('employeeid') ||
            target.includes('employee_id') ||
            target.includes('active_key')
          ) {
            throw new FinalSettlementServiceError(
              'An active Final Settlement already exists for this employee employment record.',
              409,
              'ACTIVE_FINAL_SETTLEMENT_EXISTS'
            );
          }
          throw new FinalSettlementServiceError(
            'Final settlement creation failed due to a unique constraint conflict.',
            409,
            'FINAL_SETTLEMENT_UNIQUE_CONFLICT'
          );
        }
        throw error;
      }
    });
  }

  /**
   * Runs the Phase 5E-B calculation engine inside an atomic transaction and persists
   * the CALCULATED snapshot, itemized FinalSettlementLine rows, and H-6 separated totals
   * (`priorLedgerBalanceSnapshot`, `newEarningsTotal`, `newDeductionsTotal`).
   *
   * Strictly NO journal entries, advance recovery postings, or ledger modifications.
   * Canonical lock order: PaymentVoucher (sorted FOR SHARE) -> Employee FOR UPDATE ->
   * FinalSettlement FOR UPDATE -> AccountLedger FOR SHARE (inside calculation engine).
   */
  static async calculateAndSaveSettlement(
    actor: AuthUser,
    settlementId: string,
    input?: CalculateFinalSettlementRequest,
    correlationId?: string
  ): Promise<FinalSettlementDetail> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'EDIT',
      'calculate a final settlement'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'calculate final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const selectedAdvanceRecoveries: SelectedAdvanceRecoveryInput[] = Array.isArray(
      input?.selectedAdvanceRecoveries
    )
      ? input!.selectedAdvanceRecoveries.map((item) => ({
          paymentVoucherId: item.paymentVoucherId,
          advanceAllocationId: item.advanceAllocationId ?? null,
          recoveryAmount: item.recoveryAmount,
          notes: item.notes ?? null,
        }))
      : [];

    const sortedVoucherIds = Array.from(
      new Set(
        selectedAdvanceRecoveries
          .map((r) => (typeof r.paymentVoucherId === 'string' ? r.paymentVoucherId.trim() : ''))
          .filter((id) => isCanonicalUuid(id))
      )
    ).sort();

    const sortedAllocationIds = Array.from(
      new Set(
        selectedAdvanceRecoveries
          .map((r) =>
            typeof r.advanceAllocationId === 'string' ? r.advanceAllocationId.trim() : ''
          )
          .filter((id) => isCanonicalUuid(id))
      )
    ).sort();

    return runWithPgTransactionRetry(async () => {
      return prisma.$transaction(async (tx) => {
        // Pre-fetch routing key strictly scoped to companyId to determine Employee lock target
        const lookup = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
          select: { id: true, employeeId: true },
        });
        if (!lookup) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        // Canonical DAG lock order:
        // Level 1: PaymentVoucher FOR SHARE (sorted UUIDs)
        for (const voucherId of sortedVoucherIds) {
          await lockAccountingRowForShare(tx, 'PaymentVoucher', companyId, voucherId);
        }
        // Level 2: EmployeeAdvanceAllocation FOR SHARE (sorted UUIDs)
        for (const allocationId of sortedAllocationIds) {
          await lockAccountingRowForShare(tx, 'EmployeeAdvanceAllocation', companyId, allocationId);
        }
        // Level 3: Employee FOR UPDATE
        await acquireEmployeeUpdateLockSafely(tx, prisma, companyId, lookup.employeeId);
        // Level 4: FinalSettlement FOR UPDATE
        await acquireFinalSettlementUpdateLockSafely(tx, prisma, companyId, settlementId);

        // Re-read authoritative row under lock
        const current = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
        });
        if (!current) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        if (!RECALCULATABLE_FINAL_SETTLEMENT_STATUSES.has(current.status)) {
          throw new FinalSettlementServiceError(
            `Cannot calculate final settlement in status '${current.status}'. Only DRAFT or CALCULATED settlements can be calculated.`,
            409,
            'FINAL_SETTLEMENT_IMMUTABLE'
          );
        }

        const ym = getResignationYearMonth(current.lastWorkingDate);
        if (ym) {
          const conflictingPayroll = await findConflictingPayrollPayslipForResignationMonth(
            tx,
            companyId,
            current.employeeId,
            ym.year,
            ym.month
          );
          if (conflictingPayroll) {
            throw new FinalSettlementServiceError(
              `Cannot calculate final settlement: Resignation month ${ym.year}-${String(ym.month).padStart(2, '0')} is already owned by payroll period '${conflictingPayroll.payrollPeriodName}' (${conflictingPayroll.payrollPeriodStatus}).`,
              409,
              'RESIGNATION_MONTH_ALREADY_IN_PAYROLL'
            );
          }
        }

        // Invoke Phase 5E-B read-only calculation engine inside the SAME transaction
        const calc = await FinalSettlementCalculationService.calculate(
          actor,
          {
            employeeId: current.employeeId,
            finalSettlementId: current.id,
            selectedAdvanceRecoveries,
          },
          tx
        );

        // Defense-in-depth H-6 Employee Ledger Balance Separation verification
        assertLedgerBalanceSeparationInvariant({
          priorLedgerBalanceSnapshot: calc.priorLedgerBalanceSnapshot,
          newEarningsTotal: calc.newEarningsTotal,
          newDeductionsTotal: calc.newDeductionsTotal,
          grossEarnings: calc.grossEarnings,
          totalDeductions: calc.totalDeductions,
          advanceRecoveryTotal: calc.advanceRecoveryTotal,
          netSettlementAmount: calc.netSettlementAmount,
          decimals: 2,
        });

        // Replace itemized calculation lines atomically (zero GL / advance recovery side effects)
        await tx.finalSettlementLine.deleteMany({
          where: {
            companyId,
            finalSettlementId: current.id,
          },
        });

        if (calc.lines.length > 0) {
          await tx.finalSettlementLine.createMany({
            data: calc.lines.map((line) => ({
              companyId,
              finalSettlementId: current.id,
              lineNumber: line.lineNumber,
              lineType: line.lineType,
              description: line.description,
              ledgerId: line.ledgerId,
              isDeduction: line.isDeduction,
              amount: line.amount,
              sourceEntityType: line.sourceEntityType,
              sourceEntityId: line.sourceEntityId,
            })),
          });
        }

        // Persist explicit voucher/allocation-level advance recoveries atomically (Decision 8)
        if (typeof (tx as any).finalSettlementAdvanceRecovery?.deleteMany === 'function') {
          await tx.finalSettlementAdvanceRecovery.deleteMany({
            where: {
              companyId,
              finalSettlementId: current.id,
            },
          });

          if (calc.advanceRecoveries.length > 0) {
            await tx.finalSettlementAdvanceRecovery.createMany({
              data: calc.advanceRecoveries.map((rec) => ({
                companyId,
                finalSettlementId: current.id,
                paymentVoucherId: rec.paymentVoucherId,
                advanceAllocationId: rec.advanceAllocationId ?? null,
                advanceLedgerId: rec.advanceLedgerId,
                voucherAmountSnapshot: rec.voucherAmountSnapshot,
                recoveryAmount: rec.recoveryAmount,
                notes: rec.notes ?? null,
              })),
            });
          }
        }

        const calculatedAtDate = new Date(calc.calculatedAt);
        const updatedNotes =
          input?.notes !== undefined
            ? input.notes && input.notes.trim().length > 0
              ? input.notes.trim().slice(0, 2000)
              : null
            : current.notes;

        const updateResult = await tx.finalSettlement.updateMany({
          where: {
            id: current.id,
            companyId,
            status: { in: [FinalSettlementStatus.DRAFT, FinalSettlementStatus.CALCULATED] },
          },
          data: {
            branchId: calc.branchId,
            employeePayableLedgerId: calc.ledgerId,
            currency: calc.currency,
            periodStartDate: toUtcDateOnly(calc.periodStartDate),
            lastWorkingDate: toUtcDateOnly(calc.lastWorkingDate),
            status: FinalSettlementStatus.CALCULATED,
            outcome: calc.dbOutcome,
            grossEarnings: calc.grossEarnings,
            totalDeductions: calc.totalDeductions,
            advanceRecoveryTotal: calc.advanceRecoveryTotal,
            priorLedgerBalanceSnapshot: calc.priorLedgerBalanceSnapshot,
            newEarningsTotal: calc.newEarningsTotal,
            newDeductionsTotal: calc.newDeductionsTotal,
            netSettlementAmount: calc.netSettlementAmount,
            netPayableAmount: calc.netPayableAmount,
            recoverableInitialAmount: calc.recoverableInitialAmount,
            recoverableRemainingAmount: calc.recoverableInitialAmount,
            calculationSnapshot: toJsonSafeSnapshot(calc) as any,
            calculatedByUserId: userId,
            calculatedAt: calculatedAtDate,
            // Clear any stale accounts approval defensively on recalculation
            accountsApprovedAt: null,
            accountsApprovedByUserId: null,
            accountsApprovalNotes: null,
            notes: updatedNotes,
          },
        });

        if (updateResult.count !== 1) {
          throw new FinalSettlementServiceError(
            'Final settlement status changed concurrently during calculation. Please retry.',
            409,
            'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'FINAL_SETTLEMENT_CALCULATED',
            entity: 'FinalSettlement',
            entityId: current.id,
            correlationId,
            details: {
              settlementNumber: current.settlementNumber,
              employeeId: current.employeeId,
              outcome: calc.dbOutcome,
              currency: calc.currency,
              priorLedgerBalanceSnapshot: calc.formatted.priorLedgerBalanceSnapshot,
              newEarningsTotal: calc.formatted.newEarningsTotal,
              newDeductionsTotal: calc.formatted.newDeductionsTotal,
              grossEarnings: calc.formatted.grossEarnings,
              totalDeductions: calc.formatted.totalDeductions,
              advanceRecoveryTotal: calc.formatted.advanceRecoveryTotal,
              netSettlementAmount: calc.formatted.netSettlementAmount,
              lineCount: calc.lines.length,
            },
          },
          tx
        );

        const fresh = await tx.finalSettlement.findFirst({
          where: { id: current.id, companyId },
          include: SETTLEMENT_DETAIL_INCLUDE,
        });

        return mapFinalSettlementToDetail(fresh, [], { redactFinancials: false });
      });
    });
  }

  /**
   * Performs Step 1 of Three-Person Separation of Duties: Accounts Approval
   * (`CALCULATED` -> `ACCOUNTS_APPROVED`).
   *
   * Safety guarantees:
   * - Requires `FINAL_SETTLEMENT:APPROVE` + company-wide role.
   * - Canonical lock order: `Employee FOR SHARE` -> `FinalSettlement FOR UPDATE`.
   * - Strictly rejects self-approval (`actorUserId === createdByUserId`) and missing creator/approver
   *   identities (HTTP 403 `FINAL_SETTLEMENT_SOD_VIOLATION`).
   * - Re-verifies H-6 Employee Ledger Balance Separation and Payroll ownership conflict under lock.
   * - Atomic conditional update (`status === 'CALCULATED'`) prevents concurrent double-approval races.
   * - Atomic in-transaction audit log (`FINAL_SETTLEMENT_ACCOUNTS_APPROVED`).
   */
  static async approveAccounts(
    actor: AuthUser,
    settlementId: string,
    notes?: string | null,
    correlationId?: string
  ): Promise<FinalSettlementItem> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'APPROVE',
      'approve a final settlement for accounts'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'approve final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    return runWithPgTransactionRetry(async () => {
      return prisma.$transaction(async (tx) => {
        const lookup = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
          select: { id: true, employeeId: true },
        });
        if (!lookup) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        // Canonical DAG lock order: Employee FOR SHARE -> FinalSettlement FOR UPDATE
        await acquireEmployeeShareLockSafely(tx, prisma, companyId, lookup.employeeId);
        await acquireFinalSettlementUpdateLockSafely(tx, prisma, companyId, settlementId);

        const current = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
        });
        if (!current) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        if (current.status !== FinalSettlementStatus.CALCULATED) {
          throw new FinalSettlementServiceError(
            `Cannot perform Accounts Approval: Final settlement must be in CALCULATED status (current status is '${current.status}').`,
            409,
            'INVALID_FINAL_SETTLEMENT_TRANSITION'
          );
        }

        // Three-Person Separation of Duties Step 1: Approver MUST be distinct from Creator
        assertCanApproveFinalSettlementAccounts({
          createdByUserId: current.createdByUserId,
          accountsApprovedByUserId: userId,
          postedByUserId: current.postedByUserId,
        });

        // Verify H-6 ledger balance separation integrity before approval
        assertLedgerBalanceSeparationInvariant({
          priorLedgerBalanceSnapshot: current.priorLedgerBalanceSnapshot,
          newEarningsTotal: current.newEarningsTotal,
          newDeductionsTotal: current.newDeductionsTotal,
          grossEarnings: current.grossEarnings,
          totalDeductions: current.totalDeductions,
          advanceRecoveryTotal: current.advanceRecoveryTotal,
          netSettlementAmount: current.netSettlementAmount,
        });

        // Re-verify resignation month has not been taken by a POSTED/APPROVED payroll period
        const ym = getResignationYearMonth(current.lastWorkingDate);
        if (ym) {
          const conflictingPayroll = await findConflictingPayrollPayslipForResignationMonth(
            tx,
            companyId,
            current.employeeId,
            ym.year,
            ym.month
          );
          if (conflictingPayroll) {
            throw new FinalSettlementServiceError(
              `Cannot approve final settlement: Resignation month ${ym.year}-${String(ym.month).padStart(2, '0')} is already in payroll period '${conflictingPayroll.payrollPeriodName}' (${conflictingPayroll.payrollPeriodStatus}).`,
              409,
              'RESIGNATION_MONTH_ALREADY_IN_PAYROLL'
            );
          }
        }

        const approvedAt = new Date();
        const trimmedNotes =
          typeof notes === 'string' && notes.trim().length > 0
            ? notes.trim().slice(0, 2000)
            : undefined;

        const updateResult = await tx.finalSettlement.updateMany({
          where: {
            id: current.id,
            companyId,
            status: FinalSettlementStatus.CALCULATED,
          },
          data: {
            status: FinalSettlementStatus.ACCOUNTS_APPROVED,
            accountsApprovedByUserId: userId,
            accountsApprovedAt: approvedAt,
            ...(trimmedNotes !== undefined ? { accountsApprovalNotes: trimmedNotes } : {}),
          },
        });

        if (updateResult.count !== 1) {
          throw new FinalSettlementServiceError(
            'Final settlement status changed concurrently before approval completed.',
            409,
            'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'FINAL_SETTLEMENT_ACCOUNTS_APPROVED',
            entity: 'FinalSettlement',
            entityId: current.id,
            severity: 'INFO',
            correlationId,
            details: {
              settlementNumber: current.settlementNumber,
              employeeId: current.employeeId,
              createdByUserId: current.createdByUserId,
              accountsApprovedByUserId: userId,
              accountsApprovedAt: approvedAt.toISOString(),
              priorLedgerBalanceSnapshot: AccountingMath.from(current.priorLedgerBalanceSnapshot).toFixed(4),
              newEarningsTotal: AccountingMath.from(current.newEarningsTotal).toFixed(4),
              newDeductionsTotal: AccountingMath.from(current.newDeductionsTotal).toFixed(4),
              netSettlementAmount: AccountingMath.from(current.netSettlementAmount).toFixed(4),
            },
          },
          tx
        );

        const fresh = await tx.finalSettlement.findFirst({
          where: { id: current.id, companyId },
          include: SETTLEMENT_INCLUDE,
        });

        return mapFinalSettlementToItem(fresh, { redactFinancials: false });
      });
    });
  }

  /**
   * Cancels a pre-posting Final Settlement (`DRAFT`, `CALCULATED`, or `ACCOUNTS_APPROVED` -> `CANCELLED`).
   * Releases resignation-month ownership so regular payroll or a fresh F&F can proceed.
   *
   * Strictly blocks cancelling `POSTED`, `SETTLED`, `REVERSED`, or already `CANCELLED` settlements.
   * Canonical lock order: `Employee FOR UPDATE` -> `FinalSettlement FOR UPDATE`.
   */
  static async cancelSettlement(
    actor: AuthUser,
    settlementId: string,
    reason: string,
    correlationId?: string
  ): Promise<FinalSettlementItem> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'EDIT',
      'cancel a final settlement'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'cancel final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length === 0) {
      throw new FinalSettlementServiceError(
        'A non-blank cancellation reason is required.',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (trimmedReason.length > 1000) {
      throw new FinalSettlementServiceError(
        'Cancellation reason must not exceed 1000 characters.',
        400,
        'VALIDATION_ERROR'
      );
    }

    return runWithPgTransactionRetry(async () => {
      return prisma.$transaction(async (tx) => {
        const lookup = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
          select: { id: true, employeeId: true },
        });
        if (!lookup) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        // Canonical DAG lock order: Employee FOR UPDATE -> FinalSettlement FOR UPDATE
        await acquireEmployeeUpdateLockSafely(tx, prisma, companyId, lookup.employeeId);
        await acquireFinalSettlementUpdateLockSafely(tx, prisma, companyId, settlementId);

        const current = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
        });
        if (!current) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        if (!CANCELLABLE_FINAL_SETTLEMENT_STATUSES.has(current.status)) {
          throw new FinalSettlementServiceError(
            `Cannot cancel final settlement in status '${current.status}'. Only DRAFT, CALCULATED, or ACCOUNTS_APPROVED settlements may be cancelled.`,
            409,
            'INVALID_FINAL_SETTLEMENT_TRANSITION'
          );
        }

        const cancelledAt = new Date();
        const updateResult = await tx.finalSettlement.updateMany({
          where: {
            id: current.id,
            companyId,
            status: current.status,
          },
          data: {
            status: FinalSettlementStatus.CANCELLED,
            cancelledByUserId: userId,
            cancelledAt,
            cancellationReason: trimmedReason,
          },
        });

        if (updateResult.count !== 1) {
          throw new FinalSettlementServiceError(
            'Final settlement status changed concurrently before cancellation completed.',
            409,
            'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'FINAL_SETTLEMENT_CANCELLED',
            entity: 'FinalSettlement',
            entityId: current.id,
            severity: 'WARN',
            correlationId,
            details: {
              settlementNumber: current.settlementNumber,
              employeeId: current.employeeId,
              previousStatus: current.status,
              cancelledByUserId: userId,
              cancelledAt: cancelledAt.toISOString(),
              cancellationReason: trimmedReason,
            },
          },
          tx
        );

        const fresh = await tx.finalSettlement.findFirst({
          where: { id: current.id, companyId },
          include: SETTLEMENT_INCLUDE,
        });

        return mapFinalSettlementToItem(fresh, { redactFinancials: false });
      });
    });
  }

  /**
   * Read-only Phase 5E-C1 Pre-Posting Safety Gate (performs ZERO writes or journals).
   * Verifies RBAC (`FINAL_SETTLEMENT:APPROVE`), company-wide role, `ACCOUNTS_APPROVED` status,
   * full Three-Person Separation of Duties (`createdByUserId !== accountsApprovedByUserId !== poster`),
   * and H-6 Employee Ledger Balance Separation invariants ahead of Phase 5E-C2 posting.
   */
  static async verifyReadyForPosting(
    actor: AuthUser,
    settlementId: string
  ): Promise<{
    ready: true;
    settlementId: string;
    settlementNumber: string;
    createdByUserId: string;
    accountsApprovedByUserId: string;
    verifiedPosterUserId: string;
  }> {
    const { companyId } = await this.assertPermission(
      actor,
      'APPROVE',
      'verify final settlement posting readiness'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'post final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const row = await prisma.finalSettlement.findFirst({
      where: { id: settlementId, companyId },
    });

    if (!row) {
      throw new FinalSettlementServiceError(
        `Final settlement '${settlementId}' was not found in this company.`,
        404,
        'FINAL_SETTLEMENT_NOT_FOUND'
      );
    }

    const { verifiedPosterUserId } = assertFinalSettlementReadyForPostingGate(row, actor);

    return {
      ready: true,
      settlementId: row.id,
      settlementNumber: row.settlementNumber,
      createdByUserId: row.createdByUserId,
      accountsApprovedByUserId: row.accountsApprovedByUserId!,
      verifiedPosterUserId,
    };
  }

  /**
   * Phase 5E-C2-B: Atomically posts an ACCOUNTS_APPROVED Final Settlement into the General Ledger.
   *
   * Enforces all nine approved Phase 5E-C2-A decisions:
   * 1. Prior-balance-only PAYABLE (zero new accruals/recoveries, priorLedgerBalanceSnapshot > 0)
   *    transitions to POSTED without a redundant GL journal.
   * 2. EMPLOYEE_RECOVERABLE resolved via CompanySetting (`FINAL_SETTLEMENT_RECOVERABLE_LEDGER_ID`)
   *    with validated Finance override (`recoverableLedgerId`).
   * 3. Reuses Payroll `deductionsLedgerId` override / `PAYROLL_DEDUCTIONS_LEDGER_ID`; otherwise
   *    credits approved Payroll Expense contra ledger.
   * 4. Validates Finance-supplied `postingDate` against an OPEN `FiscalPeriod` (including no-journal paths).
   * 5. Recomputes live Employee Main Ledger balance under lock and fails closed with
   *    `409 EMPLOYEE_LEDGER_BALANCE_DRIFT` if it differs from the approved `priorLedgerBalanceSnapshot`.
   * 6. Requires `FINAL_SETTLEMENT:APPROVE`, company-wide role, and Three-Person SoD
   *    (`createdByUserId !== accountsApprovedByUserId !== posterUserId`).
   * 7. Pure ZERO transitions directly to `SETTLED` (no journal, non-reversible); activity-offsetting
   *    ZERO creates a balanced journal and transitions to `POSTED` (reversible).
   * 8. Revalidates persisted `FinalSettlementAdvanceRecovery` rows under locks and updates
   *    `EmployeeAdvanceAllocation` records atomically inside the same transaction.
   * 9. Creates company-wide journal (`branchId = null`) via `JournalService.createJournal` with
   *    `createTrustedInternalJournalContext('FINAL_SETTLEMENT')` and `idempotencyKey = 'FNF_POST:' + id`.
   *
   * Mandatory Global Lock DAG:
   *   PaymentVoucher FOR SHARE (sorted UUID)
   *   -> EmployeeAdvanceAllocation FOR UPDATE (sorted UUID)
   *   -> Employee FOR SHARE
   *   -> FinalSettlement FOR UPDATE
   *   -> AccountLedger FOR SHARE (sorted UUID)
   *   -> FiscalPeriod FOR SHARE
   *   -> DocumentNumberSequence (inside tx)
   */
  static async postSettlement(
    actor: AuthUser,
    settlementId: string,
    input: PostFinalSettlementRequest,
    correlationId?: string
  ): Promise<FinalSettlementDetail> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'APPROVE',
      'post a final settlement'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'post final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    if (!input || typeof input.postingDate !== 'string' || input.postingDate.trim().length === 0) {
      throw new FinalSettlementServiceError(
        'A valid postingDate (YYYY-MM-DD) is required to post a final settlement.',
        400,
        'VALIDATION_ERROR'
      );
    }

    const parsedPostingDate = parseCalendarDate(input.postingDate, 'postingDate');
    const postingDateUtc = parsedPostingDate.startOfDayUtc;
    const postingDateStr = parsedPostingDate.dateStr;

    const validateOptionalUuid = (value: unknown, fieldName: string): string | null => {
      if (value === undefined || value === null || value === '') return null;
      if (typeof value !== 'string' || !isCanonicalUuid(value.trim())) {
        throw new FinalSettlementServiceError(
          `Invalid ${fieldName}: canonical UUID required.`,
          400,
          'INVALID_UUID'
        );
      }
      return value.trim();
    };

    const overridePayrollExpenseLedgerId = validateOptionalUuid(
      input.payrollExpenseLedgerId,
      'payrollExpenseLedgerId'
    );
    const overrideDeductionsLedgerId = validateOptionalUuid(
      input.deductionsLedgerId,
      'deductionsLedgerId'
    );
    const overrideRecoverableLedgerId = validateOptionalUuid(
      input.recoverableLedgerId,
      'recoverableLedgerId'
    );
    const explicitFiscalPeriodId = validateOptionalUuid(input.fiscalPeriodId, 'fiscalPeriodId');

    const trimmedNotes =
      input.notes !== undefined
        ? input.notes && input.notes.trim().length > 0
          ? input.notes.trim().slice(0, 2000)
          : null
        : undefined;

    return runWithPgTransactionRetry(async () => {
      try {
        return await prisma.$transaction(async (tx) => {
          // Read-only pre-lock peek strictly scoped to companyId to determine deterministic lock targets
          const peek = await tx.finalSettlement.findFirst({
            where: { id: settlementId, companyId },
            select: {
              id: true,
              employeeId: true,
              advanceRecoveries: {
                select: {
                  paymentVoucherId: true,
                  advanceAllocationId: true,
                },
              },
            },
          });

          if (!peek) {
            throw new FinalSettlementServiceError(
              `Final settlement '${settlementId}' was not found in this company.`,
              404,
              'FINAL_SETTLEMENT_NOT_FOUND'
            );
          }

          const peekVoucherIds = Array.from(
            new Set(
              (peek.advanceRecoveries || [])
                .map((r: any) => r.paymentVoucherId)
                .filter((id: unknown): id is string => isCanonicalUuid(id))
            )
          ).sort();

          const peekAllocationIds = Array.from(
            new Set(
              (peek.advanceRecoveries || [])
                .map((r: any) => r.advanceAllocationId)
                .filter((id: unknown): id is string => isCanonicalUuid(id))
            )
          ).sort();

          // Mandatory Global Lock DAG:
          // Level 1: PaymentVoucher FOR SHARE (sorted UUIDs)
          for (const voucherId of peekVoucherIds) {
            await lockAccountingRowForShare(tx, 'PaymentVoucher', companyId, voucherId);
          }
          // Level 2: EmployeeAdvanceAllocation FOR UPDATE (sorted UUIDs)
          for (const allocationId of peekAllocationIds) {
            await lockAccountingRowForUpdate(
              tx,
              'EmployeeAdvanceAllocation',
              companyId,
              allocationId
            );
          }
          // Level 3: Employee FOR SHARE
          await acquireEmployeeShareLockSafely(tx, prisma, companyId, peek.employeeId);
          // Level 4: FinalSettlement FOR UPDATE
          await acquireFinalSettlementUpdateLockSafely(tx, prisma, companyId, settlementId);

          // Authoritative re-read under lock
          const current = await tx.finalSettlement.findFirst({
            where: { id: settlementId, companyId },
            include: {
              employee: {
                select: {
                  id: true,
                  companyId: true,
                  employeeCode: true,
                  fullName: true,
                  status: true,
                  ledgerId: true,
                  branchId: true,
                },
              },
              lines: {
                orderBy: { lineNumber: 'asc' },
              },
              advanceRecoveries: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              },
            },
          });

          if (!current) {
            throw new FinalSettlementServiceError(
              `Final settlement '${settlementId}' was not found in this company.`,
              404,
              'FINAL_SETTLEMENT_NOT_FOUND'
            );
          }

          // Fail closed if peeked lock references shifted concurrently
          const actualVoucherIds = Array.from(
            new Set(
              (current.advanceRecoveries || [])
                .map((r: any) => r.paymentVoucherId)
                .filter((id: unknown): id is string => isCanonicalUuid(id))
            )
          ).sort();
          const actualAllocationIds = Array.from(
            new Set(
              (current.advanceRecoveries || [])
                .map((r: any) => r.advanceAllocationId)
                .filter((id: unknown): id is string => isCanonicalUuid(id))
            )
          ).sort();

          if (
            current.employeeId !== peek.employeeId ||
            !areSortedStringArraysEqual(peekVoucherIds, actualVoucherIds) ||
            !areSortedStringArraysEqual(peekAllocationIds, actualAllocationIds)
          ) {
            throw new FinalSettlementServiceError(
              'Final settlement references changed concurrently before locks were acquired. Please retry.',
              409,
              'CONCURRENT_MODIFICATION'
            );
          }

          // Explicit duplicate-posting guard
          if (
            current.status === FinalSettlementStatus.POSTED ||
            current.status === FinalSettlementStatus.SETTLED ||
            current.journalEntryId
          ) {
            throw new FinalSettlementServiceError(
              `Final settlement '${current.settlementNumber}' has already been posted (status: '${current.status}'). Duplicate posting is not permitted.`,
              409,
              'FINAL_SETTLEMENT_ALREADY_POSTED'
            );
          }

          // Status === ACCOUNTS_APPROVED, Three-Person SoD (Creator != Approver != Poster), and H-6 math gate
          assertFinalSettlementReadyForPostingGate(current, actor);

          if (!current.employee || current.employee.companyId !== companyId) {
            throw new FinalSettlementServiceError(
              `Employee '${current.employeeId}' was not found in this company.`,
              404,
              'EMPLOYEE_NOT_FOUND'
            );
          }

          if (current.employee.status !== 'EXITED') {
            throw new FinalSettlementServiceError(
              `Cannot post final settlement: Employee ${current.employee.fullName} (${current.employee.employeeCode}) has status '${current.employee.status}'.`,
              400,
              'EMPLOYEE_NOT_EXITED'
            );
          }

          if (!current.employeePayableLedgerId) {
            throw new FinalSettlementServiceError(
              'Cannot post final settlement: employeePayableLedgerId is missing.',
              400,
              'EMPLOYEE_LEDGER_MISSING'
            );
          }

          if (
            current.employee.ledgerId &&
            current.employee.ledgerId !== current.employeePayableLedgerId
          ) {
            throw new FinalSettlementServiceError(
              'Cannot post final settlement: Employee main payable ledger has changed since calculation. Recalculate and re-approve before posting.',
              409,
              'EMPLOYEE_LEDGER_MISMATCH'
            );
          }

          // Re-verify resignation-month ownership under lock
          const ym = getResignationYearMonth(current.lastWorkingDate);
          if (ym) {
            const conflictingPayroll = await findConflictingPayrollPayslipForResignationMonth(
              tx,
              companyId,
              current.employeeId,
              ym.year,
              ym.month
            );
            if (conflictingPayroll) {
              throw new FinalSettlementServiceError(
                `Cannot post final settlement: Resignation month ${ym.year}-${String(ym.month).padStart(2, '0')} is already owned by payroll period '${conflictingPayroll.payrollPeriodName}' (${conflictingPayroll.payrollPeriodStatus}).`,
                409,
                'RESIGNATION_MONTH_ALREADY_IN_PAYROLL'
              );
            }
          }

          // Revalidate persisted advance recoveries & precompute allocation transitions under locks
          const recoveries = current.advanceRecoveries || [];
          const voucherMap = new Map<string, any>();
          const allocationMap = new Map<string, any>();
          const allocationTransitions = new Map<
            string,
            {
              allocation: any;
              transition: ReturnType<typeof computeRecoveryStateTransition>;
            }
          >();

          if (recoveries.length > 0) {
            const vouchers = await tx.paymentVoucher.findMany({
              where: {
                companyId,
                id: { in: actualVoucherIds },
              },
              select: {
                id: true,
                companyId: true,
                voucherNumber: true,
                status: true,
                currency: true,
                amount: true,
                paidToLedgerId: true,
              },
            });
            for (const v of vouchers || []) {
              voucherMap.set(v.id, v);
            }

            if (actualAllocationIds.length > 0) {
              const allocations = await tx.employeeAdvanceAllocation.findMany({
                where: {
                  companyId,
                  id: { in: actualAllocationIds },
                },
                select: {
                  id: true,
                  companyId: true,
                  employeeId: true,
                  paymentVoucherId: true,
                  advanceLedgerId: true,
                  currency: true,
                  status: true,
                  allocatedAmount: true,
                  recoveredAmount: true,
                  remainingAmount: true,
                },
              });
              for (const alloc of allocations || []) {
                allocationMap.set(alloc.id, alloc);
              }
            }

            // Verify each recovery row under lock
            const seenAllocationIds = new Set<string>();
            for (const rec of recoveries) {
              const voucher = voucherMap.get(rec.paymentVoucherId);
              if (!voucher || voucher.companyId !== companyId) {
                throw new FinalSettlementServiceError(
                  `Advance Payment Voucher '${rec.paymentVoucherId}' was not found in this company.`,
                  400,
                  'ADVANCE_VOUCHER_NOT_FOUND'
                );
              }
              if (voucher.status !== PaymentVoucherStatus.POSTED) {
                throw new FinalSettlementServiceError(
                  `Cannot post final settlement: Advance Payment Voucher '${voucher.voucherNumber}' is in status '${voucher.status}' (must be POSTED).`,
                  409,
                  'ADVANCE_VOUCHER_NOT_POSTED'
                );
              }
              if (
                (voucher.currency || '').trim().toUpperCase() !==
                (current.currency || '').trim().toUpperCase()
              ) {
                throw new FinalSettlementServiceError(
                  `Currency mismatch: Advance Payment Voucher '${voucher.voucherNumber}' (${voucher.currency}) does not match settlement currency (${current.currency}).`,
                  400,
                  'CURRENCY_MISMATCH'
                );
              }

              if (rec.advanceAllocationId) {
                if (seenAllocationIds.has(rec.advanceAllocationId)) {
                  throw new FinalSettlementServiceError(
                    `Duplicate advanceAllocationId '${rec.advanceAllocationId}' detected in settlement advance recoveries.`,
                    400,
                    'DUPLICATE_ADVANCE_ALLOCATION_RECOVERY'
                  );
                }
                seenAllocationIds.add(rec.advanceAllocationId);

                const alloc = allocationMap.get(rec.advanceAllocationId);
                if (!alloc || alloc.companyId !== companyId) {
                  throw new FinalSettlementServiceError(
                    `Employee advance allocation '${rec.advanceAllocationId}' was not found in this company.`,
                    400,
                    'ADVANCE_ALLOCATION_NOT_FOUND'
                  );
                }
                if (alloc.employeeId !== current.employeeId) {
                  throw new FinalSettlementServiceError(
                    `Employee advance allocation '${alloc.id}' does not belong to this employee.`,
                    400,
                    'ADVANCE_ALLOCATION_EMPLOYEE_MISMATCH'
                  );
                }
                if (alloc.paymentVoucherId !== rec.paymentVoucherId) {
                  throw new FinalSettlementServiceError(
                    `Employee advance allocation '${alloc.id}' does not belong to Payment Voucher '${voucher.voucherNumber}'.`,
                    400,
                    'ADVANCE_ALLOCATION_VOUCHER_MISMATCH'
                  );
                }
                if (alloc.advanceLedgerId !== rec.advanceLedgerId) {
                  throw new FinalSettlementServiceError(
                    `Employee advance allocation '${alloc.id}' advanceLedgerId does not match recovery row.`,
                    400,
                    'ADVANCE_ALLOCATION_LEDGER_MISMATCH'
                  );
                }
                if (
                  (alloc.currency || '').trim().toUpperCase() !==
                  (current.currency || '').trim().toUpperCase()
                ) {
                  throw new FinalSettlementServiceError(
                    `Currency mismatch: Employee advance allocation '${alloc.id}' (${alloc.currency}) does not match settlement currency (${current.currency}).`,
                    400,
                    'CURRENCY_MISMATCH'
                  );
                }

                const transition = computeRecoveryStateTransition(
                  {
                    id: alloc.id,
                    status: alloc.status,
                    allocatedAmount: alloc.allocatedAmount,
                    recoveredAmount: alloc.recoveredAmount,
                    remainingAmount: alloc.remainingAmount,
                  },
                  AccountingMath.from(rec.recoveryAmount)
                );
                allocationTransitions.set(alloc.id, { allocation: alloc, transition });
              } else {
                // F-C2B-03: Direct (non-pooled) voucher-level recovery must match the voucher's paidToLedgerId
                if (!voucher.paidToLedgerId || voucher.paidToLedgerId !== rec.advanceLedgerId) {
                  throw new FinalSettlementServiceError(
                    `Direct advance Payment Voucher '${voucher.voucherNumber}' paidToLedgerId does not match recovery row advanceLedgerId '${rec.advanceLedgerId}'.`,
                    400,
                    'ADVANCE_VOUCHER_LEDGER_MISMATCH'
                  );
                }
                // Direct (non-pooled) voucher-level recovery: confirm cumulative active recoveries do not exceed snapshot
                const otherRecoveries = await tx.finalSettlementAdvanceRecovery.findMany({
                  where: {
                    companyId,
                    paymentVoucherId: rec.paymentVoucherId,
                    advanceAllocationId: null,
                    finalSettlementId: { not: current.id },
                    finalSettlement: {
                      status: {
                        notIn: [FinalSettlementStatus.CANCELLED, FinalSettlementStatus.REVERSED],
                      },
                    },
                  },
                  select: { recoveryAmount: true },
                });
                let otherSum = new Decimal(0);
                for (const other of otherRecoveries || []) {
                  otherSum = otherSum.plus(AccountingMath.from(other.recoveryAmount));
                }
                const voucherSnap = AccountingMath.from(rec.voucherAmountSnapshot);
                const recAmt = AccountingMath.from(rec.recoveryAmount);
                if (otherSum.plus(recAmt).greaterThan(voucherSnap)) {
                  throw new FinalSettlementServiceError(
                    `Advance recovery amount (${recAmt.toFixed(4)}) on Payment Voucher '${voucher.voucherNumber}' exceeds remaining recoverable balance.`,
                    409,
                    'ADVANCE_RECOVERY_EXCEEDS_VOUCHER_BALANCE'
                  );
                }
              }
            }
          }

          // Determine posting mode & resolve candidate ledgers BEFORE Level 6 AccountLedger locks
          const pureZero = isPureZeroFinalSettlement(current);
          const priorBalanceOnlyPayable = isPriorBalanceOnlyPayableSettlement(current);
          const needsJournal = !pureZero && !priorBalanceOnlyPayable;

          const newEarningsTotalDec = AccountingMath.from(current.newEarningsTotal);
          const newDeductionsTotalDec = AccountingMath.from(current.newDeductionsTotal);
          const hasNewEarnings = AccountingMath.gt(newEarningsTotalDec, 0);
          const hasNewDeductions = AccountingMath.gt(newDeductionsTotalDec, 0);
          const isRecoverableOutcome = current.outcome === FinalSettlementOutcome.RECOVERABLE;

          let resolvedPayrollExpenseLedgerId: string | null = null;
          let resolvedDeductionsLedgerId: string | null = null;
          let resolvedRecoverableLedgerId: string | null = null;

          if (needsJournal) {
            const settingKeys: string[] = [];
            if (hasNewDeductions && !overrideDeductionsLedgerId) {
              settingKeys.push(PAYROLL_DEDUCTIONS_LEDGER_SETTING_KEY);
            }
            if ((hasNewEarnings || hasNewDeductions) && !overridePayrollExpenseLedgerId) {
              settingKeys.push(PAYROLL_EXPENSE_LEDGER_SETTING_KEY);
            }
            if (isRecoverableOutcome && !overrideRecoverableLedgerId) {
              settingKeys.push(FINAL_SETTLEMENT_RECOVERABLE_LEDGER_SETTING_KEY);
            }

            const settingMap = new Map<string, string>();
            if (settingKeys.length > 0 && typeof (tx as any).companySetting?.findMany === 'function') {
              const settings = await tx.companySetting.findMany({
                where: {
                  companyId,
                  key: { in: settingKeys },
                },
                select: { key: true, value: true },
              });
              for (const s of settings || []) {
                if (typeof s.value === 'string' && s.value.trim().length > 0) {
                  settingMap.set(s.key, s.value.trim());
                }
              }
            } else if (
              settingKeys.length > 0 &&
              typeof (tx as any).companySetting?.findUnique === 'function'
            ) {
              for (const key of settingKeys) {
                const s = await tx.companySetting.findUnique({
                  where: { companyId_key: { companyId, key } },
                  select: { value: true },
                });
                if (typeof s?.value === 'string' && s.value.trim().length > 0) {
                  settingMap.set(key, s.value.trim());
                }
              }
            }

            if (hasNewDeductions) {
              resolvedDeductionsLedgerId =
                overrideDeductionsLedgerId ??
                settingMap.get(PAYROLL_DEDUCTIONS_LEDGER_SETTING_KEY) ??
                null;
              if (resolvedDeductionsLedgerId && !isCanonicalUuid(resolvedDeductionsLedgerId)) {
                throw new FinalSettlementServiceError(
                  `Company setting ${PAYROLL_DEDUCTIONS_LEDGER_SETTING_KEY} is not a valid canonical UUID.`,
                  400,
                  'INVALID_DEDUCTIONS_LEDGER'
                );
              }
            }

            const needsPayrollExpenseLedger =
              hasNewEarnings || (hasNewDeductions && !resolvedDeductionsLedgerId);
            if (needsPayrollExpenseLedger) {
              resolvedPayrollExpenseLedgerId =
                overridePayrollExpenseLedgerId ??
                settingMap.get(PAYROLL_EXPENSE_LEDGER_SETTING_KEY) ??
                null;
              if (!resolvedPayrollExpenseLedgerId) {
                const autoExpense = await findAutoDiscoveredPayrollExpenseLedger(companyId, tx);
                if (autoExpense) {
                  resolvedPayrollExpenseLedgerId = autoExpense.id;
                }
              }
              if (!resolvedPayrollExpenseLedgerId || !isCanonicalUuid(resolvedPayrollExpenseLedgerId)) {
                throw new FinalSettlementServiceError(
                  `Configuration required: Missing Payroll Expense ledger (${PAYROLL_EXPENSE_LEDGER_SETTING_KEY}) for Final Settlement posting.`,
                  400,
                  'INVALID_PAYROLL_EXPENSE_LEDGER'
                );
              }
            }

            if (isRecoverableOutcome) {
              resolvedRecoverableLedgerId =
                overrideRecoverableLedgerId ??
                settingMap.get(FINAL_SETTLEMENT_RECOVERABLE_LEDGER_SETTING_KEY) ??
                null;
              if (!resolvedRecoverableLedgerId || !isCanonicalUuid(resolvedRecoverableLedgerId)) {
                throw new FinalSettlementServiceError(
                  `Configuration required: An active ASSET ledger classified as EMPLOYEE_RECOVERABLE must be configured in CompanySetting (${FINAL_SETTLEMENT_RECOVERABLE_LEDGER_SETTING_KEY}) or supplied as recoverableLedgerId to post a RECOVERABLE Final Settlement.`,
                  400,
                  'FINAL_SETTLEMENT_RECOVERABLE_LEDGER_REQUIRED'
                );
              }
            }
          }

          // Collect ALL AccountLedger IDs and lock Level 6 AccountLedger FOR SHARE in sorted UUID order
          const allLedgerIdSet = new Set<string>([current.employeePayableLedgerId]);
          if (resolvedPayrollExpenseLedgerId) allLedgerIdSet.add(resolvedPayrollExpenseLedgerId);
          if (resolvedDeductionsLedgerId) allLedgerIdSet.add(resolvedDeductionsLedgerId);
          if (resolvedRecoverableLedgerId) allLedgerIdSet.add(resolvedRecoverableLedgerId);
          for (const rec of recoveries) {
            if (isCanonicalUuid(rec.advanceLedgerId)) {
              allLedgerIdSet.add(rec.advanceLedgerId);
            }
          }
          const sortedLedgerIds = Array.from(allLedgerIdSet).sort();

          // Level 6: AccountLedger FOR SHARE (sorted UUIDs)
          for (const ledgerId of sortedLedgerIds) {
            await lockAccountingRowForShare(tx, 'AccountLedger', companyId, ledgerId);
          }

          const ledgerRows = await tx.accountLedger.findMany({
            where: {
              companyId,
              id: { in: sortedLedgerIds },
            },
            include: {
              group: { select: { rootType: true } },
            },
          });

          const rawLedgerMap = new Map<string, any>();
          const descriptorMap = new Map<string, PostingLedgerDescriptor>();
          for (const l of ledgerRows || []) {
            rawLedgerMap.set(l.id, l);
            descriptorMap.set(l.id, toPostingLedgerDescriptor(l));
          }

          const empLedgerRow = rawLedgerMap.get(current.employeePayableLedgerId);
          const empLedgerDescriptor = descriptorMap.get(current.employeePayableLedgerId);
          if (!empLedgerRow || !empLedgerDescriptor) {
            throw new FinalSettlementServiceError(
              `Employee main payable ledger '${current.employeePayableLedgerId}' was not found in this company.`,
              400,
              'EMPLOYEE_LEDGER_MISSING'
            );
          }

          // Decision 5: Recompute live Employee Main Ledger balance under lock and fail closed on drift
          const liveJournalLines = await tx.journalLine.findMany({
            where: {
              companyId,
              ledgerId: empLedgerRow.id,
              journal: {
                companyId,
                status: { in: ['POSTED', 'REVERSED'] },
              },
            },
            select: {
              companyId: true,
              debit: true,
              credit: true,
              journal: {
                select: {
                  companyId: true,
                  status: true,
                },
              },
            },
          });

          const openingBalance = roundCurrency2(AccountingMath.from(empLedgerRow.openingBalance || 0));
          const openingBalanceType: 'DEBIT' | 'CREDIT' =
            empLedgerRow.openingBalanceType === 'CREDIT' ? 'CREDIT' : 'DEBIT';
          let liveTotalDebit = openingBalanceType === 'DEBIT' ? openingBalance : new Decimal(0);
          let liveTotalCredit = openingBalanceType === 'CREDIT' ? openingBalance : new Decimal(0);

          for (const jl of liveJournalLines || []) {
            if (jl.companyId && jl.companyId !== companyId) continue;
            if (jl.journal?.companyId && jl.journal.companyId !== companyId) continue;
            if (
              jl.journal?.status &&
              jl.journal.status !== 'POSTED' &&
              jl.journal.status !== 'REVERSED'
            ) {
              continue;
            }
            liveTotalDebit = liveTotalDebit.plus(AccountingMath.from(jl.debit || 0));
            liveTotalCredit = liveTotalCredit.plus(AccountingMath.from(jl.credit || 0));
          }

          liveTotalDebit = roundCurrency2(liveTotalDebit);
          liveTotalCredit = roundCurrency2(liveTotalCredit);
          const livePayableBalance = roundCurrency2(liveTotalCredit.minus(liveTotalDebit));
          const snapshotPriorBalance = roundCurrency2(
            AccountingMath.from(current.priorLedgerBalanceSnapshot)
          );

          if (!livePayableBalance.equals(snapshotPriorBalance)) {
            throw new FinalSettlementServiceError(
              `Employee main ledger balance has drifted since calculation (approved snapshot: ${snapshotPriorBalance.toFixed(2)}, live balance: ${livePayableBalance.toFixed(2)}). Recalculate and re-approve the Final Settlement before posting.`,
              409,
              'EMPLOYEE_LEDGER_BALANCE_DRIFT',
              {
                employeePayableLedgerId: empLedgerRow.id,
                approvedSnapshotBalance: snapshotPriorBalance.toFixed(4),
                liveLedgerBalance: livePayableBalance.toFixed(4),
              }
            );
          }

          // Mirror PayrollService guardrail: Payroll Expense ledger must never have been used in Payment Vouchers
          const payrollExpenseDescriptor = resolvedPayrollExpenseLedgerId
            ? descriptorMap.get(resolvedPayrollExpenseLedgerId) ?? null
            : null;
          if (
            needsJournal &&
            payrollExpenseDescriptor &&
            typeof (tx as any).paymentVoucher?.count === 'function'
          ) {
            const pvUsageCount = await tx.paymentVoucher.count({
              where: {
                companyId,
                paidToLedgerId: payrollExpenseDescriptor.id,
                status: {
                  in: [
                    PaymentVoucherStatus.DRAFT,
                    PaymentVoucherStatus.APPROVED,
                    PaymentVoucherStatus.POSTED,
                  ],
                },
              },
            });
            if (pvUsageCount > 0) {
              throw new FinalSettlementServiceError(
                `Cannot post final settlement payroll expense to ledger "${payrollExpenseDescriptor.name}" because ${pvUsageCount} Payment Voucher(s) target this ledger. Use a dedicated Payroll Expense ledger.`,
                409,
                'PAYROLL_EXPENSE_LEDGER_USED_BY_PAYMENT_VOUCHER'
              );
            }
          }

          // Build and validate deterministic GL posting plan via pure mapper
          const advanceLedgersById = new Map<string, PostingLedgerDescriptor>();
          for (const rec of recoveries) {
            const desc = descriptorMap.get(rec.advanceLedgerId);
            if (desc) {
              advanceLedgersById.set(rec.advanceLedgerId, desc);
            }
          }

          const plan = buildFinalSettlementPostingPlan({
            settlement: {
              id: current.id,
              companyId: current.companyId,
              settlementNumber: current.settlementNumber,
              employeeId: current.employeeId,
              currency: current.currency,
              outcome: current.outcome,
              priorLedgerBalanceSnapshot: current.priorLedgerBalanceSnapshot,
              newEarningsTotal: current.newEarningsTotal,
              newDeductionsTotal: current.newDeductionsTotal,
              grossEarnings: current.grossEarnings,
              totalDeductions: current.totalDeductions,
              advanceRecoveryTotal: current.advanceRecoveryTotal,
              netSettlementAmount: current.netSettlementAmount,
              netPayableAmount: current.netPayableAmount,
              recoverableInitialAmount: current.recoverableInitialAmount,
              employeePayableLedgerId: current.employeePayableLedgerId,
            },
            lines: (current.lines || []).map((line: any) => ({
              lineNumber: line.lineNumber,
              lineType: line.lineType,
              description: line.description,
              ledgerId: line.ledgerId ?? null,
              isDeduction: Boolean(line.isDeduction),
              amount: line.amount,
              sourceEntityType: line.sourceEntityType ?? null,
              sourceEntityId: line.sourceEntityId ?? null,
            })),
            advanceRecoveries: recoveries.map((rec: any) => ({
              id: rec.id,
              paymentVoucherId: rec.paymentVoucherId,
              voucherNumber: voucherMap.get(rec.paymentVoucherId)?.voucherNumber ?? null,
              advanceAllocationId: rec.advanceAllocationId ?? null,
              advanceLedgerId: rec.advanceLedgerId,
              recoveryAmount: rec.recoveryAmount,
            })),
            employeePayableLedger: empLedgerDescriptor,
            payrollExpenseLedger: payrollExpenseDescriptor,
            deductionsLedger: resolvedDeductionsLedgerId
              ? descriptorMap.get(resolvedDeductionsLedgerId) ?? null
              : null,
            recoverableLedger: resolvedRecoverableLedgerId
              ? descriptorMap.get(resolvedRecoverableLedgerId) ?? null
              : null,
            advanceLedgersById,
          });

          // Level 7 (FiscalPeriod FOR SHARE) + Level 8 (DocumentNumberSequence) + GL Journal Creation
          let resolvedFiscalPeriodId: string | null = null;
          let postedJournal: { id: string; voucherNumber: string; fiscalPeriodId?: string | null } | null =
            null;

          if (plan.requiresJournal) {
            const employeeLabel = `${current.employee.fullName} (${current.employee.employeeCode})`;
            const createdJournal = await JournalService.createJournal(
              actor,
              {
                entryDate: postingDateStr,
                fiscalPeriodId: explicitFiscalPeriodId ?? undefined,
                narration: `Final Settlement Posting — ${current.settlementNumber} — ${employeeLabel}`,
                reference: current.settlementNumber,
                autoPost: true,
                idempotencyKey: `FNF_POST:${current.id}`,
                lines: plan.journalLines,
              },
              correlationId,
              tx,
              createTrustedInternalJournalContext('FINAL_SETTLEMENT')
            );
            postedJournal = {
              id: createdJournal.id,
              voucherNumber: createdJournal.voucherNumber,
              fiscalPeriodId: createdJournal.fiscalPeriodId ?? null,
            };
            resolvedFiscalPeriodId = createdJournal.fiscalPeriodId ?? null;
          } else {
            // Even for pure-ZERO and prior-balance-only PAYABLE (no journal), enforce OPEN FiscalPeriod (Decision 4)
            resolvedFiscalPeriodId = await JournalService.validateFiscalPeriodForDate(
              companyId,
              postingDateUtc,
              explicitFiscalPeriodId,
              tx
            );
          }

          // Decision 8: Atomically apply EmployeeAdvanceAllocation recovery transitions inside the same tx
          const updatedAllocationIds: string[] = [];
          for (const [allocId, { allocation, transition }] of allocationTransitions.entries()) {
            const allocUpdate = await tx.employeeAdvanceAllocation.updateMany({
              where: {
                id: allocId,
                companyId,
                status: allocation.status,
                recoveredAmount: allocation.recoveredAmount,
                remainingAmount: allocation.remainingAmount,
              },
              data: {
                status: transition.nextStatus,
                recoveredAmount: transition.nextRecoveredAmount,
                remainingAmount: transition.nextRemainingAmount,
              },
            });
            if (allocUpdate.count !== 1) {
              throw new FinalSettlementServiceError(
                `Employee advance allocation '${allocId}' changed concurrently during Final Settlement posting.`,
                409,
                'CONCURRENT_ADVANCE_ALLOCATION_MODIFICATION'
              );
            }
            updatedAllocationIds.push(allocId);
          }

          // Atomic conditional status transition (ACCOUNTS_APPROVED -> POSTED | SETTLED)
          const postedAt = new Date();
          const targetStatus =
            plan.targetStatus === 'SETTLED'
              ? FinalSettlementStatus.SETTLED
              : FinalSettlementStatus.POSTED;

          const updateResult = await tx.finalSettlement.updateMany({
            where: {
              id: current.id,
              companyId,
              status: FinalSettlementStatus.ACCOUNTS_APPROVED,
              journalEntryId: null,
            },
            data: {
              status: targetStatus,
              postingDate: postingDateUtc,
              fiscalPeriodId: resolvedFiscalPeriodId,
              recoverableLedgerId: plan.recoverableLedgerIdToPersist,
              journalEntryId: postedJournal?.id ?? null,
              postedByUserId: userId,
              postedAt,
              settledAt: targetStatus === FinalSettlementStatus.SETTLED ? postedAt : null,
              ...(trimmedNotes !== undefined ? { notes: trimmedNotes } : {}),
            },
          });

          if (updateResult.count !== 1) {
            throw new FinalSettlementServiceError(
              'Final settlement status changed concurrently before posting completed.',
              409,
              'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
            );
          }

          await AuditService.log(
            {
              companyId,
              userId,
              action: 'FINAL_SETTLEMENT_POSTED',
              entity: 'FinalSettlement',
              entityId: current.id,
              severity: 'INFO',
              correlationId,
              details: {
                settlementNumber: current.settlementNumber,
                employeeId: current.employeeId,
                mode: plan.mode,
                targetStatus,
                outcome: current.outcome,
                postingDate: postingDateStr,
                fiscalPeriodId: resolvedFiscalPeriodId,
                journalEntryId: postedJournal?.id ?? null,
                journalVoucherNumber: postedJournal?.voucherNumber ?? null,
                recoverableLedgerId: plan.recoverableLedgerIdToPersist,
                totalDebit: plan.totalDebit.toFixed(4),
                totalCredit: plan.totalCredit.toFixed(4),
                expectedEmployeeLedgerClosingBalance:
                  plan.expectedEmployeeLedgerClosingBalance.toFixed(4),
                advanceAllocationsUpdated: updatedAllocationIds,
                createdByUserId: current.createdByUserId,
                accountsApprovedByUserId: current.accountsApprovedByUserId,
                postedByUserId: userId,
              },
            },
            tx
          );

          const fresh = await tx.finalSettlement.findFirst({
            where: { id: current.id, companyId },
            include: SETTLEMENT_DETAIL_INCLUDE,
          });

          return mapFinalSettlementToDetail(fresh, [], { redactFinancials: false });
        });
      } catch (error: any) {
        if (error?.code === 'IDEMPOTENCY_JOURNAL_EXISTS') {
          throw new FinalSettlementServiceError(
            'A posting journal already exists for this Final Settlement.',
            409,
            'FINAL_SETTLEMENT_ALREADY_POSTED'
          );
        }
        if (isUniqueConstraintError(error)) {
          throw new FinalSettlementServiceError(
            'Final settlement posting failed due to a concurrent unique constraint conflict.',
            409,
            'FINAL_SETTLEMENT_ALREADY_POSTED'
          );
        }
        throw error;
      }
    });
  }

  /**
   * Phase 5E-C2-B: Atomically reverses a POSTED Final Settlement (`POSTED` -> `REVERSED`).
   *
   * Safeguards enforced:
   * - Requires `FINAL_SETTLEMENT:APPROVE` + company-wide role.
   * - Reversal SoD (Decision 6): reverser MUST be a different authorized Finance user from `postedByUserId`.
   * - Pure ZERO settlements (`SETTLED` with no journal) are non-reversible (`400 FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE`).
   * - Blocks reversal if ANY downstream payout (`settledPaidAmount > 0` or active `PaymentVoucher`),
   *   recovery receipt (`recoverableCollectedAmount > 0` or non-VOID `EmployeeRecoveryReceipt`),
   *   or write-off (`recoverableWrittenOffAmount > 0` or active `FinalSettlementWriteOff`) exists.
   * - Reverses linked journal via `JournalService.reverseJournal` with `createTrustedInternalJournalContext('FINAL_SETTLEMENT')`
   *   (or validates an OPEN FiscalPeriod for prior-balance-only PAYABLE settlements with no journal).
   * - Restores `EmployeeAdvanceAllocation` recovered/remaining balances and status atomically via
   *   `computeReversalStateTransition()`.
   * - Releases the single-active-settlement uniqueness slot so a corrected replacement settlement can be created.
   *
   * Mandatory Global Lock DAG:
   *   PaymentVoucher FOR SHARE (sorted UUID)
   *   -> EmployeeAdvanceAllocation FOR UPDATE (sorted UUID)
   *   -> Employee FOR SHARE
   *   -> FinalSettlement FOR UPDATE
   *   -> JournalEntry FOR UPDATE (when journalEntryId present, inside JournalService.reverseJournal)
   *   -> FiscalPeriod FOR SHARE
   *   -> DocumentNumberSequence (inside tx)
   *
   * Mandatory Phase 5E-C2-C Payout Concurrency Contract (F-C2B-04):
   *   Downstream payout detection relies on `FinalSettlement FOR UPDATE` to serialize against
   *   concurrent payout creation/linking (`PaymentVoucher.finalSettlementId`). Any Phase 5E-C2-C
   *   workflow that creates, approves, or links a payout `PaymentVoucher` to a `FinalSettlement`
   *   MUST acquire the `FinalSettlement` row lock (`FOR UPDATE` or `FOR SHARE`) in the canonical
   *   lock DAG before linking `PaymentVoucher.finalSettlementId` or mutating `settledPaidAmount`.
   */
  static async reverseSettlement(
    actor: AuthUser,
    settlementId: string,
    input: ReverseFinalSettlementRequest,
    correlationId?: string
  ): Promise<FinalSettlementDetail> {
    const { companyId, userId } = await this.assertPermission(
      actor,
      'APPROVE',
      'reverse a posted final settlement'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'reverse final settlements');

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const trimmedReason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (trimmedReason.length === 0) {
      throw new FinalSettlementServiceError(
        'A non-blank reversal reason is required.',
        400,
        'VALIDATION_ERROR'
      );
    }
    if (trimmedReason.length > 1000) {
      throw new FinalSettlementServiceError(
        'Reversal reason must not exceed 1000 characters.',
        400,
        'VALIDATION_ERROR'
      );
    }

    return runWithPgTransactionRetry(async () => {
      return prisma.$transaction(async (tx) => {
        // Read-only pre-lock peek strictly scoped to companyId to determine deterministic lock targets
        const peek = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
          select: {
            id: true,
            employeeId: true,
            journalEntryId: true,
            advanceRecoveries: {
              select: {
                paymentVoucherId: true,
                advanceAllocationId: true,
              },
            },
          },
        });

        if (!peek) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        const peekVoucherIds = Array.from(
          new Set(
            (peek.advanceRecoveries || [])
              .map((r: any) => r.paymentVoucherId)
              .filter((id: unknown): id is string => isCanonicalUuid(id))
          )
        ).sort();

        const peekAllocationIds = Array.from(
          new Set(
            (peek.advanceRecoveries || [])
              .map((r: any) => r.advanceAllocationId)
              .filter((id: unknown): id is string => isCanonicalUuid(id))
          )
        ).sort();

        // Mandatory Global Lock DAG:
        // Level 1: PaymentVoucher FOR SHARE (sorted UUIDs)
        for (const voucherId of peekVoucherIds) {
          await lockAccountingRowForShare(tx, 'PaymentVoucher', companyId, voucherId);
        }
        // Level 2: EmployeeAdvanceAllocation FOR UPDATE (sorted UUIDs)
        for (const allocationId of peekAllocationIds) {
          await lockAccountingRowForUpdate(
            tx,
            'EmployeeAdvanceAllocation',
            companyId,
            allocationId
          );
        }
        // Level 3: Employee FOR SHARE
        await acquireEmployeeShareLockSafely(tx, prisma, companyId, peek.employeeId);
        // Level 4: FinalSettlement FOR UPDATE
        await acquireFinalSettlementUpdateLockSafely(tx, prisma, companyId, settlementId);
        // Level 5: JournalEntry FOR UPDATE (when journalEntryId present)
        if (peek.journalEntryId && isCanonicalUuid(peek.journalEntryId)) {
          await lockAccountingRowForUpdate(tx, 'JournalEntry', companyId, peek.journalEntryId);
        }

        // Authoritative re-read under lock
        const current = await tx.finalSettlement.findFirst({
          where: { id: settlementId, companyId },
          include: {
            advanceRecoveries: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        });

        if (!current) {
          throw new FinalSettlementServiceError(
            `Final settlement '${settlementId}' was not found in this company.`,
            404,
            'FINAL_SETTLEMENT_NOT_FOUND'
          );
        }

        // Fail closed if peeked lock targets shifted concurrently
        const actualVoucherIds = Array.from(
          new Set(
            (current.advanceRecoveries || [])
              .map((r: any) => r.paymentVoucherId)
              .filter((id: unknown): id is string => isCanonicalUuid(id))
          )
        ).sort();
        const actualAllocationIds = Array.from(
          new Set(
            (current.advanceRecoveries || [])
              .map((r: any) => r.advanceAllocationId)
              .filter((id: unknown): id is string => isCanonicalUuid(id))
          )
        ).sort();

        if (
          current.employeeId !== peek.employeeId ||
          (current.journalEntryId ?? null) !== (peek.journalEntryId ?? null) ||
          !areSortedStringArraysEqual(peekVoucherIds, actualVoucherIds) ||
          !areSortedStringArraysEqual(peekAllocationIds, actualAllocationIds)
        ) {
          throw new FinalSettlementServiceError(
            'Final settlement references changed concurrently before reversal locks were acquired. Please retry.',
            409,
            'CONCURRENT_MODIFICATION'
          );
        }

        // Pure-ZERO non-reversibility (Decision 7, F-C2B-01: explicit in both POSTED and SETTLED states)
        if (
          (current.status === FinalSettlementStatus.SETTLED ||
            current.status === FinalSettlementStatus.POSTED) &&
          isPureZeroFinalSettlement(current)
        ) {
          throw new FinalSettlementServiceError(
            `Final settlement '${current.settlementNumber}' is a pure ZERO settlement that settled directly without a journal entry and is non-reversible.`,
            400,
            'FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE'
          );
        }

        if (current.status === FinalSettlementStatus.REVERSED) {
          throw new FinalSettlementServiceError(
            `Final settlement '${current.settlementNumber}' has already been reversed.`,
            409,
            'FINAL_SETTLEMENT_ALREADY_REVERSED'
          );
        }

        if (current.status !== FinalSettlementStatus.POSTED) {
          throw new FinalSettlementServiceError(
            `Cannot reverse final settlement in status '${current.status}'. Only POSTED settlements may be reversed.`,
            409,
            'INVALID_FINAL_SETTLEMENT_TRANSITION'
          );
        }

        // Reversal Separation of Duties (Decision 6): reverser !== original poster
        assertCanReverseFinalSettlement({
          postedByUserId: current.postedByUserId,
          reversedByUserId: userId,
        });

        // Downstream dependency blockers (header counters + child tables)
        if (AccountingMath.gt(AccountingMath.from(current.settledPaidAmount || 0), 0)) {
          throw new FinalSettlementServiceError(
            `Cannot reverse final settlement '${current.settlementNumber}': payout(s) have already been recorded against this settlement.`,
            409,
            'FINAL_SETTLEMENT_HAS_DOWNSTREAM_PAYOUT'
          );
        }
        if (AccountingMath.gt(AccountingMath.from(current.recoverableCollectedAmount || 0), 0)) {
          throw new FinalSettlementServiceError(
            `Cannot reverse final settlement '${current.settlementNumber}': employee recovery receipt(s) have already been collected against this settlement.`,
            409,
            'FINAL_SETTLEMENT_HAS_DOWNSTREAM_RECOVERY_RECEIPT'
          );
        }
        if (AccountingMath.gt(AccountingMath.from(current.recoverableWrittenOffAmount || 0), 0)) {
          throw new FinalSettlementServiceError(
            `Cannot reverse final settlement '${current.settlementNumber}': write-off(s) have already been posted against this settlement.`,
            409,
            'FINAL_SETTLEMENT_HAS_DOWNSTREAM_WRITE_OFF'
          );
        }

        if (typeof (tx as any).paymentVoucher?.count === 'function') {
          const activePayoutCount = await tx.paymentVoucher.count({
            where: {
              companyId,
              finalSettlementId: current.id,
              status: {
                notIn: [PaymentVoucherStatus.CANCELLED, PaymentVoucherStatus.REVERSED],
              },
            },
          });
          if (activePayoutCount > 0) {
            throw new FinalSettlementServiceError(
              `Cannot reverse final settlement '${current.settlementNumber}': ${activePayoutCount} active payout Payment Voucher(s) reference this settlement. Reverse or cancel them first.`,
              409,
              'FINAL_SETTLEMENT_HAS_DOWNSTREAM_PAYOUT'
            );
          }
        }

        if (typeof (tx as any).employeeRecoveryReceipt?.count === 'function') {
          const activeRecoveryReceiptCount = await tx.employeeRecoveryReceipt.count({
            where: {
              companyId,
              finalSettlementId: current.id,
              status: { not: ReceiptStatus.VOID },
            },
          });
          if (activeRecoveryReceiptCount > 0) {
            throw new FinalSettlementServiceError(
              `Cannot reverse final settlement '${current.settlementNumber}': ${activeRecoveryReceiptCount} active Employee Recovery Receipt(s) reference this settlement. Void them first.`,
              409,
              'FINAL_SETTLEMENT_HAS_DOWNSTREAM_RECOVERY_RECEIPT'
            );
          }
        }

        if (typeof (tx as any).finalSettlementWriteOff?.count === 'function') {
          const activeWriteOffCount = await tx.finalSettlementWriteOff.count({
            where: {
              companyId,
              finalSettlementId: current.id,
              status: {
                notIn: [
                  FinalSettlementWriteOffStatus.REJECTED,
                  FinalSettlementWriteOffStatus.REVERSED,
                  FinalSettlementWriteOffStatus.CANCELLED,
                ],
              },
            },
          });
          if (activeWriteOffCount > 0) {
            throw new FinalSettlementServiceError(
              `Cannot reverse final settlement '${current.settlementNumber}': ${activeWriteOffCount} active Write-Off record(s) reference this settlement.`,
              409,
              'FINAL_SETTLEMENT_HAS_DOWNSTREAM_WRITE_OFF'
            );
          }
        }

        // Pre-validate advance allocation restoration transitions under lock BEFORE mutating GL
        const recoveriesWithAllocations = (current.advanceRecoveries || []).filter(
          (r: any) => Boolean(r.advanceAllocationId)
        );
        const allocationRestorePlan: Array<{
          allocation: any;
          transition: ReturnType<typeof computeReversalStateTransition>;
        }> = [];

        if (recoveriesWithAllocations.length > 0) {
          const allocations = await tx.employeeAdvanceAllocation.findMany({
            where: {
              companyId,
              id: { in: actualAllocationIds },
            },
            select: {
              id: true,
              companyId: true,
              employeeId: true,
              paymentVoucherId: true,
              status: true,
              allocatedAmount: true,
              recoveredAmount: true,
              remainingAmount: true,
            },
          });
          const allocById = new Map<string, any>((allocations || []).map((a: any) => [a.id, a]));

          for (const rec of recoveriesWithAllocations) {
            const alloc = allocById.get(rec.advanceAllocationId!);
            if (!alloc || alloc.companyId !== companyId) {
              throw new FinalSettlementServiceError(
                `Employee advance allocation '${rec.advanceAllocationId}' was not found for reversal restoration.`,
                409,
                'ADVANCE_ALLOCATION_NOT_FOUND'
              );
            }
            const transition = computeReversalStateTransition(
              {
                id: alloc.id,
                status: alloc.status,
                allocatedAmount: alloc.allocatedAmount,
                recoveredAmount: alloc.recoveredAmount,
                remainingAmount: alloc.remainingAmount,
              },
              AccountingMath.from(rec.recoveryAmount)
            );
            allocationRestorePlan.push({ allocation: alloc, transition });
          }
        }

        // Reverse GL journal (or verify OPEN FiscalPeriod for prior-balance-only PAYABLE with null journal)
        let reversalJournalEntryId: string | null = null;
        let reversalVoucherNumber: string | null = null;

        if (current.journalEntryId) {
          const reversed = await JournalService.reverseJournal(
            actor,
            current.journalEntryId,
            `Final Settlement ${current.settlementNumber} reversal: ${trimmedReason}`,
            correlationId,
            tx,
            createTrustedInternalJournalContext('FINAL_SETTLEMENT')
          );
          reversalJournalEntryId = reversed.reversal.id;
          reversalVoucherNumber = reversed.reversal.voucherNumber;
        } else {
          if (!isPriorBalanceOnlyPayableSettlement(current)) {
            throw new FinalSettlementServiceError(
              `Cannot reverse final settlement '${current.settlementNumber}': posted settlement is missing its linked journalEntryId.`,
              409,
              'FINAL_SETTLEMENT_MISSING_JOURNAL_FOR_REVERSAL'
            );
          }

          if ((current.advanceRecoveries || []).length > 0) {
            throw new FinalSettlementServiceError(
              `Cannot reverse prior-balance-only final settlement '${current.settlementNumber}' without a journal entry while advance recovery rows are attached.`,
              409,
              'FINAL_SETTLEMENT_INVALID_NO_JOURNAL_ADVANCE_RECOVERIES'
            );
          }

          const companyTimezone = await WorkPolicyService.resolveCompanyTimezone(companyId, tx);
          const reversalDate = parseCalendarDate(
            getLocalCalendarDateStr(companyTimezone, new Date()),
            'reversalDate'
          ).startOfDayUtc;
          await JournalService.validateFiscalPeriodForDate(companyId, reversalDate, null, tx);
        }

        // Restore EmployeeAdvanceAllocation balances & status atomically inside the same tx
        const restoredAllocationIds: string[] = [];
        for (const { allocation, transition } of allocationRestorePlan) {
          const allocUpdate = await tx.employeeAdvanceAllocation.updateMany({
            where: {
              id: allocation.id,
              companyId,
              status: allocation.status,
              recoveredAmount: allocation.recoveredAmount,
              remainingAmount: allocation.remainingAmount,
            },
            data: {
              status: transition.nextStatus,
              recoveredAmount: transition.nextRecoveredAmount,
              remainingAmount: transition.nextRemainingAmount,
            },
          });
          if (allocUpdate.count !== 1) {
            throw new FinalSettlementServiceError(
              `Employee advance allocation '${allocation.id}' changed concurrently during Final Settlement reversal.`,
              409,
              'CONCURRENT_ADVANCE_ALLOCATION_MODIFICATION'
            );
          }
          restoredAllocationIds.push(allocation.id);
        }

        // Atomic conditional status transition (POSTED -> REVERSED)
        const reversedAt = new Date();
        const updateResult = await tx.finalSettlement.updateMany({
          where: {
            id: current.id,
            companyId,
            status: FinalSettlementStatus.POSTED,
          },
          data: {
            status: FinalSettlementStatus.REVERSED,
            reversalJournalEntryId,
            reversedByUserId: userId,
            reversedAt,
            reversalReason: trimmedReason,
          },
        });

        if (updateResult.count !== 1) {
          throw new FinalSettlementServiceError(
            'Final settlement status changed concurrently before reversal completed.',
            409,
            'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION'
          );
        }

        await AuditService.log(
          {
            companyId,
            userId,
            action: 'FINAL_SETTLEMENT_REVERSED',
            entity: 'FinalSettlement',
            entityId: current.id,
            severity: 'WARN',
            correlationId,
            details: {
              settlementNumber: current.settlementNumber,
              employeeId: current.employeeId,
              originalPostedByUserId: current.postedByUserId,
              reversedByUserId: userId,
              originalJournalEntryId: current.journalEntryId ?? null,
              reversalJournalEntryId,
              reversalVoucherNumber,
              reversalReason: trimmedReason,
              advanceAllocationsRestored: restoredAllocationIds,
            },
          },
          tx
        );

        const fresh = await tx.finalSettlement.findFirst({
          where: { id: current.id, companyId },
          include: SETTLEMENT_DETAIL_INCLUDE,
        });

        return mapFinalSettlementToDetail(fresh, [], { redactFinancials: false });
      });
    });
  }

  /**
   * Lists linked Final Settlement payout PaymentVouchers and summarizes paid, reserved,
   * and remaining payable amounts (Phase 5E-C2-C2).
   * Strictly enforces company isolation, branch read scope, and BRANCH_ADMIN financial redaction.
   */
  static async listPayouts(
    actor: AuthUser,
    settlementId: string
  ): Promise<FinalSettlementPayoutsResponse> {
    const { companyId } = await this.assertPermission(
      actor,
      'VIEW',
      'view final settlement payouts'
    );

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const settlement = await prisma.finalSettlement.findFirst({
      where: { id: settlementId, companyId },
      select: {
        id: true,
        settlementNumber: true,
        employeeId: true,
        branchId: true,
        status: true,
        outcome: true,
        currency: true,
        postingDate: true,
        employeePayableLedgerId: true,
        netPayableAmount: true,
        settledPaidAmount: true,
        employee: { select: { branchId: true } },
      },
    });

    if (!settlement) {
      throw new FinalSettlementServiceError(
        `Final settlement '${settlementId}' was not found in this company.`,
        404,
        'FINAL_SETTLEMENT_NOT_FOUND'
      );
    }

    const recordBranchId = settlement.branchId ?? settlement.employee?.branchId ?? null;
    BranchScopePolicy.assertCanAccessRecordBranch(actor, recordBranchId, {
      action: 'READ',
    });

    const postingDateStr = settlement.postingDate
      ? settlement.postingDate instanceof Date
        ? settlement.postingDate.toISOString().split('T')[0]
        : String(settlement.postingDate).slice(0, 10)
      : null;

    if (shouldRedactFinalSettlementFinancials(actor)) {
      return {
        settlementId: settlement.id,
        settlementNumber: settlement.settlementNumber,
        employeeId: settlement.employeeId,
        status: settlement.status,
        outcome: settlement.outcome,
        currency: settlement.currency,
        postingDate: postingDateStr,
        employeePayableLedgerId: null,
        netPayableAmount: null,
        settledPaidAmount: null,
        reservedPayoutAmount: null,
        remainingPayableAmount: null,
        payouts: [],
        financialRedacted: true,
      };
    }

    const payouts = await PaymentVoucherService.listPaymentVouchers(companyId, {
      finalSettlementId: settlement.id,
    });

    const netPayable = AccountingMath.from(settlement.netPayableAmount ?? 0).toDecimalPlaces(4);
    const settledPaid = AccountingMath.from(settlement.settledPaidAmount ?? 0).toDecimalPlaces(4);
    const reservedAmount = payouts
      .filter((p) => p.status === 'DRAFT' || p.status === 'APPROVED')
      .reduce((acc, p) => acc.plus(AccountingMath.from(p.amount ?? 0)), new Decimal(0))
      .toDecimalPlaces(4);
    const remainingUnreserved = Decimal.max(
      new Decimal(0),
      netPayable.minus(settledPaid).minus(reservedAmount)
    ).toDecimalPlaces(4);

    return {
      settlementId: settlement.id,
      settlementNumber: settlement.settlementNumber,
      employeeId: settlement.employeeId,
      status: settlement.status,
      outcome: settlement.outcome,
      currency: settlement.currency,
      postingDate: postingDateStr,
      employeePayableLedgerId: settlement.employeePayableLedgerId ?? null,
      netPayableAmount: AccountingMath.format(netPayable),
      settledPaidAmount: AccountingMath.format(settledPaid),
      reservedPayoutAmount: AccountingMath.format(reservedAmount),
      remainingPayableAmount: AccountingMath.format(remainingUnreserved),
      payouts,
      financialRedacted: false,
    };
  }

  /**
   * Creates a DRAFT SALARY_EMPLOYEE PaymentVoucher linked to a PAYABLE + POSTED FinalSettlement
   * (Phase 5E-C2-C2). All validation, reservation, lock ordering, and numbering guards live
   * inside PaymentVoucherService.createPaymentVoucher as the single source of truth.
   */
  static async createPayout(
    actor: AuthUser,
    settlementId: string,
    input: CreateFinalSettlementPayoutRequest,
    correlationId?: string
  ): Promise<PaymentVoucherItem> {
    const { companyId } = await this.assertPermission(
      actor,
      'EDIT',
      'create a final settlement payout'
    );
    BranchScopePolicy.assertCompanyWideOnly(actor, 'create final settlement payouts');

    const identity = resolveVerifiedActorIdentity(actor, 'create a final settlement payout');
    const canCreateVoucher = await PermissionService.hasPermission(
      companyId,
      identity.role,
      'PAYMENT_VOUCHER',
      'CREATE'
    );
    if (!canCreateVoucher) {
      throw new FinalSettlementServiceError(
        'Permission denied: PAYMENT_VOUCHER:CREATE is required to create a final settlement payout.',
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }

    if (!isCanonicalUuid(settlementId)) {
      throw new FinalSettlementServiceError(
        'Invalid final settlement id: canonical UUID required.',
        400,
        'INVALID_UUID'
      );
    }

    const settlement = await prisma.finalSettlement.findFirst({
      where: { id: settlementId, companyId },
      select: {
        id: true,
        settlementNumber: true,
        employeeId: true,
        status: true,
        outcome: true,
        employeePayableLedgerId: true,
        employee: { select: { fullName: true } },
      },
    });

    if (!settlement) {
      throw new FinalSettlementServiceError(
        `Final settlement '${settlementId}' was not found in this company.`,
        404,
        'FINAL_SETTLEMENT_NOT_FOUND'
      );
    }

    if (input.employeeId && input.employeeId !== settlement.employeeId) {
      throw new FinalSettlementServiceError(
        `Requested employeeId does not match Final Settlement '${settlement.settlementNumber}'.`,
        400,
        'FINAL_SETTLEMENT_EMPLOYEE_MISMATCH'
      );
    }

    if (settlement.outcome !== FinalSettlementOutcome.PAYABLE) {
      throw new FinalSettlementServiceError(
        `Only PAYABLE Final Settlements can receive payout vouchers (current outcome: ${settlement.outcome}).`,
        409,
        'FINAL_SETTLEMENT_NOT_PAYABLE'
      );
    }

    if (settlement.status !== FinalSettlementStatus.POSTED) {
      throw new FinalSettlementServiceError(
        `Only POSTED Final Settlements can receive payout vouchers (current status: ${settlement.status}).`,
        409,
        'FINAL_SETTLEMENT_INVALID_STATUS'
      );
    }

    const effectivePaidToLedgerId = input.paidToLedgerId ?? settlement.employeePayableLedgerId;
    if (!effectivePaidToLedgerId) {
      throw new FinalSettlementServiceError(
        `Final Settlement '${settlement.settlementNumber}' is missing an employeePayableLedgerId.`,
        409,
        'FINAL_SETTLEMENT_LEDGER_MISSING'
      );
    }

    return PaymentVoucherService.createPaymentVoucher(
      actor,
      {
        voucherDate: input.voucherDate,
        category: 'SALARY_EMPLOYEE',
        payeeName: input.payeeName ?? settlement.employee?.fullName ?? null,
        paidToLedgerId: effectivePaidToLedgerId,
        advanceLedgerId: null,
        bankAccountId: input.bankAccountId ?? null,
        paymentFromLedgerId: input.paymentFromLedgerId ?? null,
        amount: input.amount,
        paymentMethod: input.paymentMethod,
        referenceNumber: input.referenceNumber ?? null,
        narration: input.narration,
        idempotencyKey: input.idempotencyKey ?? null,
        finalSettlementId: settlement.id,
      },
      correlationId
    );
  }
}
