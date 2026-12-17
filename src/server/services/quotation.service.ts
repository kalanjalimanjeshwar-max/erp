import { prisma } from '../db/client.js';
import {
  AuthUser,
  QuotationItem,
  QuotationStatus,
  CreateQuotationRequest,
  UpdateQuotationRequest,
} from '../../shared/types.js';
import { AccountingMath, Decimal } from '../accounting/decimal-math.js';
import { parseCalendarDate } from '../accounting/calendar-date.js';
import { AuditService } from './audit.service.js';
import { CompanyService } from './company.service.js';
import { DocumentSequenceService } from './document-sequence.service.js';
import { BrandingAssetService } from './branding-asset.service.js';
import {
  isPgUniqueViolation,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../db/tx-safety.js';

const VALID_QUOTATION_STATUSES = new Set<QuotationStatus>([
  'DRAFT',
  'SENT',
  'ACCEPTED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
]);

/**
 * Approved Batch 7 quotation lifecycle transition map (Q1 Option A, Q2 Option A, Q5 Option A):
 * - Converted quotations are permanently immutable and rejected before consulting this map.
 * - Soft-deleted quotations return 404 before consulting this map.
 * - SENT -> DRAFT is permitted for correction under QUOTATION:EDIT (Q2 Option A).
 * - REJECTED, EXPIRED, CANCELLED are terminal states.
 */
const ALLOWED_STATUS_TRANSITIONS: Record<QuotationStatus, ReadonlySet<QuotationStatus>> = {
  DRAFT: new Set<QuotationStatus>(['SENT', 'CANCELLED']),
  SENT: new Set<QuotationStatus>(['DRAFT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED']),
  ACCEPTED: new Set<QuotationStatus>(['EXPIRED', 'CANCELLED']),
  REJECTED: new Set<QuotationStatus>([]),
  EXPIRED: new Set<QuotationStatus>([]),
  CANCELLED: new Set<QuotationStatus>([]),
};

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_CUSTOMER_TAX_ID_LENGTH = 64;

function createHttpError(message: string, statusCode: number): Error {
  const err = new Error(message);
  (err as { statusCode?: number }).statusCode = statusCode;
  return err;
}

function parseStrictDecimal(
  raw: unknown,
  fieldName: string,
  options: { allowEmptyZero?: boolean; gtZero?: boolean; min?: number; max?: number } = {}
): Decimal {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    if (options.allowEmptyZero) {
      return new Decimal(0);
    }
    throw createHttpError(`${fieldName} is required and must be a valid number.`, 400);
  }

  if (typeof raw === 'boolean' || typeof raw === 'object') {
    if (!(raw instanceof Decimal)) {
      throw createHttpError(`${fieldName} must be a valid finite number.`, 400);
    }
  }

  let parsed: Decimal;
  try {
    const normalized = typeof raw === 'string' ? raw.trim() : raw;
    parsed = normalized instanceof Decimal ? normalized : new Decimal(normalized as string | number);
  } catch {
    throw createHttpError(`${fieldName} must be a valid finite number.`, 400);
  }

  if (!parsed.isFinite()) {
    throw createHttpError(`${fieldName} must be a valid finite number.`, 400);
  }

  if (options.gtZero && parsed.lessThanOrEqualTo(0)) {
    throw createHttpError(`${fieldName} must be greater than zero.`, 400);
  }

  if (options.min !== undefined && parsed.lessThan(options.min)) {
    throw createHttpError(`${fieldName} cannot be negative.`, 400);
  }

  if (options.max !== undefined && parsed.greaterThan(options.max)) {
    throw createHttpError(`${fieldName} cannot exceed ${options.max}.`, 400);
  }

  return parsed;
}

