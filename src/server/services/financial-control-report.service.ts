import { prisma } from '../db/client.js';
import {
  AccountRootType,
  BalanceType,
  CustomerReceivablesAgingReport,
  DayBookEntry,
  DayBookReport,
  FinancialIntegrityCheckItem,
  FinancialIntegrityCheckStatus,
  FinancialIntegrityDiagnosticsReport,
  InvoiceStatus,
  JournalSourceModule,
  JournalStatus,
  PaymentLedgerClassification,
  ReceivablesAgingCustomerRow,
  ReceivablesAgingInvoiceRow,
  SalesTaxSummaryInvoiceRow,
  SalesTaxSummaryRateRow,
  SalesTaxSummaryReport,
  SupplierPayablesLedgerRow,
  SupplierPayablesReport,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate, parseReportDateRange } from '../accounting/calendar-date.js';
import { AccountingReportService } from './accounting-report.service.js';
import { JournalService } from './journal.service.js';
import { WorkPolicyService, getLocalCalendarDateStr } from './work-policy.service.js';

const EFFECTIVE_JOURNAL_STATUSES = ['POSTED', 'REVERSED'] as const;

const JOURNAL_SOURCE_INCLUDE = {
  invoices: { select: { id: true }, take: 1 },
  receipts: { select: { id: true }, take: 1 },
  payslips: { select: { id: true }, take: 1 },
  expenseClaims: { select: { id: true }, take: 1 },
  expensePaymentClaims: { select: { id: true }, take: 1 },
  paymentVouchers: { select: { id: true }, take: 1 },
  paymentVoucherReversals: { select: { id: true }, take: 1 },
};

async function runInRepeatableReadSnapshot<T>(work: (db: any) => Promise<T>): Promise<T> {
  if (typeof (prisma as any).$transaction === 'function') {
    return (prisma as any).$transaction(async (tx: any) => work(tx), {
      isolationLevel: 'RepeatableRead',
    });
  }
  return work(prisma);
}

async function resolveCompanyCurrency(companyId: string, db: any): Promise<string> {
  if (typeof db.company?.findUnique === 'function') {
    const company = await db.company.findUnique({
      where: { id: companyId },
      select: { currency: true },
    });
    if (company?.currency && typeof company.currency === 'string' && company.currency.trim()) {
      return company.currency.trim().toUpperCase();
    }
  }
  return 'USD';
}

async function resolveCompanyTodayStr(companyId: string, db: any): Promise<string> {
  const tz = await WorkPolicyService.resolveCompanyTimezone(companyId, db);
  return getLocalCalendarDateStr(tz, new Date());
}

async function aggregateJournalLinesByLedger(
  db: any,
  where: Record<string, any>
): Promise<Map<string, { debit: Decimal; credit: Decimal }>> {
  const map = new Map<string, { debit: Decimal; credit: Decimal }>();
  if (typeof db.journalLine?.groupBy === 'function') {
    const grouped = await db.journalLine.groupBy({
      by: ['ledgerId'],
      where,
      _sum: { debit: true, credit: true },
    });
    for (const row of grouped) {
      map.set(row.ledgerId, {
        debit: AccountingMath.from(row._sum?.debit ?? 0),
        credit: AccountingMath.from(row._sum?.credit ?? 0),
      });
    }
    return map;
  }

  if (typeof db.journalLine?.findMany === 'function') {
    const rows = await db.journalLine.findMany({
      where,
      select: { ledgerId: true, debit: true, credit: true },
    });
    for (const r of rows) {
      const cur = map.get(r.ledgerId) || { debit: new Decimal(0), credit: new Decimal(0) };
      cur.debit = cur.debit.plus(AccountingMath.from(r.debit));
      cur.credit = cur.credit.plus(AccountingMath.from(r.credit));
      map.set(r.ledgerId, cur);
    }
  }
  return map;
}

export class FinancialControlReportService {
  /**
   * BR-6 Report 1: Chronological Day Book (all posted/reversed journals in date range,
   * optionally filtered by sourceModule).
   */
  static async getDayBook(
    companyId: string,
    filters?: {
      fromDate?: string;
      toDate?: string;
      sourceModule?: JournalSourceModule;
    }
  ): Promise<DayBookReport> {
    return runInRepeatableReadSnapshot(async (db) => {
      const todayStr = await resolveCompanyTodayStr(companyId, db);
      const effectiveFrom = filters?.fromDate || todayStr;
      const effectiveTo = filters?.toDate || todayStr;
      const { from, to } = parseReportDateRange({
        fromDate: effectiveFrom,
        toDate: effectiveTo,
      });
      const currency = await resolveCompanyCurrency(companyId, db);

      const rawEntries = await db.journalEntry.findMany({
        where: {
          companyId,
          status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
          entryDate: {
            gte: from!.startOfDayUtc,
            lt: to!.nextDayUtc,
          },
        },
        orderBy: [{ entryDate: 'asc' }, { voucherNumber: 'asc' }],
        include: {
          createdByUser: { select: { fullName: true } },
          postedByUser: { select: { fullName: true } },
          ...JOURNAL_SOURCE_INCLUDE,
          lines: {
            orderBy: { lineNumber: 'asc' },
            include: {
              ledger: {
                select: {
                  id: true,
                  code: true,
                  name: true,
                  group: { select: { rootType: true } },
                },
              },
            },
          },
        },
      });

      const entries: DayBookEntry[] = [];
      let totalDebit = new Decimal(0);
      let totalCredit = new Decimal(0);
      let lineCount = 0;

      for (const j of rawEntries) {
        const sourceModule = JournalService.deriveSourceModule(j);
        if (filters?.sourceModule && sourceModule !== filters.sourceModule) {
          continue;
        }

        let entryDebit = new Decimal(0);
        let entryCredit = new Decimal(0);
        const mappedLines = (j.lines || []).map((l: any) => {
          const d = AccountingMath.from(l.debit);
          const c = AccountingMath.from(l.credit);
          entryDebit = entryDebit.plus(d);
          entryCredit = entryCredit.plus(c);
          lineCount++;
          return {
            lineId: l.id,
            lineNumber: l.lineNumber,
            ledgerId: l.ledgerId,
            ledgerCode: l.ledger?.code ?? null,
            ledgerName: l.ledger?.name ?? '',
            rootType: (l.ledger?.group?.rootType || 'ASSET') as AccountRootType,
            debit: AccountingMath.format(d),
            credit: AccountingMath.format(c),
            description: l.description ?? null,
          };
        });

        totalDebit = totalDebit.plus(entryDebit);
        totalCredit = totalCredit.plus(entryCredit);

        entries.push({
          journalId: j.id,
          voucherNumber: j.voucherNumber,
          entryDate:
            j.entryDate instanceof Date
              ? j.entryDate.toISOString().split('T')[0]
              : String(j.entryDate).slice(0, 10),
          sourceModule,
          status: j.status as JournalStatus,
          narration: j.narration || '',
          reference: j.reference ?? null,
          totalDebit: AccountingMath.format(entryDebit),
          totalCredit: AccountingMath.format(entryCredit),
          createdByUserName: j.createdByUser?.fullName ?? null,
          postedByUserName: j.postedByUser?.fullName ?? null,
          postedAt: j.postedAt ? new Date(j.postedAt).toISOString() : null,
          lines: mappedLines,
        });
      }

      return {
        companyId,
        currency,
        fromDate: from!.dateStr,
        toDate: to!.dateStr,
        sourceModule: filters?.sourceModule || 'ALL',
        entries,
        entryCount: entries.length,
        lineCount,
        totalDebit: AccountingMath.format(totalDebit),
        totalCredit: AccountingMath.format(totalCredit),
        isBalanced: AccountingMath.equals(totalDebit, totalCredit),
      };
    });
  }

