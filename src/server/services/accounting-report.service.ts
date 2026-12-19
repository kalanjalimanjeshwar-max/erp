import { Prisma } from '@prisma/client';
import { prisma } from '../db/client.js';
import {
  BalanceType,
  AccountRootType,
  TrialBalanceReport,
  TrialBalanceRow,
  LedgerStatementReport,
  LedgerStatementLine,
  ProfitAndLossReport,
  BalanceSheetReport,
  OpeningBalanceValidationResult,
  CashBankBookType,
  CashBankBookLine,
  CashBankBookEligibleLedger,
  CashBankBookReport,
  AccountLedgerItem,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate, parseReportDateRange } from '../accounting/calendar-date.js';
import { WorkPolicyService, getLocalCalendarDateStr } from './work-policy.service.js';

const EFFECTIVE_JOURNAL_STATUSES = ['POSTED', 'REVERSED'] as const;

export const MIXED_CURRENCY_CONSOLIDATION_ERROR_CODE = 'MIXED_CURRENCY_CONSOLIDATION_UNSUPPORTED';

function createReportError(message: string, statusCode: number, code?: string): Error {
  const err = new Error(message);
  (err as { statusCode?: number; code?: string }).statusCode = statusCode;
  if (code) {
    (err as { statusCode?: number; code?: string }).code = code;
  }
  return err;
}

/**
 * Executes a multi-query read inside a PostgreSQL REPEATABLE READ transaction snapshot
 * when `$transaction` is available on the Prisma client, falling back gracefully for
 * partial unit-test Prisma doubles.
 */
async function runInRepeatableReadSnapshot<T>(work: (db: any) => Promise<T>): Promise<T> {
  const isIsolatedUnitTest =
    process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
  const txFn = (prisma as any).$transaction;
  const canUseTx =
    typeof txFn === 'function' && (!isIsolatedUnitTest || Boolean((txFn as any).mock));
  if (canUseTx) {
    return txFn.call(
      prisma,
      async (tx: any) => work(tx),
      { isolationLevel: 'RepeatableRead' }
    );
  }
  return work(prisma);
}

export class AccountingReportService {
  /**
   * Helper: evaluates whether an account root type has a normal debit balance
   * ASSET & EXPENSE -> Normal Debit
   * LIABILITY, EQUITY, INCOME -> Normal Credit
   */
  static isNormalDebit(rootType: AccountRootType): boolean {
    return rootType === 'ASSET' || rootType === 'EXPENSE';
  }

  /**
   * BR-5 Guardrail: Validates that all active or non-zero ledgers in a consolidated
   * financial report share a single currency matching Company.currency.
   * Rejects mixed-currency consolidation with HTTP 422 (no silent FX conversion).
   */
  static async assertSingleConsolidatedCurrency(
    companyId: string,
    ledgers: Array<{
      id: string;
      currency?: string | null;
      isActive?: boolean;
      openingBalance: any;
    }>,
    activePostingLedgerIds: Set<string>,
    db: any = prisma
  ): Promise<string> {
    let companyCurrency: string | null = null;
    if (typeof db.company?.findUnique === 'function') {
      const company = await db.company.findUnique({
        where: { id: companyId },
        select: { currency: true },
      });
      if (company && typeof company.currency === 'string' && company.currency.trim()) {
        companyCurrency = company.currency.trim().toUpperCase();
      }
    }

    const relevantCurrencies = new Set<string>();
    for (const l of ledgers) {
      const hasOpening = !AccountingMath.isZero(AccountingMath.from(l.openingBalance));
      const hasPostings = activePostingLedgerIds.has(l.id);
      const isActive = l.isActive !== false;
      if (!isActive && !hasOpening && !hasPostings) {
        continue;
      }
      const code =
        typeof l.currency === 'string' && l.currency.trim()
          ? l.currency.trim().toUpperCase()
          : companyCurrency || 'USD';
      relevantCurrencies.add(code);
    }

    const baseCurrency =
      companyCurrency ||
      (relevantCurrencies.size > 0 ? Array.from(relevantCurrencies)[0] : 'USD');

    if (
      relevantCurrencies.size > 1 ||
      (companyCurrency &&
        relevantCurrencies.size === 1 &&
        !relevantCurrencies.has(companyCurrency))
    ) {
      const found = Array.from(relevantCurrencies).sort().join(', ');
      throw createReportError(
        `Consolidated financial reports require all active or non-zero ledgers to use the company base currency (${baseCurrency}). Found currencies: ${found}. Multi-currency consolidation without FX translation is unsupported.`,
        422,
        MIXED_CURRENCY_CONSOLIDATION_ERROR_CODE
      );
    }

    return baseCurrency;
  }

  /**
   * Validates if opening balances across all company ledgers balance
   * Phase 4 Section 4 Requirement + Batch 9 A5 accurate counts
   */
  static async validateOpeningBalances(
    companyId: string,
    db: Prisma.TransactionClient | typeof prisma = prisma
  ): Promise<OpeningBalanceValidationResult> {
    const ledgers = await db.accountLedger.findMany({
      where: { companyId },
    });

    let sumDebit = new Decimal(0);
    let sumCredit = new Decimal(0);
    let nonZeroOpeningLedgersCount = 0;

    for (const l of ledgers) {
      const ob = AccountingMath.from(l.openingBalance);
      if (!AccountingMath.isZero(ob)) {
        nonZeroOpeningLedgersCount++;
        if (l.openingBalanceType === 'DEBIT') {
          sumDebit = sumDebit.plus(ob);
        } else {
          sumCredit = sumCredit.plus(ob);
        }
      }
    }

    const isBalanced = AccountingMath.equals(sumDebit, sumCredit);
    const discrepancy = AccountingMath.abs(sumDebit.minus(sumCredit));

    return {
      isBalanced,
      totalOpeningDebit: AccountingMath.format(sumDebit),
      totalOpeningCredit: AccountingMath.format(sumCredit),
      discrepancy: AccountingMath.format(discrepancy),
      unbalancedLedgersCount: isBalanced ? 0 : nonZeroOpeningLedgersCount,
      nonZeroOpeningLedgersCount,
    };
  }

