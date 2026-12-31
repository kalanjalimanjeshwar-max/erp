import { FinalSettlementOutcome, FinalSettlementStatus } from '@prisma/client';
import { prisma } from '../db/client.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import {
  AuthUser,
  CalculateFinalSettlementRequest,
  CreateFinalSettlementRequest,
  FinalSettlementDetail,
  FinalSettlementItem,
} from '../../shared/types.js';
import { AuditService } from './audit.service.js';
import { PermissionService } from './permission.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import {
  FinalSettlementCalculationService,
  SelectedAdvanceRecoveryInput,
} from './final-settlement-calculation.service.js';
import { BranchScopePolicy } from '../security/branch-scope.policy.js';
import {
  CANCELLABLE_FINAL_SETTLEMENT_STATUSES,
  FinalSettlementSafetyError,
  RECALCULATABLE_FINAL_SETTLEMENT_STATUSES,
  assertCanApproveFinalSettlementAccounts,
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
        // Level 2: Employee FOR UPDATE
        await acquireEmployeeUpdateLockSafely(tx, prisma, companyId, lookup.employeeId);
        // Level 3: FinalSettlement FOR UPDATE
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
}