  /**
   * BR-6 Report 2: Customer Receivables & Aging (Current, 1-30, 31-60, 61-90, 90+ days past due)
   * with unallocated customer receipt credits and reconciliation to AR GL ledgers.
   */
  static async getCustomerReceivablesAging(
    companyId: string,
    filters?: { asOfDate?: string }
  ): Promise<CustomerReceivablesAgingReport> {
    return runInRepeatableReadSnapshot(async (db) => {
      const todayStr = await resolveCompanyTodayStr(companyId, db);
      const parsedAsOf = parseCalendarDate(filters?.asOfDate || todayStr, 'asOfDate');
      const currency = await resolveCompanyCurrency(companyId, db);

      // 1. Load non-DRAFT, non-VOID invoices issued on or before asOfDate
      const invoices = await db.invoice.findMany({
        where: {
          companyId,
          status: { notIn: ['DRAFT', 'VOID'] },
          invoiceDate: { lt: parsedAsOf.nextDayUtc },
        },
        include: {
          customer: { select: { id: true, code: true, name: true, receivableLedgerId: true } },
          allocations: {
            include: {
              receipt: { select: { id: true, status: true, receiptDate: true } },
            },
          },
        },
        orderBy: [{ dueDate: 'asc' }, { invoiceNumber: 'asc' }],
      });

      // 2. Load POSTED customer receipts on or before asOfDate to compute unallocated credits as of asOfDate
      const receipts =
        typeof db.customerReceipt?.findMany === 'function'
          ? await db.customerReceipt.findMany({
              where: {
                companyId,
                status: 'POSTED',
                receiptDate: { lt: parsedAsOf.nextDayUtc },
              },
              include: {
                customer: { select: { id: true, code: true, name: true, receivableLedgerId: true } },
                allocations: {
                  include: {
                    invoice: { select: { id: true, status: true, invoiceDate: true } },
                  },
                },
              },
            })
          : [];

      type CustomerAcc = {
        customerId: string | null;
        customerCode: string | null;
        customerName: string;
        current: Decimal;
        days1To30: Decimal;
        days31To60: Decimal;
        days61To90: Decimal;
        days90Plus: Decimal;
        totalOutstanding: Decimal;
        unallocatedCredits: Decimal;
        invoices: ReceivablesAgingInvoiceRow[];
      };

      const customerMap = new Map<string, CustomerAcc>();
      const getOrCreateCustomer = (
        customerId: string | null,
        customerCode: string | null,
        customerName: string
      ): CustomerAcc => {
        const key = customerId || `name:${customerName.trim().toLowerCase()}`;
        let acc = customerMap.get(key);
        if (!acc) {
          acc = {
            customerId,
            customerCode,
            customerName,
            current: new Decimal(0),
            days1To30: new Decimal(0),
            days31To60: new Decimal(0),
            days61To90: new Decimal(0),
            days90Plus: new Decimal(0),
            totalOutstanding: new Decimal(0),
            unallocatedCredits: new Decimal(0),
            invoices: [],
          };
          customerMap.set(key, acc);
        }
        return acc;
      };

      const asOfMs = parsedAsOf.startOfDayUtc.getTime();
      const arLedgerIds = new Set<string>();

      for (const inv of invoices) {
        if (inv.customer?.receivableLedgerId) {
          arLedgerIds.add(inv.customer.receivableLedgerId);
        }

        const total = AccountingMath.from(inv.total);
        let paidAsOf: Decimal;
        if (Array.isArray(inv.allocations)) {
          paidAsOf = new Decimal(0);
          for (const alloc of inv.allocations) {
            if (
              alloc.receipt &&
              alloc.receipt.status === 'POSTED' &&
              new Date(alloc.receipt.receiptDate).getTime() < parsedAsOf.nextDayUtc.getTime()
            ) {
              paidAsOf = paidAsOf.plus(AccountingMath.from(alloc.allocatedAmount));
            }
          }
        } else {
          paidAsOf = AccountingMath.from(inv.amountPaid);
        }

        let balanceDue = total.minus(paidAsOf);
        if (AccountingMath.lt(balanceDue, 0)) {
          balanceDue = new Decimal(0);
        }

        if (AccountingMath.isZero(balanceDue)) {
          continue;
        }

        const invDateStr =
          inv.invoiceDate instanceof Date
            ? inv.invoiceDate.toISOString().split('T')[0]
            : String(inv.invoiceDate).slice(0, 10);
        const dueDateStr =
          inv.dueDate instanceof Date
            ? inv.dueDate.toISOString().split('T')[0]
            : String(inv.dueDate).slice(0, 10);
        const dueMs = parseCalendarDate(dueDateStr, 'dueDate').startOfDayUtc.getTime();
        const daysPastDue = Math.floor((asOfMs - dueMs) / 86_400_000);

        let bucket: ReceivablesAgingInvoiceRow['bucket'];
        const custAcc = getOrCreateCustomer(
          inv.customerId ?? null,
          inv.customer?.code ?? null,
          inv.customer?.name || inv.customerName
        );

        if (daysPastDue <= 0) {
          bucket = 'CURRENT';
          custAcc.current = custAcc.current.plus(balanceDue);
        } else if (daysPastDue <= 30) {
          bucket = '1_30';
          custAcc.days1To30 = custAcc.days1To30.plus(balanceDue);
        } else if (daysPastDue <= 60) {
          bucket = '31_60';
          custAcc.days31To60 = custAcc.days31To60.plus(balanceDue);
        } else if (daysPastDue <= 90) {
          bucket = '61_90';
          custAcc.days61To90 = custAcc.days61To90.plus(balanceDue);
        } else {
          bucket = '90_PLUS';
          custAcc.days90Plus = custAcc.days90Plus.plus(balanceDue);
        }

        custAcc.totalOutstanding = custAcc.totalOutstanding.plus(balanceDue);
        custAcc.invoices.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          invoiceDate: invDateStr,
          dueDate: dueDateStr,
          daysPastDue: Math.max(0, daysPastDue),
          bucket,
          status: inv.status as InvoiceStatus,
          total: AccountingMath.format(total),
          amountPaid: AccountingMath.format(paidAsOf),
          balanceDue: AccountingMath.format(balanceDue),
          currency: inv.currency || currency,
        });
      }

      // Compute unallocated customer receipt credits as of asOfDate
      for (const rec of receipts) {
        if (rec.receivableLedgerId) {
          arLedgerIds.add(rec.receivableLedgerId);
        }
        if (rec.customer?.receivableLedgerId) {
          arLedgerIds.add(rec.customer.receivableLedgerId);
        }

        let unallocated: Decimal;
        if (Array.isArray(rec.allocations)) {
          let allocatedAsOf = new Decimal(0);
          for (const alloc of rec.allocations) {
            if (
              alloc.invoice &&
              alloc.invoice.status !== 'DRAFT' &&
              alloc.invoice.status !== 'VOID' &&
              new Date(alloc.invoice.invoiceDate).getTime() < parsedAsOf.nextDayUtc.getTime()
            ) {
              allocatedAsOf = allocatedAsOf.plus(AccountingMath.from(alloc.allocatedAmount));
            }
          }
          unallocated = AccountingMath.from(rec.amount).minus(allocatedAsOf);
          if (AccountingMath.lt(unallocated, 0)) {
            unallocated = new Decimal(0);
          }
        } else {
          unallocated = AccountingMath.from(rec.unallocatedAmount);
        }

        if (AccountingMath.gt(unallocated, 0)) {
          const custAcc = getOrCreateCustomer(
            rec.customerId ?? null,
            rec.customer?.code ?? null,
            rec.customer?.name || 'Unknown Customer'
          );
          custAcc.unallocatedCredits = custAcc.unallocatedCredits.plus(unallocated);
        }
      }

      // Build sorted customer rows and overall totals
      let totalCurrent = new Decimal(0);
      let total1To30 = new Decimal(0);
      let total31To60 = new Decimal(0);
      let total61To90 = new Decimal(0);
      let total90Plus = new Decimal(0);
      let totalOutstanding = new Decimal(0);
      let totalUnallocatedCredits = new Decimal(0);

      const customers: ReceivablesAgingCustomerRow[] = Array.from(customerMap.values())
        .sort((a, b) => a.customerName.localeCompare(b.customerName))
        .map((c) => {
          const net = c.totalOutstanding.minus(c.unallocatedCredits);
          totalCurrent = totalCurrent.plus(c.current);
          total1To30 = total1To30.plus(c.days1To30);
          total31To60 = total31To60.plus(c.days31To60);
          total61To90 = total61To90.plus(c.days61To90);
          total90Plus = total90Plus.plus(c.days90Plus);
          totalOutstanding = totalOutstanding.plus(c.totalOutstanding);
          totalUnallocatedCredits = totalUnallocatedCredits.plus(c.unallocatedCredits);

          return {
            customerId: c.customerId,
            customerCode: c.customerCode,
            customerName: c.customerName,
            invoiceCount: c.invoices.length,
            totalOutstanding: AccountingMath.format(c.totalOutstanding),
            unallocatedCredits: AccountingMath.format(c.unallocatedCredits),
            netReceivable: AccountingMath.format(net),
            buckets: {
              current: AccountingMath.format(c.current),
              days1To30: AccountingMath.format(c.days1To30),
              days31To60: AccountingMath.format(c.days31To60),
              days61To90: AccountingMath.format(c.days61To90),
              days90Plus: AccountingMath.format(c.days90Plus),
            },
            invoices: c.invoices,
          };
        });

      const totalNetReceivable = totalOutstanding.minus(totalUnallocatedCredits);

      // 3. Reconcile against AR GL ledgers
      if (typeof db.companySetting?.findUnique === 'function') {
        const setting = await db.companySetting.findUnique({
          where: { companyId_key: { companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' } },
          select: { value: true },
        });
        if (setting?.value) {
          arLedgerIds.add(setting.value);
        }
      }

      if (typeof db.customer?.findMany === 'function') {
        const allCustomerAr = await db.customer.findMany({
          where: { companyId, receivableLedgerId: { not: null } },
          select: { receivableLedgerId: true },
        });
        for (const c of allCustomerAr) {
          if (c.receivableLedgerId) arLedgerIds.add(c.receivableLedgerId);
        }
      }

      if (typeof db.accountLedger?.findMany === 'function') {
        const namedArLedgers = await db.accountLedger.findMany({
          where: {
            companyId,
            group: { rootType: 'ASSET' },
            name: { contains: 'Receivable', mode: 'insensitive' },
          },
          select: { id: true },
        });
        for (const l of namedArLedgers) {
          arLedgerIds.add(l.id);
        }
      }

      let arGlBalance = new Decimal(0);
      const arIdArray = Array.from(arLedgerIds);
      if (arIdArray.length > 0 && typeof db.accountLedger?.findMany === 'function') {
        const arLedgers = await db.accountLedger.findMany({
          where: { companyId, id: { in: arIdArray } },
          select: { id: true, openingBalance: true, openingBalanceType: true },
        });
        const lineSums = await aggregateJournalLinesByLedger(db, {
          companyId,
          ledgerId: { in: arIdArray },
          journal: {
            status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
            entryDate: { lt: parsedAsOf.nextDayUtc },
          },
        });
        for (const ledger of arLedgers) {
          const ob = AccountingMath.from(ledger.openingBalance);
          const obSigned = ledger.openingBalanceType === 'DEBIT' ? ob : ob.negated();
          const sums = lineSums.get(ledger.id);
          const netActivity = sums ? sums.debit.minus(sums.credit) : new Decimal(0);
          arGlBalance = arGlBalance.plus(obSigned).plus(netActivity);
        }
      }

      const variance = totalNetReceivable.minus(arGlBalance);

      return {
        companyId,
        currency,
        asOfDate: parsedAsOf.dateStr,
        customers,
        totals: {
          current: AccountingMath.format(totalCurrent),
          days1To30: AccountingMath.format(total1To30),
          days31To60: AccountingMath.format(total31To60),
          days61To90: AccountingMath.format(total61To90),
          days90Plus: AccountingMath.format(total90Plus),
          totalOutstanding: AccountingMath.format(totalOutstanding),
          totalUnallocatedCredits: AccountingMath.format(totalUnallocatedCredits),
          totalNetReceivable: AccountingMath.format(totalNetReceivable),
        },
        glReconciliation: {
          arGlBalance: AccountingMath.format(arGlBalance),
          subledgerNetReceivable: AccountingMath.format(totalNetReceivable),
          variance: AccountingMath.format(variance),
          isReconciled: AccountingMath.isZero(variance),
          arLedgerCount: arIdArray.length,
        },
      };
    });
  }