function normalizeOptionalIdempotencyKey(raw?: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw createHttpError('Idempotency key must be a string.', 400);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw createHttpError('Idempotency key cannot be empty.', 400);
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw createHttpError(
      `Idempotency key cannot exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
      400
    );
  }
  return trimmed;
}

function normalizeOptionalCustomerTaxId(raw?: string | null): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > MAX_CUSTOMER_TAX_ID_LENGTH) {
    throw createHttpError(
      `Customer Tax ID / GSTIN cannot exceed ${MAX_CUSTOMER_TAX_ID_LENGTH} characters.`,
      400
    );
  }
  return trimmed;
}

interface ParsedQuotationLine {
  lineNumber: number;
  itemDescription: string;
  quantity: Decimal;
  unitPrice: Decimal;
  discountAmount: Decimal;
  taxRate: Decimal;
  taxAmount: Decimal;
  lineTotal: Decimal;
}

function parseAndComputeQuotationLines(
  rawLines: Array<{
    itemDescription: string;
    quantity: string | number;
    unitPrice: string | number;
    discountAmount?: string | number;
    taxRate?: string | number;
  }>
): {
  parsedLines: ParsedQuotationLine[];
  subtotal: Decimal;
  discountTotal: Decimal;
  taxTotal: Decimal;
  total: Decimal;
} {
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw createHttpError('Quotation must contain at least one line item.', 400);
  }

  let subtotal = new Decimal(0);
  let discountTotal = new Decimal(0);
  let taxTotal = new Decimal(0);
  const parsedLines: ParsedQuotationLine[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line || typeof line.itemDescription !== 'string' || !line.itemDescription.trim()) {
      throw createHttpError(`Line ${i + 1} must have a description.`, 400);
    }

    const qty = parseStrictDecimal(line.quantity, `Line ${i + 1} quantity`, { gtZero: true })
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const price = parseStrictDecimal(line.unitPrice, `Line ${i + 1} unit price`, { min: 0 })
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const discount = parseStrictDecimal(line.discountAmount, `Line ${i + 1} discount`, {
      allowEmptyZero: true,
      min: 0,
    }).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const taxRate = parseStrictDecimal(line.taxRate, `Line ${i + 1} tax rate`, {
      allowEmptyZero: true,
      min: 0,
      max: 100,
    }).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    const baseAmount = qty.times(price).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (discount.greaterThan(baseAmount)) {
      throw createHttpError(`Line ${i + 1} discount exceeds line item base total.`, 400);
    }

    const afterDiscount = baseAmount.minus(discount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const taxAmount = afterDiscount
      .times(taxRate)
      .dividedBy(100)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const lineTotal = afterDiscount.plus(taxAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    subtotal = subtotal.plus(baseAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    discountTotal = discountTotal.plus(discount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    taxTotal = taxTotal.plus(taxAmount).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    parsedLines.push({
      lineNumber: i + 1,
      itemDescription: line.itemDescription.trim(),
      quantity: qty,
      unitPrice: price,
      discountAmount: discount,
      taxRate,
      taxAmount,
      lineTotal,
    });
  }

  const total = subtotal.minus(discountTotal).plus(taxTotal).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

  return { parsedLines, subtotal, discountTotal, taxTotal, total };
}

function formatDateOnly(date: Date | string): string {
  if (date instanceof Date) {
    return date.toISOString().split('T')[0];
  }
  return String(date).split('T')[0];
}

export class QuotationService {
  /**
   * Validates that a referenced customerId belongs to the actor's company and is active.
   * Never discloses cross-tenant customer existence or taxId.
   */
  private static async resolveValidatedCustomer(
    db: any,
    companyId: string,
    customerId: string | null | undefined
  ): Promise<{
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    address: string | null;
    taxId: string | null;
    isActive: boolean;
  } | null> {
    if (!customerId) {
      return null;
    }

    const normalizedId = customerId.trim();
    if (!normalizedId) {
      return null;
    }

    const customer = await db.customer.findUnique({
      where: { id: normalizedId },
      select: {
        id: true,
        companyId: true,
        name: true,
        email: true,
        phone: true,
        address: true,
        taxId: true,
        isActive: true,
      },
    });

    if (!customer || customer.companyId !== companyId) {
      throw createHttpError('Customer not found in this company.', 404);
    }

    if (customer.isActive === false) {
      throw createHttpError('Selected customer is inactive and cannot be used on a quotation.', 400);
    }

    return customer;
  }

  /**
   * Lists non-deleted quotations for the company with filtering.
   * Soft-deleted quotations (`deletedAt !== null`) are strictly excluded.
   */
  static async listQuotations(
    companyId: string,
    filters?: {
      status?: QuotationStatus;
      customerId?: string;
      search?: string;
      fromDate?: string;
      toDate?: string;
    }
  ): Promise<QuotationItem[]> {
    const where: {
      companyId: string;
      deletedAt: null;
      status?: QuotationStatus;
      customerId?: string;
      quotationDate?: { gte?: Date; lte?: Date };
      OR?: Array<{
        quotationNumber?: { contains: string; mode: 'insensitive' };
        customerName?: { contains: string; mode: 'insensitive' };
      }>;
    } = { companyId, deletedAt: null };

    if (filters?.status) {
      if (!VALID_QUOTATION_STATUSES.has(filters.status)) {
        throw createHttpError(`Invalid quotation status filter: ${String(filters.status)}.`, 400);
      }
      where.status = filters.status;
    }

    if (filters?.customerId) where.customerId = filters.customerId;

    if (filters?.fromDate || filters?.toDate) {
      where.quotationDate = {};
      if (filters.fromDate) {
        where.quotationDate.gte = parseCalendarDate(filters.fromDate, 'fromDate').startOfDayUtc;
      }
      if (filters.toDate) {
        where.quotationDate.lte = parseCalendarDate(filters.toDate, 'toDate').startOfDayUtc;
      }
      if (
        where.quotationDate.gte &&
        where.quotationDate.lte &&
        where.quotationDate.gte > where.quotationDate.lte
      ) {
        throw createHttpError('fromDate cannot be later than toDate.', 400);
      }
    }

    if (filters?.search && filters.search.trim()) {
      const term = filters.search.trim();
      where.OR = [
        { quotationNumber: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
      ];
    }

    const quotations = await prisma.quotation.findMany({
      where,
      orderBy: [{ quotationDate: 'desc' }, { quotationNumber: 'desc' }],
      include: {
        createdByUser: { select: { fullName: true } },
        customer: { select: { taxId: true } },
        lines: { orderBy: { lineNumber: 'asc' } },
      },
    });

    return quotations.map((q) => {
      const persistedTaxId = (q as { customerTaxId?: string | null }).customerTaxId;
      const linkedTaxId = (q as { customer?: { taxId?: string | null } | null }).customer?.taxId;
      return {
        id: q.id,
        companyId: q.companyId,
        quotationNumber: q.quotationNumber,
        customerId: q.customerId,
        customerName: q.customerName,
        customerEmail: q.customerEmail,
        customerPhone: q.customerPhone,
        customerAddress: q.customerAddress,
        customerTaxId: persistedTaxId || linkedTaxId || null,
        quotationDate: formatDateOnly(q.quotationDate),
        validUntilDate: formatDateOnly(q.validUntilDate),
        status: q.status,
        currency: q.currency,
        subtotal: AccountingMath.format(q.subtotal),
        discountTotal: AccountingMath.format(q.discountTotal),
        taxTotal: AccountingMath.format(q.taxTotal),
        total: AccountingMath.format(q.total),
        notes: q.notes,
        terms: q.terms,
        documentTitle: q.documentTitle,
        convertedToInvoiceId: q.convertedToInvoiceId,
        createdByUserName: q.createdByUser?.fullName || null,
        createdAt: q.createdAt.toISOString(),
        lines: q.lines.map((l) => ({
          id: l.id,
          lineNumber: l.lineNumber,
          itemDescription: l.itemDescription,
          quantity: AccountingMath.format(l.quantity),
          unitPrice: AccountingMath.format(l.unitPrice),
          discountAmount: AccountingMath.format(l.discountAmount),
          taxRate: AccountingMath.format(l.taxRate),
          taxAmount: AccountingMath.format(l.taxAmount),
          lineTotal: AccountingMath.format(l.lineTotal),
        })),
      };
    });
  }

  /**
   * Retrieves single non-deleted quotation by ID.
   * Returns 404 for nonexistent, cross-tenant, or soft-deleted quotations.
   */
  static async getQuotationById(companyId: string, id: string): Promise<QuotationItem> {
    const q = await prisma.quotation.findUnique({
      where: { id },
      include: {
        createdByUser: { select: { fullName: true } },
        customer: { select: { taxId: true } },
        lines: { orderBy: { lineNumber: 'asc' } },
      },
    });

    if (!q || q.companyId !== companyId || (q as { deletedAt?: Date | null }).deletedAt) {
      throw createHttpError('Quotation not found in this company.', 404);
    }

    const brandingSnapshot =
      q.status !== 'DRAFT'
        ? await BrandingAssetService.getDocumentSnapshot(companyId, 'QUOTATION', id)
        : null;

    const persistedTaxId = (q as { customerTaxId?: string | null }).customerTaxId;
    const linkedTaxId = (q as { customer?: { taxId?: string | null } | null }).customer?.taxId;

    return {
      id: q.id,
      companyId: q.companyId,
      quotationNumber: q.quotationNumber,
      customerId: q.customerId,
      customerName: q.customerName,
      customerEmail: q.customerEmail,
      customerPhone: q.customerPhone,
      customerAddress: q.customerAddress,
      customerTaxId: persistedTaxId || linkedTaxId || null,
      quotationDate: formatDateOnly(q.quotationDate),
      validUntilDate: formatDateOnly(q.validUntilDate),
      status: q.status,
      currency: q.currency,
      subtotal: AccountingMath.format(q.subtotal),
      discountTotal: AccountingMath.format(q.discountTotal),
      taxTotal: AccountingMath.format(q.taxTotal),
      total: AccountingMath.format(q.total),
      notes: q.notes,
      terms: q.terms,
      documentTitle: q.documentTitle,
      convertedToInvoiceId: q.convertedToInvoiceId,
      createdByUserName: q.createdByUser?.fullName || null,
      createdAt: q.createdAt.toISOString(),
      brandingSnapshot,
      lines: q.lines.map((l) => ({
        id: l.id,
        lineNumber: l.lineNumber,
        itemDescription: l.itemDescription,
        quantity: AccountingMath.format(l.quantity),
        unitPrice: AccountingMath.format(l.unitPrice),
        discountAmount: AccountingMath.format(l.discountAmount),
        taxRate: AccountingMath.format(l.taxRate),
        taxAmount: AccountingMath.format(l.taxAmount),
        lineTotal: AccountingMath.format(l.lineTotal),
      })),
    };
  }

  /**
   * Creates a new DRAFT Quotation.
   * GUARANTEE: Strictly accounting-neutral — does NOT create journal entries, touch ledgers,
   * change customer balances, or affect inventory.
   * Supports company-scoped idempotencyKey to prevent duplicate creations on retries (Q7 Option A).
   */
  static async createQuotation(
    actor: AuthUser,
    input: CreateQuotationRequest,
    correlationId?: string,
    headerIdempotencyKey?: string | null
  ): Promise<QuotationItem> {
    if (!input.customerName || !input.customerName.trim()) {
      throw createHttpError('Customer name is required.', 400);
    }

    const qDate = parseCalendarDate(input.quotationDate, 'quotationDate');
    const vDate = parseCalendarDate(input.validUntilDate, 'validUntilDate');

    if (vDate.startOfDayUtc < qDate.startOfDayUtc) {
      throw createHttpError('Validity date cannot be earlier than quotation date.', 400);
    }

    const idempotencyKey = normalizeOptionalIdempotencyKey(
      headerIdempotencyKey !== undefined && headerIdempotencyKey !== null
        ? headerIdempotencyKey
        : input.idempotencyKey
    );

    const requestedCustomerTaxId =
      input.customerTaxId !== undefined
        ? normalizeOptionalCustomerTaxId(input.customerTaxId)
        : undefined;

    const { parsedLines, subtotal, discountTotal, taxTotal, total } =
      parseAndComputeQuotationLines(input.lines);

    const currency =
      input.currency?.trim().toUpperCase() ||
      (await CompanyService.getBaseCurrency(actor.companyId));

    try {
      const outcome = await runWithPgTransactionRetry(() =>
        prisma.$transaction(async (tx) => {
          if (idempotencyKey && typeof tx.quotation?.findFirst === 'function') {
            const existingByKey = await tx.quotation.findFirst({
              where: {
                companyId: actor.companyId,
                idempotencyKey,
              },
              select: { id: true, deletedAt: true },
            });
            if (existingByKey) {
              if (existingByKey.deletedAt) {
                throw createHttpError(
                  'A quotation created with this idempotency key has already been deleted.',
                  409
                );
              }
              return { id: existingByKey.id, replayed: true };
            }
          }

          const linkedCustomer = await this.resolveValidatedCustomer(
            tx,
            actor.companyId,
            input.customerId
          );

          const resolvedCustomerTaxId = linkedCustomer
            ? requestedCustomerTaxId !== undefined
              ? requestedCustomerTaxId || linkedCustomer.taxId || null
              : linkedCustomer.taxId || null
            : requestedCustomerTaxId ?? null;

          const seq = await DocumentSequenceService.allocateNextNumber(actor.companyId, 'QUOTATION', {
            date: qDate.startOfDayUtc,
            tx,
          });
          const quotationNumber = seq.formattedNumber;

          const q = await tx.quotation.create({
            data: {
              companyId: actor.companyId,
              quotationNumber,
              customerId: linkedCustomer ? linkedCustomer.id : null,
              customerName: input.customerName.trim(),
              customerEmail: input.customerEmail?.trim() || null,
              customerPhone: input.customerPhone?.trim() || null,
              customerAddress: input.customerAddress?.trim() || null,
              customerTaxId: resolvedCustomerTaxId,
              quotationDate: qDate.startOfDayUtc,
              validUntilDate: vDate.startOfDayUtc,
              status: 'DRAFT',
              currency,
              subtotal,
              discountTotal,
              taxTotal,
              total,
              notes: input.notes?.trim() || null,
              terms: input.terms?.trim() || null,
              documentTitle: input.documentTitle?.trim() || null,
              ...(idempotencyKey ? { idempotencyKey } : {}),
              createdByUserId: actor.userId,
            },
          });

          for (const line of parsedLines) {
            await tx.quotationLine.create({
              data: {
                quotationId: q.id,
                lineNumber: line.lineNumber,
                itemDescription: line.itemDescription,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                discountAmount: line.discountAmount,
                taxRate: line.taxRate,
                taxAmount: line.taxAmount,
                lineTotal: line.lineTotal,
              },
            });
          }

          await AuditService.log(
            {
              companyId: actor.companyId,
              userId: actor.userId,
              action: 'QUOTATION_CREATE',
              entity: 'Quotation',
              entityId: q.id,
              correlationId,
              details: {
                quotationNumber: q.quotationNumber,
                total: AccountingMath.format(total),
                ...(idempotencyKey ? { idempotencyKey } : {}),
              },
            },
            tx
          );

          return { id: q.id, replayed: false };
        })
      );

      return this.getQuotationById(actor.companyId, outcome.id);
    } catch (err: unknown) {
      if (idempotencyKey && isPgUniqueViolation(err) && typeof prisma.quotation?.findFirst === 'function') {
        const existingByKey = await prisma.quotation.findFirst({
          where: {
            companyId: actor.companyId,
            idempotencyKey,
          },
          select: { id: true, deletedAt: true },
        });
        if (existingByKey) {
          if (existingByKey.deletedAt) {
            throw createHttpError(
              'A quotation created with this idempotency key has already been deleted.',
              409
            );
          }
          return this.getQuotationById(actor.companyId, existingByKey.id);
        }
      }
      throw err;
    }
  }

  /**
   * Updates an existing unconverted, non-deleted DRAFT Quotation.
   * - Direct status mutation via PATCH payload is strictly forbidden.
   * - Converted quotations are permanently immutable.
   * - Uses transactional FOR UPDATE row locking and atomic audit logging.
   */
  static async updateQuotation(
    actor: AuthUser,
    id: string,
    input: UpdateQuotationRequest,
    correlationId?: string
  ): Promise<QuotationItem> {
    if (
      input &&
      typeof input === 'object' &&
      'status' in (input as Record<string, unknown>) &&
      (input as Record<string, unknown>).status !== undefined
    ) {
      throw createHttpError(
        'Quotation status cannot be modified via edit. Use the status transition endpoint.',
        400
      );
    }

    if (input.customerName !== undefined && !input.customerName.trim()) {
      throw createHttpError('Customer name is required.', 400);
    }

    const parsedInputQDate =
      input.quotationDate !== undefined
        ? parseCalendarDate(input.quotationDate, 'quotationDate')
        : null;
    const parsedInputVDate =
      input.validUntilDate !== undefined
        ? parseCalendarDate(input.validUntilDate, 'validUntilDate')
        : null;

    const requestedCustomerTaxId =
      input.customerTaxId !== undefined
        ? normalizeOptionalCustomerTaxId(input.customerTaxId)
        : undefined;

    const parsedLineBundle =
      input.lines !== undefined ? parseAndComputeQuotationLines(input.lines) : null;

    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockAccountingRowForUpdate(tx, 'Quotation', actor.companyId, id);

        const existing = await tx.quotation.findUnique({
          where: { id },
          include: { lines: true },
        });

        if (
          !existing ||
          existing.companyId !== actor.companyId ||
          (existing as { deletedAt?: Date | null }).deletedAt
        ) {
          throw createHttpError('Quotation not found in this company.', 404);
        }

        if (existing.convertedToInvoiceId) {
          throw createHttpError(
            'Converted quotations are permanently immutable and cannot be modified.',
            409
          );
        }

        if (existing.status !== 'DRAFT') {
          throw createHttpError(
            `Only DRAFT quotations can be modified. Current status: ${existing.status}.`,
            400
          );
        }

        const qDateUtc = parsedInputQDate
          ? parsedInputQDate.startOfDayUtc
          : existing.quotationDate;
        const vDateUtc = parsedInputVDate
          ? parsedInputVDate.startOfDayUtc
          : existing.validUntilDate;

        if (vDateUtc < qDateUtc) {
          throw createHttpError('Validity date cannot be earlier than quotation date.', 400);
        }

        const nextCustomerId =
          input.customerId !== undefined ? input.customerId : existing.customerId;
        const linkedCustomer =
          input.customerId !== undefined && nextCustomerId
            ? await this.resolveValidatedCustomer(tx, actor.companyId, nextCustomerId)
            : null;

        let nextCustomerTaxId = (existing as { customerTaxId?: string | null }).customerTaxId ?? null;
        if (linkedCustomer) {
          nextCustomerTaxId =
            requestedCustomerTaxId !== undefined
              ? requestedCustomerTaxId || linkedCustomer.taxId || null
              : linkedCustomer.taxId || null;
        } else if (input.customerId === null) {
          nextCustomerTaxId = requestedCustomerTaxId !== undefined ? requestedCustomerTaxId : null;
        } else if (requestedCustomerTaxId !== undefined) {
          nextCustomerTaxId = requestedCustomerTaxId;
        }

        let subtotal = existing.subtotal;
        let discountTotal = existing.discountTotal;
        let taxTotal = existing.taxTotal;
        let total = existing.total;

        if (parsedLineBundle) {
          await tx.quotationLine.deleteMany({ where: { quotationId: id } });

          subtotal = parsedLineBundle.subtotal;
          discountTotal = parsedLineBundle.discountTotal;
          taxTotal = parsedLineBundle.taxTotal;
          total = parsedLineBundle.total;

          for (const line of parsedLineBundle.parsedLines) {
            await tx.quotationLine.create({
              data: {
                quotationId: id,
                lineNumber: line.lineNumber,
                itemDescription: line.itemDescription,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                discountAmount: line.discountAmount,
                taxRate: line.taxRate,
                taxAmount: line.taxAmount,
                lineTotal: line.lineTotal,
              },
            });
          }
        }

        await tx.quotation.update({
          where: { id },
          data: {
            customerId: linkedCustomer
              ? linkedCustomer.id
              : input.customerId !== undefined
              ? null
              : existing.customerId,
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
            customerTaxId: nextCustomerTaxId,
            quotationDate: qDateUtc,
            validUntilDate: vDateUtc,
            subtotal,
            discountTotal,
            taxTotal,
            total,
            notes:
              input.notes !== undefined ? input.notes?.trim() || null : existing.notes,
            terms:
              input.terms !== undefined ? input.terms?.trim() || null : existing.terms,
            documentTitle:
              input.documentTitle !== undefined
                ? input.documentTitle?.trim() || null
                : existing.documentTitle,
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId,
            action: 'QUOTATION_UPDATE',
            entity: 'Quotation',
            entityId: id,
            correlationId,
            details: {
              quotationNumber: existing.quotationNumber,
              status: existing.status,
              total: AccountingMath.format(total),
            },
          },
          tx
        );
      })
    );

    return this.getQuotationById(actor.companyId, id);
  }

  /**
   * Updates status of an unconverted, non-deleted quotation according to the approved
   * Batch 7 transition matrix (Q1 Option A, Q2 Option A, Q5 Option A).
   * - Converted quotations are permanently immutable (409).
   * - Soft-deleted quotations return 404.
   * - Uses transactional FOR UPDATE row locking, branding snapshot capture, and atomic audit logging.
   */
  static async updateStatus(
    actor: AuthUser,
    id: string,
    newStatus: QuotationStatus,
    correlationId?: string
  ): Promise<QuotationItem> {
    if (!VALID_QUOTATION_STATUSES.has(newStatus)) {
      throw createHttpError(`Invalid quotation status: ${String(newStatus)}.`, 400);
    }

    await runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockAccountingRowForUpdate(tx, 'Quotation', actor.companyId, id);

        const existing = await tx.quotation.findUnique({
          where: { id },
        });

        if (
          !existing ||
          existing.companyId !== actor.companyId ||
          (existing as { deletedAt?: Date | null }).deletedAt
        ) {
          throw createHttpError('Quotation not found in this company.', 404);
        }

        if (existing.convertedToInvoiceId) {
          throw createHttpError(
            'Converted quotations are permanently immutable and cannot change status.',
            409
          );
        }

        if (existing.status === newStatus) {
          throw createHttpError(`Quotation is already in ${newStatus} status.`, 400);
        }

        const allowedTargets = ALLOWED_STATUS_TRANSITIONS[existing.status as QuotationStatus];
        if (!allowedTargets || !allowedTargets.has(newStatus)) {
          throw createHttpError(
            `Cannot transition quotation from ${existing.status} to ${newStatus}.`,
            400
          );
        }

        await tx.quotation.update({
          where: { id },
          data: { status: newStatus },
        });

        if (newStatus !== 'DRAFT') {
          await BrandingAssetService.captureDocumentSnapshot(
            actor.companyId,
            'QUOTATION',
            id,
            tx
          );
        }

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId,
            action: 'QUOTATION_STATUS_CHANGE',
            entity: 'Quotation',
            entityId: id,
            correlationId,
            details: {
              quotationNumber: existing.quotationNumber,
              previousStatus: existing.status,
              newStatus,
            },
          },
          tx
        );
      })
    );

    return this.getQuotationById(actor.companyId, id);
  }

  /**
   * Soft-deletes an unconverted, non-deleted DRAFT quotation.
   * - Never hard-deletes the database record or its lines.
   * - Preserves quotationNumber sequence permanently.
   * - Records deletedAt, deletedByUserId, and atomic AuditLog in the same transaction.
   * - Zero accounting, ledger, customer balance, or inventory side effects.
   */
  static async softDeleteQuotation(
    actor: AuthUser,
    id: string,
    correlationId?: string
  ): Promise<{ id: string; quotationNumber: string; deletedAt: string }> {
    return runWithPgTransactionRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockAccountingRowForUpdate(tx, 'Quotation', actor.companyId, id);

        const existing = await tx.quotation.findUnique({
          where: { id },
        });

        if (
          !existing ||
          existing.companyId !== actor.companyId ||
          (existing as { deletedAt?: Date | null }).deletedAt
        ) {
          throw createHttpError('Quotation not found in this company.', 404);
        }

        if (existing.convertedToInvoiceId) {
          throw createHttpError('Converted quotations cannot be deleted.', 409);
        }

        if (typeof tx.invoice?.findFirst === 'function') {
          const linkedInvoice = await tx.invoice.findFirst({
            where: { quotationId: id },
            select: { id: true },
          });
          if (linkedInvoice) {
            throw createHttpError('Converted quotations cannot be deleted.', 409);
          }
        }

        if (existing.status !== 'DRAFT') {
          throw createHttpError(
            `Only unconverted DRAFT quotations can be deleted. Current status: ${existing.status}.`,
            400
          );
        }

        const deletedAt = new Date();
        await tx.quotation.update({
          where: { id },
          data: {
            deletedAt,
            deletedByUserId: actor.userId,
          },
        });

        await AuditService.log(
          {
            companyId: actor.companyId,
            userId: actor.userId,
            action: 'QUOTATION_SOFT_DELETE',
            entity: 'Quotation',
            entityId: id,
            correlationId,
            details: {
              quotationNumber: existing.quotationNumber,
              status: existing.status,
              deletedAt: deletedAt.toISOString(),
              deletedByUserId: actor.userId,
            },
          },
          tx
        );

        return {
          id: existing.id,
          quotationNumber: existing.quotationNumber,
          deletedAt: deletedAt.toISOString(),
        };
      })
    );
  }
}

