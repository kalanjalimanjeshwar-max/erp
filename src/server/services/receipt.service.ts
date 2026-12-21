import { createHash, randomUUID } from 'crypto';
import { prisma } from '../db/client.js';
import {
  AccountRootType,
  AuthUser,
  CustomerReceiptItem,
  CustomerReceiptLineItem,
  ReceiptCreditEligibleLedgerItem,
  ReceiptEligibleLedgersResponse,
  ReceiptLineType,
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
  evaluatePayrollExpenseProtectionFromContext,
  loadPayrollExpenseProtectionContext,
} from '../accounting/payroll-ledger-guard.js';
import {
  isPgUniqueViolation,
  lockAccountingRowForShare,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

const VALID_RECEIPT_LINE_TYPES = new Set<ReceiptLineType>([
  'CUSTOMER_RECEIVABLE',
  'DIRECT_REVENUE',
  'OTHER_LEDGER',
]);

interface NormalizedReceiptLineInput {
  lineNumber: number;
  lineType: ReceiptLineType;
  ledgerId: string;
  amount: Decimal;
  description: string | null;
  referenceNumber: string | null;
}

export class ReceiptService {
  /**
   * Returns active Cash and active mapped CompanyBankAccount receiving ledgers
   * using ContraService as the single authoritative Cash/Bank eligibility source (H1),
   * plus eligible credit allocation ledgers (CUSTOMER_RECEIVABLE, DIRECT_REVENUE, OTHER_LEDGER).
   */
  static async getEligibleReceivingLedgers(
    companyId: string
  ): Promise<ReceiptEligibleLedgersResponse> {
    const base = await ContraService.getEligibleLedgers(companyId);

    // Gracefully compute creditLedgers when Prisma delegates are available (keeps legacy mocks intact)
    let creditLedgers: ReceiptCreditEligibleLedgerItem[] | undefined;
    if (typeof (prisma as any).accountLedger?.findMany === 'function') {
      try {
        const [allActiveLedgers, eligibilityCtx, payrollCtx, defaultArSetting] = await Promise.all([
          prisma.accountLedger.findMany({
            where: { companyId, isActive: true },
            include: { group: { select: { name: true, rootType: true } } },
            orderBy: [{ code: 'asc' }, { name: 'asc' }],
          }),
          ContraService.loadContraEligibilityContext(companyId, prisma),
          loadPayrollExpenseProtectionContext(companyId, prisma),
          typeof (prisma as any).companySetting?.findUnique === 'function'
            ? prisma.companySetting.findUnique({
                where: {
                  companyId_key: { companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' },
                },
                select: { value: true },
              })
            : Promise.resolve(null),
        ]);

        const defaultArLedgerId = defaultArSetting?.value || null;
        creditLedgers = [];

        for (const ledger of allActiveLedgers || []) {
          const rootType = ledger.group?.rootType as AccountRootType | undefined;
          if (!rootType) continue;

          // Exclude Cash / Bank accounts (internal transfers belong to Contra)
          const cashBankType = ContraService.classifyAccountType(
            ledger.name,
            ledger.group?.name,
            {
              isMappedActiveBank: eligibilityCtx.mappedBankLedgerIds.has(ledger.id),
              paymentClassification: ledger.paymentClassification ?? null,
              isCustomerReceivable: eligibilityCtx.customerReceivableLedgerIds.has(ledger.id),
            }
          );
          if (cashBankType !== 'OTHER_ASSET' || eligibilityCtx.mappedBankLedgerIds.has(ledger.id)) {
            continue;
          }

          // Exclude protected Payroll Salary Expense and all EXPENSE ledgers
          const payrollGuard = evaluatePayrollExpenseProtectionFromContext({
            ledgerId: ledger.id,
            ledgerName: ledger.name,
            rootType,
            context: payrollCtx,
          });
          if (payrollGuard.protected || rootType === 'EXPENSE') {
            continue;
          }

          const isCustomerReceivable =
            rootType === 'ASSET' &&
            (eligibilityCtx.customerReceivableLedgerIds.has(ledger.id) ||
              (defaultArLedgerId !== null && ledger.id === defaultArLedgerId) ||
              /\b(receivable|debtor)\b/i.test(`${ledger.name} ${ledger.group?.name || ''}`));

          const allowedLineTypes: ReceiptLineType[] = [];
          if (isCustomerReceivable) {
            allowedLineTypes.push('CUSTOMER_RECEIVABLE');
          } else if (rootType === 'INCOME') {
            allowedLineTypes.push('DIRECT_REVENUE');
          } else if (rootType === 'LIABILITY' || rootType === 'ASSET' || rootType === 'EQUITY') {
            allowedLineTypes.push('OTHER_LEDGER');
          }

          if (allowedLineTypes.length > 0) {
            creditLedgers.push({
              id: ledger.id,
              code: ledger.code ?? null,
              name: ledger.name,
              groupId: ledger.groupId,
              groupName: ledger.group?.name || '',
              rootType,
              allowedLineTypes,
              isCustomerReceivable,
            });
          }
        }
      } catch {
        // Preserve backward-compatible response if isolated unit test mocks only ContraService
        creditLedgers = undefined;
      }
    }

    return creditLedgers !== undefined ? { ...base, creditLedgers } : base;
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

  private static normalizeOptionalText(value?: string | null): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Maps a persisted CustomerReceipt record (with optional persisted lines) to CustomerReceiptItem.
   * For historical single-ledger receipts without child rows, transparently synthesizes one
   * canonical CUSTOMER_RECEIVABLE line from header fields without mutating historical DB rows.
   */
  private static mapReceipt(
    r: any,
    brandingSnapshot?: any
  ): CustomerReceiptItem {
    const persistedLines = Array.isArray(r.lines) ? r.lines : [];
    const sortedPersistedLines = [...persistedLines].sort(
      (a: any, b: any) => Number(a.lineNumber || 0) - Number(b.lineNumber || 0)
    );

    const mappedLines: CustomerReceiptLineItem[] =
      sortedPersistedLines.length > 0
        ? sortedPersistedLines.map((l: any, idx: number) => ({
            id: l.id,
            receiptId: l.receiptId || r.id,
            lineNumber: Number(l.lineNumber || idx + 1),
            lineType: (l.lineType || 'CUSTOMER_RECEIVABLE') as ReceiptLineType,
            ledgerId: l.ledgerId,
            ledgerCode: l.ledger?.code ?? null,
            ledgerName: l.ledger?.name || '',
            ledgerRootType: l.ledger?.group?.rootType as AccountRootType | undefined,
            amount: AccountingMath.format(l.amount),
            description: l.description ?? null,
            referenceNumber: l.referenceNumber ?? null,
          }))
        : [
            {
              id: `legacy-${r.id}-1`,
              receiptId: r.id,
              lineNumber: 1,
              lineType: 'CUSTOMER_RECEIVABLE',
              ledgerId: r.receivableLedgerId || '',
              ledgerCode: r.receivableLedger?.code ?? null,
              ledgerName: r.receivableLedger?.name || 'Accounts Receivable',
              ledgerRootType: 'ASSET',
              amount: AccountingMath.format(r.amount),
              description: r.notes ?? null,
              referenceNumber: r.referenceNumber ?? null,
            },
          ];

    const effectiveReceivableAmount =
      r.receivableAmount !== null && r.receivableAmount !== undefined
        ? AccountingMath.from(r.receivableAmount)
        : sortedPersistedLines.length > 0
          ? sortedPersistedLines
              .filter((l: any) => l.lineType === 'CUSTOMER_RECEIVABLE')
              .reduce((acc: Decimal, l: any) => acc.plus(AccountingMath.from(l.amount)), new Decimal(0))
          : AccountingMath.from(r.amount);

    const item: CustomerReceiptItem = {
      id: r.id,
      companyId: r.companyId,
      receiptNumber: r.receiptNumber,
      receiptDate: r.receiptDate.toISOString().split('T')[0],
      customerId: r.customerId,
      customerName: r.customer.name,
      currency: r.company?.currency || 'USD',
      amount: AccountingMath.format(r.amount),
      receivableAmount: AccountingMath.format(effectiveReceivableAmount),
      allocatedTotal: AccountingMath.format(r.allocatedTotal),
      unallocatedAmount: AccountingMath.format(r.unallocatedAmount),
      paymentMethod: r.paymentMethod,
      referenceNumber: r.referenceNumber,
      receivingLedgerId: r.receivingLedgerId,
      receivingLedgerName: r.receivingLedger?.name ?? null,
      receivableLedgerId: r.receivableLedgerId ?? null,
      receivableLedgerName: r.receivableLedger?.name ?? null,
      journalEntryId: r.journalEntryId,
      journalVoucherNumber: r.journalEntry?.voucherNumber || null,
      status: r.status,
      notes: r.notes,
      voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
      voidedByUserName: r.voidedByUser?.fullName || null,
      voidReason: r.voidReason,
      createdByUserName: r.createdByUser?.fullName || null,
      createdAt: r.createdAt.toISOString(),
      allocations: (r.allocations || []).map((a: any) => ({
        id: a.id,
        receiptId: a.receiptId,
        invoiceId: a.invoiceId,
        invoiceNumber: a.invoice.invoiceNumber,
        invoiceTotal: AccountingMath.format(a.invoice.total),
        allocatedAmount: AccountingMath.format(a.allocatedAmount),
      })),
      lines: mappedLines,
      lineCount: mappedLines.length,
    };

    if (brandingSnapshot !== undefined) {
      item.brandingSnapshot = brandingSnapshot;
    }

    return item;
  }

  /**
   * Verifies that an existing receipt retrieved via an idempotency key has the exact same
   * financial payload (including multi-ledger allocation lines) as the incoming request.
   * Throws 409 Conflict if any financial field differs.
   */
  private static assertIdempotentPayloadMatches(
    existing: {
      customerId: string;
      receiptDate: Date;
      amount: any;
      paymentMethod: string;
      receivingLedgerId: string;
      receivableLedgerId?: string | null;
      referenceNumber?: string | null;
      notes?: string | null;
      allocations: Array<{ invoiceId: string; allocatedAmount: any }>;
      lines?: Array<{
        lineNumber?: number;
        lineType: string;
        ledgerId: string;
        amount: any;
        description?: string | null;
        referenceNumber?: string | null;
      }>;
    },
    expected: {
      customerId: string;
      receiptDateStr: string;
      totalAmount: Decimal;
      paymentMethod: string;
      receivingLedgerId: string;
      receivableLedgerId: string | null;
      referenceNumber?: string | null;
      notes?: string | null;
      allocations: Array<{ invoiceId: string; amount: Decimal }>;
      lines?: NormalizedReceiptLineInput[];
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

    // Canonicalize lines for both legacy (0 persisted lines) and multi-line receipts
    const canonicalExistingLines =
      Array.isArray(existing.lines) && existing.lines.length > 0
        ? [...existing.lines]
            .sort((a, b) => Number(a.lineNumber || 0) - Number(b.lineNumber || 0))
            .map((l) => ({
              lineType: l.lineType,
              ledgerId: l.ledgerId,
              amount: AccountingMath.from(l.amount),
              description: this.normalizeOptionalText(l.description),
              referenceNumber: this.normalizeOptionalText(l.referenceNumber),
            }))
        : [
            {
              lineType: 'CUSTOMER_RECEIVABLE',
              ledgerId: existing.receivableLedgerId || '',
              amount: AccountingMath.from(existing.amount),
              description: null,
              referenceNumber: null,
            },
          ];

    const canonicalExpectedLines =
      Array.isArray(expected.lines) && expected.lines.length > 0
        ? expected.lines.map((l) => ({
            lineType: l.lineType,
            ledgerId: l.ledgerId,
            amount: l.amount,
            description: this.normalizeOptionalText(l.description),
            referenceNumber: this.normalizeOptionalText(l.referenceNumber),
          }))
        : [
            {
              lineType: 'CUSTOMER_RECEIVABLE',
              ledgerId: expected.receivableLedgerId || '',
              amount: expected.totalAmount,
              description: null,
              referenceNumber: null,
            },
          ];

    const linesMatch =
      canonicalExistingLines.length === canonicalExpectedLines.length &&
      canonicalExistingLines.every(
        (el, idx) =>
          el.lineType === canonicalExpectedLines[idx].lineType &&
          el.ledgerId === canonicalExpectedLines[idx].ledgerId &&
          AccountingMath.equals(el.amount, canonicalExpectedLines[idx].amount) &&
          el.description === canonicalExpectedLines[idx].description &&
          el.referenceNumber === canonicalExpectedLines[idx].referenceNumber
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
      (existing.receivableLedgerId ?? null) === (expected.receivableLedgerId ?? null) &&
      referenceMatches &&
      notesMatches &&
      allocationsMatch &&
      linesMatch;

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
    const where: any = { companyId };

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
      ];
    }

    const receipts = await prisma.customerReceipt.findMany({
      where,
      orderBy: [{ receiptDate: 'desc' }, { receiptNumber: 'desc' }],
      include: {
        company: { select: { currency: true } },
        customer: { select: { name: true } },
        receivingLedger: { select: { name: true } },
        receivableLedger: { select: { code: true, name: true } },
        createdByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        allocations: {
          include: {
            invoice: { select: { invoiceNumber: true, total: true } },
          },
        },
        lines: {
          orderBy: { lineNumber: 'asc' },
          include: {
            ledger: {
              select: {
                code: true,
                name: true,
                group: { select: { rootType: true } },
              },
            },
          },
        },
      },
    });

    return receipts.map((r) => this.mapReceipt(r));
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
        receivableLedger: { select: { code: true, name: true } },
        createdByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        allocations: {
          include: {
            invoice: { select: { invoiceNumber: true, total: true } },
          },
        },
        lines: {
          orderBy: { lineNumber: 'asc' },
          include: {
            ledger: {
              select: {
                code: true,
                name: true,
                group: { select: { rootType: true } },
              },
            },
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

    return this.mapReceipt(r, brandingSnapshot);
  }

  /**
   * Creates customer receipt (supporting both legacy single-ledger AR and Phase 5B multi-ledger
   * CUSTOMER_RECEIVABLE / DIRECT_REVENUE / OTHER_LEDGER allocations), locks and updates allocated
   * invoices, and atomically posts the balanced double-entry journal entry and audit log inside
   * one single database transaction.
   */
  static async createReceipt(
    actor: AuthUser,
    input: CreateCustomerReceiptRequest,
    correlationId?: string
  ): Promise<CustomerReceiptItem> {
    const actorUserId = actor.userId || actor.id;
    const currencyCode = await CompanyService.getBaseCurrency(actor.companyId);

    const parsedReceiptDate = parseCalendarDate(input.receiptDate, 'receiptDate');
    const rDate = parsedReceiptDate.startOfDayUtc;
    const receiptDateStr = parsedReceiptDate.dateStr;

    // 1. Normalize and validate explicit multi-ledger lines (if provided) vs legacy single-ledger payload
    const hasExplicitLines = input.lines !== undefined;
    const normalizedLines: NormalizedReceiptLineInput[] = [];
    let totalAmount = new Decimal(0);
    let receivableAmount = new Decimal(0);

    if (hasExplicitLines) {
      if (!Array.isArray(input.lines) || input.lines.length === 0) {
        const err = new Error('At least one receipt allocation line is required.');
        (err as { statusCode?: number; code?: string }).statusCode = 400;
        (err as { statusCode?: number; code?: string }).code = 'RECEIPT_LINES_REQUIRED';
        throw err;
      }

      for (let i = 0; i < input.lines.length; i++) {
        const rawLine = input.lines[i];
        if (!rawLine || typeof rawLine !== 'object') {
          const err = new Error(`Receipt line ${i + 1} is invalid.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        const lineType = rawLine.lineType as ReceiptLineType;
        if (!VALID_RECEIPT_LINE_TYPES.has(lineType)) {
          const err = new Error(
            `Receipt line ${i + 1} has invalid lineType "${String(rawLine.lineType)}". Allowed: CUSTOMER_RECEIVABLE, DIRECT_REVENUE, OTHER_LEDGER.`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'INVALID_RECEIPT_LINE_TYPE';
          throw err;
        }
        if (!rawLine.ledgerId || typeof rawLine.ledgerId !== 'string' || !rawLine.ledgerId.trim()) {
          const err = new Error(`Receipt line ${i + 1} is missing a credit ledgerId.`);
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'INVALID_LEDGER_ID';
          throw err;
        }

        const lineAmt = AccountingMath.from(rawLine.amount).toDecimalPlaces(4);
        if (!AccountingMath.gt(lineAmt, 0)) {
          const err = new Error(`Receipt line ${i + 1} amount must be strictly greater than zero.`);
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'INVALID_AMOUNT';
          throw err;
        }

        const lineRef = this.normalizeOptionalText(rawLine.referenceNumber);
        if (lineRef && lineRef.length > 128) {
          const err = new Error(`Receipt line ${i + 1} referenceNumber cannot exceed 128 characters.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const lineDesc = this.normalizeOptionalText(rawLine.description);

        normalizedLines.push({
          lineNumber: i + 1,
          lineType,
          ledgerId: rawLine.ledgerId.trim(),
          amount: lineAmt,
          description: lineDesc,
          referenceNumber: lineRef,
        });

        totalAmount = totalAmount.plus(lineAmt).toDecimalPlaces(4);
        if (lineType === 'CUSTOMER_RECEIVABLE') {
          receivableAmount = receivableAmount.plus(lineAmt).toDecimalPlaces(4);
        }
      }

      if (
        input.amount !== undefined &&
        input.amount !== null &&
        String(input.amount).trim() !== ''
      ) {
        const declaredTotal = AccountingMath.from(input.amount).toDecimalPlaces(4);
        if (!AccountingMath.equals(declaredTotal, totalAmount)) {
          const err = new Error(
            `Receipt header amount (${currencyCode} ${AccountingMath.format(declaredTotal)}) does not equal sum of allocation lines (${currencyCode} ${AccountingMath.format(totalAmount)}).`
          );
          (err as { statusCode?: number; code?: string }).statusCode = 400;
          (err as { statusCode?: number; code?: string }).code = 'RECEIPT_AMOUNT_MISMATCH';
          throw err;
        }
      }
    } else {
      totalAmount = AccountingMath.from(input.amount).toDecimalPlaces(4);
      if (!AccountingMath.gt(totalAmount, 0)) {
        const err = new Error('Receipt amount must be strictly greater than zero.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      receivableAmount = totalAmount;
    }

    // 2. Validate invoice allocation amounts, reject duplicate invoiceIds, and enforce cap <= receivableAmount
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

        const allocAmount = AccountingMath.from(alloc.amount).toDecimalPlaces(4);
        if (!AccountingMath.gt(allocAmount, 0)) {
          const err = new Error(`Allocation for invoice on row ${i + 1} must be greater than zero.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        allocatedTotal = allocatedTotal.plus(allocAmount).toDecimalPlaces(4);
        requestedAllocations.push({
          invoiceId: alloc.invoiceId,
          amount: allocAmount,
        });
      }
    }

    if (requestedAllocations.length > 0 && AccountingMath.isZero(receivableAmount)) {
      const err = new Error(
        'Invoice allocations require at least one CUSTOMER_RECEIVABLE allocation line so revenue is not double-posted.'
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code =
        'RECEIPT_INVOICE_ALLOCATION_REQUIRES_AR_LINE';
      throw err;
    }

    if (AccountingMath.gt(allocatedTotal, receivableAmount)) {
      const err = new Error(
        hasExplicitLines
          ? `Total allocated invoice amounts (${currencyCode} ${AccountingMath.format(allocatedTotal)}) exceed the CUSTOMER_RECEIVABLE portion (${currencyCode} ${AccountingMath.format(receivableAmount)}) of this receipt.`
          : `Total allocated amounts (${currencyCode} ${AccountingMath.format(allocatedTotal)}) exceed the receipt amount (${currencyCode} ${AccountingMath.format(totalAmount)}).`
      );
      (err as { statusCode?: number; code?: string }).statusCode = 400;
      (err as { statusCode?: number; code?: string }).code = 'RECEIPT_ALLOCATION_EXCEEDS_RECEIVABLE';
      throw err;
    }

    // Strictly Customer AR unallocated credit (never includes direct-revenue or other-ledger amounts)
    const unallocatedAmount = receivableAmount.minus(allocatedTotal).toDecimalPlaces(4);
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

    const resolveExistingByIdempotencyKey = async (
      txOrPrisma: any,
      expectedReceivableLedgerId: string | null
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
        include: {
          allocations: true,
          lines: { orderBy: { lineNumber: 'asc' } },
        },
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
        lines: hasExplicitLines ? normalizedLines : undefined,
      });

      return existingReceipt.id;
    };

    let resolvedReceivableLedgerIdForCatch: string | null = input.receivableLedgerId || null;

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

          // 3b. Resolve authoritative Customer Accounts Receivable control ledger when needed
          const hasArLines =
            !hasExplicitLines ||
            normalizedLines.some((l) => l.lineType === 'CUSTOMER_RECEIVABLE');

          let expectedCustomerArLedgerId: string | null = null;
          if (hasArLines) {
            let arCandidate =
              (!hasExplicitLines ? input.receivableLedgerId : undefined) ||
              customer.receivableLedgerId ||
              null;

            if (!arCandidate) {
              const setting = await tx.companySetting.findUnique({
                where: {
                  companyId_key: { companyId: actor.companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' },
                },
              });
              if (setting && setting.value) arCandidate = setting.value;
            }
            if (!arCandidate) {
              const autoFound = await tx.accountLedger.findFirst({
                where: {
                  companyId: actor.companyId,
                  isActive: true,
                  group: { rootType: 'ASSET' },
                  name: { contains: 'Receivable', mode: 'insensitive' },
                },
              });
              if (autoFound) arCandidate = autoFound.id;
            }

            if (!arCandidate) {
              const err = new Error(
                'Configuration required: Accounts Receivable ledger mapping is missing.'
              );
              (err as { statusCode?: number }).statusCode = 400;
              throw err;
            }
            expectedCustomerArLedgerId = arCandidate;
          }

          // Header receivableLedgerId: set when receipt has CUSTOMER_RECEIVABLE line(s); null for pure direct-revenue/other receipts
          const headerReceivableLedgerId: string | null = hasExplicitLines
            ? normalizedLines.find((l) => l.lineType === 'CUSTOMER_RECEIVABLE')?.ledgerId ?? null
            : expectedCustomerArLedgerId;

          resolvedReceivableLedgerIdForCatch = headerReceivableLedgerId;

          // 3c. Idempotency check inside transaction (returns existing if payload matches, 409 if conflict)
          const existingReceiptId = await resolveExistingByIdempotencyKey(tx, headerReceivableLedgerId);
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
              headerReceivableLedgerId
            );
            if (postLockExistingReceiptId) {
              return postLockExistingReceiptId;
            }
          }

          // 3e. Acquire compatible AccountLedger FOR SHARE locks in deterministic sorted order
          //     AFTER Invoice FOR UPDATE locks (preserves global lock DAG: Invoice -> AccountLedger).
          const allLedgerIdsToLock = hasExplicitLines
            ? [input.receivingLedgerId, ...normalizedLines.map((l) => l.ledgerId)]
            : [input.receivingLedgerId, expectedCustomerArLedgerId!];
          const sortedReceiptLedgerIds = Array.from(new Set(allLedgerIdsToLock)).sort();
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

          // 3e-ii. Validate credit ledger(s) under FOR SHARE lock
          const validatedCreditLines: Array<{
            lineNumber: number;
            lineType: ReceiptLineType;
            ledger: any;
            amount: Decimal;
            description: string | null;
            referenceNumber: string | null;
          }> = [];

          if (!hasExplicitLines) {
            const receivableLedger = await tx.accountLedger.findUnique({
              where: { id: expectedCustomerArLedgerId! },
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
            validatedCreditLines.push({
              lineNumber: 1,
              lineType: 'CUSTOMER_RECEIVABLE',
              ledger: receivableLedger,
              amount: totalAmount,
              description: null,
              referenceNumber: null,
            });
          } else {
            const payrollCtx = await loadPayrollExpenseProtectionContext(actor.companyId, tx);
            const ledgerCache = new Map<string, any>();

            for (const line of normalizedLines) {
              let targetLedger = ledgerCache.get(line.ledgerId);
              if (!targetLedger) {
                targetLedger = await tx.accountLedger.findUnique({
                  where: { id: line.ledgerId },
                  include: { group: true },
                });
                if (targetLedger) ledgerCache.set(line.ledgerId, targetLedger);
              }

              if (!targetLedger || targetLedger.companyId !== actor.companyId || !targetLedger.isActive) {
                const err = new Error(
                  `Receipt line ${line.lineNumber}: Selected credit ledger is invalid or inactive.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                throw err;
              }

              if (targetLedger.id === receivingLedger.id) {
                const err = new Error(
                  `Receipt line ${line.lineNumber}: Credit ledger "${targetLedger.name}" cannot be the same as Receiving Cash/Bank ledger "${receivingLedger.name}".`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'SELF_RECEIPT_NOT_ALLOWED';
                throw err;
              }

              const targetRootType = targetLedger.group?.rootType as AccountRootType | undefined;
              const targetCashBankType = ContraService.classifyAccountType(
                targetLedger.name,
                targetLedger.group?.name,
                {
                  isMappedActiveBank: eligibilityCtx.mappedBankLedgerIds.has(targetLedger.id),
                  paymentClassification: targetLedger.paymentClassification ?? null,
                  isCustomerReceivable: eligibilityCtx.customerReceivableLedgerIds.has(targetLedger.id),
                }
              );

              if (
                targetCashBankType !== 'OTHER_ASSET' ||
                eligibilityCtx.mappedBankLedgerIds.has(targetLedger.id)
              ) {
                const err = new Error(
                  `Receipt line ${line.lineNumber}: Ledger "${targetLedger.name}" is a Cash/Bank account and cannot be credited in a Receipt Voucher. Use Contra Voucher for internal transfers.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                throw err;
              }

              const payrollGuard = evaluatePayrollExpenseProtectionFromContext({
                ledgerId: targetLedger.id,
                ledgerName: targetLedger.name,
                rootType: targetRootType,
                context: payrollCtx,
              });
              if (payrollGuard.protected) {
                const err = new Error(
                  `Receipt line ${line.lineNumber}: Ledger "${targetLedger.name}" is a protected Payroll Expense ledger and cannot be used in a Receipt Voucher.`
                );
                (err as { statusCode?: number; code?: string }).statusCode = 400;
                (err as { statusCode?: number; code?: string }).code = 'PAYROLL_EXPENSE_LEDGER_PROTECTED';
                throw err;
              }

              const isArLedger =
                targetRootType === 'ASSET' &&
                (eligibilityCtx.customerReceivableLedgerIds.has(targetLedger.id) ||
                  (expectedCustomerArLedgerId !== null && targetLedger.id === expectedCustomerArLedgerId) ||
                  /\b(receivable|debtor)\b/i.test(`${targetLedger.name} ${targetLedger.group?.name || ''}`));

              if (line.lineType === 'CUSTOMER_RECEIVABLE') {
                if (targetRootType !== 'ASSET') {
                  const err = new Error(
                    `Receipt line ${line.lineNumber}: CUSTOMER_RECEIVABLE line "${targetLedger.name}" must be an active ASSET Accounts Receivable ledger.`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                  throw err;
                }
                if (expectedCustomerArLedgerId && targetLedger.id !== expectedCustomerArLedgerId) {
                  const err = new Error(
                    `Receipt line ${line.lineNumber}: CUSTOMER_RECEIVABLE line must use customer "${customer.name}"'s validated active Accounts Receivable control ledger.`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INVALID_CUSTOMER_AR_LEDGER';
                  throw err;
                }
              } else if (line.lineType === 'DIRECT_REVENUE') {
                if (targetRootType !== 'INCOME') {
                  const err = new Error(
                    `Receipt line ${line.lineNumber}: DIRECT_REVENUE line "${targetLedger.name}" must be an active INCOME ledger (found ${targetRootType || 'UNKNOWN'}).`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                  throw err;
                }
                if (isArLedger) {
                  const err = new Error(
                    `Receipt line ${line.lineNumber}: Customer Accounts Receivable ledger "${targetLedger.name}" cannot be used as DIRECT_REVENUE.`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                  throw err;
                }
              } else if (line.lineType === 'OTHER_LEDGER') {
                if (targetRootType === 'EXPENSE' || targetRootType === 'INCOME') {
                  const err = new Error(
                    targetRootType === 'INCOME'
                      ? `Receipt line ${line.lineNumber}: Income ledger "${targetLedger.name}" should use lineType DIRECT_REVENUE instead of OTHER_LEDGER.`
                      : `Receipt line ${line.lineNumber}: EXPENSE ledger "${targetLedger.name}" cannot be credited in a Receipt Voucher.`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                  throw err;
                }
                if (isArLedger) {
                  const err = new Error(
                    `Receipt line ${line.lineNumber}: Customer Accounts Receivable ledger "${targetLedger.name}" must use lineType CUSTOMER_RECEIVABLE so AR aging and reconciliation remain accurate.`
                  );
                  (err as { statusCode?: number; code?: string }).statusCode = 400;
                  (err as { statusCode?: number; code?: string }).code = 'INELIGIBLE_RECEIPT_LEDGER';
                  throw err;
                }
              }

              validatedCreditLines.push({
                lineNumber: line.lineNumber,
                lineType: line.lineType,
                ledger: targetLedger,
                amount: line.amount,
                description: line.description,
                referenceNumber: line.referenceNumber,
              });
            }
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

          // 3g. Create and post balanced double-entry Journal Voucher INSIDE THE SAME TRANSACTION (tx!)
          //     Debit (1): Receiving Cash/Bank ledger (totalAmount)
          //     Credit (1..N): Each allocation line preserving exact per-line narration and reference
          const journalLines: Array<{
            ledgerId: string;
            debit: string;
            credit: string;
            description: string;
          }> = [
            {
              ledgerId: receivingLedger.id,
              debit: AccountingMath.format(totalAmount),
              credit: '0.0000',
              description: `Receipt ${receiptNumber} - ${receivingLedger.name}`,
            },
          ];

          for (const creditLine of validatedCreditLines) {
            let lineDescription: string;
            if (creditLine.description) {
              lineDescription = creditLine.referenceNumber
                ? `${creditLine.description} (Ref: ${creditLine.referenceNumber})`
                : creditLine.description;
            } else if (!hasExplicitLines && creditLine.lineType === 'CUSTOMER_RECEIVABLE') {
              lineDescription = `Accounts Receivable credit - ${customer.name}`;
            } else {
              const baseDesc =
                creditLine.lineType === 'CUSTOMER_RECEIVABLE'
                  ? `Accounts Receivable credit - ${customer.name}`
                  : `${creditLine.ledger.name} - ${customer.name}`;
              lineDescription = creditLine.referenceNumber
                ? `${baseDesc} (Ref: ${creditLine.referenceNumber})`
                : baseDesc;
            }

            journalLines.push({
              ledgerId: creditLine.ledger.id,
              debit: '0.0000',
              credit: AccountingMath.format(creditLine.amount),
              description: lineDescription,
            });
          }

          const journal = await JournalService.createJournal(
            actor,
            {
              entryDate: receiptDateStr,
              reference: input.referenceNumber || receiptNumber,
              narration: `Payment received from ${customer.name} (${receiptNumber})`,
              idempotencyKey: journalIdempotencyKey,
              lines: journalLines,
              autoPost: true,
            },
            correlationId,
            tx,
            createTrustedInternalJournalContext('RECEIPT')
          );

          // 3h. Create Receipt header (with child lines nested atomically when multi-ledger lines supplied)
          const receiptCreateData: any = {
            id: preGeneratedReceiptId,
            companyId: actor.companyId,
            receiptNumber,
            receiptDate: rDate,
            customerId: customer.id,
            amount: totalAmount,
            receivableAmount,
            allocatedTotal,
            unallocatedAmount,
            paymentMethod: input.paymentMethod,
            referenceNumber: input.referenceNumber?.trim() || null,
            receivingLedgerId: receivingLedger.id,
            receivableLedgerId: headerReceivableLedgerId,
            journalEntryId: journal.id,
            status: 'POSTED',
            notes: input.notes?.trim() || null,
            createdByUserId: actorUserId,
          };

          if (hasExplicitLines) {
            receiptCreateData.lines = {
              create: validatedCreditLines.map((cl) => ({
                companyId: actor.companyId,
                lineNumber: cl.lineNumber,
                lineType: cl.lineType,
                ledgerId: cl.ledger.id,
                amount: cl.amount,
                description: cl.description,
                referenceNumber: cl.referenceNumber,
              })),
            };
          }

          const receipt = await tx.customerReceipt.create({
            data: receiptCreateData,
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
                receivableAmount: AccountingMath.format(receivableAmount),
                allocatedTotal: AccountingMath.format(allocatedTotal),
                lineCount: validatedCreditLines.length,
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
   * transitions POSTED -> VOID conditionally, reverses journal entry (all N lines) inside the same
   * transaction, restores invoice balances from fresh locked rows, and records audit trail inside
   * the same transaction.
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

        // 4. Reverse accounting journal voucher (all N credit lines + 1 debit line) inside the SAME transaction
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