  /**
   * BR-6 Report 3: Supplier Payables & Vendor Advances Summary (GL-backed).
   * Explicitly discloses that invoice-level supplier aging is not applicable because CoreERP
   * has no vendor purchase-bill subledger.
   */
  static async getSupplierPayables(
    companyId: string,
    filters?: { asOfDate?: string }
  ): Promise<SupplierPayablesReport> {
    return runInRepeatableReadSnapshot(async (db) => {
      const todayStr = await resolveCompanyTodayStr(companyId, db);
      const parsedAsOf = parseCalendarDate(filters?.asOfDate || todayStr, 'asOfDate');
      const currency = await resolveCompanyCurrency(companyId, db);

      const ledgers = await db.accountLedger.findMany({
        where: {
          companyId,
          paymentClassification: {
            in: ['SUPPLIER_PAYABLE', 'PURCHASE_PAYABLE', 'VENDOR_ADVANCE'],
          },
        },
        include: { group: true },
        orderBy: [{ code: 'asc' }, { name: 'asc' }],
      });

      const ledgerIds = ledgers.map((l: any) => l.id);
      const lineSums =
        ledgerIds.length > 0
          ? await aggregateJournalLinesByLedger(db, {
              companyId,
              ledgerId: { in: ledgerIds },
              journal: {
                status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
                entryDate: { lt: parsedAsOf.nextDayUtc },
              },
            })
          : new Map<string, { debit: Decimal; credit: Decimal }>();

      // Resolve lastActivityDate per ledger
      const lastActivityMap = new Map<string, string>();
      if (ledgerIds.length > 0 && typeof db.journalLine?.findMany === 'function') {
        const recentLines = await db.journalLine.findMany({
          where: {
            companyId,
            ledgerId: { in: ledgerIds },
            journal: {
              status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
              entryDate: { lt: parsedAsOf.nextDayUtc },
            },
          },
          select: {
            ledgerId: true,
            journal: { select: { entryDate: true } },
          },
          orderBy: { journal: { entryDate: 'desc' } },
        });
        for (const rl of recentLines || []) {
          if (!lastActivityMap.has(rl.ledgerId) && rl.journal?.entryDate) {
            const dt = rl.journal.entryDate;
            lastActivityMap.set(
              rl.ledgerId,
              dt instanceof Date ? dt.toISOString().split('T')[0] : String(dt).slice(0, 10)
            );
          }
        }
      }

      const payableLedgers: SupplierPayablesLedgerRow[] = [];
      const vendorAdvanceLedgers: SupplierPayablesLedgerRow[] = [];
      let totalSupplierPayables = new Decimal(0);
      let totalVendorAdvances = new Decimal(0);

      for (const l of ledgers) {
        const ob = AccountingMath.from(l.openingBalance);
        const obSignedDebit = l.openingBalanceType === 'DEBIT' ? ob : ob.negated();
        const sums = lineSums.get(l.id) || { debit: new Decimal(0), credit: new Decimal(0) };
        const closingSignedDebit = obSignedDebit.plus(sums.debit).minus(sums.credit);

        const closingBalance = AccountingMath.abs(closingSignedDebit);
        const closingBalanceType: BalanceType = AccountingMath.gt(closingSignedDebit, 0)
          ? 'DEBIT'
          : AccountingMath.lt(closingSignedDebit, 0)
            ? 'CREDIT'
            : l.paymentClassification === 'VENDOR_ADVANCE'
              ? 'DEBIT'
              : 'CREDIT';

        const isAdvance = l.paymentClassification === 'VENDOR_ADVANCE';
        // For payables, positive netAmount means credit balance owed to supplier (-closingSignedDebit)
        // For vendor advances, positive netAmount means debit balance held as advance (+closingSignedDebit)
        const netAmount = isAdvance ? closingSignedDebit : closingSignedDebit.negated();

        const row: SupplierPayablesLedgerRow = {
          ledgerId: l.id,
          code: l.code ?? null,
          name: l.name,
          groupName: l.group?.name ?? '',
          rootType: (l.group?.rootType || (isAdvance ? 'ASSET' : 'LIABILITY')) as AccountRootType,
          paymentClassification: (l.paymentClassification ?? null) as PaymentLedgerClassification | null,
          currency: (l.currency || currency).toUpperCase(),
          openingBalance: AccountingMath.format(ob),
          openingBalanceType: l.openingBalanceType as BalanceType,
          periodDebit: AccountingMath.format(sums.debit),
          periodCredit: AccountingMath.format(sums.credit),
          closingBalance: AccountingMath.format(closingBalance),
          closingBalanceType,
          netAmount: AccountingMath.format(netAmount),
          lastActivityDate: lastActivityMap.get(l.id) ?? null,
        };

        if (isAdvance) {
          vendorAdvanceLedgers.push(row);
          totalVendorAdvances = totalVendorAdvances.plus(netAmount);
        } else {
          payableLedgers.push(row);
          totalSupplierPayables = totalSupplierPayables.plus(netAmount);
        }
      }

      const netPayablePosition = totalSupplierPayables.minus(totalVendorAdvances);

      return {
        companyId,
        currency,
        asOfDate: parsedAsOf.dateStr,
        basisDisclosure:
          'GL-backed summary of ledgers classified as SUPPLIER_PAYABLE, PURCHASE_PAYABLE, and VENDOR_ADVANCE. CoreERP does not currently maintain a vendor purchase-bill subledger; invoice-level supplier aging buckets are not applicable.',
        payableLedgers,
        totalSupplierPayables: AccountingMath.format(totalSupplierPayables),
        vendorAdvanceLedgers,
        totalVendorAdvances: AccountingMath.format(totalVendorAdvances),
        netPayablePosition: AccountingMath.format(netPayablePosition),
      };
    });
  }

