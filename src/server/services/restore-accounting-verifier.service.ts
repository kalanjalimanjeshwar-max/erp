import { Prisma } from '@prisma/client';
import { serializeDecimalCanonical } from './backup-schema-registry.js';

/**
 * CoreERP Post-Restore Accounting Integrity Verifier (Phase 11C — Remediated)
 *
 * Pure READ-ONLY verification executed inside the restore transaction BEFORE commit.
 *
 * Strict Rules:
 * - NEVER creates new accounting entries, journal vouchers, ledgers, or sequences.
 * - NEVER mutates restored accounting data or alters existing accounting business rules.
 * - Uses exact `Prisma.Decimal` arithmetic (never JavaScript floating-point math).
 * - If ANY accounting integrity invariant fails, throws `RestoreAccountingVerificationError`
 *   so the enclosing PostgreSQL transaction rolls back atomically.
 *
 * Verified Financial Invariants:
 * 1. Chart of Accounts hierarchy, AccountLedger -> groupId/employeeId, CompanyBankAccount -> ledgerId.
 * 2. Double-entry JournalEntry / JournalLine balance & company-wide Trial Balance parity.
 * 3. Customer, Quotation & QuotationLine header-total math, Invoice & InvoiceLine header-total math,
 *    Invoice `total - amountPaid === balanceDue`, per-invoice `amountPaid === sum(POSTED ReceiptAllocation)`.
 * 4. CustomerReceipt & CustomerReceiptLine reconciliation (`sum(lines.amount) === receipt.amount`,
 *    `sum(CUSTOMER_RECEIVABLE lines) === receivableAmount`), ReceiptAllocation parity.
 * 5. Mandatory non-null `journalEntryId` on posted/issued financial documents (`POSTED`/`REVERSED`
 *    PaymentVoucher + `reversalJournalEntryId` on `REVERSED`, `POSTED` CustomerReceipt,
 *    `ISSUED`/`PARTIALLY_PAID`/`PAID` Invoice, `CREDITED_TO_LEDGER`/`PAID` ExpenseClaim).
 * 6. Bidirectional `Employee.ledgerId <-> AccountLedger.employeeId` integrity.
 * 7. Payslip gross/net salary arithmetic (`basicSalary + allowances + overtimePay === grossSalary`,
 *    `deductions >= lossOfPayDeduction`, `grossSalary - deductions === netSalary`).
 * 8. ExpenseClaim & ExpenseClaimLine header-total reconciliation.
 * 9. PaymentVoucher & PaymentVoucherLine total reconciliation (`sum(lines.amount) === voucher.amount`)
 *    and settlement/excess-advance split math.
 * 10. DocumentNumberSequence counter bounds.
 */

export class RestoreAccountingVerificationError extends Error {
  public readonly code = 'ACCOUNTING_INTEGRITY_VIOLATION' as const;
  public readonly statusCode = 422;
  public readonly violations: string[];

  constructor(violations: string[]) {
    const preview = violations.slice(0, 5).join('; ');
    const suffix = violations.length > 5 ? ` (+${violations.length - 5} more)` : '';
    super(`Post-restore accounting verification failed: ${preview}${suffix}`);
    this.name = 'RestoreAccountingVerificationError';
    this.violations = violations;
  }
}

export interface RestoreAccountingVerificationReport {
  verified: true;
  companyId: string;
  accountGroupCount: number;
  accountLedgerCount: number;
  companyBankAccountCount: number;
  journalEntryCount: number;
  postedOrReversedJournalCount: number;
  journalLineCount: number;
  trialBalanceTotalDebit: string;
  trialBalanceTotalCredit: string;
  customerCount: number;
  quotationCount: number;
  quotationLineCount: number;
  invoiceCount: number;
  invoiceLineCount: number;
  customerReceiptCount: number;
  customerReceiptLineCount: number;
  receiptAllocationCount: number;
  employeeCount: number;
  payslipCount: number;
  expenseClaimCount: number;
  expenseClaimLineCount: number;
  paymentVoucherCount: number;
  paymentVoucherLineCount: number;
  documentSequenceCount: number;
  finalSettlementCount?: number;
  finalSettlementLineCount?: number;
  finalSettlementAdvanceRecoveryCount?: number;
  finalSettlementWriteOffCount?: number;
  employeeRecoveryReceiptCount?: number;
}

const ZERO = new Prisma.Decimal(0);
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

function toDecimal(value: Prisma.Decimal | string | number | null | undefined): Prisma.Decimal {
  if (value === null || value === undefined) {
    return ZERO;
  }
  if (value instanceof Prisma.Decimal) {
    return value;
  }
  return new Prisma.Decimal(String(value));
}

function asValidDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toUtcCalendarDayMs(value: Date | string | null | undefined): number | null {
  const parsed = asValidDate(value);
  if (!parsed) return null;
  return Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
}

async function safeFindMany<T>(
  delegate: { findMany?: (args: Record<string, unknown>) => Promise<unknown[]> } | undefined,
  args: Record<string, unknown>
): Promise<T[]> {
  if (!delegate || typeof delegate.findMany !== 'function') {
    return [];
  }
  return (await delegate.findMany(args)) as T[];
}

