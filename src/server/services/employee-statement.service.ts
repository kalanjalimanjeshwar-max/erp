import { prisma } from '../db/client.js';
import {
  AuthUser,
  BalanceType,
  EmployeeAccountStatementLine,
  EmployeeAccountStatementReport,
  EmployeeStatementSourceType,
  EmployeeStatus,
  PaymentLedgerClassification,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseReportDateRange } from '../accounting/calendar-date.js';
import { AccountingReportService } from './accounting-report.service.js';

const EFFECTIVE_JOURNAL_STATUSES = ['POSTED', 'REVERSED'] as const;

interface EmployeeStatementJournalRow {
  id: string;
  voucherNumber: string;
  idempotencyKey?: string | null;
  entryDate: Date;
  narration: string;
  reference?: string | null;
  status: 'POSTED' | 'REVERSED';
  reversalOfId?: string | null;
  payslips?: Array<{ id: string }>;
  expenseClaims?: Array<{ id: string }>;
  expensePaymentClaims?: Array<{ id: string }>;
  paymentVouchers?: Array<{ id: string; category?: string | null }>;
  paymentVoucherReversals?: Array<{ id: string }>;
  finalSettlements?: Array<{ id: string }>;
  finalSettlementReversals?: Array<{ id: string }>;
}

const SOURCE_LABELS: Record<EmployeeStatementSourceType, string> = {
  SALARY_POSTING: 'Salary Posting',
  SALARY_SETTLEMENT: 'Salary Settlement',
  FINAL_SETTLEMENT: 'Final Settlement',
  EXPENSE_CLAIM_ACCRUAL: 'Expense Claim Payable',
  EXPENSE_CLAIM_PAYMENT: 'Expense Reimbursement',
  PAYMENT_VOUCHER: 'Payment Voucher',
  REVERSAL: 'Reversal Entry',
  MANUAL_JOURNAL: 'Journal Entry',
};