  /**
   * BR-6 Report 4: Sales & Output-Tax Summary (non-DRAFT, non-VOID Invoices & InvoiceLines,
   * reconciled against Revenue and Tax Payable GL ledgers; Quotations strictly excluded).
   */
  static async getSalesTaxSummary(
    companyId: string,
    filters?: { fromDate?: string; toDate?: string }
  ): Promise<SalesTaxSummaryReport> {
    return runInRepeatableReadSnapshot(async (db) => {
      const todayStr = await resolveCompanyTodayStr(companyId, db);
      const defaultFrom = `${todayStr.slice(0, 7)}-01`;
      const { from, to } = parseReportDateRange({
        fromDate: filters?.fromDate || defaultFrom,
        toDate: filters?.toDate || todayStr,
      });
      const currency = await resolveCompanyCurrency(companyId, db);

      const invoices = await db.invoice.findMany({
        where: {
          companyId,
          status: { notIn: ['DRAFT', 'VOID'] },
          invoiceDate: {
            gte: from!.startOfDayUtc,
            lt: to!.nextDayUtc,
          },
        },
        include: {
          lines: { orderBy: { lineNumber: 'asc' } },
          journalEntry: {
            include: {
              lines: {
                include: { ledger: { select: { id: true, group: { select: { rootType: true } } } } },
              },
            },
          },
        },
        orderBy: [{ invoiceDate: 'asc' }, { invoiceNumber: 'asc' }],
      });

      let totalTaxableSales = new Decimal(0);
      let totalDiscount = new Decimal(0);
      let totalOutputTax = new Decimal(0);
      let totalGrossSales = new Decimal(0);

      const rateMap = new Map<
        string,
        {
          rateNum: Decimal;
          lineCount: number;
          taxableAmount: Decimal;
          taxAmount: Decimal;
          grossAmount: Decimal;
        }
      >();
      const revenueLedgerIds = new Set<string>();
      const taxLedgerIds = new Set<string>();

      const invoiceRows: SalesTaxSummaryInvoiceRow[] = [];

      for (const inv of invoices) {
        const subtotal = AccountingMath.from(inv.subtotal);
        const discount = AccountingMath.from(inv.discountTotal);
        const tax = AccountingMath.from(inv.taxTotal);
        const total = AccountingMath.from(inv.total);
        const taxableSubtotal = subtotal.minus(discount);

        totalTaxableSales = totalTaxableSales.plus(taxableSubtotal);
        totalDiscount = totalDiscount.plus(discount);
        totalOutputTax = totalOutputTax.plus(tax);
        totalGrossSales = totalGrossSales.plus(total);

        invoiceRows.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          invoiceDate:
            inv.invoiceDate instanceof Date
              ? inv.invoiceDate.toISOString().split('T')[0]
              : String(inv.invoiceDate).slice(0, 10),
          customerName: inv.customerName,
          status: inv.status as InvoiceStatus,
          currency: inv.currency || currency,
          taxableSubtotal: AccountingMath.format(taxableSubtotal),
          discountAmount: AccountingMath.format(discount),
          taxAmount: AccountingMath.format(tax),
          total: AccountingMath.format(total),
        });

        for (const line of inv.lines || []) {
          if (line.revenueLedgerId) {
            revenueLedgerIds.add(line.revenueLedgerId);
          }
          const rateDec = AccountingMath.from(line.taxRate);
          const rateKey = AccountingMath.format(rateDec, 2);
          const lineTax = AccountingMath.from(line.taxAmount);
          const lineGross = AccountingMath.from(line.lineTotal);
          const lineTaxable = lineGross.minus(lineTax);

          const acc = rateMap.get(rateKey) || {
            rateNum: rateDec,
            lineCount: 0,
            taxableAmount: new Decimal(0),
            taxAmount: new Decimal(0),
            grossAmount: new Decimal(0),
          };
          acc.lineCount++;
          acc.taxableAmount = acc.taxableAmount.plus(lineTaxable);
          acc.taxAmount = acc.taxAmount.plus(lineTax);
          acc.grossAmount = acc.grossAmount.plus(lineGross);
          rateMap.set(rateKey, acc);
        }

        // Collect revenue & tax ledgers posted by the invoice journal
        for (const jl of inv.journalEntry?.lines || []) {
          const rootType = jl.ledger?.group?.rootType;
          if (rootType === 'INCOME') {
            revenueLedgerIds.add(jl.ledgerId);
          } else if (rootType === 'LIABILITY' && AccountingMath.gt(AccountingMath.from(jl.credit), 0)) {
            taxLedgerIds.add(jl.ledgerId);
          }
        }
      }

      // Resolve configured default Revenue & Tax Payable ledgers
      if (typeof db.companySetting?.findMany === 'function') {
        const settings = await db.companySetting.findMany({
          where: {
            companyId,
            key: { in: ['DEFAULT_REVENUE_LEDGER_ID', 'DEFAULT_TAX_PAYABLE_LEDGER_ID'] },
          },
          select: { key: true, value: true },
        });
        for (const s of settings) {
          if (s.key === 'DEFAULT_REVENUE_LEDGER_ID' && s.value) revenueLedgerIds.add(s.value);
          if (s.key === 'DEFAULT_TAX_PAYABLE_LEDGER_ID' && s.value) taxLedgerIds.add(s.value);
        }
      }

      if (revenueLedgerIds.size === 0 && typeof db.accountLedger?.findMany === 'function') {
        const incomeLedgers = await db.accountLedger.findMany({
          where: { companyId, group: { rootType: 'INCOME' } },
          select: { id: true },
        });
        for (const l of incomeLedgers) revenueLedgerIds.add(l.id);
      }

      if (taxLedgerIds.size === 0 && typeof db.accountLedger?.findMany === 'function') {
        const taxLedgers = await db.accountLedger.findMany({
          where: {
            companyId,
            group: { rootType: 'LIABILITY' },
            name: { contains: 'Tax', mode: 'insensitive' },
          },
          select: { id: true },
        });
        for (const l of taxLedgers) taxLedgerIds.add(l.id);
      }

      const revIds = Array.from(revenueLedgerIds);
      const taxIds = Array.from(taxLedgerIds);

      const [revSums, taxSums] = await Promise.all([
        revIds.length > 0
          ? aggregateJournalLinesByLedger(db, {
              companyId,
              ledgerId: { in: revIds },
              journal: {
                status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
                entryDate: { gte: from!.startOfDayUtc, lt: to!.nextDayUtc },
              },
            })
          : Promise.resolve(new Map<string, { debit: Decimal; credit: Decimal }>()),
        taxIds.length > 0
          ? aggregateJournalLinesByLedger(db, {
              companyId,
              ledgerId: { in: taxIds },
              journal: {
                status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
                entryDate: { gte: from!.startOfDayUtc, lt: to!.nextDayUtc },
              },
            })
          : Promise.resolve(new Map<string, { debit: Decimal; credit: Decimal }>()),
      ]);

      let revenueGlNet = new Decimal(0);
      for (const s of revSums.values()) {
        revenueGlNet = revenueGlNet.plus(s.credit).minus(s.debit);
      }
      let taxPayableGlNet = new Decimal(0);
      for (const s of taxSums.values()) {
        taxPayableGlNet = taxPayableGlNet.plus(s.credit).minus(s.debit);
      }

      const revenueVariance = totalTaxableSales.minus(revenueGlNet);
      const outputTaxVariance = totalOutputTax.minus(taxPayableGlNet);

      const byTaxRate: SalesTaxSummaryRateRow[] = Array.from(rateMap.entries())
        .sort((a, b) => a[1].rateNum.comparedTo(b[1].rateNum))
        .map(([rateKey, acc]) => ({
          taxRate: rateKey,
          lineCount: acc.lineCount,
          taxableAmount: AccountingMath.format(acc.taxableAmount),
          taxAmount: AccountingMath.format(acc.taxAmount),
          grossAmount: AccountingMath.format(acc.grossAmount),
        }));

      return {
        companyId,
        currency,
        fromDate: from!.dateStr,
        toDate: to!.dateStr,
        invoiceCount: invoiceRows.length,
        totalTaxableSales: AccountingMath.format(totalTaxableSales),
        totalDiscount: AccountingMath.format(totalDiscount),
        totalOutputTax: AccountingMath.format(totalOutputTax),
        totalGrossSales: AccountingMath.format(totalGrossSales),
        byTaxRate,
        invoices: invoiceRows,
        glReconciliation: {
          revenueGlNet: AccountingMath.format(revenueGlNet),
          taxPayableGlNet: AccountingMath.format(taxPayableGlNet),
          revenueVariance: AccountingMath.format(revenueVariance),
          outputTaxVariance: AccountingMath.format(outputTaxVariance),
          isRevenueReconciled: AccountingMath.isZero(revenueVariance),
          isOutputTaxReconciled: AccountingMath.isZero(outputTaxVariance),
        },
        basisNote:
          'Includes ISSUED, PARTIALLY_PAID, and PAID sales invoices only. DRAFT invoices, VOID invoices, and accounting-neutral Quotations are excluded.',
      };
    });
  }

  /**
   * BR-6 Report 6: Read-Only Financial Integrity Diagnostics.
   * Performs strictly read-only invariant checks with ZERO mutations or auto-repair.
   */
  static async getFinancialIntegrityDiagnostics(
    companyId: string,
    filters?: { asOfDate?: string }
  ): Promise<FinancialIntegrityDiagnosticsReport> {
    const todayStr = await resolveCompanyTodayStr(companyId, prisma);
    const parsedAsOf = parseCalendarDate(filters?.asOfDate || todayStr, 'asOfDate');
    const checks: FinancialIntegrityCheckItem[] = [];

    // Check 1: Unbalanced Posted/Reversed Journals (header & line re-summation)
    const unbalancedDetails: Array<Record<string, unknown>> = [];
    const postedJournals = await prisma.journalEntry.findMany({
      where: {
        companyId,
        status: { in: [...EFFECTIVE_JOURNAL_STATUSES] },
      },
      select: {
        id: true,
        voucherNumber: true,
        entryDate: true,
        totalDebit: true,
        totalCredit: true,
      },
    });
    const lineTotalsByJournal = new Map<string, { debit: Decimal; credit: Decimal }>();
    if (postedJournals.length > 0) {
      if (typeof (prisma.journalLine as any).groupBy === 'function') {
        const grouped = await (prisma.journalLine as any).groupBy({
          by: ['journalId'],
          where: {
            companyId,
            journal: { status: { in: [...EFFECTIVE_JOURNAL_STATUSES] } },
          },
          _sum: { debit: true, credit: true },
        });
        for (const g of grouped) {
          lineTotalsByJournal.set(g.journalId, {
            debit: AccountingMath.from(g._sum?.debit ?? 0),
            credit: AccountingMath.from(g._sum?.credit ?? 0),
          });
        }
      } else {
        const lines = await prisma.journalLine.findMany({
          where: {
            companyId,
            journal: { status: { in: [...EFFECTIVE_JOURNAL_STATUSES] } },
          },
          select: { journalId: true, debit: true, credit: true },
        });
        for (const l of lines) {
          const cur = lineTotalsByJournal.get(l.journalId) || {
            debit: new Decimal(0),
            credit: new Decimal(0),
          };
          cur.debit = cur.debit.plus(AccountingMath.from(l.debit));
          cur.credit = cur.credit.plus(AccountingMath.from(l.credit));
          lineTotalsByJournal.set(l.journalId, cur);
        }
      }
    }
    for (const j of postedJournals) {
      const hdrDr = AccountingMath.from(j.totalDebit);
      const hdrCr = AccountingMath.from(j.totalCredit);
      const lineSums = lineTotalsByJournal.get(j.id) || {
        debit: new Decimal(0),
        credit: new Decimal(0),
      };
      if (
        !AccountingMath.equals(hdrDr, hdrCr) ||
        !AccountingMath.equals(lineSums.debit, lineSums.credit) ||
        !AccountingMath.equals(hdrDr, lineSums.debit)
      ) {
        unbalancedDetails.push({
          journalId: j.id,
          voucherNumber: j.voucherNumber,
          headerDebit: AccountingMath.format(hdrDr),
          headerCredit: AccountingMath.format(hdrCr),
          lineDebit: AccountingMath.format(lineSums.debit),
          lineCredit: AccountingMath.format(lineSums.credit),
        });
      }
    }
    checks.push({
      code: 'UNBALANCED_JOURNALS',
      title: 'Posted Journal Double-Entry Equilibrium',
      status: unbalancedDetails.length > 0 ? 'FAIL' : 'PASS',
      summary:
        unbalancedDetails.length > 0
          ? `${unbalancedDetails.length} posted/reversed journal(s) have debit/credit imbalance or header mismatch.`
          : `All ${postedJournals.length} posted/reversed journals balance cleanly.`,
      count: unbalancedDetails.length,
      details: unbalancedDetails.slice(0, 25),
    });

    // Check 2: Opening Balance Equilibrium
    const openingCheck = await AccountingReportService.validateOpeningBalances(companyId);
    checks.push({
      code: 'OPENING_BALANCE_EQUILIBRIUM',
      title: 'Chart of Accounts Opening Balance Equilibrium',
      status: openingCheck.isBalanced ? 'PASS' : 'FAIL',
      summary: openingCheck.isBalanced
        ? `Opening balances are balanced (Dr ${openingCheck.totalOpeningDebit} = Cr ${openingCheck.totalOpeningCredit}).`
        : `Opening balance discrepancy of ${openingCheck.discrepancy} across ${openingCheck.nonZeroOpeningLedgersCount ?? 0} non-zero ledger(s).`,
      count: openingCheck.isBalanced ? 0 : 1,
      details: openingCheck.isBalanced
        ? []
        : [
            {
              totalOpeningDebit: openingCheck.totalOpeningDebit,
              totalOpeningCredit: openingCheck.totalOpeningCredit,
              discrepancy: openingCheck.discrepancy,
            },
          ],
    });

    // Check 3: Orphaned Posted Subledger Records (missing journalEntryId)
    const [orphanInvoices, orphanReceipts, orphanPvs, orphanClaims] = await Promise.all([
      typeof prisma.invoice?.findMany === 'function'
        ? prisma.invoice.findMany({
            where: {
              companyId,
              status: { notIn: ['DRAFT', 'VOID'] },
              journalEntryId: null,
            },
            select: { id: true, invoiceNumber: true, status: true },
            take: 10,
          })
        : Promise.resolve([]),
      typeof prisma.customerReceipt?.findMany === 'function'
        ? prisma.customerReceipt.findMany({
            where: { companyId, status: 'POSTED', journalEntryId: null },
            select: { id: true, receiptNumber: true },
            take: 10,
          })
        : Promise.resolve([]),
      typeof prisma.paymentVoucher?.findMany === 'function'
        ? prisma.paymentVoucher.findMany({
            where: { companyId, status: 'POSTED', journalEntryId: null },
            select: { id: true, voucherNumber: true },
            take: 10,
          })
        : Promise.resolve([]),
      typeof prisma.expenseClaim?.findMany === 'function'
        ? prisma.expenseClaim.findMany({
            where: {
              companyId,
              status: { in: ['CREDITED_TO_LEDGER', 'PAID'] },
              journalEntryId: null,
            },
            select: { id: true, claimNumber: true, status: true },
            take: 10,
          })
        : Promise.resolve([]),
    ]);
    const orphanDetails: Array<Record<string, unknown>> = [
      ...orphanInvoices.map((i) => ({ module: 'INVOICE', id: i.id, ref: i.invoiceNumber, status: i.status })),
      ...orphanReceipts.map((r) => ({ module: 'RECEIPT', id: r.id, ref: r.receiptNumber })),
      ...orphanPvs.map((p) => ({ module: 'PAYMENT_VOUCHER', id: p.id, ref: p.voucherNumber })),
      ...orphanClaims.map((c) => ({ module: 'EXPENSE_CLAIM', id: c.id, ref: c.claimNumber, status: c.status })),
    ];
    checks.push({
      code: 'ORPHANED_SUBLEDGER_POSTINGS',
      title: 'Subledger-to-GL Posting Link Integrity',
      status: orphanDetails.length > 0 ? 'FAIL' : 'PASS',
      summary:
        orphanDetails.length > 0
          ? `${orphanDetails.length} posted subledger document(s) are missing a linked JournalEntry.`
          : 'All posted invoices, receipts, payment vouchers, and expense claims link to GL journals.',
      count: orphanDetails.length,
      details: orphanDetails,
    });

    // Check 4: AR Subledger vs AR GL Reconciliation
    let arCheck: FinancialIntegrityCheckItem;
    try {
      const arReport = await this.getCustomerReceivablesAging(companyId, {
        asOfDate: parsedAsOf.dateStr,
      });
      arCheck = {
        code: 'AR_SUBLEDGER_GL_RECONCILIATION',
        title: 'Accounts Receivable Subledger vs. GL Reconciliation',
        status: arReport.glReconciliation.isReconciled ? 'PASS' : 'WARN',
        summary: arReport.glReconciliation.isReconciled
          ? `AR subledger (${arReport.glReconciliation.subledgerNetReceivable}) matches AR GL (${arReport.glReconciliation.arGlBalance}).`
          : `AR subledger (${arReport.glReconciliation.subledgerNetReceivable}) differs from AR GL (${arReport.glReconciliation.arGlBalance}) by ${arReport.glReconciliation.variance}.`,
        count: arReport.glReconciliation.isReconciled ? 0 : 1,
        details: arReport.glReconciliation.isReconciled ? [] : [arReport.glReconciliation],
      };
    } catch {
      arCheck = {
        code: 'AR_SUBLEDGER_GL_RECONCILIATION',
        title: 'Accounts Receivable Subledger vs. GL Reconciliation',
        status: 'WARN',
        summary: 'Unable to evaluate AR reconciliation due to incomplete AR configuration.',
        count: 1,
        details: [],
      };
    }
    checks.push(arCheck);

    // Check 5: Multi-Currency Consolidation Guardrail Check (BR-5)
    const ledgers = await prisma.accountLedger.findMany({
      where: { companyId },
      select: { id: true, code: true, name: true, currency: true, isActive: true, openingBalance: true },
    });
    const baseCurrency = await resolveCompanyCurrency(companyId, prisma);
    const mismatchedLedgers = ledgers.filter((l) => {
      const isActive = l.isActive !== false;
      const hasOpening = !AccountingMath.isZero(AccountingMath.from(l.openingBalance));
      if (!isActive && !hasOpening) return false;
      const lCur = (l.currency || baseCurrency).trim().toUpperCase();
      return lCur !== baseCurrency;
    });
    checks.push({
      code: 'SINGLE_CURRENCY_CONSOLIDATION',
      title: 'Single-Currency Consolidation Readiness (BR-5)',
      status: mismatchedLedgers.length > 0 ? 'WARN' : 'PASS',
      summary:
        mismatchedLedgers.length > 0
          ? `${mismatchedLedgers.length} active/non-zero ledger(s) use a currency other than company base currency (${baseCurrency}). Consolidated TB/P&L/BS will return HTTP 422.`
          : `All active/non-zero ledgers match company base currency (${baseCurrency}).`,
      count: mismatchedLedgers.length,
      details: mismatchedLedgers.slice(0, 20).map((l) => ({
        ledgerId: l.id,
        code: l.code,
        name: l.name,
        currency: l.currency,
        companyCurrency: baseCurrency,
      })),
    });

    // Check 6: Fiscal Period Date Overlap Check
    const periods =
      typeof prisma.fiscalPeriod?.findMany === 'function'
        ? await prisma.fiscalPeriod.findMany({
            where: { companyId },
            orderBy: [{ startDate: 'asc' }],
          })
        : [];
    const overlaps: Array<Record<string, unknown>> = [];
    for (let i = 1; i < periods.length; i++) {
      const prev = periods[i - 1];
      const cur = periods[i];
      if (new Date(cur.startDate).getTime() <= new Date(prev.endDate).getTime()) {
        overlaps.push({
          periodA: prev.periodName,
          periodB: cur.periodName,
          prevEndDate: new Date(prev.endDate).toISOString().split('T')[0],
          curStartDate: new Date(cur.startDate).toISOString().split('T')[0],
        });
      }
    }
    checks.push({
      code: 'FISCAL_PERIOD_OVERLAP',
      title: 'Fiscal Period Date Coverage & Non-Overlap',
      status: overlaps.length > 0 ? 'FAIL' : 'PASS',
      summary:
        overlaps.length > 0
          ? `${overlaps.length} overlapping fiscal period range(s) detected.`
          : `${periods.length} configured fiscal period(s) have non-overlapping date ranges.`,
      count: overlaps.length,
      details: overlaps,
    });

    let overallStatus: FinancialIntegrityCheckStatus = 'PASS';
    if (checks.some((c) => c.status === 'FAIL')) {
      overallStatus = 'FAIL';
    } else if (checks.some((c) => c.status === 'WARN')) {
      overallStatus = 'WARN';
    }

    return {
      companyId,
      asOfDate: parsedAsOf.dateStr,
      generatedAt: new Date().toISOString(),
      readOnlyNotice:
        'Read-only diagnostic report. No financial records were modified or auto-repaired.',
      overallStatus,
      checks,
    };
  }
}