export class RestoreAccountingVerifier {
  /**
   * Executes a comprehensive, read-only accounting integrity verification for `companyId`
   * inside an active Prisma transaction client (`tx`).
   */
  static async verifyCompanyInTransaction(
    tx: Prisma.TransactionClient,
    companyId: string
  ): Promise<RestoreAccountingVerificationReport> {
    const violations: string[] = [];
    const txAny = tx as unknown as Record<
      string,
      { findMany?: (args: Record<string, unknown>) => Promise<unknown[]> } | undefined
    >;

    const hasBranchDelegate = Boolean(txAny.branch && typeof txAny.branch.findMany === 'function');

    const [
      branches,
      accountGroups,
      accountLedgers,
      companyBankAccounts,
      journalEntries,
      journalLines,
      customers,
      quotations,
      quotationLines,
      invoices,
      invoiceLines,
      customerReceipts,
      customerReceiptLines,
      receiptAllocations,
      employees,
      payslips,
      expenseClaims,
      expenseClaimLines,
      paymentVouchers,
      paymentVoucherLines,
      documentSequences,
      finalSettlements,
      finalSettlementLines,
      finalSettlementAdvanceRecoveries,
      finalSettlementWriteOffs,
      employeeRecoveryReceipts,
    ] = await Promise.all([
      safeFindMany<{ id: string }>(txAny.branch, {
        where: { companyId },
        select: { id: true },
      }),
      tx.accountGroup.findMany({
        where: { companyId },
        select: { id: true, code: true, parentGroupId: true },
      }),
      tx.accountLedger.findMany({
        where: { companyId },
        select: { id: true, name: true, branchId: true, groupId: true, employeeId: true },
      }),
      tx.companyBankAccount.findMany({
        where: { companyId },
        select: { id: true, branchId: true, ledgerId: true },
      }),
      tx.journalEntry.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          voucherNumber: true,
          status: true,
          totalDebit: true,
          totalCredit: true,
          reversalOfId: true,
        },
      }),
      tx.journalLine.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          journalId: true,
          ledgerId: true,
          debit: true,
          credit: true,
        },
      }),
      tx.customer.findMany({
        where: { companyId },
        select: { id: true, branchId: true, code: true, receivableLedgerId: true },
      }),
      safeFindMany<{
        id: string;
        branchId?: string | null;
        quotationNumber: string;
        status: string;
        subtotal: Prisma.Decimal;
        discountTotal: Prisma.Decimal;
        taxTotal: Prisma.Decimal;
        total: Prisma.Decimal;
        customerId?: string | null;
      }>(txAny.quotation, {
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          quotationNumber: true,
          status: true,
          customerId: true,
          subtotal: true,
          discountTotal: true,
          taxTotal: true,
          total: true,
        },
      }),
      safeFindMany<{
        id: string;
        quotationId: string;
        lineTotal: Prisma.Decimal;
      }>(txAny.quotationLine, {
        where: { quotation: { companyId } },
        select: {
          id: true,
          quotationId: true,
          lineTotal: true,
        },
      }),
      tx.invoice.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          invoiceNumber: true,
          status: true,
          customerId: true,
          subtotal: true,
          discountTotal: true,
          taxTotal: true,
          total: true,
          amountPaid: true,
          balanceDue: true,
          journalEntryId: true,
        },
      }),
      safeFindMany<{
        id: string;
        invoiceId: string;
        lineTotal: Prisma.Decimal;
      }>(txAny.invoiceLine, {
        where: { invoice: { companyId } },
        select: {
          id: true,
          invoiceId: true,
          lineTotal: true,
        },
      }),
      tx.customerReceipt.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          receiptNumber: true,
          status: true,
          customerId: true,
          amount: true,
          allocatedTotal: true,
          unallocatedAmount: true,
          receivableAmount: true,
          receivingLedgerId: true,
          receivableLedgerId: true,
          journalEntryId: true,
        },
      }),
      safeFindMany<{
        id: string;
        receiptId: string;
        lineType: string;
        ledgerId: string;
        amount: Prisma.Decimal;
      }>(txAny.customerReceiptLine, {
        where: { companyId },
        select: {
          id: true,
          receiptId: true,
          lineType: true,
          ledgerId: true,
          amount: true,
        },
      }),
      tx.receiptAllocation.findMany({
        where: { companyId },
        select: {
          id: true,
          receiptId: true,
          invoiceId: true,
          allocatedAmount: true,
        },
      }),
      tx.employee.findMany({
        where: { companyId },
        select: { id: true, employeeCode: true, ledgerId: true },
      }),
      tx.payslip.findMany({
        where: { companyId },
        select: {
          id: true,
          status: true,
          employeeId: true,
          ledgerId: true,
          journalEntryId: true,
          basicSalary: true,
          allowances: true,
          overtimePay: true,
          grossSalary: true,
          deductions: true,
          lossOfPayDeduction: true,
          netSalary: true,
        },
      }),
      tx.expenseClaim.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          claimNumber: true,
          status: true,
          totalAmount: true,
          employeeId: true,
          payableLedgerId: true,
          journalEntryId: true,
          paymentJournalEntryId: true,
          bankAccountId: true,
          bankLedgerId: true,
        },
      }),
      safeFindMany<{
        id: string;
        claimId: string;
        amount: Prisma.Decimal;
      }>(txAny.expenseClaimLine, {
        where: { companyId },
        select: {
          id: true,
          claimId: true,
          amount: true,
        },
      }),
      tx.paymentVoucher.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          voucherNumber: true,
          voucherDate: true,
          status: true,
          category: true,
          currency: true,
          amount: true,
          settlementAmount: true,
          excessAdvanceAmount: true,
          paidToLedgerId: true,
          advanceLedgerId: true,
          bankAccountId: true,
          paymentFromLedgerId: true,
          finalSettlementId: true,
          journalEntryId: true,
          reversalJournalEntryId: true,
          createdByUserId: true,
          approvedByUserId: true,
          postedByUserId: true,
          reversedByUserId: true,
        },
      }),
      tx.paymentVoucherLine.findMany({
        where: { companyId },
        select: {
          id: true,
          paymentVoucherId: true,
          ledgerId: true,
          advanceLedgerId: true,
          amount: true,
          settlementAmount: true,
          excessAdvanceAmount: true,
        },
      }),
      tx.documentNumberSequence.findMany({
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          documentType: true,
          prefix: true,
          fiscalYear: true,
          currentNumber: true,
          paddingZeros: true,
        },
      }),
      safeFindMany<{
        id: string;
        branchId?: string | null;
        settlementNumber: string;
        employeeId: string;
        status: string;
        outcome: string;
        employeePayableLedgerId?: string | null;
        recoverableLedgerId?: string | null;
        grossEarnings: Prisma.Decimal;
        totalDeductions: Prisma.Decimal;
        advanceRecoveryTotal: Prisma.Decimal;
        netSettlementAmount: Prisma.Decimal;
        netPayableAmount: Prisma.Decimal;
        settledPaidAmount: Prisma.Decimal;
        recoverableInitialAmount: Prisma.Decimal;
        recoverableCollectedAmount: Prisma.Decimal;
        recoverableWrittenOffAmount: Prisma.Decimal;
        recoverableRemainingAmount: Prisma.Decimal;
        currency?: string;
        postingDate?: Date | string | null;
        priorLedgerBalanceSnapshot?: Prisma.Decimal;
        newEarningsTotal?: Prisma.Decimal;
        newDeductionsTotal?: Prisma.Decimal;
        journalEntryId?: string | null;
        reversalJournalEntryId?: string | null;
        createdByUserId?: string;
        accountsApprovedByUserId?: string | null;
        postedByUserId?: string | null;
        reversedByUserId?: string | null;
      }>(txAny.finalSettlement, {
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          settlementNumber: true,
          employeeId: true,
          status: true,
          outcome: true,
          currency: true,
          postingDate: true,
          employeePayableLedgerId: true,
          recoverableLedgerId: true,
          grossEarnings: true,
          totalDeductions: true,
          advanceRecoveryTotal: true,
          priorLedgerBalanceSnapshot: true,
          newEarningsTotal: true,
          newDeductionsTotal: true,
          netSettlementAmount: true,
          netPayableAmount: true,
          settledPaidAmount: true,
          recoverableInitialAmount: true,
          recoverableCollectedAmount: true,
          recoverableWrittenOffAmount: true,
          recoverableRemainingAmount: true,
          journalEntryId: true,
          reversalJournalEntryId: true,
          createdByUserId: true,
          accountsApprovedByUserId: true,
          postedByUserId: true,
          reversedByUserId: true,
        },
      }),
      safeFindMany<{
        id: string;
        finalSettlementId: string;
        ledgerId?: string | null;
        lineNumber: number;
        amount: Prisma.Decimal;
      }>(txAny.finalSettlementLine, {
        where: { companyId },
        select: {
          id: true,
          finalSettlementId: true,
          ledgerId: true,
          lineNumber: true,
          amount: true,
        },
      }),
      safeFindMany<{
        id: string;
        finalSettlementId: string;
        paymentVoucherId: string;
        advanceLedgerId: string;
        voucherAmountSnapshot: Prisma.Decimal;
        recoveryAmount: Prisma.Decimal;
      }>(txAny.finalSettlementAdvanceRecovery, {
        where: { companyId },
        select: {
          id: true,
          finalSettlementId: true,
          paymentVoucherId: true,
          advanceLedgerId: true,
          voucherAmountSnapshot: true,
          recoveryAmount: true,
        },
      }),
      safeFindMany<{
        id: string;
        finalSettlementId: string;
        writeOffNumber: string;
        currency?: string;
        amount: Prisma.Decimal;
        writeOffDate?: Date | string | null;
        expenseLedgerId: string;
        recoverableLedgerId: string;
        status: string;
        journalEntryId?: string | null;
        reversalJournalEntryId?: string | null;
        requestedByUserId: string;
        approvedByUserId?: string | null;
        rejectedByUserId?: string | null;
        reversedByUserId?: string | null;
        reversedAt?: Date | string | null;
      }>(txAny.finalSettlementWriteOff, {
        where: { companyId },
        select: {
          id: true,
          finalSettlementId: true,
          writeOffNumber: true,
          currency: true,
          amount: true,
          writeOffDate: true,
          expenseLedgerId: true,
          recoverableLedgerId: true,
          status: true,
          journalEntryId: true,
          reversalJournalEntryId: true,
          requestedByUserId: true,
          approvedByUserId: true,
          rejectedByUserId: true,
          reversedByUserId: true,
          reversedAt: true,
        },
      }),
      safeFindMany<{
        id: string;
        branchId?: string | null;
        receiptNumber: string;
        receiptDate?: Date | string | null;
        employeeId: string;
        finalSettlementId: string;
        currency?: string;
        amount: Prisma.Decimal;
        paymentMethod?: string | null;
        referenceNumber?: string | null;
        bankAccountId?: string | null;
        bankAccountUnidentified?: boolean | null;
        counterpartyName?: string | null;
        unidentifiedBankExplanation?: string | null;
        receivingLedgerId: string;
        recoverableLedgerId: string;
        journalEntryId?: string | null;
        reversalJournalEntryId?: string | null;
        status: string;
        createdByUserId?: string;
        voidedByUserId?: string | null;
        voidedAt?: Date | string | null;
      }>(txAny.employeeRecoveryReceipt, {
        where: { companyId },
        select: {
          id: true,
          branchId: true,
          receiptNumber: true,
          receiptDate: true,
          employeeId: true,
          finalSettlementId: true,
          currency: true,
          amount: true,
          paymentMethod: true,
          referenceNumber: true,
          bankAccountId: true,
          bankAccountUnidentified: true,
          counterpartyName: true,
          unidentifiedBankExplanation: true,
          receivingLedgerId: true,
          recoverableLedgerId: true,
          journalEntryId: true,
          reversalJournalEntryId: true,
          status: true,
          createdByUserId: true,
          voidedByUserId: true,
          voidedAt: true,
        },
      }),
    ]);

    const branchIds = new Set(branches.map((b) => b.id));
    const groupIds = new Set(accountGroups.map((g) => g.id));
    const ledgerById = new Map(accountLedgers.map((l) => [l.id, l]));
    const bankById = new Map(companyBankAccounts.map((b) => [b.id, b]));
    const bankAccountIds = new Set(companyBankAccounts.map((b) => b.id));
    const journalById = new Map(journalEntries.map((j) => [j.id, j]));
    const customerById = new Map(customers.map((c) => [c.id, c]));
    const customerIds = new Set(customers.map((c) => c.id));
    const quotationIds = new Set(quotations.map((q) => q.id));
    const invoiceById = new Map(invoices.map((i) => [i.id, i]));
    const invoiceIds = new Set(invoices.map((i) => i.id));
    const receiptById = new Map(customerReceipts.map((r) => [r.id, r]));
    const employeeById = new Map(employees.map((e) => [e.id, e]));
    const claimIds = new Set(expenseClaims.map((c) => c.id));
    const voucherById = new Map(paymentVouchers.map((v) => [v.id, v]));
    const voucherIds = new Set(paymentVouchers.map((v) => v.id));

    // 1. AccountGroup & AccountLedger & CompanyBankAccount structural links
    for (const group of accountGroups) {
      if (group.parentGroupId && !groupIds.has(group.parentGroupId)) {
        violations.push(`AccountGroup ${group.code} references missing parentGroupId ${group.parentGroupId}`);
      }
    }

    for (const ledger of accountLedgers) {
      if (!groupIds.has(ledger.groupId)) {
        violations.push(`AccountLedger "${ledger.name}" references missing groupId ${ledger.groupId}`);
      }
      if (ledger.employeeId) {
        const linkedEmp = employeeById.get(ledger.employeeId);
        if (!linkedEmp) {
          violations.push(`AccountLedger "${ledger.name}" references missing employeeId ${ledger.employeeId}`);
        } else if (linkedEmp.ledgerId !== ledger.id) {
          violations.push(
            `Bidirectional Employee <-> AccountLedger mismatch: AccountLedger "${ledger.name}" (${ledger.id}) points to Employee ${linkedEmp.employeeCode}, but Employee.ledgerId is ${linkedEmp.ledgerId ?? 'null'}`
          );
        }
      }
    }

    for (const bank of companyBankAccounts) {
      if (bank.ledgerId && !ledgerById.has(bank.ledgerId)) {
        violations.push(`CompanyBankAccount ${bank.id} references missing ledgerId ${bank.ledgerId}`);
      }
    }

    // 2. JournalEntry & JournalLine double-entry & trial balance verification
    const lineSumsByJournal = new Map<
      string,
      { debit: Prisma.Decimal; credit: Prisma.Decimal; count: number }
    >();
    const journalLinesByJournalId = new Map<
      string,
      Array<{ ledgerId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }>
    >();

    for (const line of journalLines) {
      if (!journalById.has(line.journalId)) {
        violations.push(`JournalLine ${line.id} references missing journalId ${line.journalId}`);
      }
      if (!ledgerById.has(line.ledgerId)) {
        violations.push(`JournalLine ${line.id} references missing ledgerId ${line.ledgerId}`);
      }
      const debit = toDecimal(line.debit);
      const credit = toDecimal(line.credit);
      if (debit.isNegative() || credit.isNegative()) {
        violations.push(`JournalLine ${line.id} contains negative debit or credit amount`);
      }

      const acc = lineSumsByJournal.get(line.journalId) ?? {
        debit: ZERO,
        credit: ZERO,
        count: 0,
      };
      acc.debit = acc.debit.plus(debit);
      acc.credit = acc.credit.plus(credit);
      acc.count += 1;
      lineSumsByJournal.set(line.journalId, acc);

      const list = journalLinesByJournalId.get(line.journalId) ?? [];
      list.push({ ledgerId: line.ledgerId, debit, credit });
      journalLinesByJournalId.set(line.journalId, list);
    }

    let trialBalanceTotalDebit = ZERO;
    let trialBalanceTotalCredit = ZERO;
    let postedOrReversedJournalCount = 0;

    for (const journal of journalEntries) {
      if (journal.reversalOfId && !journalById.has(journal.reversalOfId)) {
        violations.push(
          `JournalEntry ${journal.voucherNumber} references missing reversalOfId ${journal.reversalOfId}`
        );
      }

      const headerDebit = toDecimal(journal.totalDebit);
      const headerCredit = toDecimal(journal.totalCredit);
      const lineAcc = lineSumsByJournal.get(journal.id) ?? {
        debit: ZERO,
        credit: ZERO,
        count: 0,
      };

      if (journal.status === 'POSTED' || journal.status === 'REVERSED') {
        postedOrReversedJournalCount += 1;
        if (lineAcc.count < 2) {
          violations.push(
            `JournalEntry ${journal.voucherNumber} (${journal.status}) has fewer than 2 JournalLines (${lineAcc.count})`
          );
        }
        if (!lineAcc.debit.equals(headerDebit)) {
          violations.push(
            `JournalEntry ${journal.voucherNumber} totalDebit (${serializeDecimalCanonical(headerDebit)}) != sum(lines.debit) (${serializeDecimalCanonical(lineAcc.debit)})`
          );
        }
        if (!lineAcc.credit.equals(headerCredit)) {
          violations.push(
            `JournalEntry ${journal.voucherNumber} totalCredit (${serializeDecimalCanonical(headerCredit)}) != sum(lines.credit) (${serializeDecimalCanonical(lineAcc.credit)})`
          );
        }
        if (!headerDebit.equals(headerCredit)) {
          violations.push(
            `JournalEntry ${journal.voucherNumber} is unbalanced: debit=${serializeDecimalCanonical(headerDebit)} credit=${serializeDecimalCanonical(headerCredit)}`
          );
        }

        trialBalanceTotalDebit = trialBalanceTotalDebit.plus(lineAcc.debit);
        trialBalanceTotalCredit = trialBalanceTotalCredit.plus(lineAcc.credit);
      }
    }

    if (!trialBalanceTotalDebit.equals(trialBalanceTotalCredit)) {
      violations.push(
        `Company trial balance is unbalanced: totalDebit=${serializeDecimalCanonical(trialBalanceTotalDebit)} != totalCredit=${serializeDecimalCanonical(trialBalanceTotalCredit)}`
      );
    }

    // 3. Customer, Quotation/QuotationLine, Invoice/InvoiceLine, CustomerReceipt/Line & ReceiptAllocation
    for (const customer of customers) {
      if (customer.receivableLedgerId && !ledgerById.has(customer.receivableLedgerId)) {
        violations.push(
          `Customer ${customer.code} references missing receivableLedgerId ${customer.receivableLedgerId}`
        );
      }
    }

    const quotationLineSumByQuotation = new Map<string, { sum: Prisma.Decimal; count: number }>();
    for (const qLine of quotationLines) {
      if (!quotationIds.has(qLine.quotationId)) {
        violations.push(`QuotationLine ${qLine.id} references missing quotationId ${qLine.quotationId}`);
      }
      const lineTotal = toDecimal(qLine.lineTotal);
      if (lineTotal.isNegative()) {
        violations.push(`QuotationLine ${qLine.id} has negative lineTotal`);
      }
      const acc = quotationLineSumByQuotation.get(qLine.quotationId) ?? { sum: ZERO, count: 0 };
      acc.sum = acc.sum.plus(lineTotal);
      acc.count += 1;
      quotationLineSumByQuotation.set(qLine.quotationId, acc);
    }

    for (const q of quotations) {
      const subtotal = toDecimal(q.subtotal);
      const discountTotal = toDecimal(q.discountTotal);
      const taxTotal = toDecimal(q.taxTotal);
      const total = toDecimal(q.total);
      if (!subtotal.minus(discountTotal).plus(taxTotal).equals(total)) {
        violations.push(
          `Quotation ${q.quotationNumber} header total mismatch: subtotal (${serializeDecimalCanonical(subtotal)}) - discountTotal (${serializeDecimalCanonical(discountTotal)}) + taxTotal (${serializeDecimalCanonical(taxTotal)}) != total (${serializeDecimalCanonical(total)})`
        );
      }
      const lineAgg = quotationLineSumByQuotation.get(q.id);
      if (lineAgg && lineAgg.count > 0 && !lineAgg.sum.equals(total)) {
        violations.push(
          `Quotation ${q.quotationNumber} total (${serializeDecimalCanonical(total)}) != sum(QuotationLine.lineTotal) (${serializeDecimalCanonical(lineAgg.sum)})`
        );
      }
    }

    const invoiceLineSumByInvoice = new Map<string, { sum: Prisma.Decimal; count: number }>();
    for (const invLine of invoiceLines) {
      if (!invoiceIds.has(invLine.invoiceId)) {
        violations.push(`InvoiceLine ${invLine.id} references missing invoiceId ${invLine.invoiceId}`);
      }
      const lineTotal = toDecimal(invLine.lineTotal);
      if (lineTotal.isNegative()) {
        violations.push(`InvoiceLine ${invLine.id} has negative lineTotal`);
      }
      const acc = invoiceLineSumByInvoice.get(invLine.invoiceId) ?? { sum: ZERO, count: 0 };
      acc.sum = acc.sum.plus(lineTotal);
      acc.count += 1;
      invoiceLineSumByInvoice.set(invLine.invoiceId, acc);
    }

    const allocatedSumByReceipt = new Map<string, Prisma.Decimal>();
    const postedAllocatedSumByInvoice = new Map<string, Prisma.Decimal>();
    for (const alloc of receiptAllocations) {
      const parentReceipt = receiptById.get(alloc.receiptId);
      if (!parentReceipt) {
        violations.push(`ReceiptAllocation ${alloc.id} references missing receiptId ${alloc.receiptId}`);
      }
      if (!invoiceIds.has(alloc.invoiceId)) {
        violations.push(`ReceiptAllocation ${alloc.id} references missing invoiceId ${alloc.invoiceId}`);
      }
      const amt = toDecimal(alloc.allocatedAmount);
      if (amt.isNegative()) {
        violations.push(`ReceiptAllocation ${alloc.id} has negative allocatedAmount`);
      }
      allocatedSumByReceipt.set(
        alloc.receiptId,
        (allocatedSumByReceipt.get(alloc.receiptId) ?? ZERO).plus(amt)
      );
      if (parentReceipt && parentReceipt.status === 'POSTED') {
        postedAllocatedSumByInvoice.set(
          alloc.invoiceId,
          (postedAllocatedSumByInvoice.get(alloc.invoiceId) ?? ZERO).plus(amt)
        );
      }
    }

    for (const invoice of invoices) {
      if (invoice.customerId && !customerIds.has(invoice.customerId)) {
        violations.push(`Invoice ${invoice.invoiceNumber} references missing customerId ${invoice.customerId}`);
      }
      if (invoice.journalEntryId && !journalById.has(invoice.journalEntryId)) {
        violations.push(
          `Invoice ${invoice.invoiceNumber} references missing journalEntryId ${invoice.journalEntryId}`
        );
      }
      if (
        (invoice.status === 'ISSUED' ||
          invoice.status === 'PARTIALLY_PAID' ||
          invoice.status === 'PAID') &&
        !invoice.journalEntryId
      ) {
        violations.push(
          `Invoice ${invoice.invoiceNumber} (${invoice.status}) is missing required journalEntryId`
        );
      }

      // PostgreSQL NUMERIC(18,4) rounds persisted header and line columns independently (<= 0.00005 per column).
      // BillingService.createInvoice/updateInvoice accumulate unrounded 28-digit Decimals before DB persistence,
      // so valid multi-line invoices with fractional tax can exhibit bounded 4dp rounding drift:
      //   - Header (4 rounded columns): |subtotal - discountTotal + taxTotal - total| <= 4 * 0.00005 = 0.0002
      //   - Lines (N lines + header total): 0 for N=1, else (N + 1) * 0.00005
      const HALF_ULP_4DP = new Prisma.Decimal('0.00005');

      if (
        invoice.subtotal !== undefined &&
        invoice.discountTotal !== undefined &&
        invoice.taxTotal !== undefined
      ) {
        const subtotal = toDecimal(invoice.subtotal);
        const discountTotal = toDecimal(invoice.discountTotal);
        const taxTotal = toDecimal(invoice.taxTotal);
        const total = toDecimal(invoice.total);
        const headerDrift = subtotal.minus(discountTotal).plus(taxTotal).minus(total).abs();
        const maxHeaderRoundingDrift = HALF_ULP_4DP.times(4);
        if (headerDrift.gt(maxHeaderRoundingDrift)) {
          violations.push(
            `Invoice ${invoice.invoiceNumber} header total mismatch: subtotal (${serializeDecimalCanonical(subtotal)}) - discountTotal (${serializeDecimalCanonical(discountTotal)}) + taxTotal (${serializeDecimalCanonical(taxTotal)}) != total (${serializeDecimalCanonical(total)})`
          );
        }
      }

      const invLineAgg = invoiceLineSumByInvoice.get(invoice.id);
      if (invLineAgg && invLineAgg.count > 0) {
        const total = toDecimal(invoice.total);
        const lineSumDrift = invLineAgg.sum.minus(total).abs();
        const maxLineSumRoundingDrift =
          invLineAgg.count === 1 ? ZERO : HALF_ULP_4DP.times(invLineAgg.count + 1);
        if (lineSumDrift.gt(maxLineSumRoundingDrift)) {
          violations.push(
            `Invoice ${invoice.invoiceNumber} total (${serializeDecimalCanonical(total)}) != sum(InvoiceLine.lineTotal) (${serializeDecimalCanonical(invLineAgg.sum)})`
          );
        }
      }

      if (invoice.status !== 'VOID') {
        const total = toDecimal(invoice.total);
        const amountPaid = toDecimal(invoice.amountPaid);
        const balanceDue = toDecimal(invoice.balanceDue);
        if (!total.minus(amountPaid).equals(balanceDue)) {
          violations.push(
            `Invoice ${invoice.invoiceNumber} balance mismatch: total (${serializeDecimalCanonical(total)}) - amountPaid (${serializeDecimalCanonical(amountPaid)}) != balanceDue (${serializeDecimalCanonical(balanceDue)})`
          );
        }
        const sumPostedAllocated = postedAllocatedSumByInvoice.get(invoice.id) ?? ZERO;
        if (!amountPaid.equals(sumPostedAllocated)) {
          violations.push(
            `Invoice ${invoice.invoiceNumber} amountPaid (${serializeDecimalCanonical(amountPaid)}) != sum(POSTED ReceiptAllocation) (${serializeDecimalCanonical(sumPostedAllocated)})`
          );
        }
      }
    }

    // CustomerReceiptLine aggregation & validation
    const receiptLineAggByReceipt = new Map<
      string,
      { total: Prisma.Decimal; receivableTotal: Prisma.Decimal; count: number }
    >();
    for (const rLine of customerReceiptLines) {
      if (!receiptById.has(rLine.receiptId)) {
        violations.push(`CustomerReceiptLine ${rLine.id} references missing receiptId ${rLine.receiptId}`);
      }
      if (!ledgerById.has(rLine.ledgerId)) {
        violations.push(`CustomerReceiptLine ${rLine.id} references missing ledgerId ${rLine.ledgerId}`);
      }
      const amt = toDecimal(rLine.amount);
      if (amt.lte(ZERO)) {
        violations.push(`CustomerReceiptLine ${rLine.id} has non-positive amount`);
      }
      const acc = receiptLineAggByReceipt.get(rLine.receiptId) ?? {
        total: ZERO,
        receivableTotal: ZERO,
        count: 0,
      };
      acc.total = acc.total.plus(amt);
      if (rLine.lineType === 'CUSTOMER_RECEIVABLE') {
        acc.receivableTotal = acc.receivableTotal.plus(amt);
      }
      acc.count += 1;
      receiptLineAggByReceipt.set(rLine.receiptId, acc);
    }

    for (const receipt of customerReceipts) {
      if (!customerIds.has(receipt.customerId)) {
        violations.push(
          `CustomerReceipt ${receipt.receiptNumber} references missing customerId ${receipt.customerId}`
        );
      }
      if (!ledgerById.has(receipt.receivingLedgerId)) {
        violations.push(
          `CustomerReceipt ${receipt.receiptNumber} references missing receivingLedgerId ${receipt.receivingLedgerId}`
        );
      }
      if (receipt.receivableLedgerId && !ledgerById.has(receipt.receivableLedgerId)) {
        violations.push(
          `CustomerReceipt ${receipt.receiptNumber} references missing receivableLedgerId ${receipt.receivableLedgerId}`
        );
      }
      if (receipt.journalEntryId && !journalById.has(receipt.journalEntryId)) {
        violations.push(
          `CustomerReceipt ${receipt.receiptNumber} references missing journalEntryId ${receipt.journalEntryId}`
        );
      }

      const lineAgg = receiptLineAggByReceipt.get(receipt.id);
      if (lineAgg && lineAgg.count > 0) {
        const headerAmount = toDecimal(receipt.amount);
        if (!lineAgg.total.equals(headerAmount)) {
          violations.push(
            `CustomerReceipt ${receipt.receiptNumber} amount (${serializeDecimalCanonical(headerAmount)}) != sum(CustomerReceiptLine.amount) (${serializeDecimalCanonical(lineAgg.total)})`
          );
        }
        if (receipt.receivableAmount !== null && receipt.receivableAmount !== undefined) {
          const recAmt = toDecimal(receipt.receivableAmount);
          if (!lineAgg.receivableTotal.equals(recAmt)) {
            violations.push(
              `CustomerReceipt ${receipt.receiptNumber} receivableAmount (${serializeDecimalCanonical(recAmt)}) != sum(CUSTOMER_RECEIVABLE lines) (${serializeDecimalCanonical(lineAgg.receivableTotal)})`
            );
          }
        }
      }

      if (receipt.status === 'POSTED') {
        if (!receipt.journalEntryId) {
          violations.push(
            `CustomerReceipt ${receipt.receiptNumber} (POSTED) is missing required journalEntryId`
          );
        }
        const allocatableBase =
          receipt.receivableAmount !== null && receipt.receivableAmount !== undefined
            ? toDecimal(receipt.receivableAmount)
            : toDecimal(receipt.amount);
        const allocatedTotal = toDecimal(receipt.allocatedTotal);
        const unallocatedAmount = toDecimal(receipt.unallocatedAmount);
        if (!allocatedTotal.plus(unallocatedAmount).equals(allocatableBase)) {
          violations.push(
            `CustomerReceipt ${receipt.receiptNumber} allocation balance mismatch: allocatedTotal (${serializeDecimalCanonical(allocatedTotal)}) + unallocatedAmount (${serializeDecimalCanonical(unallocatedAmount)}) != allocatableBase (${serializeDecimalCanonical(allocatableBase)})`
          );
        }
        const sumAllocations = allocatedSumByReceipt.get(receipt.id) ?? ZERO;
        if (!sumAllocations.equals(allocatedTotal)) {
          violations.push(
            `CustomerReceipt ${receipt.receiptNumber} allocatedTotal (${serializeDecimalCanonical(allocatedTotal)}) != sum(ReceiptAllocation) (${serializeDecimalCanonical(sumAllocations)})`
          );
        }
      }
    }

    // 4. Bidirectional Employee Main Ledger, Payslip & ExpenseClaim/Line verification
    for (const emp of employees) {
      if (emp.ledgerId) {
        const ledger = ledgerById.get(emp.ledgerId);
        if (!ledger) {
          violations.push(`Employee ${emp.employeeCode} references missing ledgerId ${emp.ledgerId}`);
        } else if (ledger.employeeId !== emp.id) {
          violations.push(
            `Bidirectional Employee <-> AccountLedger mismatch: Employee ${emp.employeeCode} points to AccountLedger "${ledger.name}", but AccountLedger.employeeId is ${ledger.employeeId ?? 'null'}`
          );
        }
      }
    }

    for (const slip of payslips) {
      if (!employeeById.has(slip.employeeId)) {
        violations.push(`Payslip ${slip.id} references missing employeeId ${slip.employeeId}`);
      }
      if (slip.ledgerId && !ledgerById.has(slip.ledgerId)) {
        violations.push(`Payslip ${slip.id} references missing ledgerId ${slip.ledgerId}`);
      }
      if (slip.journalEntryId && !journalById.has(slip.journalEntryId)) {
        violations.push(`Payslip ${slip.id} references missing journalEntryId ${slip.journalEntryId}`);
      }

      if (
        slip.basicSalary !== undefined &&
        slip.grossSalary !== undefined &&
        slip.deductions !== undefined &&
        slip.netSalary !== undefined
      ) {
        const basicSalary = toDecimal(slip.basicSalary);
        const allowances = toDecimal(slip.allowances);
        const overtimePay = toDecimal(slip.overtimePay);
        const grossSalary = toDecimal(slip.grossSalary);
        const deductions = toDecimal(slip.deductions);
        const lossOfPayDeduction = toDecimal(slip.lossOfPayDeduction);
        const netSalary = toDecimal(slip.netSalary);

        if (
          basicSalary.isNegative() ||
          allowances.isNegative() ||
          overtimePay.isNegative() ||
          grossSalary.isNegative() ||
          deductions.isNegative() ||
          lossOfPayDeduction.isNegative() ||
          netSalary.isNegative()
        ) {
          violations.push(`Payslip ${slip.id} contains negative salary or deduction figures`);
        }
        if (!basicSalary.plus(allowances).plus(overtimePay).equals(grossSalary)) {
          violations.push(
            `Payslip ${slip.id} grossSalary (${serializeDecimalCanonical(grossSalary)}) != basicSalary + allowances + overtimePay`
          );
        }
        if (deductions.lt(lossOfPayDeduction)) {
          violations.push(
            `Payslip ${slip.id} deductions (${serializeDecimalCanonical(deductions)}) < lossOfPayDeduction (${serializeDecimalCanonical(lossOfPayDeduction)})`
          );
        }
        if (slip.status !== 'CANCELLED') {
          if (deductions.gt(grossSalary)) {
            violations.push(
              `Payslip ${slip.id} deductions (${serializeDecimalCanonical(deductions)}) exceed grossSalary (${serializeDecimalCanonical(grossSalary)})`
            );
          } else if (!grossSalary.minus(deductions).equals(netSalary)) {
            violations.push(
              `Payslip ${slip.id} netSalary (${serializeDecimalCanonical(netSalary)}) != grossSalary (${serializeDecimalCanonical(grossSalary)}) - deductions (${serializeDecimalCanonical(deductions)})`
            );
          }
        }
      }
    }

    const expenseClaimLineSumByClaim = new Map<string, { sum: Prisma.Decimal; count: number }>();
    for (const cLine of expenseClaimLines) {
      if (!claimIds.has(cLine.claimId)) {
        violations.push(`ExpenseClaimLine ${cLine.id} references missing claimId ${cLine.claimId}`);
      }
      const amt = toDecimal(cLine.amount);
      if (amt.lte(ZERO)) {
        violations.push(`ExpenseClaimLine ${cLine.id} has non-positive amount`);
      }
      const acc = expenseClaimLineSumByClaim.get(cLine.claimId) ?? { sum: ZERO, count: 0 };
      acc.sum = acc.sum.plus(amt);
      acc.count += 1;
      expenseClaimLineSumByClaim.set(cLine.claimId, acc);
    }

    for (const claim of expenseClaims) {
      if (!employeeById.has(claim.employeeId)) {
        violations.push(`ExpenseClaim ${claim.claimNumber} references missing employeeId ${claim.employeeId}`);
      }
      if (claim.payableLedgerId && !ledgerById.has(claim.payableLedgerId)) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} references missing payableLedgerId ${claim.payableLedgerId}`
        );
      }
      if (claim.journalEntryId && !journalById.has(claim.journalEntryId)) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} references missing journalEntryId ${claim.journalEntryId}`
        );
      }
      if (claim.paymentJournalEntryId && !journalById.has(claim.paymentJournalEntryId)) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} references missing paymentJournalEntryId ${claim.paymentJournalEntryId}`
        );
      }
      if (claim.bankAccountId && !bankAccountIds.has(claim.bankAccountId)) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} references missing bankAccountId ${claim.bankAccountId}`
        );
      }
      if (claim.bankLedgerId && !ledgerById.has(claim.bankLedgerId)) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} references missing bankLedgerId ${claim.bankLedgerId}`
        );
      }
      if (claim.status === 'CREDITED_TO_LEDGER' && !claim.journalEntryId) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} (CREDITED_TO_LEDGER) is missing required journalEntryId`
        );
      }
      if (claim.status === 'PAID' && !claim.paymentJournalEntryId && !claim.journalEntryId) {
        violations.push(
          `ExpenseClaim ${claim.claimNumber} (PAID) is missing required paymentJournalEntryId/journalEntryId`
        );
      }
      const lineAgg = expenseClaimLineSumByClaim.get(claim.id);
      if (lineAgg && lineAgg.count > 0 && claim.totalAmount !== undefined) {
        const totalAmount = toDecimal(claim.totalAmount);
        if (!lineAgg.sum.equals(totalAmount)) {
          violations.push(
            `ExpenseClaim ${claim.claimNumber} totalAmount (${serializeDecimalCanonical(totalAmount)}) != sum(ExpenseClaimLine.amount) (${serializeDecimalCanonical(lineAgg.sum)})`
          );
        }
      }
    }

    // 5. PaymentVoucher & PaymentVoucherLine integrity
    const paymentLineSumByVoucher = new Map<string, { sum: Prisma.Decimal; count: number }>();
    for (const line of paymentVoucherLines) {
      if (!voucherIds.has(line.paymentVoucherId)) {
        violations.push(
          `PaymentVoucherLine ${line.id} references missing paymentVoucherId ${line.paymentVoucherId}`
        );
      }
      if (!ledgerById.has(line.ledgerId)) {
        violations.push(`PaymentVoucherLine ${line.id} references missing ledgerId ${line.ledgerId}`);
      }
      if (line.advanceLedgerId && !ledgerById.has(line.advanceLedgerId)) {
        violations.push(
          `PaymentVoucherLine ${line.id} references missing advanceLedgerId ${line.advanceLedgerId}`
        );
      }
      const amount = toDecimal(line.amount);
      if (amount.lte(ZERO)) {
        violations.push(`PaymentVoucherLine ${line.id} has non-positive amount`);
      }
      if (
        line.settlementAmount !== null &&
        line.settlementAmount !== undefined &&
        line.excessAdvanceAmount !== null &&
        line.excessAdvanceAmount !== undefined
      ) {
        const settlement = toDecimal(line.settlementAmount);
        const excess = toDecimal(line.excessAdvanceAmount);
        if (!settlement.plus(excess).equals(amount)) {
          violations.push(
            `PaymentVoucherLine ${line.id} settlementAmount + excessAdvanceAmount != amount`
          );
        }
      }

      const acc = paymentLineSumByVoucher.get(line.paymentVoucherId) ?? { sum: ZERO, count: 0 };
      acc.sum = acc.sum.plus(amount);
      acc.count += 1;
      paymentLineSumByVoucher.set(line.paymentVoucherId, acc);
    }

    for (const voucher of paymentVouchers) {
      if (!ledgerById.has(voucher.paymentFromLedgerId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing paymentFromLedgerId ${voucher.paymentFromLedgerId}`
        );
      }
      if (voucher.paidToLedgerId && !ledgerById.has(voucher.paidToLedgerId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing paidToLedgerId ${voucher.paidToLedgerId}`
        );
      }
      if (voucher.advanceLedgerId && !ledgerById.has(voucher.advanceLedgerId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing advanceLedgerId ${voucher.advanceLedgerId}`
        );
      }
      if (voucher.bankAccountId && !bankAccountIds.has(voucher.bankAccountId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing bankAccountId ${voucher.bankAccountId}`
        );
      }
      if (voucher.journalEntryId && !journalById.has(voucher.journalEntryId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing journalEntryId ${voucher.journalEntryId}`
        );
      }
      if (voucher.reversalJournalEntryId && !journalById.has(voucher.reversalJournalEntryId)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing reversalJournalEntryId ${voucher.reversalJournalEntryId}`
        );
      }
      if (
        (voucher.status === 'POSTED' || voucher.status === 'REVERSED') &&
        !voucher.journalEntryId
      ) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} (${voucher.status}) is missing required journalEntryId`
        );
      }
      if (voucher.status === 'REVERSED' && !voucher.reversalJournalEntryId) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} (REVERSED) is missing required reversalJournalEntryId`
        );
      }

      const amount = toDecimal(voucher.amount);
      if (amount.lte(ZERO)) {
        violations.push(`PaymentVoucher ${voucher.voucherNumber} has non-positive amount`);
      }
      if (
        voucher.settlementAmount !== null &&
        voucher.settlementAmount !== undefined &&
        voucher.excessAdvanceAmount !== null &&
        voucher.excessAdvanceAmount !== undefined
      ) {
        const settlement = toDecimal(voucher.settlementAmount);
        const excess = toDecimal(voucher.excessAdvanceAmount);
        if (!settlement.plus(excess).equals(amount)) {
          violations.push(
            `PaymentVoucher ${voucher.voucherNumber} settlementAmount + excessAdvanceAmount != amount`
          );
        }
      }
      // Phase 5E-C2-C1 & C2-D: Final Settlement payout voucher CHECK constraints
      const pvFinalSettlementId = (voucher as { finalSettlementId?: string | null }).finalSettlementId;
      if (pvFinalSettlementId) {
        if (
          voucher.excessAdvanceAmount !== null &&
          voucher.excessAdvanceAmount !== undefined &&
          !toDecimal(voucher.excessAdvanceAmount).equals(ZERO)
        ) {
          violations.push(
            `PaymentVoucher ${voucher.voucherNumber} linked to FinalSettlement must have null or zero excessAdvanceAmount (PaymentVoucher_fnf_single_settlement_chk)`
          );
        }
        // Phase 5E-C2-D (L-03): Strict F&F payout posting & three-person reversal SoD
        const pvActors = voucher as {
          createdByUserId?: string | null;
          approvedByUserId?: string | null;
          postedByUserId?: string | null;
          reversedByUserId?: string | null;
        };
        const pvCreatedBy =
          typeof pvActors.createdByUserId === 'string' && pvActors.createdByUserId.trim().length > 0
            ? pvActors.createdByUserId
            : null;
        const pvApprovedBy =
          typeof pvActors.approvedByUserId === 'string' &&
          pvActors.approvedByUserId.trim().length > 0
            ? pvActors.approvedByUserId
            : null;
        const pvPostedBy =
          typeof pvActors.postedByUserId === 'string' && pvActors.postedByUserId.trim().length > 0
            ? pvActors.postedByUserId
            : null;
        const pvReversedBy =
          typeof pvActors.reversedByUserId === 'string' &&
          pvActors.reversedByUserId.trim().length > 0
            ? pvActors.reversedByUserId
            : null;
        if (voucher.status === 'POSTED' || voucher.status === 'REVERSED') {
          if (
            pvCreatedBy === null ||
            pvApprovedBy === null ||
            pvPostedBy === null ||
            pvApprovedBy === pvCreatedBy ||
            pvPostedBy === pvCreatedBy
          ) {
            violations.push(
              `PaymentVoucher ${voucher.voucherNumber} linked to FinalSettlement (${voucher.status}) violates posting SoD: approvedByUserId and postedByUserId must be non-null and distinct from createdByUserId (PaymentVoucher_fnf_post_sod_chk)`
            );
          }
        }
        if (voucher.status === 'REVERSED') {
          if (
            pvCreatedBy === null ||
            pvApprovedBy === null ||
            pvPostedBy === null ||
            pvReversedBy === null ||
            pvReversedBy === pvCreatedBy ||
            pvReversedBy === pvApprovedBy ||
            pvReversedBy === pvPostedBy
          ) {
            violations.push(
              `PaymentVoucher ${voucher.voucherNumber} linked to FinalSettlement (REVERSED) violates three-person reversal SoD: reversedByUserId must be non-null and distinct from createdByUserId, approvedByUserId, and postedByUserId (PaymentVoucher_fnf_reversal_sod_chk)`
            );
          }
        }
      }

      const lineAgg = paymentLineSumByVoucher.get(voucher.id);
      if (lineAgg && lineAgg.count > 0 && !lineAgg.sum.equals(amount)) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} amount (${serializeDecimalCanonical(amount)}) != sum(PaymentVoucherLine.amount) (${serializeDecimalCanonical(lineAgg.sum)})`
        );
      }
    }

    // 6. DocumentNumberSequence integrity
    for (const seq of documentSequences) {
      if (!Number.isInteger(seq.currentNumber) || seq.currentNumber < 0) {
        violations.push(
          `DocumentNumberSequence ${seq.documentType}/${seq.prefix}/${seq.fiscalYear} has invalid currentNumber ${seq.currentNumber}`
        );
      }
      if (!Number.isInteger(seq.paddingZeros) || seq.paddingZeros < 1) {
        violations.push(
          `DocumentNumberSequence ${seq.documentType}/${seq.prefix}/${seq.fiscalYear} has invalid paddingZeros ${seq.paddingZeros}`
        );
      }
    }

    // 6B. Phase 5E-A Final Settlement (F&F) integrity verification
    const employeeIdsSet = new Set(employees.map((e) => e.id));
    const finalSettlementById = new Map(finalSettlements.map((fs) => [fs.id, fs]));
    const activeSettlementByEmployee = new Map<string, string>();
    for (const fs of finalSettlements) {
      if (!employeeIdsSet.has(fs.employeeId)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} references missing employeeId ${fs.employeeId}`
        );
      }
      if (fs.employeePayableLedgerId && !ledgerById.has(fs.employeePayableLedgerId)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} references missing employeePayableLedgerId ${fs.employeePayableLedgerId}`
        );
      }
      if (fs.recoverableLedgerId && !ledgerById.has(fs.recoverableLedgerId)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} references missing recoverableLedgerId ${fs.recoverableLedgerId}`
        );
      }
      if (fs.journalEntryId && !journalById.has(fs.journalEntryId)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} references missing journalEntryId ${fs.journalEntryId}`
        );
      }
      if (fs.reversalJournalEntryId && !journalById.has(fs.reversalJournalEntryId)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} references missing reversalJournalEntryId ${fs.reversalJournalEntryId}`
        );
      }
      if (fs.status !== 'CANCELLED' && fs.status !== 'REVERSED') {
        const existing = activeSettlementByEmployee.get(fs.employeeId);
        if (existing) {
          violations.push(
            `Employee ${fs.employeeId} has multiple active FinalSettlement records (${existing}, ${fs.settlementNumber})`
          );
        } else {
          activeSettlementByEmployee.set(fs.employeeId, fs.settlementNumber);
        }
      }

      const gross = toDecimal(fs.grossEarnings);
      const deductions = toDecimal(fs.totalDeductions);
      const advRecovery = toDecimal(fs.advanceRecoveryTotal);
      const net = toDecimal(fs.netSettlementAmount);
      const netPayable = toDecimal(fs.netPayableAmount);
      const settledPaid = toDecimal(fs.settledPaidAmount);
      const recInit = toDecimal(fs.recoverableInitialAmount);
      const recColl = toDecimal(fs.recoverableCollectedAmount);
      const recWO = toDecimal(fs.recoverableWrittenOffAmount);
      const recRem = toDecimal(fs.recoverableRemainingAmount);

      if (!net.equals(gross.minus(deductions).minus(advRecovery))) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} netSettlementAmount != grossEarnings - totalDeductions - advanceRecoveryTotal`
        );
      }
      const outcomeOk =
        (fs.outcome === 'PAYABLE' && net.gt(ZERO) && netPayable.equals(net) && recInit.equals(ZERO)) ||
        (fs.outcome === 'ZERO' && net.equals(ZERO) && netPayable.equals(ZERO) && recInit.equals(ZERO)) ||
        (fs.outcome === 'RECOVERABLE' &&
          net.lt(ZERO) &&
          netPayable.equals(ZERO) &&
          recInit.equals(net.neg()));
      if (!outcomeOk) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} outcome (${fs.outcome}) does not match net/payable/recoverable amounts`
        );
      }
      if (settledPaid.lt(ZERO) || settledPaid.gt(netPayable)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} settledPaidAmount must satisfy 0 <= settledPaidAmount <= netPayableAmount`
        );
      }
      if (!recRem.equals(recInit.minus(recColl).minus(recWO)) || recRem.lt(ZERO)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} recoverableRemainingAmount must equal initial - collected - writtenOff and be >= 0`
        );
      }
      const priorBalance = toDecimal(fs.priorLedgerBalanceSnapshot);
      const newEarnings = toDecimal(fs.newEarningsTotal);
      const newDeductions = toDecimal(fs.newDeductionsTotal);
      if (newEarnings.lt(ZERO) || newDeductions.lt(ZERO)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} newEarningsTotal and newDeductionsTotal must be >= 0`
        );
      }
      if (
        fs.accountsApprovedByUserId &&
        fs.postedByUserId &&
        fs.accountsApprovedByUserId === fs.postedByUserId
      ) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} violates four-eyes rule (accountsApprovedByUserId === postedByUserId)`
        );
      }
      if (
        fs.createdByUserId &&
        fs.accountsApprovedByUserId &&
        fs.createdByUserId === fs.accountsApprovedByUserId
      ) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} violates three-person SoD rule (createdByUserId === accountsApprovedByUserId)`
        );
      }
      if (
        fs.createdByUserId &&
        fs.postedByUserId &&
        fs.createdByUserId === fs.postedByUserId
      ) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} violates three-person SoD rule (createdByUserId === postedByUserId)`
        );
      }
      if (fs.status === 'ACCOUNTS_APPROVED' && !fs.accountsApprovedByUserId) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} (ACCOUNTS_APPROVED) is missing required accountsApprovedByUserId`
        );
      }
      if (fs.status === 'POSTED' || fs.status === 'SETTLED' || fs.status === 'REVERSED') {
        if (!fs.accountsApprovedByUserId || !fs.postedByUserId) {
          violations.push(
            `FinalSettlement ${fs.settlementNumber} (${fs.status}) is missing required approval/posting actor IDs`
          );
        }
        const hasJournal = Boolean(fs.journalEntryId);
        const hasReversalJournal = Boolean(fs.reversalJournalEntryId);
        const isPureZeroAllowed =
          (fs.status === 'POSTED' || fs.status === 'SETTLED') &&
          fs.outcome === 'ZERO' &&
          priorBalance.equals(ZERO) &&
          gross.equals(ZERO) &&
          deductions.equals(ZERO) &&
          advRecovery.equals(ZERO) &&
          newEarnings.equals(ZERO) &&
          newDeductions.equals(ZERO) &&
          net.equals(ZERO) &&
          netPayable.equals(ZERO) &&
          recInit.equals(ZERO) &&
          !hasReversalJournal;
        const isPriorBalanceOnlyPayableAllowed =
          fs.outcome === 'PAYABLE' &&
          priorBalance.gt(ZERO) &&
          newEarnings.equals(ZERO) &&
          newDeductions.equals(ZERO) &&
          advRecovery.equals(ZERO) &&
          gross.equals(priorBalance) &&
          deductions.equals(ZERO) &&
          net.equals(priorBalance) &&
          netPayable.equals(priorBalance) &&
          recInit.equals(ZERO) &&
          !hasReversalJournal;
        if (!hasJournal && !isPureZeroAllowed && !isPriorBalanceOnlyPayableAllowed) {
          violations.push(
            `FinalSettlement ${fs.settlementNumber} (${fs.status}) is missing required journalEntryId (FinalSettlement_posted_journal_chk)`
          );
        }
        if (fs.status === 'REVERSED') {
          if (!fs.postedByUserId || !fs.reversedByUserId) {
            violations.push(
              `FinalSettlement ${fs.settlementNumber} (REVERSED) requires both postedByUserId and reversedByUserId (FinalSettlement_reversed_actor_sod_chk)`
            );
          } else if (fs.reversedByUserId === fs.postedByUserId) {
            violations.push(
              `FinalSettlement ${fs.settlementNumber} (REVERSED) violates reversal SoD: reversedByUserId must differ from postedByUserId (FinalSettlement_reversed_actor_sod_chk)`
            );
          }
          const reversedJournalValid =
            (hasJournal && hasReversalJournal) ||
            (!hasJournal && !hasReversalJournal && isPriorBalanceOnlyPayableAllowed);
          if (!reversedJournalValid) {
            violations.push(
              `FinalSettlement ${fs.settlementNumber} (REVERSED) requires both journalEntryId and reversalJournalEntryId unless it is a prior-balance-only PAYABLE settlement (FinalSettlement_reversed_journal_chk)`
            );
          }
        }
        // Phase 5E-C2-C1: FinalSettlement_settled_balance_chk
        if (fs.status === 'SETTLED') {
          const settledBalanceValid =
            (fs.outcome === 'PAYABLE' && settledPaid.equals(netPayable)) ||
            (fs.outcome === 'RECOVERABLE' && recRem.equals(ZERO)) ||
            (fs.outcome === 'ZERO' && netPayable.equals(ZERO) && recRem.equals(ZERO));
          if (!settledBalanceValid) {
            violations.push(
              `FinalSettlement ${fs.settlementNumber} (SETTLED/${fs.outcome}) violates settled balance consistency (FinalSettlement_settled_balance_chk)`
            );
          }
        }
      }
    }

    // Phase 5E-C2-C2: Linked F&F payout PaymentVoucher invariants and SUM() reconciliation
    const postedPayoutSumBySettlement = new Map<string, Prisma.Decimal>();
    const linkedFnfVoucherById = new Map<string, { voucherNumber: string }>();
    for (const voucher of paymentVouchers) {
      const linkedFsId = (voucher as { finalSettlementId?: string | null }).finalSettlementId;
      if (!linkedFsId) continue;
      linkedFnfVoucherById.set(voucher.id, { voucherNumber: voucher.voucherNumber });
      const parentFs = finalSettlementById.get(linkedFsId);
      if (!parentFs) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} references missing finalSettlementId ${linkedFsId}`
        );
        continue;
      }
      if (parentFs.outcome !== 'PAYABLE') {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} linked to FinalSettlement ${parentFs.settlementNumber} requires outcome PAYABLE (found ${parentFs.outcome})`
        );
      }
      const pvCategory = (voucher as { category?: string | null }).category;
      if (pvCategory && pvCategory !== 'SALARY_EMPLOYEE') {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} linked to FinalSettlement ${parentFs.settlementNumber} must use category SALARY_EMPLOYEE (found ${pvCategory})`
        );
      }
      const pvCurrency = (voucher as { currency?: string | null }).currency;
      if (
        pvCurrency &&
        parentFs.currency &&
        pvCurrency.trim().toUpperCase() !== parentFs.currency.trim().toUpperCase()
      ) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} currency (${pvCurrency}) does not match FinalSettlement ${parentFs.settlementNumber} currency (${parentFs.currency})`
        );
      }
      if (
        voucher.paidToLedgerId &&
        parentFs.employeePayableLedgerId &&
        voucher.paidToLedgerId !== parentFs.employeePayableLedgerId
      ) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} paidToLedgerId does not match FinalSettlement ${parentFs.settlementNumber} employeePayableLedgerId`
        );
      }
      if (
        (parentFs.status === 'REVERSED' || parentFs.status === 'CANCELLED') &&
        (voucher.status === 'DRAFT' || voucher.status === 'APPROVED' || voucher.status === 'POSTED')
      ) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} in active status ${voucher.status} cannot be linked to ${parentFs.status} FinalSettlement ${parentFs.settlementNumber}`
        );
      }
      // Decision D4: linked payout voucherDate >= parent FinalSettlement.postingDate
      const pvDateDay = toUtcCalendarDayMs((voucher as { voucherDate?: Date | string | null }).voucherDate);
      const fsPostDay = toUtcCalendarDayMs(parentFs.postingDate);
      if (pvDateDay !== null && fsPostDay !== null && pvDateDay < fsPostDay) {
        violations.push(
          `PaymentVoucher ${voucher.voucherNumber} voucherDate precedes parent FinalSettlement ${parentFs.settlementNumber} postingDate (Decision D4)`
        );
      }
      if (voucher.status === 'POSTED') {
        const prev = postedPayoutSumBySettlement.get(linkedFsId) ?? ZERO;
        postedPayoutSumBySettlement.set(linkedFsId, prev.plus(toDecimal(voucher.amount)));
      }
    }
    if (linkedFnfVoucherById.size > 0) {
      for (const line of paymentVoucherLines) {
        const parentFnfVoucher = linkedFnfVoucherById.get(line.paymentVoucherId);
        if (!parentFnfVoucher) continue;
        if (line.excessAdvanceAmount !== null && line.excessAdvanceAmount !== undefined) {
          const lineExcess = toDecimal(line.excessAdvanceAmount);
          if (!lineExcess.equals(ZERO)) {
            violations.push(
              `PaymentVoucherLine ${line.id} belonging to Final Settlement payout ${parentFnfVoucher.voucherNumber} must have null or zero excessAdvanceAmount (found ${serializeDecimalCanonical(lineExcess)})`
            );
          }
        }
      }
    }
    for (const fs of finalSettlements) {
      const settledPaid = toDecimal(fs.settledPaidAmount);
      const postedSum = postedPayoutSumBySettlement.get(fs.id) ?? ZERO;
      if (!settledPaid.equals(postedSum)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} settledPaidAmount (${serializeDecimalCanonical(settledPaid)}) != sum(POSTED linked PaymentVoucher.amount) (${serializeDecimalCanonical(postedSum)})`
        );
      }
    }

    for (const line of finalSettlementLines) {
      if (!finalSettlementById.has(line.finalSettlementId)) {
        violations.push(
          `FinalSettlementLine ${line.id} references missing finalSettlementId ${line.finalSettlementId}`
        );
      }
      if (line.ledgerId && !ledgerById.has(line.ledgerId)) {
        violations.push(
          `FinalSettlementLine ${line.id} references missing ledgerId ${line.ledgerId}`
        );
      }
      if (toDecimal(line.amount).lte(ZERO)) {
        violations.push(`FinalSettlementLine ${line.id} has non-positive amount`);
      }
    }

    for (const rec of finalSettlementAdvanceRecoveries) {
      if (!finalSettlementById.has(rec.finalSettlementId)) {
        violations.push(
          `FinalSettlementAdvanceRecovery ${rec.id} references missing finalSettlementId ${rec.finalSettlementId}`
        );
      }
      if (!voucherIds.has(rec.paymentVoucherId)) {
        violations.push(
          `FinalSettlementAdvanceRecovery ${rec.id} references missing paymentVoucherId ${rec.paymentVoucherId}`
        );
      }
      if (!ledgerById.has(rec.advanceLedgerId)) {
        violations.push(
          `FinalSettlementAdvanceRecovery ${rec.id} references missing advanceLedgerId ${rec.advanceLedgerId}`
        );
      }
      const snap = toDecimal(rec.voucherAmountSnapshot);
      const amt = toDecimal(rec.recoveryAmount);
      if (snap.lte(ZERO) || amt.lte(ZERO) || amt.gt(snap)) {
        violations.push(
          `FinalSettlementAdvanceRecovery ${rec.id} violates 0 < recoveryAmount <= voucherAmountSnapshot`
        );
      }
    }

    const checkTwoLegPostedJournalParity = (params: {
      contextLabel: string;
      journalEntryId: string;
      expectedDebitLedgerId: string;
      expectedCreditLedgerId: string;
      expectedAmount: Prisma.Decimal;
      expectedReversalOfId?: string | null;
    }) => {
      const je = journalById.get(params.journalEntryId);
      if (!je) return; // missing journalEntryId already reported above
      if (je.status !== 'POSTED' && je.status !== 'REVERSED') {
        violations.push(
          `${params.contextLabel} linked JournalEntry ${je.voucherNumber} must have status POSTED or REVERSED (found ${je.status})`
        );
        return;
      }
      if (params.expectedReversalOfId && je.reversalOfId !== params.expectedReversalOfId) {
        violations.push(
          `${params.contextLabel} reversal JournalEntry ${je.voucherNumber} reversalOfId (${je.reversalOfId ?? 'null'}) must reference forward journalEntryId (${params.expectedReversalOfId})`
        );
      }
      const lines = journalLinesByJournalId.get(params.journalEntryId) ?? [];
      if (lines.length < 2) {
        violations.push(
          `${params.contextLabel} linked JournalEntry ${je.voucherNumber} must have at least 2 balanced JournalLines (found ${lines.length})`
        );
        return;
      }
      let totalDebit = ZERO;
      let totalCredit = ZERO;
      let expectedDebitLeg = ZERO;
      let expectedCreditLeg = ZERO;
      for (const l of lines) {
        totalDebit = totalDebit.plus(l.debit);
        totalCredit = totalCredit.plus(l.credit);
        if (l.ledgerId === params.expectedDebitLedgerId) {
          expectedDebitLeg = expectedDebitLeg.plus(l.debit);
        }
        if (l.ledgerId === params.expectedCreditLedgerId) {
          expectedCreditLeg = expectedCreditLeg.plus(l.credit);
        }
      }
      if (
        !totalDebit.equals(params.expectedAmount) ||
        !totalCredit.equals(params.expectedAmount) ||
        !expectedDebitLeg.equals(params.expectedAmount) ||
        !expectedCreditLeg.equals(params.expectedAmount)
      ) {
        violations.push(
          `${params.contextLabel} linked JournalEntry ${je.voucherNumber} lines do not match expected DR ledger ${params.expectedDebitLedgerId} / CR ledger ${params.expectedCreditLedgerId} for ${serializeDecimalCanonical(params.expectedAmount)}`
        );
      }
    };

    const approvedWriteOffSumBySettlement = new Map<string, Prisma.Decimal>();
    for (const wo of finalSettlementWriteOffs) {
      const parentFs = finalSettlementById.get(wo.finalSettlementId);
      const woAmount = toDecimal(wo.amount);
      if (!parentFs) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} references missing finalSettlementId ${wo.finalSettlementId}`
        );
      } else {
        if (wo.currency !== undefined && wo.currency !== null) {
          const normalizedWoCurrency = String(wo.currency).trim().toUpperCase();
          if (!CURRENCY_CODE_RE.test(normalizedWoCurrency)) {
            violations.push(
              `FinalSettlementWriteOff ${wo.writeOffNumber} currency (${wo.currency}) must be a 3-letter uppercase ISO code`
            );
          } else if (parentFs.currency) {
            const parentCurrency = String(parentFs.currency).trim().toUpperCase();
            if (normalizedWoCurrency !== parentCurrency) {
              violations.push(
                `FinalSettlementWriteOff ${wo.writeOffNumber} currency (${normalizedWoCurrency}) does not match FinalSettlement currency (${parentCurrency})`
              );
            }
          }
        }
        if (parentFs.outcome !== 'RECOVERABLE') {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} requires parent FinalSettlement ${parentFs.settlementNumber} outcome RECOVERABLE (found ${parentFs.outcome})`
          );
        }
        if (
          parentFs.status !== 'POSTED' &&
          parentFs.status !== 'SETTLED' &&
          parentFs.status !== 'REVERSED'
        ) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} cannot link to FinalSettlement ${parentFs.settlementNumber} in status ${parentFs.status}`
          );
        }
        if (parentFs.status === 'REVERSED' && (wo.status === 'PENDING' || wo.status === 'APPROVED')) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} in active status ${wo.status} cannot link to REVERSED FinalSettlement ${parentFs.settlementNumber}`
          );
        }
        if (
          parentFs.recoverableLedgerId &&
          wo.recoverableLedgerId !== parentFs.recoverableLedgerId
        ) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} recoverableLedgerId (${wo.recoverableLedgerId}) does not match FinalSettlement ${parentFs.settlementNumber} recoverableLedgerId (${parentFs.recoverableLedgerId})`
          );
        }
        const writeOffDay = toUtcCalendarDayMs(wo.writeOffDate);
        const fsPostDay = toUtcCalendarDayMs(parentFs.postingDate);
        if (writeOffDay !== null && fsPostDay !== null && writeOffDay < fsPostDay) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} writeOffDate precedes parent FinalSettlement ${parentFs.settlementNumber} postingDate (Decision D4)`
          );
        }
      }
      if (!ledgerById.has(wo.expenseLedgerId)) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} references missing expenseLedgerId ${wo.expenseLedgerId}`
        );
      }
      if (!ledgerById.has(wo.recoverableLedgerId)) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} references missing recoverableLedgerId ${wo.recoverableLedgerId}`
        );
      }
      if (wo.journalEntryId && !journalById.has(wo.journalEntryId)) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} references missing journalEntryId ${wo.journalEntryId}`
        );
      }
      if (wo.reversalJournalEntryId && !journalById.has(wo.reversalJournalEntryId)) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} references missing reversalJournalEntryId ${wo.reversalJournalEntryId}`
        );
      }
      if (woAmount.lte(ZERO)) {
        violations.push(`FinalSettlementWriteOff ${wo.writeOffNumber} has non-positive amount`);
      }
      if (wo.expenseLedgerId === wo.recoverableLedgerId) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} expenseLedgerId must differ from recoverableLedgerId (FinalSettlementWriteOff_ledgers_distinct_chk)`
        );
      }
      if (wo.approvedByUserId && wo.requestedByUserId === wo.approvedByUserId) {
        violations.push(
          `FinalSettlementWriteOff ${wo.writeOffNumber} violates four-eyes rule (requestedByUserId === approvedByUserId)`
        );
      }
      if (wo.status === 'REJECTED') {
        if (!wo.rejectedByUserId || wo.rejectedByUserId === wo.requestedByUserId) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (REJECTED) requires rejectedByUserId distinct from requestedByUserId (FinalSettlementWriteOff_rejected_actor_chk)`
          );
        }
      }
      if (wo.status === 'APPROVED' || wo.status === 'REVERSED') {
        if (!wo.approvedByUserId) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (${wo.status}) is missing required approvedByUserId`
          );
        }
        if (!wo.journalEntryId) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (${wo.status}) is missing required journalEntryId`
          );
        } else if (woAmount.gt(ZERO)) {
          checkTwoLegPostedJournalParity({
            contextLabel: `FinalSettlementWriteOff ${wo.writeOffNumber}`,
            journalEntryId: wo.journalEntryId,
            expectedDebitLedgerId: wo.expenseLedgerId,
            expectedCreditLedgerId: wo.recoverableLedgerId,
            expectedAmount: woAmount,
          });
        }
      }
      if (wo.status === 'REVERSED') {
        if (!wo.reversalJournalEntryId) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (REVERSED) is missing required reversalJournalEntryId`
          );
        }
        if (
          !wo.reversedByUserId ||
          !wo.approvedByUserId ||
          wo.reversedByUserId === wo.approvedByUserId
        ) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (REVERSED) requires non-null reversedByUserId and approvedByUserId with distinct IDs (FinalSettlementWriteOff_reversed_actor_sod_chk)`
          );
        }
        if (asValidDate(wo.reversedAt) === null) {
          violations.push(
            `FinalSettlementWriteOff ${wo.writeOffNumber} (REVERSED) is missing a valid reversedAt timestamp`
          );
        }
        if (wo.reversalJournalEntryId && wo.journalEntryId && woAmount.gt(ZERO)) {
          checkTwoLegPostedJournalParity({
            contextLabel: `FinalSettlementWriteOff ${wo.writeOffNumber} reversal`,
            journalEntryId: wo.reversalJournalEntryId,
            expectedDebitLedgerId: wo.recoverableLedgerId,
            expectedCreditLedgerId: wo.expenseLedgerId,
            expectedAmount: woAmount,
            expectedReversalOfId: wo.journalEntryId,
          });
        }
      }
      if (wo.status === 'APPROVED') {
        const prev = approvedWriteOffSumBySettlement.get(wo.finalSettlementId) ?? ZERO;
        approvedWriteOffSumBySettlement.set(wo.finalSettlementId, prev.plus(woAmount));
      }
    }

    const postedRecoverySumBySettlement = new Map<string, Prisma.Decimal>();
    for (const rcp of employeeRecoveryReceipts) {
      const rcpAmount = toDecimal(rcp.amount);
      if (!employeeIdsSet.has(rcp.employeeId)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing employeeId ${rcp.employeeId}`
        );
      }
      const fs = finalSettlementById.get(rcp.finalSettlementId);
      if (!fs) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing finalSettlementId ${rcp.finalSettlementId}`
        );
      } else {
        if (fs.employeeId !== rcp.employeeId) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} employeeId (${rcp.employeeId}) does not match FinalSettlement employeeId (${fs.employeeId})`
          );
        }
        if (rcp.currency !== undefined && rcp.currency !== null) {
          const normalizedRcpCurrency = String(rcp.currency).trim().toUpperCase();
          if (!CURRENCY_CODE_RE.test(normalizedRcpCurrency)) {
            violations.push(
              `EmployeeRecoveryReceipt ${rcp.receiptNumber} currency (${rcp.currency}) must be a 3-letter uppercase ISO code`
            );
          } else if (fs.currency) {
            const parentCurrency = String(fs.currency).trim().toUpperCase();
            if (normalizedRcpCurrency !== parentCurrency) {
              violations.push(
                `EmployeeRecoveryReceipt ${rcp.receiptNumber} currency (${normalizedRcpCurrency}) does not match FinalSettlement currency (${parentCurrency})`
              );
            }
          }
        }
        if (fs.outcome !== 'RECOVERABLE') {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} requires parent FinalSettlement ${fs.settlementNumber} outcome RECOVERABLE (found ${fs.outcome})`
          );
        }
        if (
          fs.status !== 'POSTED' &&
          fs.status !== 'SETTLED' &&
          fs.status !== 'REVERSED'
        ) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} cannot link to FinalSettlement ${fs.settlementNumber} in status ${fs.status}`
          );
        }
        if (fs.status === 'REVERSED' && rcp.status === 'POSTED') {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} in active status POSTED cannot link to REVERSED FinalSettlement ${fs.settlementNumber}`
          );
        }
        if (fs.recoverableLedgerId && rcp.recoverableLedgerId !== fs.recoverableLedgerId) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} recoverableLedgerId (${rcp.recoverableLedgerId}) does not match FinalSettlement ${fs.settlementNumber} recoverableLedgerId (${fs.recoverableLedgerId})`
          );
        }
        const receiptDay = toUtcCalendarDayMs(rcp.receiptDate);
        const fsPostDay = toUtcCalendarDayMs(fs.postingDate);
        if (receiptDay !== null && fsPostDay !== null && receiptDay < fsPostDay) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} receiptDate precedes parent FinalSettlement ${fs.settlementNumber} postingDate (Decision D4)`
          );
        }
      }
      // Phase 5E-C2-D (L-02): Mandatory transaction/receipt date + bank identification rules
      if (toUtcCalendarDayMs(rcp.receiptDate) === null) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} is missing a valid receiptDate`
        );
      }
      const rcpPaymentMethod =
        typeof rcp.paymentMethod === 'string' && rcp.paymentMethod.trim().length > 0
          ? rcp.paymentMethod
          : 'BANK_TRANSFER';
      const rcpBankUnidentified = rcp.bankAccountUnidentified === true;
      const rcpHasBankAccount = Boolean(rcp.bankAccountId);
      const rcpCounterpartyName =
        typeof rcp.counterpartyName === 'string' ? rcp.counterpartyName.trim() : '';
      const rcpHasExplanationValue =
        rcp.unidentifiedBankExplanation !== undefined && rcp.unidentifiedBankExplanation !== null;
      const rcpUnidentifiedBankExplanation =
        typeof rcp.unidentifiedBankExplanation === 'string'
          ? rcp.unidentifiedBankExplanation.trim()
          : '';

      if (rcpPaymentMethod === 'CASH' && (rcpHasBankAccount || rcpBankUnidentified)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} with paymentMethod CASH must not reference a CompanyBankAccount or set bankAccountUnidentified=true (EmployeeRecoveryReceipt_cash_no_bank_chk)`
        );
      }

      if (rcpBankUnidentified) {
        if (rcpPaymentMethod !== 'BANK_TRANSFER') {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} may set bankAccountUnidentified=true only for paymentMethod BANK_TRANSFER (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
        if (rcpHasBankAccount) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} with bankAccountUnidentified=true must have bankAccountId=null (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
        if (rcpCounterpartyName.length === 0) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} with bankAccountUnidentified=true requires a non-blank counterpartyName (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
        if (rcpUnidentifiedBankExplanation.length === 0) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} with bankAccountUnidentified=true requires a non-blank unidentifiedBankExplanation (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
      } else {
        if (rcpHasExplanationValue) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} must have unidentifiedBankExplanation=null when bankAccountUnidentified=false (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
        if (rcpPaymentMethod === 'BANK_TRANSFER' && !rcpHasBankAccount) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} with paymentMethod BANK_TRANSFER and null bankAccountId requires bankAccountUnidentified=true with non-blank counterpartyName and unidentifiedBankExplanation (EmployeeRecoveryReceipt_bank_identification_chk)`
          );
        }
      }

      if (rcp.bankAccountId) {
        const bank = bankById.get(rcp.bankAccountId);
        if (!bank) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing bankAccountId ${rcp.bankAccountId}`
          );
        } else if (typeof bank.ledgerId !== 'string' || bank.ledgerId.trim().length === 0) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} references CompanyBankAccount ${rcp.bankAccountId} which is missing a mapped ledgerId`
          );
        } else if (bank.ledgerId !== rcp.receivingLedgerId) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} receivingLedgerId (${rcp.receivingLedgerId}) does not match CompanyBankAccount ledgerId (${bank.ledgerId})`
          );
        }
      }
      if (!ledgerById.has(rcp.receivingLedgerId)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing receivingLedgerId ${rcp.receivingLedgerId}`
        );
      }
      if (!ledgerById.has(rcp.recoverableLedgerId)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing recoverableLedgerId ${rcp.recoverableLedgerId}`
        );
      }
      if (rcp.receivingLedgerId === rcp.recoverableLedgerId) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} receivingLedgerId must differ from recoverableLedgerId (EmployeeRecoveryReceipt_ledgers_distinct_chk)`
        );
      }
      if (rcp.journalEntryId && !journalById.has(rcp.journalEntryId)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing journalEntryId ${rcp.journalEntryId}`
        );
      }
      if (rcp.reversalJournalEntryId && !journalById.has(rcp.reversalJournalEntryId)) {
        violations.push(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber} references missing reversalJournalEntryId ${rcp.reversalJournalEntryId}`
        );
      }
      if (rcpAmount.lte(ZERO)) {
        violations.push(`EmployeeRecoveryReceipt ${rcp.receiptNumber} has non-positive amount`);
      }
      if (rcp.status === 'POSTED' || rcp.status === 'VOID') {
        if (!rcp.journalEntryId) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} (${rcp.status}) is missing required journalEntryId`
          );
        } else if (rcpAmount.gt(ZERO)) {
          checkTwoLegPostedJournalParity({
            contextLabel: `EmployeeRecoveryReceipt ${rcp.receiptNumber}`,
            journalEntryId: rcp.journalEntryId,
            expectedDebitLedgerId: rcp.receivingLedgerId,
            expectedCreditLedgerId: rcp.recoverableLedgerId,
            expectedAmount: rcpAmount,
          });
        }
      }
      if (rcp.status === 'VOID') {
        if (!rcp.reversalJournalEntryId) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} (VOID) is missing required reversalJournalEntryId`
          );
        }
        if (
          !rcp.voidedByUserId ||
          !rcp.createdByUserId ||
          rcp.voidedByUserId === rcp.createdByUserId
        ) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} (VOID) requires non-null createdByUserId and voidedByUserId with distinct IDs (EmployeeRecoveryReceipt_void_actor_chk)`
          );
        }
        if (asValidDate(rcp.voidedAt) === null) {
          violations.push(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber} (VOID) is missing a valid voidedAt timestamp`
          );
        }
        if (rcp.reversalJournalEntryId && rcp.journalEntryId && rcpAmount.gt(ZERO)) {
          checkTwoLegPostedJournalParity({
            contextLabel: `EmployeeRecoveryReceipt ${rcp.receiptNumber} reversal`,
            journalEntryId: rcp.reversalJournalEntryId,
            expectedDebitLedgerId: rcp.recoverableLedgerId,
            expectedCreditLedgerId: rcp.receivingLedgerId,
            expectedAmount: rcpAmount,
            expectedReversalOfId: rcp.journalEntryId,
          });
        }
      }
      if (rcp.status === 'POSTED') {
        const prev = postedRecoverySumBySettlement.get(rcp.finalSettlementId) ?? ZERO;
        postedRecoverySumBySettlement.set(rcp.finalSettlementId, prev.plus(rcpAmount));
      }
    }

    // Phase 5E-C2-C4 (M-01): Reconcile recoverableCollectedAmount and recoverableWrittenOffAmount
    for (const fs of finalSettlements) {
      const recordedCollected = toDecimal(fs.recoverableCollectedAmount);
      const expectedCollected = postedRecoverySumBySettlement.get(fs.id) ?? ZERO;
      if (!recordedCollected.equals(expectedCollected)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} recoverableCollectedAmount (${serializeDecimalCanonical(recordedCollected)}) != sum(POSTED EmployeeRecoveryReceipt.amount) (${serializeDecimalCanonical(expectedCollected)})`
        );
      }
      const recordedWrittenOff = toDecimal(fs.recoverableWrittenOffAmount);
      const expectedWrittenOff = approvedWriteOffSumBySettlement.get(fs.id) ?? ZERO;
      if (!recordedWrittenOff.equals(expectedWrittenOff)) {
        violations.push(
          `FinalSettlement ${fs.settlementNumber} recoverableWrittenOffAmount (${serializeDecimalCanonical(recordedWrittenOff)}) != sum(APPROVED FinalSettlementWriteOff.amount) (${serializeDecimalCanonical(expectedWrittenOff)})`
        );
      }
    }

    // 7. Phase 4A Branch Ownership & Cross-Entity Accounting Branch Consistency (D3-A / D5-B)
    const verifyBranchExistsIfPresent = (model: string, label: string, bId?: string | null) => {
      if (hasBranchDelegate && bId && !branchIds.has(bId)) {
        violations.push(`${model} ${label} references missing company branchId ${bId}`);
      }
    };
    const checkBranchCompat = (
      leftLabel: string,
      leftBranchId: string | null | undefined,
      rightLabel: string,
      rightBranchId: string | null | undefined
    ) => {
      if (leftBranchId && rightBranchId && leftBranchId !== rightBranchId) {
        violations.push(
          `Cross-branch mismatch: ${leftLabel} (branchId=${leftBranchId}) conflicts with ${rightLabel} (branchId=${rightBranchId})`
        );
      }
    };

    for (const ledger of accountLedgers) {
      verifyBranchExistsIfPresent('AccountLedger', `"${ledger.name}"`, (ledger as { branchId?: string | null }).branchId);
    }
    for (const bank of companyBankAccounts) {
      const bankBranch = (bank as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('CompanyBankAccount', bank.id, bankBranch);
      if (bank.ledgerId) {
        const ledger = ledgerById.get(bank.ledgerId);
        if (ledger) {
          checkBranchCompat(
            `CompanyBankAccount ${bank.id}`,
            bankBranch,
            `AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const seq of documentSequences) {
      verifyBranchExistsIfPresent(
        'DocumentNumberSequence',
        `${seq.documentType}/${seq.prefix}/${seq.fiscalYear}`,
        (seq as { branchId?: string | null }).branchId
      );
    }
    for (const customer of customers) {
      const custBranch = (customer as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('Customer', customer.code, custBranch);
      if (customer.receivableLedgerId) {
        const ledger = ledgerById.get(customer.receivableLedgerId);
        if (ledger) {
          checkBranchCompat(
            `Customer ${customer.code}`,
            custBranch,
            `AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const q of quotations) {
      verifyBranchExistsIfPresent('Quotation', q.quotationNumber, q.branchId);
      if (q.customerId) {
        const cust = customerById.get(q.customerId);
        if (cust) {
          checkBranchCompat(
            `Quotation ${q.quotationNumber}`,
            q.branchId,
            `Customer ${cust.code}`,
            (cust as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const invoice of invoices) {
      const invBranch = (invoice as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('Invoice', invoice.invoiceNumber, invBranch);
      if (invoice.customerId) {
        const cust = customerById.get(invoice.customerId);
        if (cust) {
          checkBranchCompat(
            `Invoice ${invoice.invoiceNumber}`,
            invBranch,
            `Customer ${cust.code}`,
            (cust as { branchId?: string | null }).branchId
          );
        }
      }
      if (invoice.journalEntryId) {
        const je = journalById.get(invoice.journalEntryId);
        if (je) {
          checkBranchCompat(
            `Invoice ${invoice.invoiceNumber}`,
            invBranch,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const receipt of customerReceipts) {
      const recBranch = (receipt as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('CustomerReceipt', receipt.receiptNumber, recBranch);
      const cust = customerById.get(receipt.customerId);
      if (cust) {
        checkBranchCompat(
          `CustomerReceipt ${receipt.receiptNumber}`,
          recBranch,
          `Customer ${cust.code}`,
          (cust as { branchId?: string | null }).branchId
        );
      }
      const receivingLedger = ledgerById.get(receipt.receivingLedgerId);
      if (receivingLedger) {
        checkBranchCompat(
          `CustomerReceipt ${receipt.receiptNumber}`,
          recBranch,
          `receiving AccountLedger "${receivingLedger.name}"`,
          (receivingLedger as { branchId?: string | null }).branchId
        );
      }
      if (receipt.receivableLedgerId) {
        const arLedger = ledgerById.get(receipt.receivableLedgerId);
        if (arLedger) {
          checkBranchCompat(
            `CustomerReceipt ${receipt.receiptNumber}`,
            recBranch,
            `receivable AccountLedger "${arLedger.name}"`,
            (arLedger as { branchId?: string | null }).branchId
          );
        }
      }
      if (receipt.journalEntryId) {
        const je = journalById.get(receipt.journalEntryId);
        if (je) {
          checkBranchCompat(
            `CustomerReceipt ${receipt.receiptNumber}`,
            recBranch,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const alloc of receiptAllocations) {
      const parentReceipt = receiptById.get(alloc.receiptId);
      const targetInvoice = invoiceById.get(alloc.invoiceId);
      if (parentReceipt && targetInvoice) {
        checkBranchCompat(
          `ReceiptAllocation ${alloc.id} (Receipt ${parentReceipt.receiptNumber})`,
          (parentReceipt as { branchId?: string | null }).branchId,
          `Invoice ${targetInvoice.invoiceNumber}`,
          (targetInvoice as { branchId?: string | null }).branchId
        );
      }
    }
    for (const journal of journalEntries) {
      verifyBranchExistsIfPresent(
        'JournalEntry',
        journal.voucherNumber,
        (journal as { branchId?: string | null }).branchId
      );
    }
    for (const line of journalLines) {
      const lineBranch = (line as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('JournalLine', line.id, lineBranch);
      const je = journalById.get(line.journalId);
      const ledger = ledgerById.get(line.ledgerId);
      const jeBranch = je ? (je as { branchId?: string | null }).branchId : undefined;
      const ledgerBranch = ledger ? (ledger as { branchId?: string | null }).branchId : undefined;
      if (je) {
        checkBranchCompat(
          `JournalEntry ${je.voucherNumber}`,
          jeBranch,
          `JournalLine ${line.id}`,
          lineBranch
        );
        if (ledger) {
          checkBranchCompat(
            `JournalEntry ${je.voucherNumber}`,
            jeBranch,
            `AccountLedger "${ledger.name}"`,
            ledgerBranch
          );
        }
      }
      if (ledger) {
        checkBranchCompat(
          `JournalLine ${line.id}`,
          lineBranch,
          `AccountLedger "${ledger.name}"`,
          ledgerBranch
        );
      }
    }
    for (const voucher of paymentVouchers) {
      const vBranch = (voucher as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('PaymentVoucher', voucher.voucherNumber, vBranch);
      if (voucher.bankAccountId) {
        const bank = bankById.get(voucher.bankAccountId);
        if (bank) {
          checkBranchCompat(
            `PaymentVoucher ${voucher.voucherNumber}`,
            vBranch,
            `CompanyBankAccount ${bank.id}`,
            (bank as { branchId?: string | null }).branchId
          );
        }
      }
      for (const ledgerId of [voucher.paymentFromLedgerId, voucher.paidToLedgerId, voucher.advanceLedgerId]) {
        if (!ledgerId) continue;
        const ledger = ledgerById.get(ledgerId);
        if (ledger) {
          checkBranchCompat(
            `PaymentVoucher ${voucher.voucherNumber}`,
            vBranch,
            `AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
      for (const jeId of [voucher.journalEntryId, voucher.reversalJournalEntryId]) {
        if (!jeId) continue;
        const je = journalById.get(jeId);
        if (je) {
          checkBranchCompat(
            `PaymentVoucher ${voucher.voucherNumber}`,
            vBranch,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const pvLine of paymentVoucherLines) {
      const voucher = voucherById.get(pvLine.paymentVoucherId);
      if (!voucher) continue;
      const vBranch = (voucher as { branchId?: string | null }).branchId;
      for (const lId of [pvLine.ledgerId, pvLine.advanceLedgerId]) {
        if (!lId) continue;
        const ledger = ledgerById.get(lId);
        if (ledger) {
          checkBranchCompat(
            `PaymentVoucher ${voucher.voucherNumber}`,
            vBranch,
            `PaymentVoucherLine ${pvLine.id} AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const claim of expenseClaims) {
      const cBranch = (claim as { branchId?: string | null }).branchId;
      verifyBranchExistsIfPresent('ExpenseClaim', claim.claimNumber, cBranch);
      if (claim.bankAccountId) {
        const bank = bankById.get(claim.bankAccountId);
        if (bank) {
          checkBranchCompat(
            `ExpenseClaim ${claim.claimNumber}`,
            cBranch,
            `CompanyBankAccount ${bank.id}`,
            (bank as { branchId?: string | null }).branchId
          );
        }
      }
      if (claim.bankLedgerId) {
        const ledger = ledgerById.get(claim.bankLedgerId);
        if (ledger) {
          checkBranchCompat(
            `ExpenseClaim ${claim.claimNumber}`,
            cBranch,
            `bank AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
      for (const jeId of [claim.journalEntryId, claim.paymentJournalEntryId]) {
        if (!jeId) continue;
        const je = journalById.get(jeId);
        if (je) {
          checkBranchCompat(
            `ExpenseClaim ${claim.claimNumber}`,
            cBranch,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const voucher of paymentVouchers) {
      if (voucher.finalSettlementId) {
        const parentFs = finalSettlementById.get(voucher.finalSettlementId);
        if (parentFs) {
          checkBranchCompat(
            `PaymentVoucher ${voucher.voucherNumber}`,
            (voucher as { branchId?: string | null }).branchId,
            `FinalSettlement ${parentFs.settlementNumber}`,
            parentFs.branchId
          );
        }
      }
    }
    for (const fs of finalSettlements) {
      verifyBranchExistsIfPresent('FinalSettlement', fs.settlementNumber, fs.branchId);
      for (const [label, lId] of [
        ['employeePayableLedger', fs.employeePayableLedgerId],
        ['recoverableLedger', fs.recoverableLedgerId],
      ] as const) {
        if (!lId) continue;
        const ledger = ledgerById.get(lId);
        if (ledger) {
          checkBranchCompat(
            `FinalSettlement ${fs.settlementNumber}`,
            fs.branchId,
            `${label} AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
      for (const jeId of [fs.journalEntryId, fs.reversalJournalEntryId]) {
        if (!jeId) continue;
        const je = journalById.get(jeId);
        if (je) {
          checkBranchCompat(
            `FinalSettlement ${fs.settlementNumber}`,
            fs.branchId,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const rcp of employeeRecoveryReceipts) {
      verifyBranchExistsIfPresent('EmployeeRecoveryReceipt', rcp.receiptNumber, rcp.branchId);
      const parentFs = finalSettlementById.get(rcp.finalSettlementId);
      if (parentFs) {
        checkBranchCompat(
          `EmployeeRecoveryReceipt ${rcp.receiptNumber}`,
          rcp.branchId,
          `FinalSettlement ${parentFs.settlementNumber}`,
          parentFs.branchId
        );
      }
      if (rcp.bankAccountId) {
        const bank = bankById.get(rcp.bankAccountId);
        if (bank) {
          checkBranchCompat(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber}`,
            rcp.branchId,
            `CompanyBankAccount ${bank.id}`,
            (bank as { branchId?: string | null }).branchId
          );
        }
      }
      for (const [label, lId] of [
        ['receivingLedger', rcp.receivingLedgerId],
        ['recoverableLedger', rcp.recoverableLedgerId],
      ] as const) {
        if (!lId) continue;
        const ledger = ledgerById.get(lId);
        if (ledger) {
          checkBranchCompat(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber}`,
            rcp.branchId,
            `${label} AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
      for (const jeId of [rcp.journalEntryId, rcp.reversalJournalEntryId]) {
        if (!jeId) continue;
        const je = journalById.get(jeId);
        if (je) {
          checkBranchCompat(
            `EmployeeRecoveryReceipt ${rcp.receiptNumber}`,
            rcp.branchId,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }
    for (const wo of finalSettlementWriteOffs) {
      const parentFs = finalSettlementById.get(wo.finalSettlementId);
      if (!parentFs || !parentFs.branchId) continue;
      for (const [label, lId] of [
        ['expenseLedger', wo.expenseLedgerId],
        ['recoverableLedger', wo.recoverableLedgerId],
      ] as const) {
        if (!lId) continue;
        const ledger = ledgerById.get(lId);
        if (ledger) {
          checkBranchCompat(
            `FinalSettlementWriteOff ${wo.writeOffNumber} FinalSettlement ${parentFs.settlementNumber}`,
            parentFs.branchId,
            `${label} AccountLedger "${ledger.name}"`,
            (ledger as { branchId?: string | null }).branchId
          );
        }
      }
      for (const jeId of [wo.journalEntryId, wo.reversalJournalEntryId]) {
        if (!jeId) continue;
        const je = journalById.get(jeId);
        if (je) {
          checkBranchCompat(
            `FinalSettlementWriteOff ${wo.writeOffNumber} FinalSettlement ${parentFs.settlementNumber}`,
            parentFs.branchId,
            `JournalEntry ${je.voucherNumber}`,
            (je as { branchId?: string | null }).branchId
          );
        }
      }
    }

    if (violations.length > 0) {
      throw new RestoreAccountingVerificationError(violations);
    }

    return {
      verified: true,
      companyId,
      accountGroupCount: accountGroups.length,
      accountLedgerCount: accountLedgers.length,
      companyBankAccountCount: companyBankAccounts.length,
      journalEntryCount: journalEntries.length,
      postedOrReversedJournalCount,
      journalLineCount: journalLines.length,
      trialBalanceTotalDebit: serializeDecimalCanonical(trialBalanceTotalDebit),
      trialBalanceTotalCredit: serializeDecimalCanonical(trialBalanceTotalCredit),
      customerCount: customers.length,
      quotationCount: quotations.length,
      quotationLineCount: quotationLines.length,
      invoiceCount: invoices.length,
      invoiceLineCount: invoiceLines.length,
      customerReceiptCount: customerReceipts.length,
      customerReceiptLineCount: customerReceiptLines.length,
      receiptAllocationCount: receiptAllocations.length,
      employeeCount: employees.length,
      payslipCount: payslips.length,
      expenseClaimCount: expenseClaims.length,
      expenseClaimLineCount: expenseClaimLines.length,
      paymentVoucherCount: paymentVouchers.length,
      paymentVoucherLineCount: paymentVoucherLines.length,
      documentSequenceCount: documentSequences.length,
      finalSettlementCount: finalSettlements.length,
      finalSettlementLineCount: finalSettlementLines.length,
      finalSettlementAdvanceRecoveryCount: finalSettlementAdvanceRecoveries.length,
      finalSettlementWriteOffCount: finalSettlementWriteOffs.length,
      employeeRecoveryReceiptCount: employeeRecoveryReceipts.length,
    };
  }
}
