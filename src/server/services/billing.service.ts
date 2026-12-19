import { prisma } from '../db/client.js';
import {
  AuthUser,
  InvoiceItem,
  InvoiceStatus,
  CreateInvoiceRequest,
  UpdateInvoiceRequest,
  IssueInvoiceRequest,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from './journal.service.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import { BrandingAssetService } from './branding-asset.service.js';
import { PermissionService } from './permission.service.js';
import {
  isPgUniqueViolation,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

export class BillingService {

  /**
   * Lists invoices for the company with filtering
   */
  static async listInvoices(
    companyId: string,
    filters?: {
      status?: InvoiceStatus;
      customerId?: string;
      search?: string;
      fromDate?: string;
      toDate?: string;
    }
  ): Promise<InvoiceItem[]> {
    const where: {
      companyId: string;
      status?: InvoiceStatus;
      customerId?: string;
      invoiceDate?: { gte?: Date; lte?: Date };
      OR?: Array<{
        invoiceNumber?: { contains: string; mode: 'insensitive' };
        customerName?: { contains: string; mode: 'insensitive' };
      }>;
    } = { companyId };

    if (filters?.status) where.status = filters.status;
    if (filters?.customerId) where.customerId = filters.customerId;

    if (filters?.fromDate || filters?.toDate) {
      where.invoiceDate = {};
      if (filters.fromDate) where.invoiceDate.gte = new Date(filters.fromDate);
      if (filters.toDate) where.invoiceDate.lte = new Date(filters.toDate);
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { invoiceNumber: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
      ];
    }

    const invoices = await prisma.invoice.findMany({
      where,
      orderBy: [{ invoiceDate: 'desc' }, { invoiceNumber: 'desc' }],
      include: {
        createdByUser: { select: { fullName: true } },
        issuedByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        lines: {
          include: { revenueLedger: { select: { name: true } } },
          orderBy: { lineNumber: 'asc' },
        },
        allocations: {
          include: {
            receipt: { select: { receiptNumber: true, receiptDate: true } },
          },
        },
      },
    });

    return invoices.map((inv) => ({
      id: inv.id,
      companyId: inv.companyId,
      invoiceNumber: inv.invoiceNumber,
      quotationId: inv.quotationId,
      customerId: inv.customerId,
      customerName: inv.customerName,
      customerEmail: inv.customerEmail,
      customerPhone: inv.customerPhone,
      customerAddress: inv.customerAddress,
      customerTaxId: inv.customerTaxId,
      invoiceDate: inv.invoiceDate.toISOString().split('T')[0],
      dueDate: inv.dueDate.toISOString().split('T')[0],
      status: inv.status,
      currency: inv.currency,
      subtotal: AccountingMath.format(inv.subtotal),
      discountTotal: AccountingMath.format(inv.discountTotal),
      taxTotal: AccountingMath.format(inv.taxTotal),
      total: AccountingMath.format(inv.total),
      amountPaid: AccountingMath.format(inv.amountPaid),
      balanceDue: AccountingMath.format(inv.balanceDue),
      notes: inv.notes,
      terms: inv.terms,
      documentTitle: inv.documentTitle,
      journalEntryId: inv.journalEntryId,
      journalVoucherNumber: inv.journalEntry?.voucherNumber || null,
      issuedAt: inv.issuedAt ? inv.issuedAt.toISOString() : null,
      issuedByUserName: inv.issuedByUser?.fullName || null,
      voidedAt: inv.voidedAt ? inv.voidedAt.toISOString() : null,
      voidedByUserName: inv.voidedByUser?.fullName || null,
      voidReason: inv.voidReason,
      createdByUserName: inv.createdByUser?.fullName || null,
      createdAt: inv.createdAt.toISOString(),
      lines: inv.lines.map((l) => ({
        id: l.id,
        lineNumber: l.lineNumber,
        itemDescription: l.itemDescription,
        quantity: AccountingMath.format(l.quantity),
        unitPrice: AccountingMath.format(l.unitPrice),
        discountAmount: AccountingMath.format(l.discountAmount),
        taxRate: AccountingMath.format(l.taxRate),
        taxAmount: AccountingMath.format(l.taxAmount),
        lineTotal: AccountingMath.format(l.lineTotal),
        revenueLedgerId: l.revenueLedgerId,
        revenueLedgerName: l.revenueLedger?.name || null,
      })),
      allocations: inv.allocations.map((a) => ({
        receiptId: a.receiptId,
        receiptNumber: a.receipt.receiptNumber,
        receiptDate: a.receipt.receiptDate.toISOString().split('T')[0],
        allocatedAmount: AccountingMath.format(a.allocatedAmount),
      })),
    }));
  }

  /**
   * Retrieves single invoice by ID
   */
  static async getInvoiceById(companyId: string, id: string): Promise<InvoiceItem> {
    const inv = await prisma.invoice.findUnique({
      where: { id },
      include: {
        createdByUser: { select: { fullName: true } },
        issuedByUser: { select: { fullName: true } },
        voidedByUser: { select: { fullName: true } },
        journalEntry: { select: { voucherNumber: true } },
        lines: {
          include: { revenueLedger: { select: { name: true } } },
          orderBy: { lineNumber: 'asc' },
        },
        allocations: {
          include: {
            receipt: { select: { receiptNumber: true, receiptDate: true } },
          },
        },
      },
    });

    if (!inv || inv.companyId !== companyId) {
      const err = new Error('Invoice not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    const brandingSnapshot =
      inv.status !== 'DRAFT'
        ? await BrandingAssetService.getDocumentSnapshot(companyId, 'INVOICE', id)
        : null;

    return {
      id: inv.id,
      companyId: inv.companyId,
      invoiceNumber: inv.invoiceNumber,
      quotationId: inv.quotationId,
      customerId: inv.customerId,
      customerName: inv.customerName,
      customerEmail: inv.customerEmail,
      customerPhone: inv.customerPhone,
      customerAddress: inv.customerAddress,
      customerTaxId: inv.customerTaxId,
      invoiceDate: inv.invoiceDate.toISOString().split('T')[0],
      dueDate: inv.dueDate.toISOString().split('T')[0],
      status: inv.status,
      currency: inv.currency,
      subtotal: AccountingMath.format(inv.subtotal),
      discountTotal: AccountingMath.format(inv.discountTotal),
      taxTotal: AccountingMath.format(inv.taxTotal),
      total: AccountingMath.format(inv.total),
      amountPaid: AccountingMath.format(inv.amountPaid),
      balanceDue: AccountingMath.format(inv.balanceDue),
      notes: inv.notes,
      terms: inv.terms,
      documentTitle: inv.documentTitle,
      journalEntryId: inv.journalEntryId,
      journalVoucherNumber: inv.journalEntry?.voucherNumber || null,
      issuedAt: inv.issuedAt ? inv.issuedAt.toISOString() : null,
      issuedByUserName: inv.issuedByUser?.fullName || null,
      voidedAt: inv.voidedAt ? inv.voidedAt.toISOString() : null,
      voidedByUserName: inv.voidedByUser?.fullName || null,
      voidReason: inv.voidReason,
      createdByUserName: inv.createdByUser?.fullName || null,
      createdAt: inv.createdAt.toISOString(),
      brandingSnapshot,
      lines: inv.lines.map((l) => ({
        id: l.id,
        lineNumber: l.lineNumber,
        itemDescription: l.itemDescription,
        quantity: AccountingMath.format(l.quantity),
        unitPrice: AccountingMath.format(l.unitPrice),
        discountAmount: AccountingMath.format(l.discountAmount),
        taxRate: AccountingMath.format(l.taxRate),
        taxAmount: AccountingMath.format(l.taxAmount),
        lineTotal: AccountingMath.format(l.lineTotal),
        revenueLedgerId: l.revenueLedgerId,
        revenueLedgerName: l.revenueLedger?.name || null,
      })),
      allocations: inv.allocations.map((a) => ({
        receiptId: a.receiptId,
        receiptNumber: a.receipt.receiptNumber,
        receiptDate: a.receipt.receiptDate.toISOString().split('T')[0],
        allocatedAmount: AccountingMath.format(a.allocatedAmount),
      })),
    };
  }

  /**
   * Creates a new DRAFT Invoice
   * GUARANTEE: Draft invoice creates NO journal entries and does NOT alter financial reports.
   */
  static async createInvoice(
    actor: AuthUser,
    input: CreateInvoiceRequest,
    correlationId?: string
  ): Promise<InvoiceItem> {
    const isEnabled = await CompanyService.isSalesInvoiceEnabled(actor.companyId);
    if (!isEnabled) {
      const err = new Error('Sales Invoice feature is disabled for this company in Company Settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    if (!input.customerName || !input.customerName.trim()) {
      const err = new Error('Customer name is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (!input.lines || input.lines.length === 0) {
      const err = new Error('Invoice must contain at least one line item.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const invDate = new Date(input.invoiceDate);
    const dueDate = new Date(input.dueDate);

    if (isNaN(invDate.getTime()) || isNaN(dueDate.getTime())) {
      const err = new Error('Invalid invoice or due dates.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (dueDate < invDate) {
      const err = new Error('Due date cannot be earlier than invoice date.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Exact decimal calculations
    let subtotal = new Decimal(0);
    let discountTotal = new Decimal(0);
    let taxTotal = new Decimal(0);

    const parsedLines: Array<{
      lineNumber: number;
      itemDescription: string;
      quantity: Decimal;
      unitPrice: Decimal;
      discountAmount: Decimal;
      taxRate: Decimal;
      taxAmount: Decimal;
      lineTotal: Decimal;
      revenueLedgerId?: string | null;
    }> = [];

    for (let i = 0; i < input.lines.length; i++) {
      const line = input.lines[i];
      if (!line.itemDescription || !line.itemDescription.trim()) {
        const err = new Error(`Line ${i + 1} must have a description.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const qty = AccountingMath.from(line.quantity);
      const price = AccountingMath.from(line.unitPrice);
      const discount = AccountingMath.from(line.discountAmount || 0);
      const taxRate = AccountingMath.from(line.taxRate || 0);

      if (AccountingMath.lt(qty, 0) || AccountingMath.isZero(qty)) {
        const err = new Error(`Line ${i + 1} quantity must be greater than zero.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (AccountingMath.lt(price, 0)) {
        const err = new Error(`Line ${i + 1} unit price cannot be negative.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (AccountingMath.lt(discount, 0)) {
        const err = new Error(`Line ${i + 1} discount cannot be negative.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const baseAmount = qty.times(price);
      if (AccountingMath.gt(discount, baseAmount)) {
        const err = new Error(`Line ${i + 1} discount exceeds line item base total.`);
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      const afterDiscount = baseAmount.minus(discount);
      const taxAmount = afterDiscount.times(taxRate).dividedBy(100);
      const lineTotal = afterDiscount.plus(taxAmount);

      subtotal = subtotal.plus(baseAmount);
      discountTotal = discountTotal.plus(discount);
      taxTotal = taxTotal.plus(taxAmount);

      parsedLines.push({
        lineNumber: i + 1,
        itemDescription: line.itemDescription.trim(),
        quantity: qty,
        unitPrice: price,
        discountAmount: discount,
        taxRate,
        taxAmount,
        lineTotal,
        revenueLedgerId: line.revenueLedgerId || null,
      });
    }

    const total = subtotal.minus(discountTotal).plus(taxTotal);

    const currency =
      input.currency?.trim().toUpperCase() ||
      (await CompanyService.getBaseCurrency(actor.companyId));

    const created = await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        const seq = await DocumentSequenceService.allocateNextNumber(actor.companyId, 'INVOICE', {
          date: invDate,
          tx,
        });
        const invoiceNumber = seq.formattedNumber;

        const inv = await tx.invoice.create({
          data: {
            companyId: actor.companyId,
            invoiceNumber,
            quotationId: input.quotationId || null,
            customerId: input.customerId || null,
            customerName: input.customerName.trim(),
            customerEmail: input.customerEmail?.trim() || null,
            customerPhone: input.customerPhone?.trim() || null,
            customerAddress: input.customerAddress?.trim() || null,
            customerTaxId: input.customerTaxId?.trim() || null,
            invoiceDate: invDate,
            dueDate,
            status: 'DRAFT',
            currency,
            subtotal,
            discountTotal,
            taxTotal,
            total,
            amountPaid: new Decimal(0),
            balanceDue: total,
            notes: input.notes?.trim() || null,
            terms: input.terms?.trim() || null,
            documentTitle: input.documentTitle?.trim() || null,
            createdByUserId: actor.userId,
          },
        });

        for (const line of parsedLines) {
          await tx.invoiceLine.create({
            data: {
              invoiceId: inv.id,
              lineNumber: line.lineNumber,
              itemDescription: line.itemDescription,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              discountAmount: line.discountAmount,
              taxRate: line.taxRate,
              taxAmount: line.taxAmount,
              lineTotal: line.lineTotal,
              revenueLedgerId: line.revenueLedgerId || null,
            },
          });
        }

        return inv;
      })
    );

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'INVOICE_CREATE_DRAFT',
      entity: 'Invoice',
      entityId: created.id,
      correlationId,
      details: { invoiceNumber: created.invoiceNumber, total: AccountingMath.format(total) },
    });

    return this.getInvoiceById(actor.companyId, created.id);
  }

  /**
   * Updates an existing DRAFT invoice cleanly.
   * GUARANTEE: Strictly restricted to DRAFT invoices; creates NO journal entries.
   */
  static async updateInvoice(
    actor: AuthUser,
    id: string,
    input: UpdateInvoiceRequest,
    correlationId?: string
  ): Promise<InvoiceItem> {
    const isEnabled = await CompanyService.isSalesInvoiceEnabled(actor.companyId);
    if (!isEnabled) {
      const err = new Error('Sales Invoice feature is disabled for this company in Company Settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const existing = await prisma.invoice.findUnique({
      where: { id },
      include: { lines: true },
    });

    if (!existing || existing.companyId !== actor.companyId) {
      const err = new Error('Invoice not found in this company.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (existing.status !== 'DRAFT') {
      const err = new Error(
        `Only DRAFT invoices can be modified. Current status: ${existing.status}.`
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (input.customerName !== undefined && !input.customerName.trim()) {
      const err = new Error('Customer name is required.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const invDate = input.invoiceDate ? new Date(input.invoiceDate) : existing.invoiceDate;
    const dueDate = input.dueDate ? new Date(input.dueDate) : existing.dueDate;

    if (isNaN(invDate.getTime()) || isNaN(dueDate.getTime())) {
      const err = new Error('Invalid invoice or due dates.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (dueDate < invDate) {
      const err = new Error('Due date cannot be earlier than invoice date.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (input.lines && input.lines.length === 0) {
      const err = new Error('Invoice must contain at least one line item.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let parsedLines:
      | Array<{
          lineNumber: number;
          itemDescription: string;
          quantity: Decimal;
          unitPrice: Decimal;
          discountAmount: Decimal;
          taxRate: Decimal;
          taxAmount: Decimal;
          lineTotal: Decimal;
          revenueLedgerId: string | null;
        }>
      | null = null;
    let subtotal = existing.subtotal;
    let discountTotal = existing.discountTotal;
    let taxTotal = existing.taxTotal;
    let total = existing.total;

    if (input.lines) {
      subtotal = new Decimal(0);
      discountTotal = new Decimal(0);
      taxTotal = new Decimal(0);
      parsedLines = [];

      for (let i = 0; i < input.lines.length; i++) {
        const line = input.lines[i];
        if (!line.itemDescription || !line.itemDescription.trim()) {
          const err = new Error(`Line ${i + 1} must have a description.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const qty = AccountingMath.from(line.quantity);
        const price = AccountingMath.from(line.unitPrice);
        const discount = AccountingMath.from(line.discountAmount || 0);
        const taxRate = AccountingMath.from(line.taxRate || 0);

        if (AccountingMath.lt(qty, 0) || AccountingMath.isZero(qty)) {
          const err = new Error(`Line ${i + 1} quantity must be greater than zero.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (AccountingMath.lt(price, 0)) {
          const err = new Error(`Line ${i + 1} unit price cannot be negative.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
        if (AccountingMath.lt(discount, 0)) {
          const err = new Error(`Line ${i + 1} discount cannot be negative.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const baseAmount = qty.times(price);
        if (AccountingMath.gt(discount, baseAmount)) {
          const err = new Error(`Line ${i + 1} discount exceeds line item base total.`);
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }

        const afterDiscount = baseAmount.minus(discount);
        const taxAmount = afterDiscount.times(taxRate).dividedBy(100);
        const lineTotal = afterDiscount.plus(taxAmount);

        subtotal = subtotal.plus(baseAmount);
        discountTotal = discountTotal.plus(discount);
        taxTotal = taxTotal.plus(taxAmount);

        parsedLines.push({
          lineNumber: i + 1,
          itemDescription: line.itemDescription.trim(),
          quantity: qty,
          unitPrice: price,
          discountAmount: discount,
          taxRate,
          taxAmount,
          lineTotal,
          revenueLedgerId: line.revenueLedgerId || null,
        });
      }

      total = subtotal.minus(discountTotal).plus(taxTotal);
    }

    await prisma.$transaction(async (tx) => {
      if (parsedLines) {
        await tx.invoiceLine.deleteMany({ where: { invoiceId: id } });
        for (const line of parsedLines) {
          await tx.invoiceLine.create({
            data: {
              invoiceId: id,
              lineNumber: line.lineNumber,
              itemDescription: line.itemDescription,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              discountAmount: line.discountAmount,
              taxRate: line.taxRate,
              taxAmount: line.taxAmount,
              lineTotal: line.lineTotal,
              revenueLedgerId: line.revenueLedgerId,
            },
          });
        }
      }

      await tx.invoice.update({
        where: { id },
        data: {
          customerId: input.customerId !== undefined ? input.customerId : existing.customerId,
          customerName: input.customerName?.trim() || existing.customerName,
          customerEmail:
            input.customerEmail !== undefined
              ? input.customerEmail?.trim() || null
              : existing.customerEmail,
          customerPhone:
            input.customerPhone !== undefined
              ? input.customerPhone?.trim() || null
              : existing.customerPhone,
          customerAddress:
            input.customerAddress !== undefined
              ? input.customerAddress?.trim() || null
              : existing.customerAddress,
          customerTaxId:
            input.customerTaxId !== undefined
              ? input.customerTaxId?.trim() || null
              : existing.customerTaxId,
          invoiceDate: invDate,
          dueDate,
          subtotal,
          discountTotal,
          taxTotal,
          total,
          balanceDue: total,
          notes: input.notes !== undefined ? input.notes?.trim() || null : existing.notes,
          terms: input.terms !== undefined ? input.terms?.trim() || null : existing.terms,
          documentTitle:
            input.documentTitle !== undefined
              ? input.documentTitle?.trim() || null
              : existing.documentTitle,
        },
      });
    });

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: 'INVOICE_UPDATE_DRAFT',
      entity: 'Invoice',
      entityId: id,
      correlationId,
      details: { invoiceNumber: existing.invoiceNumber, total: AccountingMath.format(total) },
    });

    return this.getInvoiceById(actor.companyId, id);
  }

  /**
   * Atomically converts an ACCEPTED, unconverted, non-deleted quotation into a DRAFT invoice.
   *
   * Batch 7 guarantees:
   * - Single transaction with fail-closed `FOR UPDATE` row lock on `Quotation`.
   * - Strictly requires `status === 'ACCEPTED'` (Q3 Option A); never auto-accepts SENT/DRAFT.
   * - Permanent 1-to-1 conversion (Q4 Option A): never reconverts even if linked invoice is VOID.
   * - Supports `idempotencyKey` retries (Q7 Option A) and maps concurrent P2002 collisions cleanly.
   * - Uses existing customer `paymentTermsDays` (or existing 30-day fallback for walk-in quotes).
   * - Sets invoice `documentTitle` to `null` (never copies "Quotation" onto the generated invoice).
   * - Strictly accounting-neutral: creates only a DRAFT invoice with zero journal/ledger writes.
   */
  static async convertQuotationToInvoice(
    actor: AuthUser,
    quotationId: string,
    correlationId?: string,
    rawIdempotencyKey?: string | null
  ): Promise<InvoiceItem> {
    const isEnabled = await CompanyService.isSalesInvoiceEnabled(actor.companyId);
    if (!isEnabled) {
      const err = new Error('Sales Invoice feature is disabled for this company in Company Settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    let idempotencyKey: string | null = null;
    if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null) {
      if (typeof rawIdempotencyKey !== 'string') {
        const err = new Error('Idempotency key must be a string.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      const trimmed = rawIdempotencyKey.trim();
      if (!trimmed) {
        const err = new Error('Idempotency key cannot be empty.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      if (trimmed.length > 128) {
        const err = new Error('Idempotency key cannot exceed 128 characters.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }
      idempotencyKey = trimmed;
    }

    const baseCurrencyFallback = await CompanyService.getBaseCurrency(actor.companyId);

    try {
      const result = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          await lockAccountingRowForUpdate(tx, 'Quotation', actor.companyId, quotationId);

          const quotation = await tx.quotation.findUnique({
            where: { id: quotationId },
            include: {
              customer: {
                select: {
                  id: true,
                  companyId: true,
                  taxId: true,
                  paymentTermsDays: true,
                  isActive: true,
                },
              },
              lines: { orderBy: { lineNumber: 'asc' } },
            },
          });

          if (
            !quotation ||
            quotation.companyId !== actor.companyId ||
            (quotation as { deletedAt?: Date | null }).deletedAt
          ) {
            const err = new Error('Quotation not found in this company.');
            (err as { statusCode?: number }).statusCode = 404;
            throw err;
          }

          // Check permanent 1-to-1 linkage (both Quotation.convertedToInvoiceId and Invoice.quotationId)
          let existingInvoiceId: string | null = quotation.convertedToInvoiceId || null;
          if (!existingInvoiceId && typeof tx.invoice?.findFirst === 'function') {
            const linkedInvoice = await tx.invoice.findFirst({
              where: { quotationId: quotation.id },
              select: { id: true, companyId: true },
            });
            if (linkedInvoice && linkedInvoice.companyId === actor.companyId) {
              existingInvoiceId = linkedInvoice.id;
            }
          }

          const storedConversionKey =
            (quotation as { conversionIdempotencyKey?: string | null }).conversionIdempotencyKey ||
            null;

          if (existingInvoiceId) {
            if (idempotencyKey && storedConversionKey && storedConversionKey === idempotencyKey) {
              return { invoiceId: existingInvoiceId, replayed: true };
            }
            const err = new Error(
              'Quotation has already been converted to an invoice and cannot be converted again.'
            );
            (err as { statusCode?: number }).statusCode = 409;
            throw err;
          }

          // Guard against reusing a conversion idempotency key that belongs to a different quotation
          if (idempotencyKey && typeof tx.quotation?.findFirst === 'function') {
            const keyOwner = await tx.quotation.findFirst({
              where: {
                companyId: actor.companyId,
                conversionIdempotencyKey: idempotencyKey,
              },
              select: { id: true, convertedToInvoiceId: true },
            });
            if (keyOwner && keyOwner.id !== quotation.id) {
              const err = new Error(
                'This idempotency key was already used to convert a different quotation.'
              );
              (err as { statusCode?: number }).statusCode = 409;
              throw err;
            }
          }

          // Q3 Option A: strictly ACCEPTED only; Q5 Option A: do not auto-block based on validUntilDate
          if (quotation.status !== 'ACCEPTED') {
            const err = new Error(
              `Only ACCEPTED quotations can be converted to an invoice. Current status: ${quotation.status}.`
            );
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          // Validate linked customer ownership & active status if customerId is set (Q6 Option A)
          let linkedCustomer = quotation.customer as {
            id?: string;
            companyId?: string;
            taxId?: string | null;
            paymentTermsDays?: number | null;
            isActive?: boolean;
          } | null;

          if (quotation.customerId) {
            if (!linkedCustomer && typeof tx.customer?.findUnique === 'function') {
              linkedCustomer = await tx.customer.findUnique({
                where: { id: quotation.customerId },
                select: {
                  id: true,
                  companyId: true,
                  taxId: true,
                  paymentTermsDays: true,
                  isActive: true,
                },
              });
            }
            if (!linkedCustomer || (linkedCustomer.companyId && linkedCustomer.companyId !== actor.companyId)) {
              const err = new Error('Linked customer not found in this company.');
              (err as { statusCode?: number }).statusCode = 404;
              throw err;
            }
            if (linkedCustomer.isActive === false) {
              const err = new Error('Linked customer is inactive and cannot be billed.');
              (err as { statusCode?: number }).statusCode = 400;
              throw err;
            }
          }

          if (!quotation.lines || quotation.lines.length === 0) {
            const err = new Error('Quotation must contain at least one line item to convert.');
            (err as { statusCode?: number }).statusCode = 400;
            throw err;
          }

          // Exact 4-decimal monetary recalculation for invoice lines & header
          let subtotal = new Decimal(0);
          let discountTotal = new Decimal(0);
          let taxTotal = new Decimal(0);
          const invoiceLines: Array<{
            lineNumber: number;
            itemDescription: string;
            quantity: Decimal;
            unitPrice: Decimal;
            discountAmount: Decimal;
            taxRate: Decimal;
            taxAmount: Decimal;
            lineTotal: Decimal;
          }> = [];

          for (let i = 0; i < quotation.lines.length; i++) {
            const l = quotation.lines[i];
            const qty = AccountingMath.from(l.quantity).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            const price = AccountingMath.from(l.unitPrice).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            const discount = AccountingMath.from(l.discountAmount || 0).toDecimalPlaces(
              4,
              Decimal.ROUND_HALF_UP
            );
            const taxRate = AccountingMath.from(l.taxRate || 0).toDecimalPlaces(
              4,
              Decimal.ROUND_HALF_UP
            );

            const baseAmount = qty.times(price).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            const afterDiscount = baseAmount.minus(discount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            const taxAmount = afterDiscount
              .times(taxRate)
              .dividedBy(100)
              .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            const lineTotal = afterDiscount.plus(taxAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

            subtotal = subtotal.plus(baseAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            discountTotal = discountTotal.plus(discount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
            taxTotal = taxTotal.plus(taxAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

            invoiceLines.push({
              lineNumber: i + 1,
              itemDescription: l.itemDescription.trim(),
              quantity: qty,
              unitPrice: price,
              discountAmount: discount,
              taxRate,
              taxAmount,
              lineTotal,
            });
          }

          const total = subtotal
            .minus(discountTotal)
            .plus(taxTotal)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

          // Calendar-date safe invoiceDate + dueDate derived from existing customer paymentTermsDays
          // (falls back to existing 30-day default when quotation is for a walk-in customer)
          const todayStr = new Date().toISOString().split('T')[0];
          const parsedInvoiceDate = parseCalendarDate(todayStr, 'invoiceDate');
          const paymentTermsDays =
            typeof linkedCustomer?.paymentTermsDays === 'number' &&
            Number.isInteger(linkedCustomer.paymentTermsDays) &&
            linkedCustomer.paymentTermsDays >= 0
              ? linkedCustomer.paymentTermsDays
              : 30;
          const dueDateUtc = new Date(
            Date.UTC(
              parsedInvoiceDate.year,
              parsedInvoiceDate.month - 1,
              parsedInvoiceDate.day + paymentTermsDays
            )
          );

          const invoiceCurrency =
            quotation.currency?.trim().toUpperCase() || baseCurrencyFallback;

          const persistedCustomerTaxId =
            (quotation as { customerTaxId?: string | null }).customerTaxId ||
            linkedCustomer?.taxId ||
            null;

          const seq = await DocumentSequenceService.allocateNextNumber(actor.companyId, 'INVOICE', {
            date: parsedInvoiceDate.startOfDayUtc,
            tx,
          });
          const invoiceNumber = seq.formattedNumber;

          const inv = await tx.invoice.create({
            data: {
              companyId: actor.companyId,
              invoiceNumber,
              quotationId: quotation.id,
              customerId: quotation.customerId || null,
              customerName: quotation.customerName.trim(),
              customerEmail: quotation.customerEmail?.trim() || null,
              customerPhone: quotation.customerPhone?.trim() || null,
              customerAddress: quotation.customerAddress?.trim() || null,
              customerTaxId: persistedCustomerTaxId,
              invoiceDate: parsedInvoiceDate.startOfDayUtc,
              dueDate: dueDateUtc,
              status: 'DRAFT',
              currency: invoiceCurrency,
              subtotal,
              discountTotal,
              taxTotal,
              total,
              amountPaid: new Decimal(0),
              balanceDue: total,
              notes: quotation.notes?.trim() || null,
              terms: quotation.terms?.trim() || null,
              // Never copy quotation's "Quotation" title onto the generated Invoice
              documentTitle: null,
              createdByUserId: actor.userId,
            },
          });

          for (const line of invoiceLines) {
            await tx.invoiceLine.create({
              data: {
                invoiceId: inv.id,
                lineNumber: line.lineNumber,
                itemDescription: line.itemDescription,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                discountAmount: line.discountAmount,
                taxRate: line.taxRate,
                taxAmount: line.taxAmount,
                lineTotal: line.lineTotal,
                revenueLedgerId: null,
              },
            });
          }

          await tx.quotation.update({
            where: { id: quotation.id },
            data: {
              convertedToInvoiceId: inv.id,
              ...(idempotencyKey ? { conversionIdempotencyKey: idempotencyKey } : {}),
            },
          });

          await BrandingAssetService.captureDocumentSnapshot(
            actor.companyId,
            'QUOTATION',
            quotation.id,
            tx
          );

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId,
              action: 'QUOTATION_CONVERT_TO_INVOICE',
              entity: 'Quotation',
              entityId: quotation.id,
              correlationId,
              details: {
                quotationNumber: quotation.quotationNumber,
                invoiceId: inv.id,
                invoiceNumber: inv.invoiceNumber,
                total: AccountingMath.format(total),
                paymentTermsDays,
                ...(idempotencyKey ? { idempotencyKey } : {}),
              },
            },
            tx
          );

          return { invoiceId: inv.id, replayed: false };
        })
      );

      return this.getInvoiceById(actor.companyId, result.invoiceId);
    } catch (err: unknown) {
      if (isPgUniqueViolation(err)) {
        const refreshed = await prisma.quotation.findUnique({
          where: { id: quotationId },
          select: {
            companyId: true,
            convertedToInvoiceId: true,
            conversionIdempotencyKey: true,
            deletedAt: true,
          },
        });
        if (
          refreshed &&
          refreshed.companyId === actor.companyId &&
          !refreshed.deletedAt &&
          refreshed.convertedToInvoiceId &&
          idempotencyKey &&
          refreshed.conversionIdempotencyKey === idempotencyKey
        ) {
          return this.getInvoiceById(actor.companyId, refreshed.convertedToInvoiceId);
        }
        const conflictErr = new Error(
          'Quotation has already been converted to an invoice and cannot be converted again.'
        );
        (conflictErr as { statusCode?: number }).statusCode = 409;
        throw conflictErr;
      }
      throw err;
    }
  }

  /**
   * Resolves required company-specific account mapping or throws descriptive configuration error
   */
  private static async resolveAccountMappings(
    companyId: string,
    customerReceivableLedgerId?: string | null,
    overrides?: IssueInvoiceRequest,
    txClient?: any
  ): Promise<{
    receivablesLedgerId: string;
    revenueLedgerId: string;
    taxPayableLedgerId?: string;
  }> {
    const client = (txClient || prisma) as typeof prisma;

    // 1. Receivables Ledger (Asset)
    let receivablesLedgerId = overrides?.receivablesLedgerId || customerReceivableLedgerId;

    if (!receivablesLedgerId) {
      const setting = await client.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'DEFAULT_RECEIVABLES_LEDGER_ID' } },
      });
      if (setting && setting.value) {
        receivablesLedgerId = setting.value;
      }
    }

    if (!receivablesLedgerId) {
      // Find active asset ledger named "Accounts Receivable"
      const autoFound = await client.accountLedger.findFirst({
        where: {
          companyId,
          isActive: true,
          group: { rootType: 'ASSET' },
          name: { contains: 'Receivable', mode: 'insensitive' },
        },
      });
      if (autoFound) receivablesLedgerId = autoFound.id;
    }

    if (!receivablesLedgerId) {
      const err = new Error(
        'Configuration required: Accounts Receivable ledger mapping is missing. Please configure an Accounts Receivable account in Company Settings or create one under Asset Groups.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Verify receivables ledger is active and belongs to this company
    const recLedger = await client.accountLedger.findUnique({
      where: { id: receivablesLedgerId },
    });
    if (!recLedger || recLedger.companyId !== companyId || !recLedger.isActive) {
      const err = new Error(
        'Configured Accounts Receivable ledger is invalid, inactive, or belongs to another company.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // 2. Revenue Ledger (Income)
    let revenueLedgerId = overrides?.revenueLedgerId;

    if (!revenueLedgerId) {
      const setting = await client.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'DEFAULT_REVENUE_LEDGER_ID' } },
      });
      if (setting && setting.value) {
        revenueLedgerId = setting.value;
      }
    }

    if (!revenueLedgerId) {
      const autoFound = await client.accountLedger.findFirst({
        where: {
          companyId,
          isActive: true,
          group: { rootType: 'INCOME' },
        },
      });
      if (autoFound) revenueLedgerId = autoFound.id;
    }

    if (!revenueLedgerId) {
      const err = new Error(
        'Configuration required: Sales Revenue ledger mapping is missing. Please configure a Revenue account in Company Settings or create one under Income Groups.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const revLedger = await client.accountLedger.findUnique({
      where: { id: revenueLedgerId },
    });
    if (!revLedger || revLedger.companyId !== companyId || !revLedger.isActive) {
      const err = new Error(
        'Configured Revenue ledger is invalid, inactive, or belongs to another company.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // 3. Tax Payable Ledger (Liability)
    let taxPayableLedgerId = overrides?.taxPayableLedgerId;
    if (!taxPayableLedgerId) {
      const setting = await client.companySetting.findUnique({
        where: { companyId_key: { companyId, key: 'DEFAULT_TAX_PAYABLE_LEDGER_ID' } },
      });
      if (setting && setting.value) {
        taxPayableLedgerId = setting.value;
      }
    }
    if (!taxPayableLedgerId) {
      const autoFound = await client.accountLedger.findFirst({
        where: {
          companyId,
          isActive: true,
          group: { rootType: 'LIABILITY' },
          name: { contains: 'Tax', mode: 'insensitive' },
        },
      });
      if (autoFound) taxPayableLedgerId = autoFound.id;
    }

    return { receivablesLedgerId, revenueLedgerId, taxPayableLedgerId };
  }

  /**
   * Issues/finalizes an invoice and atomically posts the double-entry accounting journal.
   * Acquires FOR UPDATE row lock, rejects VOID with HTTP 400, propagates tx into JournalService
   * with deterministic idempotencyKey INVOICE_ISSUE:<invoice.id>, performs conditional DRAFT -> ISSUED
   * update, and logs audit inside the same transaction.
   */
  static async issueInvoice(
    actor: AuthUser,
    id: string,
    req?: IssueInvoiceRequest,
    correlationId?: string
  ): Promise<InvoiceItem> {
    const isEnabled = await CompanyService.isSalesInvoiceEnabled(actor.companyId);
    if (!isEnabled) {
      const err = new Error('Sales Invoice feature is disabled for this company in Company Settings.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const actorUserId = actor.userId || actor.id;
    const now = new Date();

    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        // 1. Lock the target invoice row to serialize concurrent issuance attempts (fail-closed)
        await lockAccountingRowForUpdate(tx, 'Invoice', actor.companyId, id);

      const invoice = await tx.invoice.findUnique({
        where: { id },
        include: {
          customer: true,
          lines: true,
        },
      });

      if (!invoice || invoice.companyId !== actor.companyId) {
        const err = new Error('Invoice not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      // 2. Reject issuing a VOID invoice explicitly with HTTP 400 (Approved Decision #6)
      if (invoice.status === 'VOID') {
        const err = new Error(
          `Cannot issue void invoice ${invoice.invoiceNumber}. Void invoices cannot be re-issued.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 3. Idempotency: If already issued/partially paid/paid, return cleanly without creating another journal
      if (
        invoice.status === 'ISSUED' ||
        invoice.status === 'PARTIALLY_PAID' ||
        invoice.status === 'PAID'
      ) {
        return;
      }

      if (invoice.status !== 'DRAFT') {
        const err = new Error(
          `Only draft invoices can be issued. Current status: ${invoice.status}.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 4. Resolve mappings inside the same transaction
      const mappings = await this.resolveAccountMappings(
        actor.companyId,
        invoice.customer?.receivableLedgerId,
        req,
        tx
      );

      const subtotalAfterDiscount = AccountingMath.from(invoice.subtotal).minus(
        AccountingMath.from(invoice.discountTotal)
      );
      const taxTotal = AccountingMath.from(invoice.taxTotal);
      const total = AccountingMath.from(invoice.total);

      if (!AccountingMath.gt(total, 0)) {
        const err = new Error('Cannot issue an invoice with a zero or negative total.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (taxTotal.greaterThan(0) && !mappings.taxPayableLedgerId) {
        const err = new Error(
          'Configuration required: Tax Payable ledger mapping is missing for an invoice with configured taxes.'
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // Build balanced double-entry posting lines
      // Debit: Accounts Receivable (total)
      // Credit: Revenue (subtotal after discount)
      // Credit (optional): Tax Payable (taxTotal)
      const journalLines: Array<{
        ledgerId: string;
        debit: string;
        credit: string;
        description: string;
      }> = [
        {
          ledgerId: mappings.receivablesLedgerId,
          debit: AccountingMath.format(total),
          credit: '0.0000',
          description: `Invoice ${invoice.invoiceNumber} - ${invoice.customerName}`,
        },
        {
          ledgerId: mappings.revenueLedgerId,
          debit: '0.0000',
          credit: AccountingMath.format(subtotalAfterDiscount),
          description: `Revenue: Invoice ${invoice.invoiceNumber}`,
        },
      ];

      if (taxTotal.greaterThan(0) && mappings.taxPayableLedgerId) {
        journalLines.push({
          ledgerId: mappings.taxPayableLedgerId,
          debit: '0.0000',
          credit: AccountingMath.format(taxTotal),
          description: `Tax Payable: Invoice ${invoice.invoiceNumber}`,
        });
      }

      // 5. Create and post Journal Voucher INSIDE THE SAME TRANSACTION (tx!)
      //    with deterministic idempotency key INVOICE_ISSUE:<invoice.id>
      const journal = await JournalService.createJournal(
        actor,
        {
          entryDate: invoice.invoiceDate.toISOString().split('T')[0],
          reference: invoice.invoiceNumber,
          narration: `Sales Invoice ${invoice.invoiceNumber} for ${invoice.customerName}`,
          idempotencyKey: `INVOICE_ISSUE:${invoice.id}`,
          lines: journalLines,
          autoPost: true,
        },
        correlationId,
        tx,
        createTrustedInternalJournalContext('BILLING')
      );

      // 6. Conditional atomic DRAFT -> ISSUED transition
      const updated = await tx.invoice.updateMany({
        where: {
          id,
          companyId: actor.companyId,
          status: 'DRAFT',
        },
        data: {
          status: 'ISSUED',
          journalEntryId: journal.id,
          issuedAt: now,
          issuedByUserId: actorUserId,
        },
      });

      if (updated.count !== 1) {
        const err = new Error('Invoice was already issued or modified by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 7. Capture immutable branding & print-layout snapshot at moment of issuance
      await BrandingAssetService.captureDocumentSnapshot(actor.companyId, 'INVOICE', id, tx);

      // 8. Atomic audit logging inside the SAME transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'INVOICE_ISSUE',
          entity: 'Invoice',
          entityId: id,
          correlationId,
          details: {
            invoiceNumber: invoice.invoiceNumber,
            total: AccountingMath.format(total),
            journalEntryId: journal.id,
          },
        },
        tx
      );
      })
    );

    return this.getInvoiceById(actor.companyId, id);
  }

  /**
   * Voids an issued/draft invoice atomically: locks invoice row, checks fresh amountPaid and
   * active POSTED receipt allocations, transitions conditionally to VOID, reverses accounting
   * journal inside the same transaction, and records audit trail inside the same transaction.
   */
  static async voidInvoice(
    actor: AuthUser,
    id: string,
    reason: string,
    correlationId?: string
  ): Promise<InvoiceItem> {
    let canApproveInvoice = false;
    try {
      canApproveInvoice = await PermissionService.hasPermission(
        actor.companyId,
        actor.role,
        'INVOICE',
        'APPROVE'
      );
    } catch {
      canApproveInvoice = false;
    }

    if (!canApproveInvoice) {
      const err = new Error(
        'Forbidden: INVOICE:APPROVE permission is required to void invoices.'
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
        // 1. Lock the target invoice row inside the transaction (fail-closed)
      await lockAccountingRowForUpdate(tx, 'Invoice', actor.companyId, id);

      const invoice = await tx.invoice.findUnique({
        where: { id },
      });

      if (!invoice || invoice.companyId !== actor.companyId) {
        const err = new Error('Invoice not found in this company.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (invoice.status === 'VOID') {
        const err = new Error('Invoice is already void.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      // 2. Verify zero paid amount AND zero active POSTED receipt allocations under lock
      if (AccountingMath.gt(invoice.amountPaid, 0)) {
        const err = new Error(
          `Cannot void invoice with existing payments (Paid: ${invoice.currency} ${AccountingMath.format(invoice.amountPaid)}). Void all related customer receipts first.`
        );
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      if (typeof tx.receiptAllocation?.count === 'function') {
        const activeAllocations = await tx.receiptAllocation.count({
          where: {
            companyId: actor.companyId,
            invoiceId: id,
            receipt: { status: 'POSTED' },
          },
        });
        if (activeAllocations > 0) {
          const err = new Error(
            'Cannot void invoice with active posted receipt allocations. Void all related customer receipts first.'
          );
          (err as { statusCode?: number }).statusCode = 400;
          throw err;
        }
      }

      // 3. Conditional atomic status -> VOID transition
      const voidResult = await tx.invoice.updateMany({
        where: {
          id,
          companyId: actor.companyId,
          status: invoice.status,
        },
        data: {
          status: 'VOID',
          voidedAt: now,
          voidedByUserId: actorUserId,
          voidReason: trimmedReason,
        },
      });

      if (voidResult.count !== 1) {
        const err = new Error('Invoice was already voided or modified by another request.');
        (err as { statusCode?: number }).statusCode = 409;
        throw err;
      }

      // 4. Reverse journal voucher inside the SAME transaction if it was posted
      if (invoice.journalEntryId) {
        await JournalService.reverseJournal(
          actor,
          invoice.journalEntryId,
          `Invoice ${invoice.invoiceNumber} voided: ${trimmedReason}`,
          correlationId,
          tx,
          createTrustedInternalJournalContext('BILLING')
        );
      }

      // 5. Write audit log inside the SAME transaction
      await AuditService.log(
        {
          companyId: actor.companyId,
          userId: actorUserId,
          action: 'INVOICE_VOID',
          entity: 'Invoice',
          entityId: id,
          correlationId,
          details: { invoiceNumber: invoice.invoiceNumber, reason: trimmedReason },
        },
        tx
      );
      })
    );

    return this.getInvoiceById(actor.companyId, id);
  }
}
