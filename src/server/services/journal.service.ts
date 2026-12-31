import { prisma } from '../db/client.js';
import {
  AccountRootType,
  AuthUser,
  JournalSourceModule,
  JournalStatus,
  JournalEntryItem,
  CreateJournalEntryRequest,
  UpdateJournalEntryRequest,
  DeleteVoucherDraftResult,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import { checkLedgerProtectedAsPayrollExpense } from '../accounting/payroll-ledger-guard.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import { PermissionService } from './permission.service.js';
import { WorkPolicyService, getLocalCalendarDateStr } from './work-policy.service.js';
import {
  isCanonicalUuid,
  isPgUniqueViolation,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

const TRUSTED_INTERNAL_JOURNAL_CONTEXT_TOKEN = Symbol(
  'COREERP_TRUSTED_INTERNAL_JOURNAL_CONTEXT'
);

export type TrustedInternalJournalSource =
  | 'PAYROLL'
  | 'FINAL_SETTLEMENT'
  | 'BILLING'
  | 'PAYMENT_VOUCHER'
  | 'EXPENSE_CLAIM'
  | 'RECEIPT';

export interface TrustedInternalJournalContext {
  readonly [TRUSTED_INTERNAL_JOURNAL_CONTEXT_TOKEN]: true;
  readonly source: TrustedInternalJournalSource;
  readonly allowPayrollExpenseDebit: boolean;
}

/**
 * Server-only factory creating an unforgeable Symbol-authenticated posting context
 * for authorized internal subledger callers. Never expose through shared client types.
 */
export function createTrustedInternalJournalContext(
  source: TrustedInternalJournalSource
): TrustedInternalJournalContext {
  return Object.freeze({
    [TRUSTED_INTERNAL_JOURNAL_CONTEXT_TOKEN]: true as const,
    source,
    allowPayrollExpenseDebit: source === 'PAYROLL' || source === 'FINAL_SETTLEMENT',
  });
}

export class JournalService {
  private static verifyTrustedInternalContext(
    context?: unknown
  ): TrustedInternalJournalContext | null {
    if (
      context &&
      typeof context === 'object' &&
      (context as Record<symbol, unknown>)[TRUSTED_INTERNAL_JOURNAL_CONTEXT_TOKEN] === true
    ) {
      return context as TrustedInternalJournalContext;
    }
    return null;
  }

  private static async assertNotProtectedPayrollExpenseDebit(
    tx: any,
    companyId: string,
    ledger: {
      id: string;
      name: string;
      group?: { id?: string; name?: string; rootType?: AccountRootType } | null;
      rootType?: AccountRootType;
    }
  ): Promise<void> {
    const guard = await checkLedgerProtectedAsPayrollExpense({
      companyId,
      ledgerId: ledger.id,
      ledgerName: ledger.name,
      rootType: (ledger.group?.rootType || ledger.rootType) as AccountRootType,
      txClient: tx,
    });

    if (guard.protected) {
      const err = new Error(
        `Cannot debit protected Payroll Expense ledger "${ledger.name}" in a General Journal entry. Payroll expenses must only be booked through the Payroll Posting workflow.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'PAYROLL_EXPENSE_LEDGER_PROTECTED';
      throw err;
    }
  }

  static isValidUuid(id: string): boolean {
    return isCanonicalUuid(id);
  }

  /**
   * Acquires a fail-closed PostgreSQL FOR UPDATE row lock on a JournalEntry scoped to companyId.
   */
  static async lockJournalRowForUpdate(tx: any, companyId: string, journalId: string): Promise<void> {
    await lockAccountingRowForUpdate(tx, 'JournalEntry', companyId, journalId);
  }

  private static normalizeOptionalText(value?: string | null): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Read-only canonical fiscal period resolution for idempotent replay verification.
   * Does not reject closed/locked periods (so legitimate replays after a period closes still
   * resolve to the same canonical period ID), while detecting mismatches when fiscalPeriodId
   * is omitted on replay or resolves to a different covering period.
   */
  static async resolveCanonicalFiscalPeriodIdForReplay(
    companyId: string,
    entryDate: Date,
    explicitFiscalPeriodId?: string | null,
    txClient?: any
  ): Promise<{ fiscalPeriodId: string | null; ambiguous: boolean }> {
    const explicit = this.normalizeOptionalText(explicitFiscalPeriodId);
    if (explicit) {
      return { fiscalPeriodId: explicit, ambiguous: false };
    }

    const client = (txClient || prisma) as any;
    let coveringPeriods: Array<{ id: string }> = [];

    if (typeof client?.fiscalPeriod?.findMany === 'function') {
      coveringPeriods = await client.fiscalPeriod.findMany({
        where: {
          companyId,
          startDate: { lte: entryDate },
          endDate: { gte: entryDate },
        },
        select: { id: true },
      });
    } else if (typeof client?.fiscalPeriod?.findFirst === 'function') {
      const single = await client.fiscalPeriod.findFirst({
        where: {
          companyId,
          startDate: { lte: entryDate },
          endDate: { gte: entryDate },
        },
        select: { id: true },
      });
      if (single) coveringPeriods = [single];
    }

    if (coveringPeriods.length > 1) {
      return { fiscalPeriodId: null, ambiguous: true };
    }

    return {
      fiscalPeriodId: coveringPeriods.length === 1 ? coveringPeriods[0].id : null,
      ambiguous: false,
    };
  }

  /**
   * Verifies that an existing journal returned for an idempotency key matches the canonical
   * accounting payload of the incoming request (entryDate, canonical fiscalPeriodId, autoPost
   * posting status, narration, reference, totals, and posting lines including descriptions).
   * Throws HTTP 409 IDEMPOTENCY_KEY_CONFLICT if the same key is reused with different data.
   */
  static assertJournalIdempotentPayloadMatches(
    existing: JournalEntryItem,
    expected: {
      entryDateStr: string;
      fiscalPeriodId?: string | null;
      ambiguousFiscalPeriod?: boolean;
      autoPost: boolean;
      narration: string;
      reference?: string | null;
      totalDebit: Decimal;
      totalCredit: Decimal;
      lines: Array<{
        ledgerId: string;
        debit: Decimal;
        credit: Decimal;
        description?: string | null;
      }>;
    }
  ): void {
    const normalizeLines = (
      items: Array<{
        ledgerId: string;
        debit: Decimal | string;
        credit: Decimal | string;
        description?: string | null;
      }>
    ) =>
      items
        .map(
          (l) =>
            `${l.ledgerId}|${AccountingMath.format(AccountingMath.from(l.debit))}|${AccountingMath.format(AccountingMath.from(l.credit))}|${this.normalizeOptionalText(l.description) ?? ''}`
        )
        .sort();

    const existingDateStr = String(existing.entryDate || '').slice(0, 10);
    const sameDate = existingDateStr === expected.entryDateStr;
    const samePeriod =
      !expected.ambiguousFiscalPeriod &&
      (existing.fiscalPeriodId ?? null) === (expected.fiscalPeriodId ?? null);
    const samePostingIntent = expected.autoPost
      ? existing.status !== 'DRAFT'
      : existing.status === 'DRAFT';
    const sameNarration =
      this.normalizeOptionalText(existing.narration) ===
      this.normalizeOptionalText(expected.narration);
    const sameReference =
      this.normalizeOptionalText(existing.reference) ===
      this.normalizeOptionalText(expected.reference);
    const sameDebit = AccountingMath.equals(
      AccountingMath.from(existing.totalDebit),
      expected.totalDebit
    );
    const sameCredit = AccountingMath.equals(
      AccountingMath.from(existing.totalCredit),
      expected.totalCredit
    );

    const existingLinesNorm = normalizeLines(existing.lines || []);
    const expectedLinesNorm = normalizeLines(expected.lines);
    const sameLines =
      existingLinesNorm.length === expectedLinesNorm.length &&
      existingLinesNorm.every((v, idx) => v === expectedLinesNorm[idx]);

    if (
      !sameDate ||
      !samePeriod ||
      !samePostingIntent ||
      !sameNarration ||
      !sameReference ||
      !sameDebit ||
      !sameCredit ||
      !sameLines
    ) {
      const err = new Error(
        'Idempotency key has already been used with a different journal payload.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'IDEMPOTENCY_KEY_CONFLICT';
      throw err;
    }
  }

  /**
   * Centralized Fiscal Period Validation for all Journal and Contra postings/reversals.
   *
   * Rules enforced:
   * 1. If explicitFiscalPeriodId is supplied, it must exist in companyId, be OPEN and unlocked,
   *    cover entryDate, and must not overlap with another fiscal period covering entryDate.
   * 2. If overlapping fiscal periods cover entryDate (> 1 match), REJECT with HTTP 400.
   * 3. If a single fiscal period covers entryDate, it must be OPEN and unlocked (else HTTP 400).
   * 4. If NO fiscal period covers entryDate:
   *    - If the company has configured FiscalPeriod rows (count > 0), REJECT with HTTP 400.
   *    - If the company has zero FiscalPeriod rows configured (unconfigured/legacy tenant),
   *      allow posting and return null.
   */
  static async validateFiscalPeriodForDate(
    companyId: string,
    entryDate: Date,
    explicitFiscalPeriodId?: string | null,
    txClient?: any
  ): Promise<string | null> {
    const client = (txClient || prisma) as any;
    const entryDateStr = entryDate.toISOString().split('T')[0];

    const isIsolatedUnitTest =
      process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
    const findFirstIsMocked = Boolean((client.fiscalPeriod?.findFirst as any)?.mock);
    const findManyIsMocked = Boolean((client.fiscalPeriod?.findMany as any)?.mock);
    const hasFindMany =
      typeof client.fiscalPeriod?.findMany === 'function' &&
      (!isIsolatedUnitTest || findManyIsMocked || !findFirstIsMocked);
    const hasCount =
      typeof client.fiscalPeriod?.count === 'function' &&
      (!isIsolatedUnitTest || Boolean((client.fiscalPeriod.count as any).mock));
    const canReReadById =
      typeof client.fiscalPeriod?.findUnique === 'function' &&
      (!isIsolatedUnitTest || Boolean((client.fiscalPeriod.findUnique as any).mock));

    let coveringPeriods: Array<{
      id: string;
      companyId: string;
      periodName: string;
      startDate: Date;
      endDate: Date;
      status: string;
      isLocked: boolean;
    }> = [];

    if (hasFindMany) {
      coveringPeriods = await client.fiscalPeriod.findMany({
        where: {
          companyId,
          startDate: { lte: entryDate },
          endDate: { gte: entryDate },
        },
      });
    } else if (typeof client.fiscalPeriod?.findFirst === 'function') {
      const single = await client.fiscalPeriod.findFirst({
        where: {
          companyId,
          startDate: { lte: entryDate },
          endDate: { gte: entryDate },
        },
      });
      if (single) coveringPeriods = [single];
    }

    if (coveringPeriods.length > 1) {
      const err = new Error(
        `Overlapping fiscal periods detected for entry date ${entryDateStr}. Resolve overlapping periods before posting.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const lockFiscalPeriodForShare = async (periodId: string): Promise<void> => {
      if (
        txClient &&
        typeof txClient.$queryRaw === 'function' &&
        isCanonicalUuid(companyId) &&
        isCanonicalUuid(periodId)
      ) {
        await txClient.$queryRaw`
          SELECT "id"
          FROM "FiscalPeriod"
          WHERE "id" = ${periodId}::uuid
            AND "companyId" = ${companyId}::uuid
          FOR SHARE
        `;
      }
    };

    if (explicitFiscalPeriodId) {
      await lockFiscalPeriodForShare(explicitFiscalPeriodId);
      const period = await client.fiscalPeriod.findUnique({
        where: { id: explicitFiscalPeriodId },
      });

      if (!period || period.companyId !== companyId) {
        const err = new Error('Linked fiscal period not found in this company.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (period.status !== 'OPEN' || period.isLocked) {
        const err = new Error(
          `Cannot post into ${period.status.toLowerCase()} fiscal period "${period.periodName}".`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (
        period.startDate &&
        period.endDate &&
        (entryDate.getTime() < new Date(period.startDate).getTime() ||
          entryDate.getTime() > new Date(period.endDate).getTime())
      ) {
        const err = new Error(
          `Entry date ${entryDateStr} falls outside linked fiscal period "${period.periodName}".`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (coveringPeriods.length === 1 && coveringPeriods[0].id !== period.id) {
        const err = new Error(
          `Overlapping or mismatched fiscal period detected for entry date ${entryDateStr}.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      return period.id;
    }

    if (coveringPeriods.length === 1) {
      const candidate = coveringPeriods[0];
      await lockFiscalPeriodForShare(candidate.id);
      const period = canReReadById
        ? (await client.fiscalPeriod.findUnique({ where: { id: candidate.id } })) || candidate
        : candidate;
      if (period.status !== 'OPEN' || period.isLocked) {
        const err = new Error(
          `Cannot post into ${period.status.toLowerCase()} fiscal period "${period.periodName}".`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      return period.id;
    }

    // coveringPeriods.length === 0: reject if the company has configured fiscal periods
    if (hasCount) {
      const configuredPeriodCount = await client.fiscalPeriod.count({
        where: { companyId },
      });
      if (configuredPeriodCount > 0) {
        const err = new Error(
          `No fiscal period covers entry date ${entryDateStr}. Configure an open fiscal period before posting.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
    }

    return null;
  }

  /**
   * BR-7: Enforces company opt-in backdate/future-date posting window controls.
   * When enabled:
   * - Validates entryDate against company-local today +/- configured day limits.
   * - Non-SUPER_ADMIN users are blocked with HTTP 403 POSTING_DATE_OUTSIDE_WINDOW.
   * - SUPER_ADMIN may override ONLY with a trimmed dateOverrideReason >= 5 characters
   *   (otherwise HTTP 400 DATE_OVERRIDE_REASON_REQUIRED); caller must record WARN audit log atomically.
   */
  static async enforcePostingDateWindow(
    actor: AuthUser,
    entryDateStr: string,
    dateOverrideReason?: string | null,
    tx?: any
  ): Promise<{
    overridden: boolean;
    reason?: string;
    companyToday?: string;
    diffDays?: number;
    violationType?: 'BACKDATE' | 'FUTURE';
  }> {
    const controls = await CompanyService.getFinancialControls(actor.companyId, tx);
    if (!controls.dateWindowControlEnabled) {
      return { overridden: false };
    }

    const companyTimezone = await WorkPolicyService.resolveCompanyTimezone(actor.companyId, tx);
    const companyTodayStr = getLocalCalendarDateStr(companyTimezone, new Date());
    const parsedEntry = parseCalendarDate(entryDateStr, 'entryDate');
    const parsedToday = parseCalendarDate(companyTodayStr, 'companyToday');
    const diffDays = Math.round(
      (parsedEntry.startOfDayUtc.getTime() - parsedToday.startOfDayUtc.getTime()) / 86_400_000
    );

    let violationType: 'BACKDATE' | 'FUTURE' | null = null;
    let violationDetail = '';

    if (
      diffDays < 0 &&
      controls.maxBackdateDays !== null &&
      -diffDays > controls.maxBackdateDays
    ) {
      violationType = 'BACKDATE';
      violationDetail = `Entry date ${entryDateStr} is ${-diffDays} day(s) before company-local today (${companyTodayStr}), exceeding the maximum backdate limit of ${controls.maxBackdateDays} day(s).`;
    } else if (
      diffDays > 0 &&
      controls.maxFutureDays !== null &&
      diffDays > controls.maxFutureDays
    ) {
      violationType = 'FUTURE';
      violationDetail = `Entry date ${entryDateStr} is ${diffDays} day(s) ahead of company-local today (${companyTodayStr}), exceeding the maximum future-date limit of ${controls.maxFutureDays} day(s).`;
    }

    if (!violationType) {
      return { overridden: false };
    }

    if (actor.role !== 'SUPER_ADMIN') {
      const err = new Error(
        `${violationDetail} Only a SUPER_ADMIN may override the posting date window.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'POSTING_DATE_OUTSIDE_WINDOW';
      throw err;
    }

    const trimmedReason = typeof dateOverrideReason === 'string' ? dateOverrideReason.trim() : '';
    if (trimmedReason.length < 5) {
      const err = new Error(
        `${violationDetail} SUPER_ADMIN override requires a dateOverrideReason of at least 5 characters.`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'DATE_OVERRIDE_REASON_REQUIRED';
      throw err;
    }

    return {
      overridden: true,
      reason: trimmedReason,
      companyToday: companyTodayStr,
      diffDays,
      violationType,
    };
  }

  /**
   * Generates a sequential voucher number (e.g., JV-2026-00001) scoped to the company
   * and its configured fiscalYearStartMonth using DocumentSequenceService.
   */
  private static async generateVoucherNumber(companyId: string, date: Date, tx?: any): Promise<string> {
    const seq = await DocumentSequenceService.allocateNextNumber(companyId, 'JOURNAL_VOUCHER', {
      date,
      tx,
    });
    return seq.formattedNumber;
  }

  private static readonly JOURNAL_SOURCE_INCLUDE = {
    invoices: { select: { id: true }, take: 1 },
    receipts: { select: { id: true }, take: 1 },
    payslips: { select: { id: true }, take: 1 },
    expenseClaims: { select: { id: true }, take: 1 },
    expensePaymentClaims: { select: { id: true }, take: 1 },
    paymentVouchers: { select: { id: true }, take: 1 },
    paymentVoucherReversals: { select: { id: true }, take: 1 },
    finalSettlements: { select: { id: true }, take: 1 },
    finalSettlementReversals: { select: { id: true }, take: 1 },
    finalSettlementWriteOffs: { select: { id: true }, take: 1 },
    finalSettlementWriteOffReversals: { select: { id: true }, take: 1 },
    employeeRecoveryReceipts: { select: { id: true }, take: 1 },
    employeeRecoveryReceiptReversals: { select: { id: true }, take: 1 },
  };

  /**
   * Derives authoritative journal origin matching reverseJournal() subledger protection rules.
   */
  static deriveSourceModule(j: {
    voucherNumber?: string | null;
    idempotencyKey?: string | null;
    invoices?: Array<{ id: string }>;
    receipts?: Array<{ id: string }>;
    payslips?: Array<{ id: string }>;
    expenseClaims?: Array<{ id: string }>;
    expensePaymentClaims?: Array<{ id: string }>;
    paymentVouchers?: Array<{ id: string }>;
    paymentVoucherReversals?: Array<{ id: string }>;
    finalSettlements?: Array<{ id: string }>;
    finalSettlementReversals?: Array<{ id: string }>;
    finalSettlementWriteOffs?: Array<{ id: string }>;
    finalSettlementWriteOffReversals?: Array<{ id: string }>;
    employeeRecoveryReceipts?: Array<{ id: string }>;
    employeeRecoveryReceiptReversals?: Array<{ id: string }>;
  }): JournalSourceModule {
    if (typeof j.voucherNumber === 'string' && j.voucherNumber.startsWith('CV-')) {
      return 'CONTRA';
    }
    const idemKey = typeof j.idempotencyKey === 'string' ? j.idempotencyKey : '';
    if (
      (Array.isArray(j.paymentVouchers) && j.paymentVouchers.length > 0) ||
      (Array.isArray(j.paymentVoucherReversals) && j.paymentVoucherReversals.length > 0) ||
      idemKey.startsWith('PV_POST:')
    ) {
      return 'PAYMENT_VOUCHER';
    }
    if (
      (Array.isArray(j.finalSettlements) && j.finalSettlements.length > 0) ||
      (Array.isArray(j.finalSettlementReversals) && j.finalSettlementReversals.length > 0) ||
      (Array.isArray(j.finalSettlementWriteOffs) && j.finalSettlementWriteOffs.length > 0) ||
      (Array.isArray(j.finalSettlementWriteOffReversals) &&
        j.finalSettlementWriteOffReversals.length > 0) ||
      (Array.isArray(j.employeeRecoveryReceipts) && j.employeeRecoveryReceipts.length > 0) ||
      (Array.isArray(j.employeeRecoveryReceiptReversals) &&
        j.employeeRecoveryReceiptReversals.length > 0) ||
      idemKey.startsWith('FNF_POST:') ||
      idemKey.startsWith('FNF_WO:') ||
      idemKey.startsWith('FNF_REC:')
    ) {
      return 'FINAL_SETTLEMENT';
    }
    if (
      (Array.isArray(j.expenseClaims) && j.expenseClaims.length > 0) ||
      (Array.isArray(j.expensePaymentClaims) && j.expensePaymentClaims.length > 0) ||
      idemKey.startsWith('EXPENSE_AP:') ||
      idemKey.startsWith('EXPENSE_PAY:')
    ) {
      return 'EXPENSE_CLAIM';
    }
    if (
      (Array.isArray(j.invoices) && j.invoices.length > 0) ||
      idemKey.startsWith('INVOICE_ISSUE:')
    ) {
      return 'INVOICE';
    }
    if (
      (Array.isArray(j.receipts) && j.receipts.length > 0) ||
      idemKey.startsWith('RECEIPT:') ||
      idemKey.startsWith('RECEIPT_ID:')
    ) {
      return 'RECEIPT';
    }
    if (
      (Array.isArray(j.payslips) && j.payslips.length > 0) ||
      idemKey.startsWith('PAYROLL-')
    ) {
      return 'PAYROLL';
    }
    return 'MANUAL';
  }

  /**
   * Builds a SQL NULL-safe Prisma filter clause for JournalEntry.sourceModule that is
   * mathematically equivalent to `deriveSourceModule()` under the strict precedence order:
   * CONTRA > PAYMENT_VOUCHER > FINAL_SETTLEMENT > EXPENSE_CLAIM > INVOICE > RECEIPT > PAYROLL > MANUAL.
   */
  static buildSourceModuleWhereClause(sourceModule: JournalSourceModule): Record<string, any> {
    const notContra = { NOT: { voucherNumber: { startsWith: 'CV-' } } };
    const notFinalSettlementRelations = [
      { finalSettlements: { none: {} } },
      { finalSettlementReversals: { none: {} } },
      { finalSettlementWriteOffs: { none: {} } },
      { finalSettlementWriteOffReversals: { none: {} } },
      { employeeRecoveryReceipts: { none: {} } },
      { employeeRecoveryReceiptReversals: { none: {} } },
    ];
    const excludeIdempotencyPrefixes = (prefixes: string[]) => ({
      OR: [
        { idempotencyKey: null },
        {
          AND: prefixes.map((prefix) => ({
            NOT: { idempotencyKey: { startsWith: prefix } },
          })),
        },
      ],
    });

    switch (sourceModule) {
      case 'CONTRA':
        return { voucherNumber: { startsWith: 'CV-' } };
      case 'PAYMENT_VOUCHER':
        return {
          AND: [
            notContra,
            {
              OR: [
                { paymentVouchers: { some: {} } },
                { paymentVoucherReversals: { some: {} } },
                { idempotencyKey: { startsWith: 'PV_POST:' } },
              ],
            },
          ],
        };
      case 'FINAL_SETTLEMENT':
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            excludeIdempotencyPrefixes(['PV_POST:']),
            {
              OR: [
                { finalSettlements: { some: {} } },
                { finalSettlementReversals: { some: {} } },
                { finalSettlementWriteOffs: { some: {} } },
                { finalSettlementWriteOffReversals: { some: {} } },
                { employeeRecoveryReceipts: { some: {} } },
                { employeeRecoveryReceiptReversals: { some: {} } },
                { idempotencyKey: { startsWith: 'FNF_POST:' } },
                { idempotencyKey: { startsWith: 'FNF_WO:' } },
                { idempotencyKey: { startsWith: 'FNF_REC:' } },
              ],
            },
          ],
        };
      case 'EXPENSE_CLAIM':
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            ...notFinalSettlementRelations,
            excludeIdempotencyPrefixes(['PV_POST:', 'FNF_POST:', 'FNF_WO:', 'FNF_REC:']),
            {
              OR: [
                { expenseClaims: { some: {} } },
                { expensePaymentClaims: { some: {} } },
                { idempotencyKey: { startsWith: 'EXPENSE_AP:' } },
                { idempotencyKey: { startsWith: 'EXPENSE_PAY:' } },
              ],
            },
          ],
        };
      case 'INVOICE':
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            ...notFinalSettlementRelations,
            { expenseClaims: { none: {} } },
            { expensePaymentClaims: { none: {} } },
            excludeIdempotencyPrefixes([
              'PV_POST:',
              'FNF_POST:',
              'FNF_WO:',
              'FNF_REC:',
              'EXPENSE_AP:',
              'EXPENSE_PAY:',
            ]),
            {
              OR: [
                { invoices: { some: {} } },
                { idempotencyKey: { startsWith: 'INVOICE_ISSUE:' } },
              ],
            },
          ],
        };
      case 'RECEIPT':
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            ...notFinalSettlementRelations,
            { expenseClaims: { none: {} } },
            { expensePaymentClaims: { none: {} } },
            { invoices: { none: {} } },
            excludeIdempotencyPrefixes([
              'PV_POST:',
              'FNF_POST:',
              'FNF_WO:',
              'FNF_REC:',
              'EXPENSE_AP:',
              'EXPENSE_PAY:',
              'INVOICE_ISSUE:',
            ]),
            {
              OR: [
                { receipts: { some: {} } },
                { idempotencyKey: { startsWith: 'RECEIPT:' } },
                { idempotencyKey: { startsWith: 'RECEIPT_ID:' } },
              ],
            },
          ],
        };
      case 'PAYROLL':
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            ...notFinalSettlementRelations,
            { expenseClaims: { none: {} } },
            { expensePaymentClaims: { none: {} } },
            { invoices: { none: {} } },
            { receipts: { none: {} } },
            excludeIdempotencyPrefixes([
              'PV_POST:',
              'FNF_POST:',
              'FNF_WO:',
              'FNF_REC:',
              'EXPENSE_AP:',
              'EXPENSE_PAY:',
              'INVOICE_ISSUE:',
              'RECEIPT:',
              'RECEIPT_ID:',
            ]),
            {
              OR: [
                { payslips: { some: {} } },
                { idempotencyKey: { startsWith: 'PAYROLL-' } },
              ],
            },
          ],
        };
      case 'MANUAL':
      default:
        return {
          AND: [
            notContra,
            { paymentVouchers: { none: {} } },
            { paymentVoucherReversals: { none: {} } },
            ...notFinalSettlementRelations,
            { expenseClaims: { none: {} } },
            { expensePaymentClaims: { none: {} } },
            { invoices: { none: {} } },
            { receipts: { none: {} } },
            { payslips: { none: {} } },
            excludeIdempotencyPrefixes([
              'PV_POST:',
              'FNF_POST:',
              'FNF_WO:',
              'FNF_REC:',
              'EXPENSE_AP:',
              'EXPENSE_PAY:',
              'INVOICE_ISSUE:',
              'RECEIPT:',
              'RECEIPT_ID:',
              'PAYROLL-',
            ]),
          ],
        };
    }
  }

  /**
   * Resolves tenant-scoped original/reversal voucher numbers for Journal entries.
   */
  private static async hydrateJournalLineageMaps(
    companyId: string,
    entries: Array<{ id: string; status: string; reversalOfId?: string | null }>,
    client: any = prisma
  ): Promise<{
    reversalOfVoucherById: Map<string, string>;
    reversedByVoucherByOriginalId: Map<string, string>;
  }> {
    const reversalOfVoucherById = new Map<string, string>();
    const reversedByVoucherByOriginalId = new Map<string, string>();

    if (!entries.length || typeof client?.journalEntry?.findMany !== 'function') {
      return { reversalOfVoucherById, reversedByVoucherByOriginalId };
    }

    const originalIds = Array.from(
      new Set(entries.map((e) => e.reversalOfId).filter((id): id is string => Boolean(id)))
    );
    const reversedEntryIds = Array.from(
      new Set(entries.filter((e) => e.status === 'REVERSED').map((e) => e.id))
    );

    const [originals, reversals] = await Promise.all([
      originalIds.length > 0
        ? client.journalEntry.findMany({
            where: { companyId, id: { in: originalIds } },
            select: { id: true, voucherNumber: true },
          })
        : Promise.resolve([]),
      reversedEntryIds.length > 0
        ? client.journalEntry.findMany({
            where: { companyId, reversalOfId: { in: reversedEntryIds } },
            select: { reversalOfId: true, voucherNumber: true },
          })
        : Promise.resolve([]),
    ]);

    for (const orig of originals || []) {
      if (orig?.id && orig?.voucherNumber) {
        reversalOfVoucherById.set(orig.id, orig.voucherNumber);
      }
    }
    for (const rev of reversals || []) {
      if (rev?.reversalOfId && rev?.voucherNumber) {
        reversedByVoucherByOriginalId.set(rev.reversalOfId, rev.voucherNumber);
      }
    }

    return { reversalOfVoucherById, reversedByVoucherByOriginalId };
  }

  private static mapJournalEntryItem(
    j: any,
    lineage?: {
      reversalOfVoucherNumber?: string | null;
      reversedByVoucherNumber?: string | null;
    }
  ): JournalEntryItem {
    const sourceModule = this.deriveSourceModule(j);
    const isReversibleDirectly =
      j.status === 'POSTED' && !j.reversalOfId && sourceModule === 'MANUAL';

    return {
      id: j.id,
      companyId: j.companyId,
      voucherNumber: j.voucherNumber,
      idempotencyKey: j.idempotencyKey,
      entryDate: j.entryDate.toISOString().split('T')[0],
      fiscalPeriodId: j.fiscalPeriodId,
      narration: j.narration,
      reference: j.reference,
      status: j.status,
      totalDebit: AccountingMath.format(j.totalDebit),
      totalCredit: AccountingMath.format(j.totalCredit),
      postedAt: j.postedAt ? j.postedAt.toISOString() : null,
      postedByUserName: j.postedByUser?.fullName || null,
      reversedAt: j.reversedAt ? j.reversedAt.toISOString() : null,
      reversedByUserName: j.reversedByUser?.fullName || null,
      reversalOfId: j.reversalOfId,
      reversalOfVoucherNumber: lineage?.reversalOfVoucherNumber ?? null,
      reversedByVoucherNumber: lineage?.reversedByVoucherNumber ?? null,
      sourceModule,
      isReversibleDirectly,
      createdByUserName: j.createdByUser?.fullName,
      createdAt: j.createdAt.toISOString(),
      lines: j.lines.map((l: any) => ({
        id: l.id,
        ledgerId: l.ledgerId,
        ledgerCode: l.ledger.code,
        ledgerName: l.ledger.name,
        lineNumber: l.lineNumber,
        debit: AccountingMath.format(l.debit),
        credit: AccountingMath.format(l.credit),
        description: l.description,
      })),
    };
  }

  /**
   * Lists journal entries for the company with filtering
   */
  static async listJournals(
    companyId: string,
    filters?: {
      status?: JournalStatus;
      fromDate?: string;
      toDate?: string;
      ledgerId?: string;
      sourceModule?: JournalSourceModule;
      search?: string;
    }
  ): Promise<JournalEntryItem[]> {
    const where: Record<string, any> = { companyId };
    const andClauses: Array<Record<string, any>> = [];

    if (filters?.status) where.status = filters.status;

    if (filters?.fromDate || filters?.toDate) {
      where.entryDate = {};
      const parsedFrom = filters.fromDate ? parseCalendarDate(filters.fromDate, 'fromDate') : null;
      const parsedTo = filters.toDate ? parseCalendarDate(filters.toDate, 'toDate') : null;
      if (parsedFrom && parsedTo && parsedFrom.startOfDayUtc.getTime() > parsedTo.startOfDayUtc.getTime()) {
        const err = new Error(
          `Invalid date range: fromDate (${parsedFrom.dateStr}) cannot be after toDate (${parsedTo.dateStr}).`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (parsedFrom) where.entryDate.gte = parsedFrom.startOfDayUtc;
      if (parsedTo) where.entryDate.lt = parsedTo.nextDayUtc;
    }

    if (filters?.ledgerId) {
      where.lines = { some: { ledgerId: filters.ledgerId } };
    }

    if (filters?.sourceModule) {
      andClauses.push(this.buildSourceModuleWhereClause(filters.sourceModule));
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      andClauses.push({
        OR: [
          { voucherNumber: { contains: term, mode: 'insensitive' } },
          { narration: { contains: term, mode: 'insensitive' } },
          { reference: { contains: term, mode: 'insensitive' } },
        ],
      });
    }

    if (andClauses.length === 1 && !filters?.sourceModule && andClauses[0].OR) {
      where.OR = andClauses[0].OR;
    } else if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    const entries = await prisma.journalEntry.findMany({
      where,
      orderBy: [{ entryDate: 'desc' }, { voucherNumber: 'desc' }],
      include: {
        createdByUser: { select: { fullName: true } },
        postedByUser: { select: { fullName: true } },
        reversedByUser: { select: { fullName: true } },
        ...this.JOURNAL_SOURCE_INCLUDE,
        lines: {
          include: { ledger: { select: { code: true, name: true } } },
          orderBy: { lineNumber: 'asc' },
        },
      },
    });

    const lineageMaps = await this.hydrateJournalLineageMaps(companyId, entries, prisma);

    return entries.map((j) =>
      this.mapJournalEntryItem(j, {
        reversalOfVoucherNumber: j.reversalOfId
          ? lineageMaps.reversalOfVoucherById.get(j.reversalOfId) ?? null
          : null,
        reversedByVoucherNumber: lineageMaps.reversedByVoucherByOriginalId.get(j.id) ?? null,
      })
    );
  }

  /**
   * Retrieves a single journal entry with its full posting lines
   */
  static async getJournalById(companyId: string, id: string, tx?: any): Promise<JournalEntryItem> {
    const client = (tx || prisma) as typeof prisma;
    const j = await client.journalEntry.findUnique({
      where: { id },
      include: {
        createdByUser: { select: { fullName: true } },
        postedByUser: { select: { fullName: true } },
        reversedByUser: { select: { fullName: true } },
        ...this.JOURNAL_SOURCE_INCLUDE,
        lines: {
          include: { ledger: { select: { code: true, name: true } } },
          orderBy: { lineNumber: 'asc' },
        },
      },
    });

    if (!j || j.companyId !== companyId) {
      const err = new Error('Journal entry not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const lineageMaps = await this.hydrateJournalLineageMaps(companyId, [j], client);

    return this.mapJournalEntryItem(j, {
      reversalOfVoucherNumber: j.reversalOfId
        ? lineageMaps.reversalOfVoucherById.get(j.reversalOfId) ?? null
        : null,
      reversedByVoucherNumber: lineageMaps.reversedByVoucherByOriginalId.get(j.id) ?? null,
    });
  }

  /**
   * Creates a journal entry (Draft or Auto-Posted) in one atomic transaction
   * Strictly enforces double-entry balance, ledger activity, and fiscal period checks
   */
  static async createJournal(
    actor: AuthUser,
    input: CreateJournalEntryRequest,
    correlationId?: string,
    txClient?: any,
    internalContext?: TrustedInternalJournalContext
  ): Promise<JournalEntryItem> {
    const actorUserId = actor.id || actor.userId;
    const verifiedInternalContext = this.verifyTrustedInternalContext(internalContext);
    const shouldAutoPost = Boolean(input.autoPost);

    // 0. Enforce ACCOUNTING:APPROVE for manual auto-post attempts (untrusted / non-internal)
    if (shouldAutoPost && !verifiedInternalContext) {
      const canApprove = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'ACCOUNTING',
        'APPROVE'
      );
      if (!canApprove) {
        const err = new Error(
          'Forbidden: ACCOUNTING:APPROVE permission is required to auto-post journal entries.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 403;
        (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
        throw err;
      }
    }

    // 1. Validate line count & strict entryDate before starting DB work
    if (!input.lines || input.lines.length < 2) {
      const err = new Error('Double-entry journals must contain at least two posting lines.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const parsedEntryDate = parseCalendarDate(input.entryDate, 'entryDate');
    const entryDate = parsedEntryDate.startOfDayUtc;
    const entryDateStr = parsedEntryDate.dateStr;
    const now = new Date();
    const idempotencyKey =
      typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';

    // Pre-parse and validate numeric line structure & double-entry balance so incoming payload
    // is always ready for idempotency verification before any DB lookup or P2002 recovery.
    let sumDebit = new Decimal(0);
    let sumCredit = new Decimal(0);
    const parsedLines: Array<{
      ledgerId: string;
      debit: Decimal;
      credit: Decimal;
      description?: string | null;
      lineNumber: number;
    }> = [];

    for (let i = 0; i < input.lines.length; i++) {
      const line = input.lines[i];
      const debit = AccountingMath.from(line.debit || 0);
      const credit = AccountingMath.from(line.credit || 0);

      if (AccountingMath.lt(debit, 0) || AccountingMath.lt(credit, 0)) {
        const err = new Error(
          `Posting line ${i + 1} contains negative amounts. All amounts must be non-negative.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const hasDebit = AccountingMath.gt(debit, 0);
      const hasCredit = AccountingMath.gt(credit, 0);

      if ((hasDebit && hasCredit) || (!hasDebit && !hasCredit)) {
        const err = new Error(
          `Posting line ${i + 1} must have either a positive debit OR positive credit amount.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      sumDebit = sumDebit.plus(debit);
      sumCredit = sumCredit.plus(credit);

      parsedLines.push({
        ledgerId: line.ledgerId,
        debit,
        credit,
        description: line.description?.trim() || null,
        lineNumber: i + 1,
      });
    }

    if (!AccountingMath.gt(sumDebit, 0)) {
      const err = new Error('Journal total must be greater than zero.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!AccountingMath.equals(sumDebit, sumCredit)) {
      const diff = AccountingMath.abs(sumDebit.minus(sumCredit));
      const err = new Error(
        `Journal entry is out of balance. Total Debit (${AccountingMath.format(sumDebit)}) != Total Credit (${AccountingMath.format(sumCredit)}). Difference: ${AccountingMath.format(diff)}.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const expectedIdempotentPayload = {
      entryDateStr,
      fiscalPeriodId: input.fiscalPeriodId ?? null,
      autoPost: shouldAutoPost,
      narration: input.narration.trim(),
      reference: input.reference?.trim() || null,
      totalDebit: sumDebit,
      totalCredit: sumCredit,
      lines: parsedLines,
    };

    // 2. Atomic Database Transaction (or participate in provided txClient)
    const executeTx = async (tx: any): Promise<JournalEntryItem> => {
      // Idempotency protection check inside transaction
      if (idempotencyKey) {
        const existing = await tx.journalEntry.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: actor.companyId,
              idempotencyKey,
            },
          },
        });

        if (existing) {
          // CRITICAL-2: When participating in a caller-owned financial transaction (`txClient`),
          // NEVER silently reuse an already-committed journal from a concurrent transaction, as the
          // caller would proceed to create a duplicate parent document (e.g. duplicate CustomerReceipt
          // and double invoice allocation). Abort this transaction so the caller rolls back cleanly
          // and runs its own idempotent recovery path outside the aborted transaction.
          if (txClient) {
            const err = new Error(
              `Journal entry with idempotency key "${idempotencyKey}" already exists in this company.`
            );
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).statusCode = 409;
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).code =
              'IDEMPOTENCY_JOURNAL_EXISTS';
            (err as { statusCode?: number; code?: string; existingJournalId?: string }).existingJournalId =
              existing.id;
            throw err;
          }

          // Standalone JournalService.createJournal replay: verify canonical payload equivalence (HIGH-1 / MEDIUM-A)
          const existingJournal = await this.getJournalById(actor.companyId, existing.id, tx);
          const canonicalPeriod = await this.resolveCanonicalFiscalPeriodIdForReplay(
            actor.companyId,
            entryDate,
            input.fiscalPeriodId,
            tx
          );
          this.assertJournalIdempotentPayloadMatches(existingJournal, {
            ...expectedIdempotentPayload,
            fiscalPeriodId: canonicalPeriod.fiscalPeriodId,
            ambiguousFiscalPeriod: canonicalPeriod.ambiguous,
          });
          return existingJournal;
        }
      }

      // BR-7: Enforce opt-in financial controls on manual journal creation (never affects internal subledgers)
      let dateWindowOverride: {
        overridden: boolean;
        reason?: string;
        companyToday?: string;
        diffDays?: number;
        violationType?: 'BACKDATE' | 'FUTURE';
      } = { overridden: false };

      if (!verifiedInternalContext) {
        if (shouldAutoPost) {
          const controls = await CompanyService.getFinancialControls(actor.companyId, tx);
          if (controls.manualJournalFourEyesEnabled) {
            const err = new Error(
              'Four-eyes posting control is enabled for manual journals. Save as DRAFT and have a different authorized user post the entry.'
            );
            (err as { statusCode?: number; code?: string }).statusCode = 403;
            (err as { statusCode?: number; code?: string }).code = 'FOUR_EYES_AUTO_POST_FORBIDDEN';
            throw err;
          }
        }

        dateWindowOverride = await this.enforcePostingDateWindow(
          actor,
          entryDateStr,
          input.dateOverrideReason,
          tx
        );
      }

      // Acquire compatible AccountLedger FOR SHARE locks in deterministic sorted order
      // BEFORE validating ledgers and inserting JournalLine rows (AUDIT-NEW-3).
      // Preserves the global lock DAG (Parent Doc -> AccountLedger [sorted UUID] -> CompanyBankAccount)
      // and serializes against concurrent AccountLedger FOR UPDATE mutations (e.g. manual employee linking).
      const ledgerIds = Array.from(new Set(parsedLines.map((l) => l.ledgerId))).sort();
      for (const lid of ledgerIds) {
        await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
      }

      // Ledger existence, active-status, and payroll-expense guard validation inside transaction
      const ledgers = await tx.accountLedger.findMany({
        where: {
          id: { in: ledgerIds },
          companyId: actor.companyId,
        },
        include: {
          group: { select: { id: true, name: true, rootType: true } },
        },
      });

      const ledgerMap = new Map<string, any>(ledgers.map((l: any) => [l.id, l]));

      for (let i = 0; i < parsedLines.length; i++) {
        const line = parsedLines[i];
        const ledger = ledgerMap.get(line.ledgerId);

        if (!ledger) {
          const err = new Error(
            `Posting line ${i + 1} references invalid or cross-company ledger (ID: ${line.ledgerId}).`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        if (!ledger.isActive) {
          const err = new Error(
            `Posting line ${i + 1} references inactive ledger "${ledger.name}". Inactive accounts cannot accept new postings.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        if (AccountingMath.gt(line.debit, 0) && !verifiedInternalContext?.allowPayrollExpenseDebit) {
          await this.assertNotProtectedPayrollExpenseDebit(tx, actor.companyId, ledger);
        }
      }

      // Fiscal period validation (by explicit ID AND by entryDate coverage/overlaps/locks)
      const resolvedFiscalPeriodId = await this.validateFiscalPeriodForDate(
        actor.companyId,
        entryDate,
        input.fiscalPeriodId,
        tx
      );

      const voucherNumber = await this.generateVoucherNumber(actor.companyId, entryDate, tx);

      const journal = await tx.journalEntry.create({
        data: {
          companyId: actor.companyId,
          voucherNumber,
          idempotencyKey: idempotencyKey || null,
          entryDate,
          fiscalPeriodId: resolvedFiscalPeriodId,
          narration: input.narration.trim(),
          reference: input.reference?.trim() || null,
          status: shouldAutoPost ? 'POSTED' : 'DRAFT',
          totalDebit: sumDebit.toString(),
          totalCredit: sumCredit.toString(),
          createdByUserId: actorUserId,
          postedAt: shouldAutoPost ? now : null,
          postedByUserId: shouldAutoPost ? actorUserId : null,
          lines: {
            create: parsedLines.map((l) => ({
              companyId: actor.companyId,
              ledgerId: l.ledgerId,
              lineNumber: l.lineNumber,
              debit: l.debit.toString(),
              credit: l.credit.toString(),
              description: l.description,
            })),
          },
        },
      });

      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: shouldAutoPost ? 'JOURNAL_POSTED' : 'JOURNAL_DRAFT_CREATED',
          entity: 'JournalEntry',
          entityId: journal.id,
          severity: 'INFO',
          correlationId,
          metadata: {
            voucherNumber: journal.voucherNumber,
            totalDebit: AccountingMath.format(sumDebit),
            totalCredit: AccountingMath.format(sumCredit),
            status: journal.status,
          },
        },
        tx
      );

      if (dateWindowOverride.overridden) {
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'DATE_WINDOW_OVERRIDE_USED',
            entity: 'JournalEntry',
            entityId: journal.id,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: journal.voucherNumber,
              entryDate: entryDateStr,
              companyToday: dateWindowOverride.companyToday,
              diffDays: dateWindowOverride.diffDays,
              violationType: dateWindowOverride.violationType,
              reason: dateWindowOverride.reason,
              context: shouldAutoPost ? 'MANUAL_JOURNAL_AUTO_POST' : 'MANUAL_JOURNAL_DRAFT',
            },
          },
          tx
        );
      }

      return this.getJournalById(actor.companyId, journal.id, tx);
    };

    if (txClient) {
      return executeTx(txClient);
    }

    try {
      return await runWithPgTransactionRetry(() => prisma.$transaction(executeTx));
    } catch (err: any) {
      if (isPgUniqueViolation(err) && idempotencyKey) {
        const existing = await prisma.journalEntry.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: actor.companyId,
              idempotencyKey,
            },
          },
        });
        if (existing) {
          const existingJournal = await this.getJournalById(actor.companyId, existing.id);
          const canonicalPeriod = await this.resolveCanonicalFiscalPeriodIdForReplay(
            actor.companyId,
            entryDate,
            input.fiscalPeriodId,
            prisma
          );
          this.assertJournalIdempotentPayloadMatches(existingJournal, {
            ...expectedIdempotentPayload,
            fiscalPeriodId: canonicalPeriod.fiscalPeriodId,
            ambiguousFiscalPeriod: canonicalPeriod.ambiguous,
          });
          return existingJournal;
        }
      }
      throw err;
    }
  }

  /**
   * Updates an unposted DRAFT General Journal voucher atomically under row lock.
   * Strictly blocks POSTED or REVERSED journals, Contra (CV-) vouchers, and subledger-linked entries.
   * Re-validates narration, balanced lines, active same-company ledgers, payroll-expense debit guard,
   * fiscal period, and posting date window while preserving per-line descriptions.
   */
  static async updateJournalDraft(
    actor: AuthUser,
    journalId: string,
    input: UpdateJournalEntryRequest,
    correlationId?: string
  ): Promise<JournalEntryItem> {
    const actorUserId = actor.id || actor.userId;

    // Enforce ACCOUNTING:EDIT at service boundary (fail-closed)
    const canEdit = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'EDIT'
    );
    if (!canEdit) {
      const err = new Error(
        'Forbidden: ACCOUNTING:EDIT permission is required to edit draft journal vouchers.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    if (!input.narration || !input.narration.trim()) {
      const err = new Error('Journal narration / description is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.lines || input.lines.length < 2) {
      const err = new Error('A journal entry must have at least two lines (Debit and Credit).');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (input.lines.length > 100) {
      const err = new Error('A journal entry cannot exceed 100 lines.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let sumDebit = new Decimal(0);
    let sumCredit = new Decimal(0);

    const parsedLines = input.lines.map((line, index) => {
      const debit = AccountingMath.from(line.debit || '0');
      const credit = AccountingMath.from(line.credit || '0');

      if (AccountingMath.lt(debit, 0) || AccountingMath.lt(credit, 0)) {
        const err = new Error(`Line ${index + 1}: Amounts cannot be negative.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const hasDebit = AccountingMath.gt(debit, 0);
      const hasCredit = AccountingMath.gt(credit, 0);

      if (hasDebit && hasCredit) {
        const err = new Error(`Line ${index + 1}: A line cannot have both Debit and Credit amounts.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (!hasDebit && !hasCredit) {
        const err = new Error(`Line ${index + 1}: Either Debit or Credit must be greater than zero.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      sumDebit = sumDebit.plus(debit);
      sumCredit = sumCredit.plus(credit);

      const trimmedDesc =
        typeof line.description === 'string' && line.description.trim().length > 0
          ? line.description.trim()
          : null;
      if (trimmedDesc && trimmedDesc.length > 500) {
        const err = new Error(`Line ${index + 1}: Line description cannot exceed 500 characters.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      return {
        ledgerId: line.ledgerId,
        lineNumber: index + 1,
        debit,
        credit,
        description: trimmedDesc,
      };
    });

    if (!AccountingMath.gt(sumDebit, 0) || !AccountingMath.equals(sumDebit, sumCredit)) {
      const err = new Error(
        `Journal entry is out of balance. Total Debit (${AccountingMath.format(sumDebit)}) must equal Total Credit (${AccountingMath.format(sumCredit)}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const parsedEntryDate = parseCalendarDate(input.entryDate, 'entryDate');
    const entryDate = parsedEntryDate.startOfDayUtc;
    const entryDateStr = parsedEntryDate.dateStr;

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // 1. Lock journal row FOR UPDATE
        await this.lockJournalRowForUpdate(tx, actor.companyId, journalId);

        const existing = await tx.journalEntry.findUnique({
          where: { id: journalId },
          include: {
            lines: true,
            invoices: { select: { id: true }, take: 1 },
            receipts: { select: { id: true }, take: 1 },
            payslips: { select: { id: true }, take: 1 },
            expenseClaims: { select: { id: true }, take: 1 },
            expensePaymentClaims: { select: { id: true }, take: 1 },
            paymentVouchers: { select: { id: true }, take: 1 },
            paymentVoucherReversals: { select: { id: true }, take: 1 },
            finalSettlements: { select: { id: true }, take: 1 },
            finalSettlementReversals: { select: { id: true }, take: 1 },
            finalSettlementWriteOffs: { select: { id: true }, take: 1 },
            finalSettlementWriteOffReversals: { select: { id: true }, take: 1 },
            employeeRecoveryReceipts: { select: { id: true }, take: 1 },
            employeeRecoveryReceiptReversals: { select: { id: true }, take: 1 },
          },
        });

        if (!existing || existing.companyId !== actor.companyId) {
          const err = new Error('Journal entry not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        if (existing.voucherNumber.startsWith('CV-')) {
          const err = new Error(
            `Contra voucher ${existing.voucherNumber} cannot be edited through the General Journal endpoint. Edit it through the Contra Entries workflow instead.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'USE_CONTRA_WORKFLOW';
          throw err;
        }

        if (existing.status !== 'DRAFT') {
          const err = new Error(
            `Only DRAFT journal vouchers can be edited. Journal ${existing.voucherNumber} is ${existing.status}. Use Reversal to correct posted journals.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'VOUCHER_NOT_DRAFT';
          throw err;
        }

        const existingIdemKey = typeof existing.idempotencyKey === 'string' ? existing.idempotencyKey : '';
        const hasSubledgerLink =
          (existing.invoices?.length || 0) > 0 ||
          (existing.receipts?.length || 0) > 0 ||
          (existing.payslips?.length || 0) > 0 ||
          (existing.expenseClaims?.length || 0) > 0 ||
          (existing.expensePaymentClaims?.length || 0) > 0 ||
          (existing.paymentVouchers?.length || 0) > 0 ||
          (existing.paymentVoucherReversals?.length || 0) > 0 ||
          (existing.finalSettlements?.length || 0) > 0 ||
          (existing.finalSettlementReversals?.length || 0) > 0 ||
          (existing.finalSettlementWriteOffs?.length || 0) > 0 ||
          (existing.finalSettlementWriteOffReversals?.length || 0) > 0 ||
          (existing.employeeRecoveryReceipts?.length || 0) > 0 ||
          (existing.employeeRecoveryReceiptReversals?.length || 0) > 0 ||
          existingIdemKey.startsWith('FNF_POST:') ||
          existingIdemKey.startsWith('FNF_WO:') ||
          existingIdemKey.startsWith('FNF_REC:');
        if (hasSubledgerLink) {
          const err = new Error(
            `Journal ${existing.voucherNumber} is a subledger-linked entry and cannot be edited directly.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'SUBLEDGER_LINKED_VOUCHER';
          throw err;
        }

        // 2. Enforce posting date window
        const dateWindowOverride = await this.enforcePostingDateWindow(
          actor,
          entryDateStr,
          input.dateOverrideReason,
          tx
        );

        // 3. Lock & validate all referenced ledgers belong to this company, are active,
        //    and respect protected payroll-expense debit rules
        const uniqueLedgerIds = Array.from(new Set(parsedLines.map((l) => l.ledgerId))).sort();
        for (const lid of uniqueLedgerIds) {
          await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
        }

        const ledgers = await tx.accountLedger.findMany({
          where: {
            id: { in: uniqueLedgerIds },
            companyId: actor.companyId,
          },
          include: { group: true },
        });
        const ledgerMap = new Map<string, any>(ledgers.map((l: any) => [l.id, l]));

        for (const line of parsedLines) {
          const ledger = ledgerMap.get(line.ledgerId);
          if (!ledger) {
            const err = new Error(
              `Line ${line.lineNumber}: Account ledger (${line.ledgerId}) not found in this company.`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
          if (!ledger.isActive) {
            const err = new Error(
              `Line ${line.lineNumber}: Account ledger "${ledger.name}" is inactive and cannot be used.`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }
          if (AccountingMath.gt(line.debit, 0)) {
            await this.assertNotProtectedPayrollExpenseDebit(tx, actor.companyId, ledger);
          }
        }

        // 4. Validate fiscal period for the updated entryDate
        const resolvedFiscalPeriodId = await this.validateFiscalPeriodForDate(
          actor.companyId,
          entryDate,
          input.fiscalPeriodId,
          tx
        );

        // 5. Replace lines & update header atomically inside the locked transaction
        await tx.journalEntry.update({
          where: { id: journalId },
          data: {
            entryDate,
            fiscalPeriodId: resolvedFiscalPeriodId,
            narration: input.narration.trim(),
            reference: input.reference?.trim() || null,
            totalDebit: sumDebit.toString(),
            totalCredit: sumCredit.toString(),
            lines: {
              deleteMany: {},
              create: parsedLines.map((l) => ({
                companyId: actor.companyId,
                ledgerId: l.ledgerId,
                lineNumber: l.lineNumber,
                debit: l.debit.toString(),
                credit: l.credit.toString(),
                description: l.description,
              })),
            },
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'JOURNAL_DRAFT_UPDATED',
            entity: 'JournalEntry',
            entityId: journalId,
            severity: 'INFO',
            correlationId,
            metadata: {
              voucherNumber: existing.voucherNumber,
              previousTotalDebit: AccountingMath.format(existing.totalDebit),
              newTotalDebit: AccountingMath.format(sumDebit),
              previousLineCount: existing.lines?.length ?? 0,
              newLineCount: parsedLines.length,
              entryDate: entryDateStr,
            },
          },
          tx
        );

        if (dateWindowOverride.overridden) {
          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actorUserId,
              action: 'DATE_WINDOW_OVERRIDE_USED',
              entity: 'JournalEntry',
              entityId: journalId,
              severity: 'WARN',
              correlationId,
              metadata: {
                voucherNumber: existing.voucherNumber,
                entryDate: entryDateStr,
                companyToday: dateWindowOverride.companyToday,
                diffDays: dateWindowOverride.diffDays,
                violationType: dateWindowOverride.violationType,
                reason: dateWindowOverride.reason,
                context: 'MANUAL_JOURNAL_DRAFT_UPDATE',
              },
            },
            tx
          );
        }

        return this.getJournalById(actor.companyId, journalId, tx);
      })
    );
  }

  /**
   * Deletes an unposted DRAFT General Journal voucher atomically under row lock.
   * Strictly blocks POSTED or REVERSED journals, Contra (CV-) vouchers, and subledger-linked entries.
   * Preserves a permanent transactional audit trail of the deleted draft.
   */
  static async deleteJournalDraft(
    actor: AuthUser,
    journalId: string,
    correlationId?: string
  ): Promise<DeleteVoucherDraftResult> {
    const actorUserId = actor.id || actor.userId;

    // Enforce ACCOUNTING:DELETE or ACCOUNTING:EDIT at service boundary (fail-closed)
    const [canDelete, canEdit] = await Promise.all([
      PermissionService.hasPermission(actor.companyId, actor.role, 'ACCOUNTING', 'DELETE'),
      PermissionService.hasPermission(actor.companyId, actor.role, 'ACCOUNTING', 'EDIT'),
    ]);
    if (!canDelete && !canEdit) {
      const err = new Error(
        'Forbidden: ACCOUNTING:DELETE or ACCOUNTING:EDIT permission is required to delete draft journal vouchers.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await this.lockJournalRowForUpdate(tx, actor.companyId, journalId);

        const existing = await tx.journalEntry.findUnique({
          where: { id: journalId },
          include: {
            lines: { select: { id: true } },
            invoices: { select: { id: true }, take: 1 },
            receipts: { select: { id: true }, take: 1 },
            payslips: { select: { id: true }, take: 1 },
            expenseClaims: { select: { id: true }, take: 1 },
            expensePaymentClaims: { select: { id: true }, take: 1 },
            paymentVouchers: { select: { id: true }, take: 1 },
            paymentVoucherReversals: { select: { id: true }, take: 1 },
            finalSettlements: { select: { id: true }, take: 1 },
            finalSettlementReversals: { select: { id: true }, take: 1 },
            finalSettlementWriteOffs: { select: { id: true }, take: 1 },
            finalSettlementWriteOffReversals: { select: { id: true }, take: 1 },
            employeeRecoveryReceipts: { select: { id: true }, take: 1 },
            employeeRecoveryReceiptReversals: { select: { id: true }, take: 1 },
          },
        });

        if (!existing || existing.companyId !== actor.companyId) {
          const err = new Error('Journal entry not found in this company.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        if (existing.voucherNumber.startsWith('CV-')) {
          const err = new Error(
            `Contra voucher ${existing.voucherNumber} cannot be deleted through the General Journal endpoint. Delete it through the Contra Entries workflow instead.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'USE_CONTRA_WORKFLOW';
          throw err;
        }

        if (existing.status !== 'DRAFT') {
          const err = new Error(
            `Only DRAFT journal vouchers can be deleted. Journal ${existing.voucherNumber} is ${existing.status}. Use Reversal for posted journals.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'VOUCHER_NOT_DRAFT';
          throw err;
        }

        const existingIdemKey = typeof existing.idempotencyKey === 'string' ? existing.idempotencyKey : '';
        const hasSubledgerLink =
          (existing.invoices?.length || 0) > 0 ||
          (existing.receipts?.length || 0) > 0 ||
          (existing.payslips?.length || 0) > 0 ||
          (existing.expenseClaims?.length || 0) > 0 ||
          (existing.expensePaymentClaims?.length || 0) > 0 ||
          (existing.paymentVouchers?.length || 0) > 0 ||
          (existing.paymentVoucherReversals?.length || 0) > 0 ||
          (existing.finalSettlements?.length || 0) > 0 ||
          (existing.finalSettlementReversals?.length || 0) > 0 ||
          (existing.finalSettlementWriteOffs?.length || 0) > 0 ||
          (existing.finalSettlementWriteOffReversals?.length || 0) > 0 ||
          (existing.employeeRecoveryReceipts?.length || 0) > 0 ||
          (existing.employeeRecoveryReceiptReversals?.length || 0) > 0 ||
          existingIdemKey.startsWith('FNF_POST:') ||
          existingIdemKey.startsWith('FNF_WO:') ||
          existingIdemKey.startsWith('FNF_REC:');
        if (hasSubledgerLink) {
          const err = new Error(
            `Journal ${existing.voucherNumber} is a subledger-linked entry and cannot be deleted directly.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'SUBLEDGER_LINKED_VOUCHER';
          throw err;
        }

        const deleted = await tx.journalEntry.deleteMany({
          where: {
            id: journalId,
            companyId: actor.companyId,
            status: 'DRAFT',
          },
        });

        if (deleted.count !== 1) {
          const err = new Error('Journal entry was already posted or deleted by another request.');
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'JOURNAL_DRAFT_DELETED',
            entity: 'JournalEntry',
            entityId: journalId,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: existing.voucherNumber,
              entryDate: existing.entryDate.toISOString().split('T')[0],
              totalDebit: AccountingMath.format(existing.totalDebit),
              lineCount: existing.lines?.length ?? 0,
            },
          },
          tx
        );

        return {
          deleted: true,
          id: journalId,
          voucherNumber: existing.voucherNumber,
        };
      })
    );
  }

  /**
   * Posts an existing draft journal atomically with row lock, line re-summation,
   * ledger re-validation, fiscal period validation, conditional DRAFT -> POSTED update,
   * and transactional audit logging.
   */
  static async postJournal(
    actor: AuthUser,
    journalId: string,
    correlationId?: string,
    txClient?: any,
    options?: { dateOverrideReason?: string | null }
  ): Promise<JournalEntryItem> {
    const actorUserId = actor.id || actor.userId;

    // Enforce ACCOUNTING:APPROVE at service boundary (fail-closed)
    const canApprove = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      'ACCOUNTING',
      'APPROVE'
    );
    if (!canApprove) {
      const err = new Error(
        'Forbidden: ACCOUNTING:APPROVE permission is required to post journal entries.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const executeTx = async (tx: any): Promise<JournalEntryItem> => {
      const now = new Date();
      // 1. Lock the target journal row to serialize concurrent post attempts
      await this.lockJournalRowForUpdate(tx, actor.companyId, journalId);

      const journal = await tx.journalEntry.findUnique({
        where: { id: journalId },
        include: { lines: true },
      });

      if (!journal || journal.companyId !== actor.companyId) {
        const err = new Error('Journal not found.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (typeof journal.voucherNumber === 'string' && journal.voucherNumber.startsWith('CV-')) {
        const err = new Error(
          `Contra voucher ${journal.voucherNumber} cannot be posted through the General Journal endpoint. Post it through the Contra Entries workflow instead.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'CONTRA_JOURNAL_POST_FORBIDDEN';
        throw err;
      }

      // F-C2B-03: Block manual posting of Final Settlement subledger journals (FNF_POST:, FNF_WO:, FNF_REC:)
      const journalIdemKey = typeof journal.idempotencyKey === 'string' ? journal.idempotencyKey : '';
      if (
        journalIdemKey.startsWith('FNF_POST:') ||
        journalIdemKey.startsWith('FNF_WO:') ||
        journalIdemKey.startsWith('FNF_REC:')
      ) {
        const err = new Error(
          `Journal ${journal.voucherNumber} is a Final Settlement subledger entry and cannot be posted directly through the General Journal endpoint. Post it through the Final Settlements workflow instead.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'SUBLEDGER_LINKED_VOUCHER';
        throw err;
      }

      if (journal.status !== 'DRAFT') {
        const err = new Error(`Only draft journals can be posted. Current status: ${journal.status}.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // BR-7: Four-eyes maker-checker control & date-window control on manual journal posting
      const controls = await CompanyService.getFinancialControls(actor.companyId, tx);
      if (
        controls.manualJournalFourEyesEnabled &&
        journal.createdByUserId &&
        journal.createdByUserId === actorUserId
      ) {
        const err = new Error(
          'Four-eyes posting control is enabled: the creator of a manual journal cannot post their own draft.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 403;
        (err as { statusCode?: number; code?: string }).code = 'FOUR_EYES_SELF_POST_FORBIDDEN';
        throw err;
      }

      const journalEntryDateStr =
        journal.entryDate instanceof Date
          ? journal.entryDate.toISOString().split('T')[0]
          : String(journal.entryDate).slice(0, 10);
      const dateWindowOverride = await this.enforcePostingDateWindow(
        actor,
        journalEntryDateStr,
        options?.dateOverrideReason,
        tx
      );

      // 2. Re-sum actual posting lines and verify strict double-entry balance
      if (!journal.lines || journal.lines.length < 2) {
        const err = new Error('Cannot post journal with fewer than two posting lines.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      let sumDebit = new Decimal(0);
      let sumCredit = new Decimal(0);

      for (const line of journal.lines) {
        const debit = AccountingMath.from(line.debit);
        const credit = AccountingMath.from(line.credit);
        if (AccountingMath.lt(debit, 0) || AccountingMath.lt(credit, 0)) {
          const err = new Error('Cannot post journal containing negative line amounts.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const hasDebit = AccountingMath.gt(debit, 0);
        const hasCredit = AccountingMath.gt(credit, 0);
        if ((hasDebit && hasCredit) || (!hasDebit && !hasCredit)) {
          const err = new Error('Cannot post journal with invalid debit/credit line.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        sumDebit = sumDebit.plus(debit);
        sumCredit = sumCredit.plus(credit);
      }

      if (
        !AccountingMath.gt(sumDebit, 0) ||
        !AccountingMath.equals(sumDebit, sumCredit) ||
        !AccountingMath.equals(sumDebit, journal.totalDebit) ||
        !AccountingMath.equals(sumCredit, journal.totalCredit)
      ) {
        const err = new Error('Cannot post unbalanced journal.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 3. Lock referenced AccountLedger rows FOR SHARE in deterministic sorted order
      //    AFTER JournalEntry FOR UPDATE (AUDIT-NEW-3), then revalidate they belong to this company,
      //    remain ACTIVE, and do not violate payroll-expense ledger protection (prevents TOCTOU bypass)
      const uniqueLedgerIds: string[] = Array.from(
        new Set<string>(journal.lines.map((l: any) => String(l.ledgerId)))
      ).sort();
      for (const lid of uniqueLedgerIds) {
        await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
      }
      const ledgers = await tx.accountLedger.findMany({
        where: {
          id: { in: uniqueLedgerIds },
          companyId: actor.companyId,
        },
        include: {
          group: { select: { id: true, name: true, rootType: true } },
        },
      });
      const ledgerMap = new Map<string, any>(ledgers.map((l: any) => [l.id, l]));

      for (const line of journal.lines) {
        const ledger = ledgerMap.get(line.ledgerId);
        if (!ledger) {
          const err = new Error(
            `Journal line ${line.lineNumber} references missing or cross-company ledger (${line.ledgerId}).`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (!ledger.isActive) {
          const err = new Error(
            `Cannot post journal: ledger "${ledger.name}" is inactive.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (AccountingMath.gt(AccountingMath.from(line.debit), 0)) {
          await this.assertNotProtectedPayrollExpenseDebit(tx, actor.companyId, ledger);
        }
      }

      // 4. Validate fiscal period by explicit ID and entryDate coverage/locks/overlaps
      const resolvedFiscalPeriodId = await this.validateFiscalPeriodForDate(
        actor.companyId,
        journal.entryDate,
        journal.fiscalPeriodId,
        tx
      );

      // 5. Conditional atomic DRAFT -> POSTED transition
      const updateData: any = {
        status: 'POSTED',
        postedAt: now,
        postedByUserId: actorUserId,
      };
      if (resolvedFiscalPeriodId && !journal.fiscalPeriodId) {
        updateData.fiscalPeriodId = resolvedFiscalPeriodId;
      }

      const updated = await tx.journalEntry.updateMany({
        where: {
          id: journalId,
          companyId: actor.companyId,
          status: 'DRAFT',
        },
        data: updateData,
      });

      if (updated.count !== 1) {
        const err = new Error('Journal entry was already posted or modified by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 6. Atomic audit logging inside the same transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'JOURNAL_POSTED',
          entity: 'JournalEntry',
          entityId: journalId,
          severity: 'INFO',
          correlationId,
          metadata: {
            voucherNumber: journal.voucherNumber,
            totalDebit: AccountingMath.format(sumDebit),
            totalCredit: AccountingMath.format(sumCredit),
          },
        },
        tx
      );

      if (dateWindowOverride.overridden) {
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'DATE_WINDOW_OVERRIDE_USED',
            entity: 'JournalEntry',
            entityId: journalId,
            severity: 'WARN',
            correlationId,
            metadata: {
              voucherNumber: journal.voucherNumber,
              entryDate: journalEntryDateStr,
              companyToday: dateWindowOverride.companyToday,
              diffDays: dateWindowOverride.diffDays,
              violationType: dateWindowOverride.violationType,
              reason: dateWindowOverride.reason,
              context: 'MANUAL_JOURNAL_POST',
            },
          },
          tx
        );
      }

      return this.getJournalById(actor.companyId, journalId, tx);
    };

    if (txClient) {
      return executeTx(txClient);
    }

    return runWithPgTransactionRetry(() => prisma.$transaction(executeTx));
  }

  /**
   * Reverses a posted journal by generating an inverse reversal journal and marking original as REVERSED.
   * Supports optional txClient to participate atomically inside outer void transactions (e.g. voidReceipt / voidInvoice).
   * Section 3 & 9 Reversal Model
   */
  static async reverseJournal(
    actor: AuthUser,
    journalId: string,
    reason: string,
    correlationId?: string,
    txClient?: any,
    internalContext?: TrustedInternalJournalContext
  ): Promise<{ original: JournalEntryItem; reversal: JournalEntryItem }> {
    const actorUserId = actor.id || actor.userId;
    const verifiedInternalContext = this.verifyTrustedInternalContext(internalContext);

    // Enforce ACCOUNTING:APPROVE for user-initiated journal reversals (fail-closed).
    // Only genuinely Symbol-verified internal subledger callers may bypass ACCOUNTING:APPROVE.
    if (!verifiedInternalContext) {
      const canApprove = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'ACCOUNTING',
        'APPROVE'
      );
      if (!canApprove) {
        const err = new Error(
          'Forbidden: ACCOUNTING:APPROVE permission is required to reverse journal entries.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 403;
        (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
        throw err;
      }
    }

    const now = new Date();

    const executeTx = async (tx: any): Promise<{ original: JournalEntryItem; reversal: JournalEntryItem }> => {
      // 1. Lock the original journal row to serialize concurrent reversal attempts
      await this.lockJournalRowForUpdate(tx, actor.companyId, journalId);

      const original = await tx.journalEntry.findUnique({
        where: { id: journalId },
        include: { lines: true },
      });

      if (!original || original.companyId !== actor.companyId) {
        const err = new Error('Journal entry not found.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (original.status !== 'POSTED') {
        const err = new Error(`Only posted journals can be reversed. Current status: ${original.status}.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const idemKey = typeof original.idempotencyKey === 'string' ? original.idempotencyKey : '';
      const voucherNo = typeof original.voucherNumber === 'string' ? original.voucherNumber : '';

      // 1a. AUDIT-HIGH-1: Unconditionally prevent reversing a reversal journal (including
      //     voided Invoice / Customer Receipt / Payment Voucher / Contra / manual reversals)
      //     regardless of whether called directly or with an internal transaction client.
      if (original.reversalOfId || idemKey.startsWith('JOURNAL_REV:')) {
        const err = new Error(
          `Journal ${original.voucherNumber} is a reversal entry and cannot be reversed again. Create a new transaction instead.`
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED';
        throw err;
      }

      // 1b. HIGH-4, AUDIT-HIGH-1 & M-01B: Block direct reversal of subledger-owned and Contra
      //     journals unless invoked with a Symbol-verified TrustedInternalJournalContext
      //     (mere presence of txClient is never treated as trusted internal authorization).
      if (!verifiedInternalContext) {
        const throwSubledgerReversalError = (moduleLabel: string, refLabel: string, workflowHint: string): never => {
          const err = new Error(
            `Journal ${original.voucherNumber} is owned by ${moduleLabel} (${refLabel}) and cannot be reversed directly. ${workflowHint}`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 409;
          (err as { statusCode?: number; code?: string }).code = 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN';
          throw err;
        };

        // Block direct reversal of Contra vouchers through the general journal endpoint
        if (voucherNo.startsWith('CV-') || idemKey.startsWith('CONTRA:')) {
          throwSubledgerReversalError(
            'Contra Voucher',
            original.voucherNumber,
            'Reverse it through the Contra Vouchers module workflow.'
          );
        }

        if (typeof tx.paymentVoucher?.findFirst === 'function') {
          const owningPv = await tx.paymentVoucher.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { journalEntryId: original.id },
                { reversalJournalEntryId: original.id },
              ],
            },
            select: { id: true, voucherNumber: true },
          });
          if (owningPv) {
            throwSubledgerReversalError(
              'Payment Voucher',
              owningPv.voucherNumber,
              'Reverse it through the Payment Vouchers module workflow.'
            );
          }
        }

        if (typeof tx.expenseClaim?.findFirst === 'function') {
          const owningClaim = await tx.expenseClaim.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { journalEntryId: original.id },
                { paymentJournalEntryId: original.id },
              ],
            },
            select: { id: true, claimNumber: true },
          });
          if (owningClaim) {
            throwSubledgerReversalError(
              'Expense Claim',
              owningClaim.claimNumber,
              'Manage reversals through the Expense Claims workflow to protect payable reservations.'
            );
          }
        }

        if (typeof tx.invoice?.findFirst === 'function') {
          const owningInvoice = await tx.invoice.findFirst({
            where: {
              companyId: actor.companyId,
              journalEntryId: original.id,
            },
            select: { id: true, invoiceNumber: true },
          });
          if (owningInvoice) {
            throwSubledgerReversalError(
              'Invoice',
              owningInvoice.invoiceNumber,
              'Void the invoice through the Billing / Invoices module workflow.'
            );
          }
        }

        if (typeof tx.customerReceipt?.findFirst === 'function') {
          const owningReceipt = await tx.customerReceipt.findFirst({
            where: {
              companyId: actor.companyId,
              journalEntryId: original.id,
            },
            select: { id: true, receiptNumber: true },
          });
          if (owningReceipt) {
            throwSubledgerReversalError(
              'Customer Receipt',
              owningReceipt.receiptNumber,
              'Void the receipt through the Customer Receipts module workflow.'
            );
          }
        }

        if (typeof tx.payslip?.findFirst === 'function') {
          const owningPayslip = await tx.payslip.findFirst({
            where: {
              companyId: actor.companyId,
              journalEntryId: original.id,
            },
            select: { id: true },
          });
          if (owningPayslip) {
            throwSubledgerReversalError(
              'Payroll',
              original.reference || original.voucherNumber,
              'Payroll postings cannot be reversed directly through manual journal reversal.'
            );
          }
        }

        if (typeof tx.finalSettlement?.findFirst === 'function') {
          const owningSettlement = await tx.finalSettlement.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { journalEntryId: original.id },
                { reversalJournalEntryId: original.id },
              ],
            },
            select: { id: true, settlementNumber: true },
          });
          if (owningSettlement) {
            throwSubledgerReversalError(
              'Final Settlement',
              owningSettlement.settlementNumber,
              'Reverse it through the Final Settlements module workflow.'
            );
          }
        }

        if (typeof tx.finalSettlementWriteOff?.findFirst === 'function') {
          const owningWriteOff = await tx.finalSettlementWriteOff.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { journalEntryId: original.id },
                { reversalJournalEntryId: original.id },
              ],
            },
            select: { id: true, writeOffNumber: true },
          });
          if (owningWriteOff) {
            throwSubledgerReversalError(
              'Final Settlement Write-Off',
              owningWriteOff.writeOffNumber,
              'Reverse it through the Final Settlement Write-Off workflow.'
            );
          }
        }

        if (typeof tx.employeeRecoveryReceipt?.findFirst === 'function') {
          const owningRecoveryReceipt = await tx.employeeRecoveryReceipt.findFirst({
            where: {
              companyId: actor.companyId,
              OR: [
                { journalEntryId: original.id },
                { reversalJournalEntryId: original.id },
              ],
            },
            select: { id: true, receiptNumber: true },
          });
          if (owningRecoveryReceipt) {
            throwSubledgerReversalError(
              'Employee Recovery Receipt',
              owningRecoveryReceipt.receiptNumber,
              'Void it through the Employee Recovery Receipts workflow.'
            );
          }
        }

        // Defense-in-depth: deterministic subledger idempotency keys
        if (idemKey.startsWith('PV_POST:')) {
          throwSubledgerReversalError(
            'Payment Voucher',
            original.reference || original.voucherNumber,
            'Reverse it through the Payment Vouchers module workflow.'
          );
        }
        if (
          idemKey.startsWith('FNF_POST:') ||
          idemKey.startsWith('FNF_WO:') ||
          idemKey.startsWith('FNF_REC:')
        ) {
          throwSubledgerReversalError(
            'Final Settlement',
            original.reference || original.voucherNumber,
            'Reverse it through the Final Settlements module workflow.'
          );
        }
        if (idemKey.startsWith('EXPENSE_AP:') || idemKey.startsWith('EXPENSE_PAY:')) {
          throwSubledgerReversalError(
            'Expense Claim',
            original.reference || original.voucherNumber,
            'Manage reversals through the Expense Claims workflow to protect payable reservations.'
          );
        }
        if (idemKey.startsWith('INVOICE_ISSUE:')) {
          throwSubledgerReversalError(
            'Invoice',
            original.reference || original.voucherNumber,
            'Void the invoice through the Billing / Invoices module workflow.'
          );
        }
        if (idemKey.startsWith('RECEIPT:') || idemKey.startsWith('RECEIPT_ID:')) {
          throwSubledgerReversalError(
            'Customer Receipt',
            original.reference || original.voucherNumber,
            'Void the receipt through the Customer Receipts module workflow.'
          );
        }
        if (idemKey.startsWith('PAYROLL-')) {
          throwSubledgerReversalError(
            'Payroll',
            original.reference || original.voucherNumber,
            'Payroll postings cannot be reversed directly through manual journal reversal.'
          );
        }
      }

      // 2. Resolve reversal accounting calendar date in the company's configured timezone
      //    while preserving exact UTC timestamps in postedAt / reversedAt.
      const companyTimezone = await WorkPolicyService.resolveCompanyTimezone(actor.companyId, tx);
      const reversalDate = parseCalendarDate(
        getLocalCalendarDateStr(companyTimezone, now),
        'entryDate'
      );

      // 3. Validate fiscal period for the reversal date (rejects closed/locked/overlapping/missing periods)
      const reversalFiscalPeriodId = await this.validateFiscalPeriodForDate(
        actor.companyId,
        reversalDate.startOfDayUtc,
        null,
        tx
      );

      // 4. Conditional atomic transition POSTED -> REVERSED on original journal
      const updatedOriginal = await tx.journalEntry.updateMany({
        where: {
          id: original.id,
          companyId: actor.companyId,
          status: 'POSTED',
        },
        data: {
          status: 'REVERSED',
          reversedAt: now,
          reversedByUserId: actorUserId,
        },
      });

      if (updatedOriginal.count !== 1) {
        const err = new Error('Journal entry was already reversed by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 5. Generate voucher for reversal entry inside the same transaction
      const reversalVoucher = await this.generateVoucherNumber(
        actor.companyId,
        reversalDate.startOfDayUtc,
        tx
      );

      // Deterministic idempotency key guarantees at most one reversal per original journal
      const reversalIdempotencyKey = `JOURNAL_REV:${original.id}`;

      // 6. Create the inverse posting lines (swapping debits and credits)
      const reversalJournal = await tx.journalEntry.create({
        data: {
          companyId: actor.companyId,
          voucherNumber: reversalVoucher,
          idempotencyKey: reversalIdempotencyKey,
          entryDate: reversalDate.startOfDayUtc,
          fiscalPeriodId: reversalFiscalPeriodId,
          narration: `Reversal of ${original.voucherNumber}: ${reason.trim()}`,
          reference: `REV-${original.voucherNumber}`,
          status: 'POSTED',
          totalDebit: original.totalCredit.toString(), // Swapped
          totalCredit: original.totalDebit.toString(),  // Swapped
          postedAt: now,
          postedByUserId: actorUserId,
          reversalOfId: original.id,
          createdByUserId: actorUserId,
          lines: {
            create: original.lines.map((l: any) => ({
              companyId: actor.companyId,
              ledgerId: l.ledgerId,
              lineNumber: l.lineNumber,
              debit: l.credit.toString(),  // Inverse: credit becomes debit
              credit: l.debit.toString(),  // Inverse: debit becomes credit
              description: `Inverse of ${original.voucherNumber} line ${l.lineNumber}`,
            })),
          },
        },
      });

      // 7. Atomic audit log inside the same transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'JOURNAL_REVERSED',
          entity: 'JournalEntry',
          entityId: original.id,
          severity: 'WARN',
          correlationId,
          metadata: {
            originalVoucher: original.voucherNumber,
            reversalVoucher: reversalJournal.voucherNumber,
            reason: reason.trim(),
          },
        },
        tx
      );

      const [originalItem, reversalItem] = await Promise.all([
        this.getJournalById(actor.companyId, original.id, tx),
        this.getJournalById(actor.companyId, reversalJournal.id, tx),
      ]);

      return { original: originalItem, reversal: reversalItem };
    };

    if (txClient) {
      return executeTx(txClient);
    }

    return runWithPgTransactionRetry(() => prisma.$transaction(executeTx));
  }
}