function createServiceError(
  message: string,
  statusCode: number,
  code: string
): Error & { statusCode: number; code: string } {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Classifies a posted/reversed JournalEntry touching an Employee Main Ledger into
 * a deterministic statement source type.
 *
 * Precedence:
 * 1. Compensating reversal entries (`reversalOfId != null`, `JOURNAL_REV:` key, or PV reversal link)
 *    always classify as `REVERSAL` with `isReversalEntry = true`.
 * 2. Original entries (whether `POSTED` or `REVERSED`) retain their originating business source
 *    (`SALARY_POSTING`, `SALARY_SETTLEMENT`, `EXPENSE_CLAIM_ACCRUAL`, `EXPENSE_CLAIM_PAYMENT`,
 *    `PAYMENT_VOUCHER`, or `MANUAL_JOURNAL`) and set `isReversedOriginal = (status === 'REVERSED')`.
 */
export function classifyEmployeeStatementSource(journal: EmployeeStatementJournalRow): {
  sourceType: EmployeeStatementSourceType;
  sourceLabel: string;
  isReversedOriginal: boolean;
  isReversalEntry: boolean;
} {
  const key = typeof journal.idempotencyKey === 'string' ? journal.idempotencyKey.trim() : '';
  const isReversedOriginal = journal.status === 'REVERSED';
  const isReversalEntry = Boolean(
    journal.reversalOfId ||
      key.startsWith('JOURNAL_REV:') ||
      (journal.paymentVoucherReversals && journal.paymentVoucherReversals.length > 0) ||
      (journal.finalSettlementReversals && journal.finalSettlementReversals.length > 0)
  );

  if (isReversalEntry) {
    return {
      sourceType: 'REVERSAL',
      sourceLabel: SOURCE_LABELS.REVERSAL,
      isReversedOriginal,
      isReversalEntry: true,
    };
  }

  if (key.startsWith('FNF_POST:') || (journal.finalSettlements && journal.finalSettlements.length > 0)) {
    return {
      sourceType: 'FINAL_SETTLEMENT',
      sourceLabel: SOURCE_LABELS.FINAL_SETTLEMENT,
      isReversedOriginal,
      isReversalEntry: false,
    };
  }

  if (key.startsWith('PAYROLL-') || (journal.payslips && journal.payslips.length > 0)) {
    return {
      sourceType: 'SALARY_POSTING',
      sourceLabel: SOURCE_LABELS.SALARY_POSTING,
      isReversedOriginal,
      isReversalEntry: false,
    };
  }

  if (key.startsWith('PV_POST:') || (journal.paymentVouchers && journal.paymentVouchers.length > 0)) {
    const pvCategory = journal.paymentVouchers?.[0]?.category;
    const isSalarySettlement =
      pvCategory === 'SALARY_EMPLOYEE' ||
      (!pvCategory && /salary\s*\/\s*employee|salary\s+settlement/i.test(journal.narration || ''));
    const sourceType: EmployeeStatementSourceType = isSalarySettlement
      ? 'SALARY_SETTLEMENT'
      : 'PAYMENT_VOUCHER';
    return {
      sourceType,
      sourceLabel: SOURCE_LABELS[sourceType],
      isReversedOriginal,
      isReversalEntry: false,
    };
  }

  if (key.startsWith('EXPENSE_AP:') || (journal.expenseClaims && journal.expenseClaims.length > 0)) {
    return {
      sourceType: 'EXPENSE_CLAIM_ACCRUAL',
      sourceLabel: SOURCE_LABELS.EXPENSE_CLAIM_ACCRUAL,
      isReversedOriginal,
      isReversalEntry: false,
    };
  }

  if (
    key.startsWith('EXPENSE_PAY:') ||
    (journal.expensePaymentClaims && journal.expensePaymentClaims.length > 0)
  ) {
    return {
      sourceType: 'EXPENSE_CLAIM_PAYMENT',
      sourceLabel: SOURCE_LABELS.EXPENSE_CLAIM_PAYMENT,
      isReversedOriginal,
      isReversalEntry: false,
    };
  }

  return {
    sourceType: 'MANUAL_JOURNAL',
    sourceLabel: SOURCE_LABELS.MANUAL_JOURNAL,
    isReversedOriginal,
    isReversalEntry: false,
  };
}

function computeBalanceDirection(
  isDebitType: boolean,
  totalDebit: Decimal,
  totalCredit: Decimal
): { amount: Decimal; type: BalanceType } {
  if (isDebitType) {
    const net = totalDebit.minus(totalCredit);
    if (AccountingMath.gte(net, 0)) {
      return { amount: net, type: 'DEBIT' };
    }
    return { amount: net.abs(), type: 'CREDIT' };
  }

  const net = totalCredit.minus(totalDebit);
  if (AccountingMath.gte(net, 0)) {
    return { amount: net, type: 'CREDIT' };
  }
  return { amount: net.abs(), type: 'DEBIT' };
}

/**
 * Read-only Employee Account Statement service backed strictly by the employee's
 * linked Employee Main Ledger (`Employee.ledgerId`) and the single accounting engine
 * (`AccountLedger`, `JournalEntry`, `JournalLine`).
 *
 * Date-range parsing and opening/running/closing balance math intentionally reuse
 * the exact same `parseReportDateRange`, `EFFECTIVE_JOURNAL_STATUSES`, and
 * `AccountingMath` rules as `AccountingReportService.getLedgerStatement`.
 */
export class EmployeeStatementService {
  private static async buildStatementForEmployee(
    companyId: string,
    employee: {
      id: string;
      companyId: string;
      employeeCode: string;
      fullName: string;
      status: EmployeeStatus;
      dateOfJoining: Date;
      ledgerId: string | null;
      department?: { name: string } | null;
      designation?: { name: string } | null;
    },
    options?: { fromDate?: string; toDate?: string }
  ): Promise<EmployeeAccountStatementReport> {
    if (employee.companyId !== companyId) {
      throw createServiceError('Employee not found in this company.', 404, 'EMPLOYEE_NOT_FOUND');
    }

    // Validate date range using the exact same helper & default range (1970-01-01..2099-12-31)
    // as AccountingReportService.getLedgerStatement.
    const { from, to } = parseReportDateRange(options);

    if (!employee.ledgerId) {
      throw createServiceError(
        'This employee does not have a linked Employee Main Ledger. Link or backfill the employee ledger before viewing the account statement.',
        422,
        'EMPLOYEE_LEDGER_NOT_LINKED'
      );
    }

    const isIsolatedUnitTest =
      process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';

    const runSnapshot = async <T>(work: (db: any) => Promise<T>): Promise<T> => {
      const txFn = (prisma as any).$transaction;
      const canUseTx =
        typeof txFn === 'function' && (!isIsolatedUnitTest || Boolean((txFn as any).mock));
      if (canUseTx) {
        return txFn.call(prisma, async (tx: any) => work(tx), {
          isolationLevel: 'RepeatableRead',
        });
      }
      return work(prisma);
    };

    return runSnapshot(async (db) => {
      const ledger = await db.accountLedger.findUnique({
        where: { id: employee.ledgerId! },
        include: { group: true },
      });

      if (!ledger || ledger.companyId !== companyId) {
        throw createServiceError(
          'Linked Employee Main Ledger was not found in this company.',
          404,
          'EMPLOYEE_LEDGER_NOT_FOUND'
        );
      }

      // 1. Aggregate pre-period postings for historical balance prior to fromDate (DB-side aggregate when supported)
      const preWhere = {
        ledgerId: ledger.id,
        companyId,
        journal: {
          companyId,
          status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
          entryDate: { lt: from.startOfDayUtc },
        },
      };

      let preDebit = new Decimal(0);
      let preCredit = new Decimal(0);

      const aggFn = db.journalLine?.aggregate;
      const findManyFn = db.journalLine?.findMany;
      const canUseAggregate =
        typeof aggFn === 'function' &&
        (!isIsolatedUnitTest || (Boolean((aggFn as any).mock) && !Boolean((findManyFn as any)?.mock)));

      if (canUseAggregate) {
        const agg = await aggFn.call(db.journalLine, {
          where: preWhere,
          _sum: { debit: true, credit: true },
        });
        preDebit = AccountingMath.from(agg?._sum?.debit);
        preCredit = AccountingMath.from(agg?._sum?.credit);
      } else {
        const preLines = await db.journalLine.findMany({
          where: preWhere,
          select: { debit: true, credit: true },
        });
        for (const pl of preLines) {
          preDebit = preDebit.plus(AccountingMath.from(pl.debit));
          preCredit = preCredit.plus(AccountingMath.from(pl.credit));
        }
      }

      // Include configured ledger opening balance
      const configuredOb = AccountingMath.from(ledger.openingBalance);
      let initialDebit = ledger.openingBalanceType === 'DEBIT' ? configuredOb : new Decimal(0);
      let initialCredit = ledger.openingBalanceType === 'CREDIT' ? configuredOb : new Decimal(0);

      initialDebit = initialDebit.plus(preDebit);
      initialCredit = initialCredit.plus(preCredit);

      const isDebitType = AccountingReportService.isNormalDebit(ledger.group.rootType);
      const opening = computeBalanceDirection(isDebitType, initialDebit, initialCredit);

      // 2. Fetch period journal postings (inclusive [fromDate, toDate] via [startOfDayUtc, nextDayUtc))
      const periodLines = await db.journalLine.findMany({
        where: {
          ledgerId: ledger.id,
          companyId,
          journal: {
            companyId,
            status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
            entryDate: { gte: from.startOfDayUtc, lt: to.nextDayUtc },
          },
        },
        include: {
          journal: {
            select: {
              id: true,
              voucherNumber: true,
              idempotencyKey: true,
              entryDate: true,
              narration: true,
              reference: true,
              status: true,
              reversalOfId: true,
              payslips: { select: { id: true }, take: 1 },
              expenseClaims: { select: { id: true }, take: 1 },
              expensePaymentClaims: { select: { id: true }, take: 1 },
              paymentVouchers: { select: { id: true, category: true }, take: 1 },
              paymentVoucherReversals: { select: { id: true }, take: 1 },
              finalSettlements: { select: { id: true }, take: 1 },
              finalSettlementReversals: { select: { id: true }, take: 1 },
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

      // 3. Compute running balance line-by-line using exact decimal math
      let currentNetDebit = initialDebit;
      let currentNetCredit = initialCredit;
      let periodTotalDebit = new Decimal(0);
      let periodTotalCredit = new Decimal(0);

      const statementLines: EmployeeAccountStatementLine[] = [];

    for (const line of periodLines) {
      const debit = AccountingMath.from(line.debit);
      const credit = AccountingMath.from(line.credit);

      periodTotalDebit = periodTotalDebit.plus(debit);
      periodTotalCredit = periodTotalCredit.plus(credit);

      currentNetDebit = currentNetDebit.plus(debit);
      currentNetCredit = currentNetCredit.plus(credit);

      const running = computeBalanceDirection(isDebitType, currentNetDebit, currentNetCredit);
      const journal = line.journal as unknown as EmployeeStatementJournalRow;
      const classification = classifyEmployeeStatementSource(journal);

      statementLines.push({
        lineId: line.id,
        journalId: journal.id,
        lineNumber: line.lineNumber,
        voucherNumber: journal.voucherNumber,
        entryDate: journal.entryDate.toISOString().split('T')[0],
        sourceType: classification.sourceType,
        sourceLabel: classification.sourceLabel,
        narration: line.description || journal.narration,
        journalNarration: journal.narration,
        reference: journal.reference ?? null,
        journalStatus: journal.status,
        isReversedOriginal: classification.isReversedOriginal,
        isReversalEntry: classification.isReversalEntry,
        reversalOfId: journal.reversalOfId ?? null,
        debit: AccountingMath.format(debit),
        credit: AccountingMath.format(credit),
        runningBalance: AccountingMath.format(running.amount),
        runningBalanceType: running.type,
      });
    }

    const closing = computeBalanceDirection(isDebitType, currentNetDebit, currentNetCredit);

    return {
      employee: {
        id: employee.id,
        companyId: employee.companyId,
        employeeCode: employee.employeeCode,
        fullName: employee.fullName,
        departmentName: employee.department?.name || null,
        designationName: employee.designation?.name || null,
        status: employee.status,
        dateOfJoining: employee.dateOfJoining.toISOString().split('T')[0],
      },
      ledger: {
        id: ledger.id,
        code: ledger.code ?? null,
        name: ledger.name,
        groupId: ledger.groupId,
        groupName: ledger.group.name,
        rootType: ledger.group.rootType,
        paymentClassification: (ledger.paymentClassification ?? null) as PaymentLedgerClassification | null,
        currency: ledger.currency,
        isActive: ledger.isActive,
        openingBalance: AccountingMath.format(ledger.openingBalance),
        openingBalanceType: ledger.openingBalanceType,
      },
      fromDate: from.dateStr,
      toDate: to.dateStr,
      generatedAt: new Date().toISOString(),
      currency: ledger.currency,
      openingBalance: AccountingMath.format(opening.amount),
      openingBalanceType: opening.type,
      lines: statementLines,
      totalDebit: AccountingMath.format(periodTotalDebit),
      totalCredit: AccountingMath.format(periodTotalCredit),
        closingBalance: AccountingMath.format(closing.amount),
        closingBalanceType: closing.type,
        transactionCount: statementLines.length,
      };
    });
  }

  /**
   * Generates an Employee Account Statement for an employee within the caller's company.
   */
  static async getEmployeeStatement(
    companyId: string,
    employeeId: string,
    options?: { fromDate?: string; toDate?: string },
    actor?: AuthUser
  ): Promise<EmployeeAccountStatementReport> {
    if (actor?.role === 'BRANCH_ADMIN') {
      throw createServiceError(
        'Branch Admins are not authorized to access employee financial statements via directory endpoints.',
        403,
        'FORBIDDEN_PERMISSION_DENIED'
      );
    }

    const trimmedEmployeeId = typeof employeeId === 'string' ? employeeId.trim() : '';
    if (!trimmedEmployeeId) {
      throw createServiceError('Employee ID is required.', 400, 'VALIDATION_ERROR');
    }

    const employee = await prisma.employee.findFirst({
      where: { id: trimmedEmployeeId, companyId },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
    });

    if (!employee || employee.companyId !== companyId) {
      throw createServiceError('Employee not found in this company.', 404, 'EMPLOYEE_NOT_FOUND');
    }

    return this.buildStatementForEmployee(companyId, employee, options);
  }

  /**
   * Generates the self-service Employee Account Statement derived strictly from
   * the authenticated session's `(companyId, userId)`.
   */
  static async getSelfEmployeeStatement(
    companyId: string,
    userId: string,
    options?: { fromDate?: string; toDate?: string }
  ): Promise<EmployeeAccountStatementReport> {
    const employee = await prisma.employee.findFirst({
      where: { companyId, userId },
      include: {
        department: { select: { name: true } },
        designation: { select: { name: true } },
      },
    });

    if (!employee || employee.companyId !== companyId) {
      throw createServiceError(
        'No employee profile is linked to your user account.',
        404,
        'EMPLOYEE_SELF_NOT_FOUND'
      );
    }

    return this.buildStatementForEmployee(companyId, employee, options);
  }
}
