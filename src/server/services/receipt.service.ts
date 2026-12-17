import { createHash, randomUUID } from 'crypto';
import { prisma } from '../db/client.js';
import {
  AuthUser,
  CustomerReceiptItem,
  ReceiptEligibleLedgersResponse,
  ReceiptStatus,
  CreateCustomerReceiptRequest,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { ContraService } from './contra.service.js';
import { PermissionService } from './permission.service.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import { BrandingAssetService } from './branding-asset.service.js';
import {
  isPgUniqueViolation,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export class ReceiptService {
  /**
   * Returns active Cash and active mapped CompanyBankAccount receiving ledgers
   * using ContraService as the single authoritative Cash/Bank eligibility source (H1).
   */
  static async getEligibleReceivingLedgers(
    companyId: string
  ): Promise<ReceiptEligibleLedgersResponse> {
    return ContraService.getEligibleLedgers(companyId);
  }
  /**
   * Builds a VarChar(64)-safe deterministic idempotency key for the receipt's journal entry.
   */
  private static buildJournalIdempotencyKey(rawClientKey: string, fallbackReceiptId: string): string {
    if (rawClientKey) {
      if (rawClientKey.length <= 56 && /^[A-Za-z0-9_.:-]+$/.test(rawClientKey)) {
        return `RECEIPT:${rawClientKey}`;
      }
      const digest = createHash('sha256').update(rawClientKey).digest('hex').slice(0, 48);
      return `RECEIPT:${digest}`;
    }
    return `RECEIPT_ID:${fallbackReceiptId}`;
  }

  /**
   * Verifies that an existing receipt retrieved via an idempotency key has the exact same
   * financial payload as the incoming request. Throws 409 Conflict if any financial field differs.
   */
  private static normalizeOptionalText(value?: string | null): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private static assertIdempotentPayloadMatches(
    existing: {
      customerId: string;
      receiptDate: Date;
      amount: any;
      paymentMethod: string;
      receivingLedgerId: string;
      receivableLedgerId: string;
      referenceNumber?: string | null;
      notes?: string | null;
      allocations: Array<{ invoiceId: string; allocatedAmount: any }>;
    },
    expected: {
      customerId: string;
      receiptDateStr: string;
      totalAmount: Decimal;
      paymentMethod: string;
      receivingLedgerId: string;
      receivableLedgerId: string;
      referenceNumber?: string | null;
      notes?: string | null;
      allocations: Array<{ invoiceId: string; amount: Decimal }>;
    }
  ): void {
    const existingDateStr = existing.receiptDate.toISOString().split('T')[0];
    const existingAllocs = [...(existing.allocations || [])].sort((a, b) =>
      a.invoiceId.localeCompare(b.invoiceId)
    );
    const expectedAllocs = [...expected.allocations].sort((a, b) =>
      a.invoiceId.localeCompare(b.invoiceId)
    );

    const allocationsMatch =
      existingAllocs.length === expectedAllocs.length &&
      existingAllocs.every(
        (ea, idx) =>
          ea.invoiceId === expectedAllocs[idx].invoiceId &&
          AccountingMath.equals(ea.allocatedAmount, expectedAllocs[idx].amount)
      );

    const referenceMatches =
      this.normalizeOptionalText(existing.referenceNumber) ===
      this.normalizeOptionalText(expected.referenceNumber);
    const notesMatches =
      this.normalizeOptionalText(existing.notes) ===
      this.normalizeOptionalText(expected.notes);

    const isMatch =
      existing.customerId === expected.customerId &&
      existingDateStr === expected.receiptDateStr &&
      AccountingMath.equals(existing.amount, expected.totalAmount) &&
      existing.paymentMethod === expected.paymentMethod &&
      existing.receivingLedgerId === expected.receivingLedgerId &&
      existing.receivableLedgerId === expected.receivableLedgerId &&
      referenceMatches &&
      notesMatches &&
      allocationsMatch;

    if (!isMatch) {
      const err = new Error(
        'Idempotency key has already been used with a different receipt payload.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 409;
      (err as { statusCode?: number; code?: string }).code = 'IDEMPOTENCY_KEY_CONFLICT';
      throw err;
    }
  }

  /**
   * Lists customer receipts for the company with strict calendar-date filtering
   */
  static async listReceipts(
    companyId: string,
    filters?: {
      customerId?: string;
      status?: ReceiptStatus;
      fromDate?: string;
      toDate?: string;
      search?: string;
    }
  ): Promise<CustomerReceiptItem[]> {
    const where: {
      companyId: string;
      customerId?: string;
      status?: ReceiptStatus;
      receiptDate?: { gte?: Date; lt?: Date };
      OR?: Array<{
        receiptNumber?: { contains: string; mode: 'insensitive' };
        customer?: { name?: { contains: string; mode: 'insensitive' } };
        referenceNumber?: { contains: string; mode: 'insensitive' };
        notes?: { contains: string; mode: 'insensitive' };
      }>;
    } = { companyId };

    if (filters?.customerId) where.customerId = filters.customerId;
    if (filters?.status) where.status = filters.status;

    if (filters?.fromDate || filters?.toDate) {
      where.receiptDate = {};
      const parsedFrom = filters.fromDate ? parseCalendarDate(filters.fromDate, 'fromDate') : null;
      const parsedTo = filters.toDate ? parseCalendarDate(filters.toDate, 'toDate') : null;
      if (
        parsedFrom &&
        parsedTo &&
        parsedFrom.startOfDayUtc.getTime() > parsedTo.startOfDayUtc.getTime()
      ) {
        const err = new Error(
          `Invalid date range: fromDate (${parsedFrom.dateStr}) cannot be after toDate (${parsedTo.dateStr}).`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (parsedFrom) where.receiptDate.gte = parsedFrom.startOfDayUtc;
      if (parsedTo) where.receiptDate.lt = parsedTo.nextDayUtc;
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { receiptNumber: { contains: term, mode: 'insensitive' } },
        { customer: { name: { contains: term, mode: 'insensitive' } } },
        { referenceNumber: { contains: term, mode: 'insensitive' } },
        { notes: { contains: term, mode: 'insensitive' } },
      ];
    }

    const receipts = await prisma.customerReceipt.findMany({
      where,
      orderBy: [{ receiptDate: 'desc' }, { receiptNumber: 'desc' }],
      include: {
        company: { select: { currency: true } },
        customer: { select: { name: true } },
        receivingLedger: { select: { name: true } },
        receivableLedger: { select: { name: true } },
        createdByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        allocations: {
          include: {
            invoice: { select: { invoiceNumber: true, total: true } },
          },
        },
      },
    });

    return receipts.map((r) => ({
      id: r.id,
      companyId: r.companyId,
      receiptNumber: r.receiptNumber,
      receiptDate: r.receiptDate.toISOString().split('T')[0],
      customerId: r.customerId,
      customerName: r.customer.name,
      currency: r.company?.currency || 'USD',
      amount: AccountingMath.format(r.amount),
      allocatedTotal: AccountingMath.format(r.allocatedTotal),
      unallocatedAmount: AccountingMath.format(r.unallocatedAmount),
      paymentMethod: r.paymentMethod,
      referenceNumber: r.referenceNumber,
      receivingLedgerId: r.receivingLedgerId,
      receivingLedgerName: r.receivingLedger.name,
      receivableLedgerId: r.receivableLedgerId,
      receivableLedgerName: r.receivableLedger.name,
      journalEntryId: r.journalEntryId,
      journalVoucherNumber: r.journalEntry?.voucherNumber || null,
      status: r.status,
      notes: r.notes,
      voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
      voidedByUserName: r.voidedByUser?.fullName || null,
      voidReason: r.voidReason,
      createdByUserName: r.createdByUser?.fullName || null,
      createdAt: r.createdAt.toISOString(),
      allocations: r.allocations.map((a) => ({
        id: a.id,
        receiptId: a.receiptId,
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoice.invoiceNumber,
        invoiceTotal: AccountingMath.format(a.invoice.total),
        allocatedAmount: AccountingMath.format(a.allocatedAmount),
      })),
    }));
  }

  /**
   * Retrieves single receipt by ID
   */
  static async getReceiptById(
    companyId: string,
    id: string,
    tx?: any
  ): Promise<CustomerReceiptItem> {
    const client = (tx || prisma) as typeof prisma;
    const r = await client.customerReceipt.findUnique({
      where: { id },
      include: {
        company: { select: { currency: true } },
        customer: { select: { name: true } },
        receivingLedger: { select: { name: true } },
        receivableLedger: { select: { name: true } },
        createdByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        allocations: {
          include: {
            invoice: { select: { invoiceNumber: true, total: true } },
          },
        },
      },
    });

    if (!r || r.companyId !== companyId) {
      const err = new Error('Customer receipt not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const brandingSnapshot = await BrandingAssetService.getDocumentSnapshot(
      companyId,
      'RECEIPT',
      id
    );

    return {
      id: r.id,
      companyId: r.companyId,
      receiptNumber: r.receiptNumber,
      receiptDate: r.receiptDate.toISOString().split('T')[0],
      customerId: r.customerId,
      customerName: r.customer.name,
      currency: r.company?.currency || 'USD',
      amount: AccountingMath.format(r.amount),
      allocatedTotal: AccountingMath.format(r.allocatedTotal),
      unallocatedAmount: AccountingMath.format(r.unallocatedAmount),
      paymentMethod: r.paymentMethod,
      referenceNumber: r.referenceNumber,
      receivingLedgerId: r.receivingLedgerId,
      receivingLedgerName: r.receivingLedger.name,
      receivableLedgerId: r.receivableLedgerId,
      receivableLedgerName: r.receivableLedger.name,
      journalEntryId: r.journalEntryId,
      journalVoucherNumber: r.journalEntry?.voucherNumber || null,
      status: r.status,
      notes: r.notes,
      voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
      voidedByUserName: r.voidedByUser?.fullName || null,
      voidReason: r.voidReason,
      createdByUserName: r.createdByUser?.fullName || null,
      createdAt: r.createdAt.toISOString(),
      brandingSnapshot,
      allocations: r.allocations.map((a) => ({
        id: a.id,
        receiptId: a.receiptId,
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoice.invoiceNumber,
        invoiceTotal: AccountingMath.format(a.invoice.total),
        allocatedAmount: AccountingMath.format(a.allocatedAmount),
      })),
    };
  }

  /**
   * Creates customer receipt, locks and updates allocated invoices, and atomically posts
   * the double-entry journal entry and audit log inside one single database transaction.
   */
  static async createReceipt(
    actor: AuthUser,
    input: CreateCustomerReceiptRequest,
    correlationId?: string
  ): Promise<CustomerReceiptItem> {
    const actorUserId = actor.userId || actor.id;
    const currencyCode = await CompanyService.getBaseCurrency(actor.companyId);

    // 1. Validate amount and strict YYYY-MM-DD receiptDate
    const totalAmount = AccountingMath.from(input.amount);
    if (!AccountingMath.gt(totalAmount, 0)) {
      const err = new Error('Receipt amount must be strictly greater than zero.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const parsedReceiptDate = parseCalendarDate(input.receiptDate, 'receiptDate');
    const rDate = parsedReceiptDate.startOfDayUtc;
    const receiptDateStr = parsedReceiptDate.dateStr;

    // 2. Validate allocation amounts, reject duplicate invoiceIds, and check total allocation <= receipt amount
    let allocatedTotal = new Decimal(0);
    const requestedAllocations: Array<{ invoiceId: string; amount: Decimal }> = [];
    const seenInvoiceIds = new Set<string>();

    if (input.allocations && input.allocations.length > 0) {
      for (let i = 0; i < input.allocations.length; i++) {
        const alloc = input.allocations[i];
        if (!alloc.invoiceId) {
          const err = new Error(`Allocation on row ${i + 1} is missing an invoiceId.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (seenInvoiceIds.has(alloc.invoiceId)) {
          const err = new Error(
            `Duplicate allocation for invoice (${alloc.invoiceId}) is not allowed. Combine duplicate invoice rows into a single allocation.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        seenInvoiceIds.add(alloc.invoiceId);

        const allocAmount = AccountingMath.from(alloc.amount);
        if (!AccountingMath.gt(allocAmount, 0)) {
          const err = new Error(`Allocation for invoice on row ${i + 1} must be greater than zero.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        allocatedTotal = allocatedTotal.plus(allocAmount);
        requestedAllocations.push({
          invoiceId: alloc.invoiceId,
          amount: allocAmount,
        });
      }
    }

    if (AccountingMath.gt(allocatedTotal, totalAmount)) {
      const err = new Error(
        `Total allocated amounts (${currencyCode} ${AccountingMath.format(allocatedTotal)}) exceed the receipt amount (${currencyCode} ${AccountingMath.format(totalAmount)}).`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const unallocatedAmount = totalAmount.minus(allocatedTotal);
    const sortedRequestedAllocations = [...requestedAllocations].sort((a, b) =>
      a.invoiceId.localeCompare(b.invoiceId)
    );

    const rawClientKey =
      typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    const preGeneratedReceiptId = randomUUID();
    const journalIdempotencyKey = this.buildJournalIdempotencyKey(
      rawClientKey,
      preGeneratedReceiptId
    );

    // Helper to resolve/verify idempotent retry result against incoming payload
    const resolveExistingByIdempotencyKey = async (
      txOrPrisma: any,
      expectedReceivableLedgerId: string
    ): Promise<string | null> => {
      if (!rawClientKey) return null;
      const existingJournal = await txOrPrisma.journalEntry.findUnique({
        where: {
          companyId_idempotencyKey: {
            companyId: actor.companyId,
            idempotencyKey: journalIdempotencyKey,
          },
        },
      });
      if (!existingJournal) return null;

      const existingReceipt = await txOrPrisma.customerReceipt.findFirst({
        where: {
          companyId: actor.companyId,
          journalEntryId: existingJournal.id,
        },
        include: { allocations: true },
      });

      if (!existingReceipt) {
        const err = new Error(
          'Idempotency key has already been used by another accounting transaction.'
        );
        (err as { statusCode?: number; code?: string }).statusCode = 409;
        (err as { statusCode?: number; code?: string }).code = 'IDEMPOTENCY_KEY_CONFLICT';
        throw err;
      }

      this.assertIdempotentPayloadMatches(existingReceipt, {
        customerId: input.customerId,
        receiptDateStr,
        totalAmount,
        paymentMethod: input.paymentMethod,
        receivingLedgerId: input.receivingLedgerId,
        receivableLedgerId: expectedReceivableLedgerId,
        referenceNumber: this.normalizeOptionalText(input.referenceNumber),
        notes: this.normalizeOptionalText(input.notes),
        allocations: sortedRequestedAllocations,
      });

      return existingReceipt.id;
    };

    let resolvedReceivableLedgerIdForCatch = input.receivableLedgerId || '';

    try {
      // 3. Execute everything inside ONE atomic database transaction (with outer retry on 40001/40P01/P2034)
      const receiptId = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
        // 3a. Verify customer exists in this company
        const customer = await tx.customer.findUnique({
          where: { id: input.customerId },
        });
        if (!customer || customer.companyId !== actor.companyId) {
          const err = new Error('Customer not found in this company.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        // 3b. Resolve Accounts Receivable ledger ID
        let receivableLedgerId = input.receivableLedgerId || customer.receivableLedgerId;
        if (!receivableLedgerId) {
          const setting = await tx.companySetting.findUnique({
            where: {
              companyId_key: { companyId: actor.companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' },
            },
          });
          if (setting && setting.value) receivableLedgerId = setting.value;
        }
        if (!receivableLedgerId) {
          const autoFound = await tx.accountLedger.findFirst({
            where: {
              companyId: actor.companyId,
              isActive: true,
              group: { rootType: 'ASSET' },
              name: { contains: 'Receivable', mode: 'insensitive' },
            },
          });
          if (autoFound) receivableLedgerId = autoFound.id;
        }

        if (!receivableLedgerId) {
          const err = new Error(
            'Configuration required: Accounts Receivable ledger mapping is missing.'
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        resolvedReceivableLedgerIdForCatch = receivableLedgerId;

        // 3c. Idempotency check inside transaction (returns existing if payload matches, 409 if conflict)
        const existingReceiptId = await resolveExistingByIdempotencyKey(tx, receivableLedgerId);
        if (existingReceiptId) {
          return existingReceiptId;
        }

        // 3d. Lock all allocated invoice rows in deterministic sorted UUID order (FOR UPDATE)
        //     FIRST, then re-check idempotency under lock BEFORE validating invoice status or
        //     fresh balanceDue (HIGH-B).
        for (let i = 0; i < sortedRequestedAllocations.length; i++) {
          await lockAccountingRowForUpdate(
            tx,
            'Invoice',
            actor.companyId,
            sortedRequestedAllocations[i].invoiceId
          );
        }

        if (sortedRequestedAllocations.length > 0 && rawClientKey) {
          const postLockExistingReceiptId = await resolveExistingByIdempotencyKey(
            tx,
            receivableLedgerId
          );
          if (postLockExistingReceiptId) {
            return postLockExistingReceiptId;
          }
        }

        // 3e. Acquire compatible AccountLedger FOR SHARE locks in deterministic sorted order
        //     AFTER Invoice FOR UPDATE locks (preserves global lock DAG: Invoice -> AccountLedger)
        //     so concurrent AccountLedger FOR UPDATE mutations (e.g. manual employee linking) cannot
        //     race with receipt validation and insertion (AUDIT-NEW-3).
        const sortedReceiptLedgerIds = Array.from(
          new Set([input.receivingLedgerId, receivableLedgerId])
        ).sort();
        for (const lid of sortedReceiptLedgerIds) {
          await lockAccountingRowForShare(tx, 'AccountLedger', actor.companyId, lid);
        }

        // 3e-i. Authoritatively validate receiving ledger under FOR SHARE lock (H1: Cash or active mapped Bank only)
        const [receivingLedger, eligibilityCtx] = await Promise.all([
          tx.accountLedger.findUnique({
            where: { id: input.receivingLedgerId },
            include: { group: true },
          }),
          ContraService.loadContraEligibilityContext(actor.companyId, tx),
        ]);
        if (!receivingLedger || receivingLedger.companyId !== actor.companyId || !receivingLedger.isActive) {
          const err = new Error('Receiving Cash/Bank ledger is invalid or inactive.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (receivingLedger.group?.rootType !== 'ASSET') {
          const err = new Error(
            `Receiving ledger "${receivingLedger.name}" must be an active ASSET account (found ${receivingLedger.group?.rootType || 'unknown'}).`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (/\b(receivable|debtor)\b/i.test(`${receivingLedger.name} ${receivingLedger.group?.name || ''}`)) {
          const err = new Error(
            `Receiving ledger "${receivingLedger.name}" cannot be a Receivable or Debtor account. Select an active Cash or Bank Asset ledger.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const receivingType = ContraService.classifyAccountType(
          receivingLedger.name,
          receivingLedger.group?.name,
          {
            isMappedActiveBank: eligibilityCtx.mappedBankLedgerIds.has(receivingLedger.id),
            paymentClassification: receivingLedger.paymentClassification ?? null,
            isCustomerReceivable: eligibilityCtx.customerReceivableLedgerIds.has(receivingLedger.id),
          }
        );
        if (receivingType === 'OTHER_ASSET') {
          const err = new Error(
            `Receiving ledger "${receivingLedger.name}" is not an eligible active Cash or mapped Company Bank Account ledger.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        // 3e-ii. Authoritatively validate Accounts Receivable ledger under FOR SHARE lock
        const receivableLedger = await tx.accountLedger.findUnique({
          where: { id: receivableLedgerId },
          include: { group: true },
        });
        if (!receivableLedger || receivableLedger.companyId !== actor.companyId || !receivableLedger.isActive) {
          const err = new Error('Accounts Receivable ledger is invalid or inactive.');
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (receivableLedger.group && receivableLedger.group.rootType !== 'ASSET') {
          const err = new Error(
            `Accounts Receivable ledger "${receivableLedger.name}" must be an ASSET account.`
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (receivingLedger.id === receivableLedger.id) {
          const err = new Error(
            'Receiving Cash/Bank ledger and Accounts Receivable ledger must be different accounts.'
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const lockedAllocations: Array<{
          invoiceId: string;
          invoice: { id: string; invoiceNumber: string; balanceDue: Decimal; amountPaid: Decimal };
          amount: Decimal;
        }> = [];

        for (let i = 0; i < sortedRequestedAllocations.length; i++) {
          const alloc = sortedRequestedAllocations[i];

          const invoice = await tx.invoice.findUnique({
            where: { id: alloc.invoiceId },
          });

          if (!invoice || invoice.companyId !== actor.companyId) {
            const err = new Error(`Invoice (${alloc.invoiceId}) does not exist in this company.`);
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          if (invoice.customerId && invoice.customerId !== customer.id) {
            const err = new Error(`Invoice ${invoice.invoiceNumber} belongs to a different customer.`);
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          if (invoice.status !== 'ISSUED' && invoice.status !== 'PARTIALLY_PAID') {
            const err = new Error(
              `Cannot allocate payment to invoice ${invoice.invoiceNumber} with status ${invoice.status}. Only ISSUED or PARTIALLY_PAID invoices accept payments.`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          const freshBalanceDue = AccountingMath.from(invoice.balanceDue);
          const freshAmountPaid = AccountingMath.from(invoice.amountPaid);

          if (AccountingMath.gt(alloc.amount, freshBalanceDue)) {
            const invCurr = invoice.currency || currencyCode;
            const err = new Error(
              `Allocated amount (${invCurr} ${AccountingMath.format(alloc.amount)}) exceeds invoice ${invoice.invoiceNumber} balance due (${invCurr} ${AccountingMath.format(freshBalanceDue)}).`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          lockedAllocations.push({
            invoiceId: invoice.id,
            invoice: {
              id: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              balanceDue: freshBalanceDue,
              amountPaid: freshAmountPaid,
            },
            amount: alloc.amount,
          });
        }

        // 3f. Allocate receipt number inside the transaction
        const seq = await DocumentSequenceService.allocateNextNumber(actor.companyId, 'RECEIPT', {
          date: rDate,
          tx,
        });
        const receiptNumber = seq.formattedNumber;

        // 3g. Create and post double-entry Journal Voucher INSIDE THE SAME TRANSACTION (tx!)
        //     Debit: Receiving Cash/Bank ledger (amount)
        //     Credit: Accounts Receivable ledger (amount)
        const journal = await JournalService.createJournal(
          actor,
          {
            entryDate: receiptDateStr,
            reference: input.referenceNumber || receiptNumber,
            narration: `Payment received from ${customer.name} (${receiptNumber})`,
            idempotencyKey: journalIdempotencyKey,
            lines: [
              {
                ledgerId: receivingLedger.id,
                debit: AccountingMath.format(totalAmount),
                credit: '0.0000',
                description: `Receipt ${receiptNumber} - ${receivingLedger.name}`,
              },
              {
                ledgerId: receivableLedger.id,
                debit: '0.0000',
                credit: AccountingMath.format(totalAmount),
                description: `Accounts Receivable credit - ${customer.name}`,
              },
            ],
            autoPost: true,
          },
          correlationId,
          tx,
          createTrustedInternalJournalContext('RECEIPT')
        );

        // 3h. Create Receipt header
        const receipt = await tx.customerReceipt.create({
          data: {
            id: preGeneratedReceiptId,
            companyId: actor.companyId,
            receiptNumber,
            receiptDate: rDate,
            customerId: customer.id,
            amount: totalAmount,
            allocatedTotal,
            unallocatedAmount,
            paymentMethod: input.paymentMethod,
            referenceNumber: input.referenceNumber?.trim() || null,
            receivingLedgerId: receivingLedger.id,
            receivableLedgerId: receivableLedger.id,
            journalEntryId: journal.id,
            status: 'POSTED',
            notes: input.notes?.trim() || null,
            createdByUserId: actorUserId,
          },
        });

        // 3i. Create Allocations and update locked Invoices from fresh balances
        for (const item of lockedAllocations) {
          await tx.receiptAllocation.create({
            data: {
              companyId: actor.companyId,
              receiptId: receipt.id,
              invoiceId: item.invoiceId,
              allocatedAmount: item.amount,
            },
          });

          const newAmountPaid = item.invoice.amountPaid.plus(item.amount);
          const newBalanceDue = item.invoice.balanceDue.minus(item.amount);
          const newStatus = AccountingMath.isZero(newBalanceDue) ? 'PAID' : 'PARTIALLY_PAID';

          await tx.invoice.update({
            where: { id: item.invoiceId },
            data: {
              amountPaid: newAmountPaid,
              balanceDue: newBalanceDue,
              status: newStatus,
            },
          });
        }

        // 3j. Capture branding snapshot inside the same transaction
        await BrandingAssetService.captureDocumentSnapshot(
          actor.companyId,
          'RECEIPT',
          receipt.id,
          tx
        );

        // 3k. Write audit log inside the SAME transaction
        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actorUserId,
            action: 'CUSTOMER_RECEIPT_POST',
            entity: 'CustomerReceipt',
            entityId: receipt.id,
            correlationId,
            details: {
              receiptNumber: receipt.receiptNumber,
              amount: AccountingMath.format(totalAmount),
              allocatedTotal: AccountingMath.format(allocatedTotal),
              journalEntryId: receipt.journalEntryId,
            },
          },
          tx
        );

        return receipt.id;
        })
      );

      return this.getReceiptById(actor.companyId, receiptId);
    } catch (err: any) {
      if (
        rawClientKey &&
        (isPgUniqueViolation(err) || err?.code === 'IDEMPOTENCY_JOURNAL_EXISTS')
      ) {
        const existingReceiptId = await resolveExistingByIdempotencyKey(
          prisma,
          resolvedReceivableLedgerIdForCatch
        );
        if (existingReceiptId) {
          return this.getReceiptById(actor.companyId, existingReceiptId);
        }
      }
      throw err;
    }
  }

  /**
   * Voids a customer receipt atomically: locks receipt and allocated invoices in sorted order,
   * transitions POSTED -> VOID conditionally, reverses journal entry inside the same transaction,
   * restores invoice balances from fresh locked rows, and records audit trail inside the same transaction.
   */
  static async voidReceipt(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<CustomerReceiptItem> {
    let canApproveReceipt = false;
    try {
      canApproveReceipt = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'RECEIPT',
        'APPROVE'
      );
    } catch {
      canApproveReceipt = false;
    }

    if (!canApproveReceipt) {
      const err = new Error(
        'Forbidden: RECEIPT:APPROVE permission is required to void customer receipts.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 403;
      (err as { statusCode?: number; code?: string }).code = 'FORBIDDEN';
      throw err;
    }

    const actorUserId = actor.userId || actor.id;
    const now = new Date();
    const trimmedReason = reason.trim();

    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // 1. Lock the target receipt row inside the transaction (fail-closed)
      await lockAccountingRowForUpdate(tx, 'CustomerReceipt', actor.companyId, id);

      const receipt = await tx.customerReceipt.findUnique({
        where: { id },
        include: {
          allocations: true,
        },
      });

      if (!receipt || receipt.companyId !== actor.companyId) {
        const err = new Error('Customer receipt not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (receipt.status === 'VOID') {
        const err = new Error('Receipt is already void.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 2. Lock allocated invoice rows in deterministic sorted order to prevent deadlocks (fail-closed)
      const sortedAllocations = [...receipt.allocations].sort((a, b) =>
        a.invoiceId.localeCompare(b.invoiceId)
      );
      const uniqueInvoiceIds = Array.from(new Set(sortedAllocations.map((a) => a.invoiceId)));

      for (const invId of uniqueInvoiceIds) {
        await lockAccountingRowForUpdate(tx, 'Invoice', actor.companyId, invId);
      }

      // 3. Conditional atomic POSTED -> VOID transition
      const voidResult = await tx.customerReceipt.updateMany({
        where: {
          id,
          companyId: actor.companyId,
          status: 'POSTED',
        },
        data: {
          status: 'VOID',
          voidedAt: now,
          voidedByUserId: actorUserId,
          voidReason: trimmedReason,
        },
      });

      if (voidResult.count !== 1) {
        const err = new Error('Receipt was already voided or modified by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 4. Reverse accounting journal voucher inside the SAME transaction
      if (receipt.journalEntryId) {
        await JournalService.reverseJournal(
          actor,
          receipt.journalEntryId,
          `Customer receipt ${receipt.receiptNumber} voided: ${trimmedReason}`,
          correlationId,
          tx,
          createTrustedInternalJournalContext('RECEIPT')
        );
      }

      // 5. Restore balances on all allocated invoices using fresh locked rows
      for (const alloc of sortedAllocations) {
        const inv = await tx.invoice.findUnique({
          where: { id: alloc.invoiceId },
        });
        if (!inv || inv.companyId !== actor.companyId) {
          const err = new Error(`Allocated invoice (${alloc.invoiceId}) not found in this company.`);
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        const currentPaid = AccountingMath.from(inv.amountPaid);
        const currentBalance = AccountingMath.from(inv.balanceDue);
        const allocAmt = AccountingMath.from(alloc.allocatedAmount);
        const restoredAmountPaid = currentPaid.minus(allocAmt);
        const restoredBalanceDue = currentBalance.plus(allocAmt);

        if (AccountingMath.lt(restoredAmountPaid, 0)) {
          const err = new Error(
            `Invoice ${inv.invoiceNumber} payment balance cannot drop below zero when voiding receipt ${receipt.receiptNumber}.`
          );
          (err as { statusCode?: number }).statusCode = 409;
          throw err;
        }

        const restoredStatus = AccountingMath.isZero(restoredAmountPaid) ? 'ISSUED' : 'PARTIALLY_PAID';

        await tx.invoice.update({
          where: { id: inv.id },
          data: {
            amountPaid: restoredAmountPaid,
            balanceDue: restoredBalanceDue,
            status: restoredStatus,
          },
        });
      }

      // 6. Write audit log inside the SAME transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'CUSTOMER_RECEIPT_VOID',
          entity: 'CustomerReceipt',
          entityId: id,
          correlationId,
          details: { receiptNumber: receipt.receiptNumber, reason: trimmedReason },
        },
        tx
      );
      })
    );

    return this.getReceiptById(actor.companyId, id);
  }
}