  /**
   * Helper: aggregates pre-period debit & credit for a single ledger using DB-side
   * `aggregate` when available, with a safe fallback for partial unit-test mocks.
   */
  private static async sumPrePeriodLedgerPostings(
    db: any,
    companyId: string,
    ledgerId: string,
    beforeDateUtc: Date
  ): Promise<{ preDebit: Decimal; preCredit: Decimal }> {
    const where = {
      ledgerId,
      companyId,
      journal: {
        companyId,
        status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
        entryDate: { lt: beforeDateUtc },
      },
    };

    const isIsolatedUnitTest =
      process.env.NODE_ENV === 'test' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';
    const aggFn = db.journalLine?.aggregate;
    const canUseAggregate =
      typeof aggFn === 'function' && (!isIsolatedUnitTest || Boolean((aggFn as any).mock));

    if (canUseAggregate) {
      const agg = await aggFn.call(db.journalLine, {
        where,
        _sum: { debit: true, credit: true },
      });
      return {
        preDebit: AccountingMath.from(agg?._sum?.debit),
        preCredit: AccountingMath.from(agg?._sum?.credit),
      };
    }

    const preLines = await db.journalLine.findMany({
      where,
      select: { debit: true, credit: true },
    });

    let preDebit = new Decimal(0);
    let preCredit = new Decimal(0);
    for (const pl of preLines) {
      preDebit = preDebit.plus(AccountingMath.from(pl.debit));
      preCredit = preCredit.plus(AccountingMath.from(pl.credit));
    }
    return { preDebit, preCredit };
  }

  /**
   * Generates Individual Ledger Statement with running balance
   * Phase 4 Section 5 Requirement + Batch 9 A2/A5 (RepeatableRead, DB aggregate, lineId, pagination)
   */
  static async getLedgerStatement(
    companyId: string,
    ledgerId: string,
    options?: { fromDate?: string; toDate?: string; page?: number; limit?: number }
  ): Promise<LedgerStatementReport> {
    const { from, to } = parseReportDateRange(options);

    let page: number | undefined;
    let limit: number | undefined;
    if (options?.page !== undefined || options?.limit !== undefined) {
      const rawPage = options?.page ?? 1;
      const rawLimit = options?.limit ?? 200;
      if (!Number.isInteger(rawPage) || rawPage < 1) {
        throw createReportError('Invalid page parameter: must be a positive integer.', 400, 'INVALID_PAGINATION');
      }
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 1000) {
        throw createReportError(
          'Invalid limit parameter: must be an integer between 1 and 1000.',
          400,
          'INVALID_PAGINATION'
        );
      }
      page = rawPage;
      limit = rawLimit;
    }

    return runInRepeatableReadSnapshot(async (db) => {
      const ledger = await db.accountLedger.findUnique({
        where: { id: ledgerId },
        include: { group: true },
      });

      if (!ledger || ledger.companyId !== companyId) {
        throw createReportError('Ledger not found in this company.', 404);
      }

      // 1. Pre-period postings prior to fromDate (DB-side aggregate when supported)
      const { preDebit, preCredit } = await this.sumPrePeriodLedgerPostings(
        db,
        companyId,
        ledgerId,
        from.startOfDayUtc
      );

      // Include configured ledger opening balance
      const configuredOb = AccountingMath.from(ledger.openingBalance);
      let initialDebit = ledger.openingBalanceType === 'DEBIT' ? configuredOb : new Decimal(0);
      let initialCredit = ledger.openingBalanceType === 'CREDIT' ? configuredOb : new Decimal(0);

      initialDebit = initialDebit.plus(preDebit);
      initialCredit = initialCredit.plus(preCredit);

      // Compute net starting opening balance for the period
      const isDebitType = this.isNormalDebit(ledger.group.rootType);
      let startingBalance: Decimal;
      let startingBalanceType: BalanceType;

      if (isDebitType) {
        const net = initialDebit.minus(initialCredit);
        if (AccountingMath.gte(net, 0)) {
          startingBalance = net;
          startingBalanceType = 'DEBIT';
        } else {
          startingBalance = net.abs();
          startingBalanceType = 'CREDIT';
        }
      } else {
        const net = initialCredit.minus(initialDebit);
        if (AccountingMath.gte(net, 0)) {
          startingBalance = net;
          startingBalanceType = 'CREDIT';
        } else {
          startingBalance = net.abs();
          startingBalanceType = 'DEBIT';
        }
      }

      // 2. Fetch period journal postings (inclusive of fromDate through entire toDate via exclusive nextDay)
      const periodLines = await db.journalLine.findMany({
        where: {
          ledgerId,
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
              entryDate: true,
              narration: true,
              reference: true,
            },
          },
        },
        orderBy: [
          { journal: { entryDate: 'asc' } },
          { journal: { voucherNumber: 'asc' } },
          { lineNumber: 'asc' },
        ],
      });

      // 3. Compute running balance line-by-line using exact decimal math
      let currentNetDebit = initialDebit;
      let currentNetCredit = initialCredit;
      let periodTotalDebit = new Decimal(0);
      let periodTotalCredit = new Decimal(0);

      const allStatementLines: LedgerStatementLine[] = [];

      for (const line of periodLines) {
        const debit = AccountingMath.from(line.debit);
        const credit = AccountingMath.from(line.credit);

        periodTotalDebit = periodTotalDebit.plus(debit);
        periodTotalCredit = periodTotalCredit.plus(credit);

        currentNetDebit = currentNetDebit.plus(debit);
        currentNetCredit = currentNetCredit.plus(credit);

        let runningBal: Decimal;
        let runningType: BalanceType;

        if (isDebitType) {
          const net = currentNetDebit.minus(currentNetCredit);
          if (AccountingMath.gte(net, 0)) {
            runningBal = net;
            runningType = 'DEBIT';
          } else {
            runningBal = net.abs();
            runningType = 'CREDIT';
          }
        } else {
          const net = currentNetCredit.minus(currentNetDebit);
          if (AccountingMath.gte(net, 0)) {
            runningBal = net;
            runningType = 'CREDIT';
          } else {
            runningBal = net.abs();
            runningType = 'DEBIT';
          }
        }

        allStatementLines.push({
          lineId: line.id,
          journalId: line.journal.id,
          voucherNumber: line.journal.voucherNumber,
          entryDate: line.journal.entryDate.toISOString().split('T')[0],
          narration: line.description || line.journal.narration,
          reference: line.journal.reference,
          debit: AccountingMath.format(debit),
          credit: AccountingMath.format(credit),
          runningBalance: AccountingMath.format(runningBal),
          runningBalanceType: runningType,
        });
      }

      // Final closing balance across full period
      let closingBalance: Decimal;
      let closingBalanceType: BalanceType;

      if (isDebitType) {
        const net = currentNetDebit.minus(currentNetCredit);
        if (AccountingMath.gte(net, 0)) {
          closingBalance = net;
          closingBalanceType = 'DEBIT';
        } else {
          closingBalance = net.abs();
          closingBalanceType = 'CREDIT';
        }
      } else {
        const net = currentNetCredit.minus(currentNetDebit);
        if (AccountingMath.gte(net, 0)) {
          closingBalance = net;
          closingBalanceType = 'CREDIT';
        } else {
          closingBalance = net.abs();
          closingBalanceType = 'DEBIT';
        }
      }

      let returnedLines = allStatementLines;
      let pagination: LedgerStatementReport['pagination'];
      if (page !== undefined && limit !== undefined) {
        const totalLines = allStatementLines.length;
        const totalPages = Math.max(1, Math.ceil(totalLines / limit));
        const startIdx = (page - 1) * limit;
        returnedLines = allStatementLines.slice(startIdx, startIdx + limit);
        pagination = {
          page,
          limit,
          totalLines,
          totalPages,
        };
      }

      return {
        ledger: {
          id: ledger.id,
          companyId: ledger.companyId,
          groupId: ledger.groupId,
          groupName: ledger.group.name,
          rootType: ledger.group.rootType,
          code: ledger.code,
          name: ledger.name,
          description: ledger.description,
          currency: ledger.currency,
          isActive: ledger.isActive,
          openingBalance: AccountingMath.format(ledger.openingBalance),
          openingBalanceType: ledger.openingBalanceType,
          createdAt: ledger.createdAt.toISOString(),
        },
        fromDate: from.dateStr,
        toDate: to.dateStr,
        openingBalance: AccountingMath.format(startingBalance),
        openingBalanceType: startingBalanceType,
        lines: returnedLines,
        totalDebit: AccountingMath.format(periodTotalDebit),
        totalCredit: AccountingMath.format(periodTotalCredit),
        closingBalance: AccountingMath.format(closingBalance),
        closingBalanceType: closingBalanceType,
        ...(pagination ? { pagination } : {}),
      };
    });
  }

  /**
   * Internal Trial Balance computation inside an existing DB / RepeatableRead snapshot.
   * Implements BR-2 (net opening Dr/Cr, separate period Dr/Cr, net closing Dr/Cr,
   * independent reconciliation of opening, period, and closing totals), BR-5 (single-currency
   * guardrail), and A2 (DB-side groupBy aggregation when supported).
   */
  private static async computeTrialBalanceWithClient(
    db: any,
    companyId: string,
    options?: { fromDate?: string; toDate?: string }
  ): Promise<TrialBalanceReport> {
    const { from, to } = parseReportDateRange(options);

    // Fetch all ledgers (both active and inactive to ensure historical accuracy)
    const ledgers = await db.accountLedger.findMany({
      where: { companyId },
      include: { group: true },
      orderBy: [{ group: { rootType: 'asc' } }, { code: 'asc' }, { name: 'asc' }],
    });

    // Bucket postings per ledger
    const ledgerPostings = new Map<
      string,
      { preDebit: Decimal; preCredit: Decimal; periodDebit: Decimal; periodCredit: Decimal }
    >();

    for (const l of ledgers) {
      ledgerPostings.set(l.id, {
        preDebit: new Decimal(0),
        preCredit: new Decimal(0),
        periodDebit: new Decimal(0),
        periodCredit: new Decimal(0),
      });
    }

    const activePostingLedgerIds = new Set<string>();

    if (typeof db.journalLine?.groupBy === 'function') {
      // DB-side aggregation: 2 grouped queries instead of loading every historical line into RAM
      const [preGrouped, periodGrouped] = await Promise.all([
        db.journalLine.groupBy({
          by: ['ledgerId'],
          where: {
            companyId,
            journal: {
              companyId,
              status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
              entryDate: { lt: from.startOfDayUtc },
            },
          },
          _sum: { debit: true, credit: true },
        }),
        db.journalLine.groupBy({
          by: ['ledgerId'],
          where: {
            companyId,
            journal: {
              companyId,
              status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
              entryDate: { gte: from.startOfDayUtc, lt: to.nextDayUtc },
            },
          },
          _sum: { debit: true, credit: true },
        }),
      ]);

      for (const row of preGrouped || []) {
        const bucket = ledgerPostings.get(row.ledgerId);
        if (!bucket) continue;
        const d = AccountingMath.from(row._sum?.debit);
        const c = AccountingMath.from(row._sum?.credit);
        bucket.preDebit = bucket.preDebit.plus(d);
        bucket.preCredit = bucket.preCredit.plus(c);
        if (!AccountingMath.isZero(d) || !AccountingMath.isZero(c)) {
          activePostingLedgerIds.add(row.ledgerId);
        }
      }

      for (const row of periodGrouped || []) {
        const bucket = ledgerPostings.get(row.ledgerId);
        if (!bucket) continue;
        const d = AccountingMath.from(row._sum?.debit);
        const c = AccountingMath.from(row._sum?.credit);
        bucket.periodDebit = bucket.periodDebit.plus(d);
        bucket.periodCredit = bucket.periodCredit.plus(c);
        if (!AccountingMath.isZero(d) || !AccountingMath.isZero(c)) {
          activePostingLedgerIds.add(row.ledgerId);
        }
      }
    } else {
      // Fallback for partial unit-test Prisma mocks without groupBy
      const lines = await db.journalLine.findMany({
        where: {
          companyId,
          journal: {
            companyId,
            status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
            entryDate: { lt: to.nextDayUtc },
          },
        },
        include: {
          journal: { select: { entryDate: true } },
        },
      });

      for (const pl of lines) {
        const entryDate = pl.journal.entryDate;
        const bucket = ledgerPostings.get(pl.ledgerId);
        if (!bucket) continue;

        const d = AccountingMath.from(pl.debit);
        const c = AccountingMath.from(pl.credit);
        if (!AccountingMath.isZero(d) || !AccountingMath.isZero(c)) {
          activePostingLedgerIds.add(pl.ledgerId);
        }

        if (entryDate < from.startOfDayUtc) {
          bucket.preDebit = bucket.preDebit.plus(d);
          bucket.preCredit = bucket.preCredit.plus(c);
        } else {
          bucket.periodDebit = bucket.periodDebit.plus(d);
          bucket.periodCredit = bucket.periodCredit.plus(c);
        }
      }
    }

    // BR-5 Multi-currency guardrail before computing consolidated totals
    const consolidatedCurrency = await this.assertSingleConsolidatedCurrency(
      companyId,
      ledgers,
      activePostingLedgerIds,
      db
    );

    let grandOpeningDebit = new Decimal(0);
    let grandOpeningCredit = new Decimal(0);
    let grandPeriodDebit = new Decimal(0);
    let grandPeriodCredit = new Decimal(0);
    let grandClosingDebit = new Decimal(0);
    let grandClosingCredit = new Decimal(0);

    const rows: TrialBalanceRow[] = [];

    for (const ledger of ledgers) {
      const bucket = ledgerPostings.get(ledger.id)!;
      const initialOb = AccountingMath.from(ledger.openingBalance);

      const grossOpDebit = (
        ledger.openingBalanceType === 'DEBIT' ? initialOb : new Decimal(0)
      ).plus(bucket.preDebit);
      const grossOpCredit = (
        ledger.openingBalanceType === 'CREDIT' ? initialOb : new Decimal(0)
      ).plus(bucket.preCredit);

      // BR-2: Net Opening Balance (one side only: either Debit OR Credit per ledger)
      let opDebit = new Decimal(0);
      let opCredit = new Decimal(0);
      const openingNet = grossOpDebit.minus(grossOpCredit);
      if (AccountingMath.gt(openingNet, 0)) {
        opDebit = openingNet;
      } else if (AccountingMath.lt(openingNet, 0)) {
        opCredit = openingNet.abs();
      }

      // BR-2: Separate Period Activity (Dr & Cr)
      const pDebit = bucket.periodDebit;
      const pCredit = bucket.periodCredit;

      // BR-2: Net Closing Balance (one side only: either Debit OR Credit per ledger)
      const totalD = opDebit.plus(pDebit);
      const totalC = opCredit.plus(pCredit);

      let closeDebit = new Decimal(0);
      let closeCredit = new Decimal(0);
      const closingNet = totalD.minus(totalC);
      if (AccountingMath.gt(closingNet, 0)) {
        closeDebit = closingNet;
      } else if (AccountingMath.lt(closingNet, 0)) {
        closeCredit = closingNet.abs();
      }

      // Skip ledgers with zero opening, zero period, and zero closing balances
      if (
        AccountingMath.isZero(opDebit) &&
        AccountingMath.isZero(opCredit) &&
        AccountingMath.isZero(pDebit) &&
        AccountingMath.isZero(pCredit) &&
        AccountingMath.isZero(closeDebit) &&
        AccountingMath.isZero(closeCredit)
      ) {
        continue;
      }

      grandOpeningDebit = grandOpeningDebit.plus(opDebit);
      grandOpeningCredit = grandOpeningCredit.plus(opCredit);
      grandPeriodDebit = grandPeriodDebit.plus(pDebit);
      grandPeriodCredit = grandPeriodCredit.plus(pCredit);
      grandClosingDebit = grandClosingDebit.plus(closeDebit);
      grandClosingCredit = grandClosingCredit.plus(closeCredit);

      rows.push({
        ledgerId: ledger.id,
        code: ledger.code || '',
        name: ledger.name,
        rootType: ledger.group.rootType,
        groupName: ledger.group.name,
        currency: ledger.currency || consolidatedCurrency,
        openingDebit: AccountingMath.format(opDebit),
        openingCredit: AccountingMath.format(opCredit),
        periodDebit: AccountingMath.format(pDebit),
        periodCredit: AccountingMath.format(pCredit),
        closingDebit: AccountingMath.format(closeDebit),
        closingCredit: AccountingMath.format(closeCredit),
      });
    }

    // BR-2: Independent equilibrium checks for Opening, Period, and Closing totals
    const openingImbalance = AccountingMath.abs(grandOpeningDebit.minus(grandOpeningCredit));
    const periodImbalance = AccountingMath.abs(grandPeriodDebit.minus(grandPeriodCredit));
    const closingImbalance = AccountingMath.abs(grandClosingDebit.minus(grandClosingCredit));

    const isOpeningBalanced = AccountingMath.isZero(openingImbalance);
    const isPeriodBalanced = AccountingMath.isZero(periodImbalance);
    const isClosingBalanced = AccountingMath.isZero(closingImbalance);

    const isBalanced = isOpeningBalanced && isPeriodBalanced && isClosingBalanced;

    const imbalanceAmount = !isClosingBalanced
      ? closingImbalance
      : !isOpeningBalanced
        ? openingImbalance
        : !isPeriodBalanced
          ? periodImbalance
          : new Decimal(0);

    return {
      companyId,
      currency: consolidatedCurrency,
      fromDate: from.dateStr,
      toDate: to.dateStr,
      rows,
      totalOpeningDebit: AccountingMath.format(grandOpeningDebit),
      totalOpeningCredit: AccountingMath.format(grandOpeningCredit),
      totalPeriodDebit: AccountingMath.format(grandPeriodDebit),
      totalPeriodCredit: AccountingMath.format(grandPeriodCredit),
      totalClosingDebit: AccountingMath.format(grandClosingDebit),
      totalClosingCredit: AccountingMath.format(grandClosingCredit),
      isOpeningBalanced,
      isPeriodBalanced,
      isClosingBalanced,
      openingImbalanceAmount: AccountingMath.format(openingImbalance),
      periodImbalanceAmount: AccountingMath.format(periodImbalance),
      closingImbalanceAmount: AccountingMath.format(closingImbalance),
      isBalanced,
      reconciliationStatus: isBalanced ? 'BALANCED' : 'DISCREPANCY',
      imbalanceAmount: AccountingMath.format(imbalanceAmount),
    };
  }

  /**
   * Generates Date-Filtered Trial Balance inside a RepeatableRead snapshot.
   */
  static async getTrialBalance(
    companyId: string,
    options?: { fromDate?: string; toDate?: string }
  ): Promise<TrialBalanceReport> {
    return runInRepeatableReadSnapshot((db) =>
      this.computeTrialBalanceWithClient(db, companyId, options)
    );
  }

  /**
   * Generates Profit & Loss Statement (BR-1):
   * Period-activity ONLY for [fromDate, toDate]:
   * - Income: periodCredit - periodDebit
   * - Expense: periodDebit - periodCredit
   * Prior-period cumulative balances before fromDate are excluded.
   */
  static async getProfitAndLoss(
    companyId: string,
    options?: { fromDate?: string; toDate?: string }
  ): Promise<ProfitAndLossReport> {
    const tb = await this.getTrialBalance(companyId, options);

    const incomeMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();
    const expenseMap = new Map<
      string,
      { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
    >();

    let totalIncome = new Decimal(0);
    let totalExpense = new Decimal(0);

    for (const row of tb.rows) {
      if (row.rootType === 'INCOME') {
        const netIncome = AccountingMath.from(row.periodCredit).minus(
          AccountingMath.from(row.periodDebit)
        );
        if (AccountingMath.isZero(netIncome)) continue;
        if (!incomeMap.has(row.groupName)) {
          incomeMap.set(row.groupName, { ledgers: [], subtotal: new Decimal(0) });
        }
        const group = incomeMap.get(row.groupName)!;
        group.ledgers.push({
          name: row.name,
          code: row.code,
          amount: AccountingMath.format(netIncome),
        });
        group.subtotal = group.subtotal.plus(netIncome);
        totalIncome = totalIncome.plus(netIncome);
      } else if (row.rootType === 'EXPENSE') {
        const netExpense = AccountingMath.from(row.periodDebit).minus(
          AccountingMath.from(row.periodCredit)
        );
        if (AccountingMath.isZero(netExpense)) continue;
        if (!expenseMap.has(row.groupName)) {
          expenseMap.set(row.groupName, { ledgers: [], subtotal: new Decimal(0) });
        }
        const group = expenseMap.get(row.groupName)!;
        group.ledgers.push({
          name: row.name,
          code: row.code,
          amount: AccountingMath.format(netExpense),
        });
        group.subtotal = group.subtotal.plus(netExpense);
        totalExpense = totalExpense.plus(netExpense);
      }
    }

    const netProfit = totalIncome.minus(totalExpense);

    return {
      companyId,
      currency: tb.currency,
      fromDate: tb.fromDate,
      toDate: tb.toDate,
      incomeGroups: Array.from(incomeMap.entries()).map(([name, data]) => ({
        groupName: name,
        ledgers: data.ledgers,
        subtotal: AccountingMath.format(data.subtotal),
      })),
      totalIncome: AccountingMath.format(totalIncome),
      expenseGroups: Array.from(expenseMap.entries()).map(([name, data]) => ({
        groupName: name,
        ledgers: data.ledgers,
        subtotal: AccountingMath.format(data.subtotal),
      })),
      totalExpense: AccountingMath.format(totalExpense),
      netProfit: AccountingMath.format(netProfit),
      isProfitable: AccountingMath.gte(netProfit, 0),
    };
  }

  /**
   * Generates Balance Sheet (BR-1 + A2):
   * Assets = Liabilities + Equity (including cumulative unclosed net profit through asOfDate)
   * Computed from a SINGLE Trial Balance scan inside a RepeatableRead snapshot so
   * Assets, Liabilities, Equity, and Unclosed Net Profit can never drift across concurrent posts.
   */
  static async getBalanceSheet(
    companyId: string,
    options?: { asOfDate?: string }
  ): Promise<BalanceSheetReport> {
    let toDate: string;
    if (options?.asOfDate !== undefined && options.asOfDate !== '') {
      toDate = parseCalendarDate(options.asOfDate, 'asOfDate').dateStr;
    } else {
      const companyTimezone = await WorkPolicyService.resolveCompanyTimezone(companyId);
      toDate = getLocalCalendarDateStr(companyTimezone);
    }

    return runInRepeatableReadSnapshot(async (db) => {
      const tb = await this.computeTrialBalanceWithClient(db, companyId, { toDate });

      const assetMap = new Map<
        string,
        { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
      >();
      const liabilityMap = new Map<
        string,
        { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
      >();
      const equityMap = new Map<
        string,
        { ledgers: Array<{ name: string; code?: string | null; amount: string }>; subtotal: Decimal }
      >();

      let totalAssets = new Decimal(0);
      let totalLiabilities = new Decimal(0);
      let totalEquity = new Decimal(0);
      let cumulativeIncome = new Decimal(0);
      let cumulativeExpense = new Decimal(0);

      for (const row of tb.rows) {
        if (row.rootType === 'ASSET') {
          const netAsset = AccountingMath.from(row.closingDebit).minus(
            AccountingMath.from(row.closingCredit)
          );
          if (AccountingMath.isZero(netAsset)) continue;
          if (!assetMap.has(row.groupName)) {
            assetMap.set(row.groupName, { ledgers: [], subtotal: new Decimal(0) });
          }
          const g = assetMap.get(row.groupName)!;
          g.ledgers.push({ name: row.name, code: row.code, amount: AccountingMath.format(netAsset) });
          g.subtotal = g.subtotal.plus(netAsset);
          totalAssets = totalAssets.plus(netAsset);
        } else if (row.rootType === 'LIABILITY') {
          const netLiab = AccountingMath.from(row.closingCredit).minus(
            AccountingMath.from(row.closingDebit)
          );
          if (AccountingMath.isZero(netLiab)) continue;
          if (!liabilityMap.has(row.groupName)) {
            liabilityMap.set(row.groupName, { ledgers: [], subtotal: new Decimal(0) });
          }
          const g = liabilityMap.get(row.groupName)!;
          g.ledgers.push({ name: row.name, code: row.code, amount: AccountingMath.format(netLiab) });
          g.subtotal = g.subtotal.plus(netLiab);
          totalLiabilities = totalLiabilities.plus(netLiab);
        } else if (row.rootType === 'EQUITY') {
          const netEq = AccountingMath.from(row.closingCredit).minus(
            AccountingMath.from(row.closingDebit)
          );
          if (AccountingMath.isZero(netEq)) continue;
          if (!equityMap.has(row.groupName)) {
            equityMap.set(row.groupName, { ledgers: [], subtotal: new Decimal(0) });
          }
          const g = equityMap.get(row.groupName)!;
          g.ledgers.push({ name: row.name, code: row.code, amount: AccountingMath.format(netEq) });
          g.subtotal = g.subtotal.plus(netEq);
          totalEquity = totalEquity.plus(netEq);
        } else if (row.rootType === 'INCOME') {
          // Cumulative unclosed income through asOfDate from the same TB snapshot
          cumulativeIncome = cumulativeIncome.plus(
            AccountingMath.from(row.closingCredit).minus(AccountingMath.from(row.closingDebit))
          );
        } else if (row.rootType === 'EXPENSE') {
          // Cumulative unclosed expense through asOfDate from the same TB snapshot
          cumulativeExpense = cumulativeExpense.plus(
            AccountingMath.from(row.closingDebit).minus(AccountingMath.from(row.closingCredit))
          );
        }
      }

      // Add cumulative unclosed net profit/loss into equity
      const currentPeriodProfit = cumulativeIncome.minus(cumulativeExpense);
      const totalEquityWithProfit = totalEquity.plus(currentPeriodProfit);
      const totalLiabAndEquity = totalLiabilities.plus(totalEquityWithProfit);

      const isBalanced = AccountingMath.equals(totalAssets, totalLiabAndEquity);
      const discrepancy = AccountingMath.abs(totalAssets.minus(totalLiabAndEquity));

      return {
        companyId,
        currency: tb.currency,
        asOfDate: toDate,
        assetGroups: Array.from(assetMap.entries()).map(([name, data]) => ({
          groupName: name,
          ledgers: data.ledgers,
          subtotal: AccountingMath.format(data.subtotal),
        })),
        totalAssets: AccountingMath.format(totalAssets),
        liabilityGroups: Array.from(liabilityMap.entries()).map(([name, data]) => ({
          groupName: name,
          ledgers: data.ledgers,
          subtotal: AccountingMath.format(data.subtotal),
        })),
        totalLiabilities: AccountingMath.format(totalLiabilities),
        equityGroups: Array.from(equityMap.entries()).map(([name, data]) => ({
          groupName: name,
          ledgers: data.ledgers,
          subtotal: AccountingMath.format(data.subtotal),
        })),
        currentPeriodProfit: AccountingMath.format(currentPeriodProfit),
        totalEquity: AccountingMath.format(totalEquityWithProfit),
        totalLiabilitiesAndEquity: AccountingMath.format(totalLiabAndEquity),
        isBalanced,
        discrepancy: AccountingMath.format(discrepancy),
      };
    });
  }

  /**
   * Helper to classify asset ledger as CASH or BANK.
   * Batch 9 A3:
   * - Supports authoritative active CompanyBankAccount.ledgerId mappings (`isMappedActiveBank`).
   * - Excludes payment-classified ledgers, customer receivable ledgers, and non-liquid assets
   *   (advances, prepaids, deposits, inventory, fixed assets, tax/clearing/suspense accounts).
   */
  static classifyCashOrBankLedger(
    ledgerName: string,
    groupName?: string,
    options?: {
      isMappedActiveBank?: boolean;
      hasAuthoritativeBankMappings?: boolean;
      paymentClassification?: string | null;
      isCustomerReceivable?: boolean;
    }
  ): 'CASH' | 'BANK' | 'OTHER' {
    if (options?.paymentClassification != null) {
      return 'OTHER';
    }
    if (options?.isCustomerReceivable) {
      return 'OTHER';
    }

    const text = `${ledgerName} ${groupName || ''}`.toLowerCase();

    // Receivables / payables / debtors / creditors can never be cash or bank book accounts
    if (/\b(receivables?|debtors?|payables?|creditors?)\b/i.test(text)) {
      return 'OTHER';
    }

    // Active CompanyBankAccount.ledgerId mapping is authoritative BANK
    if (options?.isMappedActiveBank === true) {
      return 'BANK';
    }

    // Restricted non-liquid asset exclusions
    if (
      /\b(inventories|inventory|stocks?|prepaids?|advances?|security\s*deposits?|equipment|machinery|buildings?|furniture|vehicles?|asset\s*clearing|fixed\s*assets?|clearing|suspense|intangibles?|investments?|loans?|tax(?:es)?|tds|gst|vat)\b/i.test(
        text
      )
    ) {
      return 'OTHER';
    }

    if (/\b(cash|vault|till|drawer|petty)\b/i.test(text)) {
      return 'CASH';
    }

    // When CompanyBankAccount mappings exist in this company, only mapped ledgers are BANK.
    // When no bank mappings exist yet (or in legacy partial mocks), fall back to bank naming rules.
    if (options?.hasAuthoritativeBankMappings) {
      return 'OTHER';
    }

    if (
      /\b(bank|checking|savings|deposit|current account|treasury|wire|jpmorgan|chase|bofa|citi|wells|barclays|hsbc|svb)\b/i.test(
        text
      )
    ) {
      return 'BANK';
    }

    return 'OTHER';
  }

  /**
   * Generates Cash Book or Bank Book Report (Batch 9 A2 & A3 hardened):
   * - Tenant isolation + RepeatableRead snapshot
   * - Authoritative Bank classification via active CompanyBankAccount.ledgerId mappings
   * - Strict rejection of non-cash / non-bank ledgers passed via ledgerId (HTTP 400)
   * - Zero fallback to arbitrary non-cash/non-bank assetLedgers[0]
   * - Live currentBalance per eligible ledger via single DB groupBy when supported
   */
  static async getCashOrBankBook(
    companyId: string,
    bookType: CashBankBookType,
    options?: { ledgerId?: string; fromDate?: string; toDate?: string }
  ): Promise<CashBankBookReport> {
    const { from, to } = parseReportDateRange(options);

    return runInRepeatableReadSnapshot(async (db) => {
      // 1. Fetch all asset ledgers + authoritative bank/customer links
      const [assetLedgers, bankAccounts, customers] = await Promise.all([
        db.accountLedger.findMany({
          where: {
            companyId,
            group: { rootType: 'ASSET' },
          },
          include: { group: true },
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        }),
        typeof db.companyBankAccount?.findMany === 'function'
          ? db.companyBankAccount.findMany({
              where: {
                companyId,
                isActive: true,
                ledgerId: { not: null },
              },
              select: { ledgerId: true },
            })
          : Promise.resolve([]),
        typeof db.customer?.findMany === 'function'
          ? db.customer.findMany({
              where: {
                companyId,
                receivableLedgerId: { not: null },
              },
              select: { receivableLedgerId: true },
            })
          : Promise.resolve([]),
      ]);

      const mappedBankLedgerIds = new Set<string>();
      for (const acc of bankAccounts || []) {
        if (acc?.ledgerId) mappedBankLedgerIds.add(acc.ledgerId);
      }
      const hasAuthoritativeBankMappings = mappedBankLedgerIds.size > 0;

      const customerReceivableLedgerIds = new Set<string>();
      for (const c of customers || []) {
        if (c?.receivableLedgerId) customerReceivableLedgerIds.add(c.receivableLedgerId);
      }

      const classifyLedger = (l: any): 'CASH' | 'BANK' | 'OTHER' =>
        this.classifyCashOrBankLedger(l.name, l.group?.name, {
          isMappedActiveBank: mappedBankLedgerIds.has(l.id),
          hasAuthoritativeBankMappings,
          paymentClassification: l.paymentClassification ?? null,
          isCustomerReceivable: customerReceivableLedgerIds.has(l.id),
        });

      const eligibleAssetLedgers: Array<{ ledger: any; category: 'CASH' | 'BANK' }> = [];
      for (const l of assetLedgers) {
        const cat = classifyLedger(l);
        if (cat !== 'OTHER') {
          eligibleAssetLedgers.push({ ledger: l, category: cat });
        }
      }

      // Compute live currentBalance per eligible ledger using single DB groupBy when available
      const liveBalancesByLedgerId = new Map<string, { debit: Decimal; credit: Decimal }>();
      if (
        eligibleAssetLedgers.length > 0 &&
        typeof db.journalLine?.groupBy === 'function'
      ) {
        const grouped = await db.journalLine.groupBy({
          by: ['ledgerId'],
          where: {
            companyId,
            ledgerId: { in: eligibleAssetLedgers.map((e) => e.ledger.id) },
            journal: {
              companyId,
              status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
              entryDate: { lt: to.nextDayUtc },
            },
          },
          _sum: { debit: true, credit: true },
        });
        for (const g of grouped || []) {
          liveBalancesByLedgerId.set(g.ledgerId, {
            debit: AccountingMath.from(g._sum?.debit),
            credit: AccountingMath.from(g._sum?.credit),
          });
        }
      }

      const eligibleLedgers: CashBankBookEligibleLedger[] = eligibleAssetLedgers.map(
        ({ ledger: l, category }) => {
          const ob = AccountingMath.from(l.openingBalance);
          const posted = liveBalancesByLedgerId.get(l.id);
          const totalDebit = (
            l.openingBalanceType === 'DEBIT' ? ob : new Decimal(0)
          ).plus(posted?.debit ?? new Decimal(0));
          const totalCredit = (
            l.openingBalanceType === 'CREDIT' ? ob : new Decimal(0)
          ).plus(posted?.credit ?? new Decimal(0));
          const net = totalDebit.minus(totalCredit);
          const currentBalance = AccountingMath.gte(net, 0) ? net : net.abs();
          const currentBalanceType: BalanceType = AccountingMath.gte(net, 0)
            ? 'DEBIT'
            : 'CREDIT';

          return {
            id: l.id,
            name: l.name,
            code: l.code ?? null,
            currency: l.currency,
            category,
            currentBalance: AccountingMath.format(currentBalance),
            currentBalanceType,
          };
        }
      );

      // 2. Select target ledger
      let targetLedger: any | null = null;

      if (options?.ledgerId) {
        const requested = await db.accountLedger.findUnique({
          where: { id: options.ledgerId },
          include: { group: true },
        });

        if (!requested || requested.companyId !== companyId) {
          throw createReportError('Ledger not found in this company.', 404);
        }

        if (requested.group.rootType !== 'ASSET') {
          throw createReportError('Selected ledger must be an asset account.', 400);
        }

        const requestedCategory = classifyLedger(requested);
        if (requestedCategory !== bookType) {
          throw createReportError(
            bookType === 'CASH'
              ? 'Selected ledger is not an eligible cash account.'
              : 'Selected ledger is not an eligible bank account.',
            400,
            'INELIGIBLE_BOOK_LEDGER'
          );
        }

        targetLedger = requested;
      } else {
        // Select ONLY the first eligible ledger matching bookType (never fallback to assetLedgers[0])
        const match = eligibleAssetLedgers.find((entry) => entry.category === bookType);
        targetLedger = match ? match.ledger : null;
      }

      if (!targetLedger) {
        return {
          companyId,
          bookType,
          ledger: null,
          eligibleLedgers,
          fromDate: from.dateStr,
          toDate: to.dateStr,
          openingBalance: '0.0000',
          openingBalanceType: 'DEBIT',
          lines: [],
          totalDebit: '0.0000',
          totalCredit: '0.0000',
          closingBalance: '0.0000',
          closingBalanceType: 'DEBIT',
        };
      }

      // 3. Pre-period calculations (transactions before fromDate)
      const { preDebit, preCredit } = await this.sumPrePeriodLedgerPostings(
        db,
        companyId,
        targetLedger.id,
        from.startOfDayUtc
      );

      const configuredOb = AccountingMath.from(targetLedger.openingBalance);
      let initialDebit =
        targetLedger.openingBalanceType === 'DEBIT' ? configuredOb : new Decimal(0);
      let initialCredit =
        targetLedger.openingBalanceType === 'CREDIT' ? configuredOb : new Decimal(0);

      initialDebit = initialDebit.plus(preDebit);
      initialCredit = initialCredit.plus(preCredit);

      let startingBalance: Decimal;
      let startingBalanceType: BalanceType;
      const netStart = initialDebit.minus(initialCredit);
      if (AccountingMath.gte(netStart, 0)) {
        startingBalance = netStart;
        startingBalanceType = 'DEBIT';
      } else {
        startingBalance = netStart.abs();
        startingBalanceType = 'CREDIT';
      }

      // 4. Fetch period journal postings
      const periodLines = await db.journalLine.findMany({
        where: {
          ledgerId: targetLedger.id,
          companyId,
          journal: {
            companyId,
            status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
            entryDate: { gte: from.startOfDayUtc, lt: to.nextDayUtc },
          },
        },
        include: {
          journal: {
            include: {
              lines: {
                include: {
                  ledger: {
                    select: { id: true, code: true, name: true },
                  },
                },
                orderBy: { lineNumber: 'asc' },
              },
            },
          },
        },
        orderBy: [
          { journal: { entryDate: 'asc' } },
          { journal: { voucherNumber: 'asc' } },
          { lineNumber: 'asc' },
        ],
      });

      // 5. Line-by-line running balance and counterparty resolution
      let currentNetDebit = initialDebit;
      let currentNetCredit = initialCredit;
      let periodTotalDebit = new Decimal(0);
      let periodTotalCredit = new Decimal(0);

      const lines: CashBankBookLine[] = [];

      for (const line of periodLines) {
        const debit = AccountingMath.from(line.debit);
        const credit = AccountingMath.from(line.credit);

        periodTotalDebit = periodTotalDebit.plus(debit);
        periodTotalCredit = periodTotalCredit.plus(credit);

        currentNetDebit = currentNetDebit.plus(debit);
        currentNetCredit = currentNetCredit.plus(credit);

        const net = currentNetDebit.minus(currentNetCredit);
        let runningBal: Decimal;
        let runningType: BalanceType;
        if (AccountingMath.gte(net, 0)) {
          runningBal = net;
          runningType = 'DEBIT';
        } else {
          runningBal = net.abs();
          runningType = 'CREDIT';
        }

        // Resolve counterparty account(s)
        const opposingLines = line.journal.lines.filter(
          (l: any) => l.ledgerId !== targetLedger!.id
        );
        let counterpartyAccount = '';
        let counterpartyLedgerId: string | null = null;

        if (opposingLines.length === 1) {
          counterpartyAccount = opposingLines[0].ledger?.name || 'Opposing Ledger';
          counterpartyLedgerId = opposingLines[0].ledgerId;
        } else if (opposingLines.length > 1) {
          const names = opposingLines.map((l: any) => l.ledger?.name).filter(Boolean);
          counterpartyAccount = names.join(', ');
        } else {
          counterpartyAccount = line.description || line.journal.narration || targetLedger.name;
        }

        lines.push({
          id: line.id,
          lineId: line.id,
          journalId: line.journal.id,
          voucherNumber: line.journal.voucherNumber,
          entryDate: line.journal.entryDate.toISOString().split('T')[0],
          reference: line.journal.reference,
          narration: line.description || line.journal.narration,
          counterpartyAccount,
          counterpartyLedgerId,
          debit: AccountingMath.format(debit),
          credit: AccountingMath.format(credit),
          runningBalance: AccountingMath.format(runningBal),
          runningBalanceType: runningType,
        });
      }

      // 6. Net closing balance
      const finalNet = currentNetDebit.minus(currentNetCredit);
      let closingBal: Decimal;
      let closingType: BalanceType;
      if (AccountingMath.gte(finalNet, 0)) {
        closingBal = finalNet;
        closingType = 'DEBIT';
      } else {
        closingBal = finalNet.abs();
        closingType = 'CREDIT';
      }

      const ledgerItem: AccountLedgerItem = {
        id: targetLedger.id,
        companyId: targetLedger.companyId,
        groupId: targetLedger.groupId,
        groupName: targetLedger.group.name,
        rootType: targetLedger.group.rootType,
        code: targetLedger.code,
        name: targetLedger.name,
        description: targetLedger.description,
        currency: targetLedger.currency,
        isActive: targetLedger.isActive,
        openingBalance: AccountingMath.format(targetLedger.openingBalance),
        openingBalanceType: targetLedger.openingBalanceType,
        createdAt: targetLedger.createdAt.toISOString(),
      };

      return {
        companyId,
        bookType,
        ledger: ledgerItem,
        eligibleLedgers,
        fromDate: from.dateStr,
        toDate: to.dateStr,
        openingBalance: AccountingMath.format(startingBalance),
        openingBalanceType: startingBalanceType,
        lines,
        totalDebit: AccountingMath.format(periodTotalDebit),
        totalCredit: AccountingMath.format(periodTotalCredit),
        closingBalance: AccountingMath.format(closingBal),
        closingBalanceType: closingType,
      };
    });
  }

  static async getCashBook(
    companyId: string,
    options?: { ledgerId?: string; fromDate?: string; toDate?: string }
  ): Promise<CashBankBookReport> {
    return this.getCashOrBankBook(companyId, 'CASH', options);
  }

  static async getBankBook(
    companyId: string,
    options?: { ledgerId?: string; fromDate?: string; toDate?: string }
  ): Promise<CashBankBookReport> {
    return this.getCashOrBankBook(companyId, 'BANK', options);
  }
}
