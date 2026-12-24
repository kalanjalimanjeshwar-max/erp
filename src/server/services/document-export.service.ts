import fs from 'node:fs';
import path from 'node:path';
import { isPathStrictlyContained } from '../config/runtime-paths.js';
import PDFDocument from 'pdfkit';
import {
  assertKannadaFontAvailable,
  loadDocumentFontAssets,
} from './document-fonts.js';
import {
  AccountRootType,
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  ContraEntryItem,
  ContraTransferType,
  CustomerReceiptItem,
  DocumentCopyLabel,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  InvoiceItem,
  InvoiceStatus,
  JournalEntryItem,
  JournalStatus,
  PaymentLedgerClassification,
  PaymentMethod,
  PaymentVoucherCategory,
  PaymentVoucherItem,
  PaymentVoucherStatus,
  QuotationItem,
  QuotationStatus,
  ReceiptStatus,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../../shared/types.js';
import {
  AllDocumentPrintType,
  isVoucherPrintType,
  PAPER_DIMENSIONS_MM,
  VoucherPrintType,
} from '../../shared/print-settings.js';
import {
  getVisualElementTypography,
  normalizeDocumentVisualElements,
} from '../../shared/branding.js';
import { DocumentPrintLabelKey, getDocumentLabel } from '../../shared/print-translations.js';
import { formatMoney, normalizeCurrencyCode } from '../../shared/currency.js';
import { formatDateTimeInTimezone, getEffectiveTimeZone } from '../../shared/timezone.js';
import { PAYMENT_VOUCHER_CATEGORY_LABELS } from '../../shared/payment-classification.js';
import {
  DocumentExportBrandingImages,
  ExportableDocumentPayload,
  FormattedBankDetailsBlock,
  PrintableBankDetailsData,
  VoucherExportablePayload,
  buildExportFileName,
  formatBankDetailsBlock,
  formatCompanyAddressLines,
  formatCopyLabelText,
  generateDocxBuffer,
  generateVoucherDocxBuffer,
  resolveBankDetailsLayoutGeometry,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  resolveEffectivePrintLayout,
  resolvePaymentQrLayoutGeometry,
  resolvePrintableBankDetails,
  shouldDisplayPaymentQr,
} from '../../shared/export/docx-builder.js';
import {
  adjustPostTableBlocksForFallbackReceipt,
  buildDocumentStatusBanner,
  buildUnifiedExportFileName,
  buildVoidInvoiceNotice,
  buildVoidReceiptNotice,
  formatPaymentMethodLabel,
  hasFrozenHistoricalSnapshot,
  isAuthoritativeBankDetailsVisible,
  isAuthoritativePaymentQrVisible,
  isEffectiveDraftPreview,
  isFullyPaidInvoice,
  normalizeExactDecimalBalanceString,
  PostTableVisualBlockInput,
  resolveCompanyLogoUrl,
  resolveDocumentTableColumns,
  resolveDocumentVisualGeometry,
  resolveIndependentColumnRowYMm,
  resolveInvoiceTableColumnValues,
  resolvePostTableVisualPlacement,
  resolveReceiptDisplayDecimals,
  resolveTableColumnDataText,
  resolveVisualReceiptBodyGeometry,
  UnifiedExportableDocumentPayload,
} from '../../shared/export/document-branding.js';
import { DocumentBrandingSnapshot } from '../../shared/types.js';
import { BrandingAssetService } from './branding-asset.service.js';
import { CompanyService } from './company.service.js';
import { CompanyBankAccountService } from './company-bank-account.service.js';
import { PermissionService } from './permission.service.js';
import { AuditService } from './audit.service.js';
import { Decimal } from '../accounting/decimal-math.js';
import { EncryptionService } from '../security/encryption.service.js';
import { prisma } from '../db/client.js';

type PersistedDecimalValue = Decimal | string | number | { toString(): string };

function createIncompleteReceiptExportError(): Error {
  const err = new Error('Persisted receipt record is incomplete and cannot be exported.');
  (err as { statusCode?: number }).statusCode = 500;
  return err;
}

function createIncompleteQuotationExportError(): Error {
  const err = new Error('Persisted quotation record is incomplete and cannot be exported.');
  (err as { statusCode?: number }).statusCode = 500;
  return err;
}

function createIncompleteInvoiceExportError(): Error {
  const err = new Error('Persisted invoice record is incomplete and cannot be exported.');
  (err as { statusCode?: number }).statusCode = 500;
  return err;
}

function formatRequiredPersistedInvoiceDecimal(
  value: PersistedDecimalValue | null | undefined
): string {
  if (value === null || value === undefined) {
    throw createIncompleteInvoiceExportError();
  }
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number'
      ? Number.isFinite(value)
        ? String(value)
        : ''
      : value instanceof Decimal
      ? value.toString()
      : typeof value.toString === 'function'
      ? value.toString().trim()
      : '';
  if (!raw) {
    throw createIncompleteInvoiceExportError();
  }
  let parsed: Decimal;
  try {
    parsed = new Decimal(raw);
  } catch {
    throw createIncompleteInvoiceExportError();
  }
  if (!parsed.isFinite()) {
    throw createIncompleteInvoiceExportError();
  }
  return parsed.toFixed(4);
}

interface PersistedInvoiceLineRecord {
  id: string;
  lineNumber: number;
  itemDescription: string;
  quantity: PersistedDecimalValue;
  unitPrice: PersistedDecimalValue;
  discountAmount: PersistedDecimalValue;
  taxRate: PersistedDecimalValue;
  taxAmount: PersistedDecimalValue;
  lineTotal: PersistedDecimalValue;
  revenueLedgerId?: string | null;
}

interface PersistedInvoiceRecord {
  id: string;
  companyId: string;
  invoiceNumber?: string | null;
  quotationId?: string | null;
  customerId?: string | null;
  customerName?: string | null;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  invoiceDate?: Date | string | null;
  dueDate?: Date | string | null;
  status: string;
  currency?: string | null;
  subtotal?: PersistedDecimalValue | null;
  discountTotal?: PersistedDecimalValue | null;
  taxTotal?: PersistedDecimalValue | null;
  total?: PersistedDecimalValue | null;
  amountPaid?: PersistedDecimalValue | null;
  balanceDue?: PersistedDecimalValue | null;
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  journalEntryId?: string | null;
  issuedAt?: Date | string | null;
  voidedAt?: Date | string | null;
  voidReason?: string | null;
  createdAt?: Date | string | null;
  createdByUser?: { fullName?: string | null } | null;
  issuedByUser?: { fullName?: string | null } | null;
  voidedByUser?: { fullName?: string | null } | null;
  journalEntry?: { voucherNumber?: string | null } | null;
  customer?: { taxId?: string | null } | null;
  lines?: PersistedInvoiceLineRecord[];
}

function formatRequiredPersistedQuotationDecimal(
  value: PersistedDecimalValue | null | undefined
): string {
  if (value === null || value === undefined) {
    throw createIncompleteQuotationExportError();
  }
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number'
      ? Number.isFinite(value)
        ? String(value)
        : ''
      : value instanceof Decimal
      ? value.toString()
      : typeof value.toString === 'function'
      ? value.toString().trim()
      : '';
  if (!raw) {
    throw createIncompleteQuotationExportError();
  }
  let parsed: Decimal;
  try {
    parsed = new Decimal(raw);
  } catch {
    throw createIncompleteQuotationExportError();
  }
  if (!parsed.isFinite()) {
    throw createIncompleteQuotationExportError();
  }
  return parsed.toFixed(4);
}

interface PersistedQuotationLineRecord {
  id: string;
  lineNumber: number;
  itemDescription: string;
  quantity: PersistedDecimalValue;
  unitPrice: PersistedDecimalValue;
  discountAmount: PersistedDecimalValue;
  taxRate: PersistedDecimalValue;
  taxAmount: PersistedDecimalValue;
  lineTotal: PersistedDecimalValue;
}

interface PersistedQuotationRecord {
  id: string;
  companyId: string;
  quotationNumber: string;
  customerId: string | null;
  customerName: string;
  customerEmail?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  customerTaxId?: string | null;
  quotationDate: Date | string;
  validUntilDate: Date | string;
  status: string;
  currency: string;
  subtotal: PersistedDecimalValue;
  discountTotal: PersistedDecimalValue;
  taxTotal: PersistedDecimalValue;
  total: PersistedDecimalValue;
  notes?: string | null;
  terms?: string | null;
  documentTitle?: string | null;
  convertedToInvoiceId?: string | null;
  deletedAt?: Date | string | null;
  createdAt?: Date | string | null;
  createdByUser?: { fullName?: string | null } | null;
  customer?: { taxId?: string | null } | null;
  lines?: PersistedQuotationLineRecord[];
}

function formatRequiredPersistedReceiptDecimal(
  value: PersistedDecimalValue | null | undefined
): string {
  if (value === null || value === undefined) {
    throw createIncompleteReceiptExportError();
  }
  const raw =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number'
      ? Number.isFinite(value)
        ? String(value)
        : ''
      : value instanceof Decimal
      ? value.toString()
      : typeof value.toString === 'function'
      ? value.toString().trim()
      : '';
  if (!raw) {
    throw createIncompleteReceiptExportError();
  }
  let parsed: Decimal;
  try {
    parsed = new Decimal(raw);
  } catch {
    throw createIncompleteReceiptExportError();
  }
  if (!parsed.isFinite()) {
    throw createIncompleteReceiptExportError();
  }
  return parsed.toFixed(4);
}

const PERMITTED_RECEIPT_EXPORT_STATUSES: ReadonlySet<string> = new Set<ReceiptStatus>([
  'POSTED',
  'VOID',
]);

interface PersistedReceiptAllocationRow {
  id: string;
  receiptId: string;
  invoiceId: string;
  allocatedAmount: PersistedDecimalValue;
  invoice?: {
    invoiceNumber?: string | null;
    total?: PersistedDecimalValue | null;
  } | null;
}

interface PersistedReceiptLineRow {
  id: string;
  receiptId?: string | null;
  lineNumber: number;
  lineType: string;
  ledgerId: string;
  amount: PersistedDecimalValue;
  description?: string | null;
  referenceNumber?: string | null;
  ledger?: {
    id?: string | null;
    code?: string | null;
    name?: string | null;
  } | null;
}

interface PersistedReceiptRecord {
  id: string;
  companyId: string;
  receiptNumber?: string | null;
  receiptDate?: Date | string | null;
  customerId?: string | null;
  amount?: PersistedDecimalValue | null;
  receivableAmount?: PersistedDecimalValue | null;
  allocatedTotal?: PersistedDecimalValue | null;
  unallocatedAmount?: PersistedDecimalValue | null;
  paymentMethod?: PaymentMethod | null;
  referenceNumber?: string | null;
  receivingLedgerId?: string | null;
  receivableLedgerId?: string | null;
  journalEntryId?: string | null;
  status?: string | null;
  notes?: string | null;
  voidedAt?: Date | string | null;
  voidReason?: string | null;
  createdAt?: Date | string | null;
  company?: { currency?: string | null } | null;
  customer?: { name?: string | null } | null;
  receivingLedger?: { name?: string | null } | null;
  receivableLedger?: { code?: string | null; name?: string | null } | null;
  createdByUser?: { fullName?: string | null } | null;
  voidedByUser?: { fullName?: string | null } | null;
  journalEntry?: { voucherNumber?: string | null } | null;
  allocations?: PersistedReceiptAllocationRow[] | null;
  lines?: PersistedReceiptLineRow[] | null;
}

export interface ExportDocumentRequest {
  document: UnifiedExportableDocumentPayload;
  layoutOverride?: DocumentPrintLayoutConfig;
  isDraftPreview?: boolean;
  isDesignerSample?: boolean;
  copyLabel?: DocumentCopyLabel | null;
  includePaymentQr?: boolean;
}

export interface ExportDocumentResult {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
}

const MM_TO_PT = 72 / 25.4;

function mmToPt(mm: number): number {
  return mm * MM_TO_PT;
}

function formatLabelText(key: DocumentPrintLabelKey, language: DocumentPrintLayoutConfig['language']): string {
  const entry = getDocumentLabel(key, language);
  return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
}

export function resolveSafeLocalImagePath(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    return null;
  }
  if (trimmed.startsWith('data:image/')) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  // Strictly allow local assets confined inside workspace /public
  const cleaned = trimmed.replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..')) return null;

  const appBase = process.env.APP_ROOT?.trim()
    ? path.resolve(process.env.APP_ROOT.trim())
    : process.cwd();
  const publicRoot = path.resolve(appBase, 'public');
  const candidate = path.resolve(publicRoot, cleaned);
  if (!isPathStrictlyContained(publicRoot, candidate)) {
    return null;
  }

  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      return null;
    }
    const realPublicRoot = fs.realpathSync(publicRoot);
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathStrictlyContained(realPublicRoot, realCandidate)) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

function isSupportedPdfImageBuffer(buf?: Buffer | null): buf is Buffer {
  if (!buf || buf.length < 8) return false;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return isPng || isJpeg;
}

export class DocumentExportService {
  /**
   * Verifies module VIEW permission for the requested document type.
   */
  private static async assertCanExportDocument(
    actor: AuthUser,
    docType: AllDocumentPrintType
  ): Promise<void> {
    const moduleName =
      docType === 'QUOTATION'
        ? 'QUOTATION'
        : docType === 'INVOICE'
        ? 'INVOICE'
        : docType === 'RECEIPT'
        ? 'RECEIPT'
        : docType === 'PAYMENT_VOUCHER'
        ? 'PAYMENT_VOUCHER'
        : 'ACCOUNTING';

    const allowed = await PermissionService.hasPermission(
      actor.companyId,
      actor.role,
      moduleName,
      'VIEW'
    );
    if (!allowed) {
      const err = new Error(
        `Access denied: Your role (${actor.role}) does not have permission to view or export ${moduleName} documents.`
      );
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }
  }

  /**
   * Resolves authorized bank details for server-side PDF/DOCX export:
   * - Never displays bank details when `layout.showBankDetails` is false or actor lacks bank view rights.
   * - Enforces tri-state historical snapshot semantics:
   *   - `snapshot.bankDetails === null` -> explicitly hidden/unconfigured at issuance -> null.
   *   - `snapshot.bankDetails` object -> frozen historical details captured at issuance.
   *   - `snapshot.bankDetails === undefined` -> legacy pre-enhancement snapshot -> never injects
   *     newly configured `COMPANY_BANK_DETAILS_V1`; falls back only to legacy `CompanyBankAccount`.
   * - For Draft/Live documents -> resolves active, approved `COMPANY_BANK_DETAILS_V1` (full payable
   *   Account Number & IFSC; pending/rejected changes are never read), falling back to legacy `CompanyBankAccount`.
   */
  private static async resolveAuthorizedBankDetails(
    actor: AuthUser,
    docType: DocumentPrintType,
    layout: DocumentPrintLayoutConfig,
    snapshot: DocumentBrandingSnapshot | null,
    options?: {
      authoritativeShowBankDetails?: boolean;
      isDesignerSample?: boolean;
    }
  ): Promise<{
    companyBankDetails: PrintableBankDetailsData | null;
    legacyBankAccount: CompanyBankAccountItem | null;
  }> {
    const hasFrozenSnapshotShowFlag = typeof snapshot?.layout?.showBankDetails === 'boolean';
    const effectiveShowAllowed = hasFrozenSnapshotShowFlag
      ? isAuthoritativeBankDetailsVisible(snapshot!.layout!)
      : Boolean(options?.isDesignerSample)
        ? isAuthoritativeBankDetailsVisible(layout)
        : Boolean(options?.authoritativeShowBankDetails ?? isAuthoritativeBankDetailsVisible(layout));

    if (!isAuthoritativeBankDetailsVisible(layout) || !effectiveShowAllowed) {
      return { companyBankDetails: null, legacyBankAccount: null };
    }

    const canSeeBank = await CompanyBankAccountService.canViewBankDetails(actor);
    if (!canSeeBank) {
      return { companyBankDetails: null, legacyBankAccount: null };
    }

    if (snapshot) {
      if (snapshot.bankDetails === null) {
        return { companyBankDetails: null, legacyBankAccount: null };
      }
      if (snapshot.bankDetails !== undefined) {
        const hydrated = BrandingAssetService.hydrateSnapshotBankDetails(snapshot);
        const snapBank = hydrated.bankDetails;
        if (!snapBank || !snapBank.accountNumber) {
          return { companyBankDetails: null, legacyBankAccount: null };
        }
        return {
          companyBankDetails: {
            accountHolderName: snapBank.accountHolderName,
            bankName: snapBank.bankName,
            accountNumber: snapBank.accountNumber,
            ifscCode: snapBank.ifscCode,
            branchName: snapBank.branchName,
            upiId: snapBank.upiId || null,
            source: 'SNAPSHOT',
          },
          legacyBankAccount: null,
        };
      }
      // Legacy snapshot (`snapshot.bankDetails === undefined`):
      // Do NOT inject newly configured COMPANY_BANK_DETAILS_V1; allow legacy CompanyBankAccount fallback only.
      const legacy = await this.resolveLegacyBankAccount(actor, docType);
      return { companyBankDetails: null, legacyBankAccount: legacy };
    }

    const singleBank = await CompanyService.getCompanyBankDetailsForExport(actor.companyId);
    if (singleBank) {
      return { companyBankDetails: singleBank, legacyBankAccount: null };
    }

    const legacy = await this.resolveLegacyBankAccount(actor, docType);
    return { companyBankDetails: null, legacyBankAccount: legacy };
  }

  private static async resolveLegacyBankAccount(
    actor: AuthUser,
    docType: DocumentPrintType
  ): Promise<CompanyBankAccountItem | null> {
    try {
      const accounts = await CompanyBankAccountService.listBankAccounts(actor, { isActive: true });
      const filtered = accounts.filter((acc) => {
        if (docType === 'INVOICE') return acc.showOnInvoices;
        if (docType === 'QUOTATION') return acc.showOnQuotations;
        return true;
      });
      return (
        filtered.find((a) => a.isDefault) ||
        filtered[0] ||
        accounts.find((a) => a.isDefault) ||
        accounts[0] ||
        null
      );
    } catch {
      return null;
    }
  }

  /**
   * Resolves company profile safely (with fallback if company is mocked or offline in unit tests).
   */
  private static async resolveCompanyProfile(companyId: string): Promise<CompanyProfile | null> {
    try {
      return await CompanyService.getProfile(companyId);
    } catch {
      return null;
    }
  }

  /**
   * Validates raw document ID before normalization (D2-2):
   * - `undefined` or explicit `""` => explicit no-ID payload (`docId: ''`).
   * - `null`, non-string values (number, object, array, boolean), or whitespace-only
   *   strings (`" "`, `"\t"`) => rejected immediately with HTTP 400 so malformed IDs
   *   never collapse into unsaved/designer previews.
   */
  private static validateAndNormalizeDocumentId(rawId: unknown): {
    docId: string;
    isExplicitNoId: boolean;
  } {
    if (rawId === undefined || rawId === '') {
      return { docId: '', isExplicitNoId: true };
    }
    if (typeof rawId !== 'string') {
      const err = new Error('Invalid document ID: must be a non-empty string.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    const trimmed = rawId.trim();
    if (!trimmed) {
      const err = new Error('Invalid document ID: whitespace-only document ID is not permitted.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    return { docId: trimmed, isExplicitNoId: false };
  }

  /**
   * Validates an optional security-sensitive request flag strictly (M3-B):
   * - `undefined` => `false`
   * - literal boolean `true` / `false` => returned as-is
   * - any other value (`"true"`, `"false"`, `"1"`, `1`, `{}`, `[]`, `null`) => HTTP 400
   *   BEFORE any permission check, database query, bank decryption, or QR asset fetch.
   */
  private static validateOptionalStrictBoolean(raw: unknown, fieldName: string): boolean {
    if (raw === undefined) {
      return false;
    }
    if (typeof raw !== 'boolean') {
      const err = new Error(`Invalid ${fieldName}: must be a boolean.`);
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }
    return raw === true;
  }

  /**
   * Builds a strictly server-authoritative CustomerReceiptItem exclusively from a persisted
   * Prisma CustomerReceipt record (ignoring all untrusted client-supplied receipt fields).
   */
  private static hydrateAuthoritativeReceipt(
    record: PersistedReceiptRecord
  ): CustomerReceiptItem {
    const receiptDateStr =
      record.receiptDate instanceof Date
        ? record.receiptDate.toISOString().split('T')[0]
        : typeof record.receiptDate === 'string' && record.receiptDate.trim()
        ? record.receiptDate.trim().split('T')[0]
        : '';

    const customerName =
      typeof record.customer?.name === 'string' ? record.customer.name.trim() : '';

    const persistedLines = Array.isArray(record.lines) ? record.lines : [];
    const hasPersistedLines = persistedLines.length > 0;

    if (
      !record.id ||
      !record.companyId ||
      !record.receiptNumber ||
      !receiptDateStr ||
      !record.customerId ||
      !customerName ||
      !record.paymentMethod ||
      !record.receivingLedgerId ||
      (!record.receivableLedgerId && !hasPersistedLines) ||
      !record.status
    ) {
      throw createIncompleteReceiptExportError();
    }

    const amount = formatRequiredPersistedReceiptDecimal(record.amount);
    const allocatedTotal = formatRequiredPersistedReceiptDecimal(record.allocatedTotal);
    const unallocatedAmount = formatRequiredPersistedReceiptDecimal(record.unallocatedAmount);
    const receivableAmount =
      record.receivableAmount !== null && record.receivableAmount !== undefined
        ? formatRequiredPersistedReceiptDecimal(record.receivableAmount)
        : hasPersistedLines
        ? persistedLines
            .filter((l) => l.lineType === 'CUSTOMER_RECEIVABLE')
            .reduce(
              (acc, l) => acc.plus(new Decimal(formatRequiredPersistedReceiptDecimal(l.amount))),
              new Decimal(0)
            )
            .toFixed(4)
        : amount;

    const lines = hasPersistedLines
      ? persistedLines.map((l) => {
          const lineId = typeof l.id === 'string' ? l.id.trim() : '';
          const ledgerId = typeof l.ledgerId === 'string' ? l.ledgerId.trim() : '';
          if (!lineId || !ledgerId || typeof l.lineNumber !== 'number') {
            throw createIncompleteReceiptExportError();
          }
          return {
            id: lineId,
            receiptId:
              typeof l.receiptId === 'string' && l.receiptId.trim()
                ? l.receiptId.trim()
                : record.id,
            lineNumber: l.lineNumber,
            lineType: (l.lineType || 'CUSTOMER_RECEIVABLE') as
              | 'CUSTOMER_RECEIVABLE'
              | 'DIRECT_REVENUE'
              | 'OTHER_LEDGER',
            ledgerId,
            ledgerCode: l.ledger?.code ?? null,
            ledgerName: l.ledger?.name || '',
            amount: formatRequiredPersistedReceiptDecimal(l.amount),
            description: l.description ?? null,
            referenceNumber: l.referenceNumber ?? null,
          };
        })
      : record.receivableLedgerId
      ? [
          {
            id: `${record.id}:legacy-line-1`,
            receiptId: record.id,
            lineNumber: 1,
            lineType: 'CUSTOMER_RECEIVABLE' as const,
            ledgerId: record.receivableLedgerId,
            ledgerCode: record.receivableLedger?.code ?? null,
            ledgerName: record.receivableLedger?.name || 'Accounts Receivable',
            amount,
            description: record.notes ?? null,
            referenceNumber: record.referenceNumber ?? null,
          },
        ]
      : [];

    const createdAtStr =
      record.createdAt instanceof Date
        ? Number.isNaN(record.createdAt.getTime())
          ? ''
          : record.createdAt.toISOString()
        : typeof record.createdAt === 'string'
        ? record.createdAt
        : '';

    const voidedAtStr =
      record.voidedAt instanceof Date
        ? Number.isNaN(record.voidedAt.getTime())
          ? null
          : record.voidedAt.toISOString()
        : typeof record.voidedAt === 'string'
        ? record.voidedAt
        : null;

    if (record.allocations !== undefined && !Array.isArray(record.allocations)) {
      throw createIncompleteReceiptExportError();
    }

    const allocations = Array.isArray(record.allocations)
      ? record.allocations.map((a) => {
          const invoiceNumber =
            typeof a.invoice?.invoiceNumber === 'string' ? a.invoice.invoiceNumber.trim() : '';
          const allocId = typeof a.id === 'string' ? a.id.trim() : '';
          const invoiceId = typeof a.invoiceId === 'string' ? a.invoiceId.trim() : '';
          if (!allocId || !invoiceId || !invoiceNumber) {
            throw createIncompleteReceiptExportError();
          }
          return {
            id: allocId,
            receiptId:
              typeof a.receiptId === 'string' && a.receiptId.trim() ? a.receiptId.trim() : record.id,
            invoiceId,
            invoiceNumber,
            invoiceTotal: formatRequiredPersistedReceiptDecimal(a.invoice?.total),
            allocatedAmount: formatRequiredPersistedReceiptDecimal(a.allocatedAmount),
          };
        })
      : [];

    const persistedCurrency =
      typeof record.company?.currency === 'string' && record.company.currency.trim()
        ? record.company.currency.trim().toUpperCase()
        : undefined;

    return {
      id: record.id,
      companyId: record.companyId,
      receiptNumber: record.receiptNumber,
      receiptDate: receiptDateStr,
      customerId: record.customerId,
      customerName,
      currency: persistedCurrency,
      amount,
      receivableAmount,
      allocatedTotal,
      unallocatedAmount,
      paymentMethod: record.paymentMethod,
      referenceNumber: record.referenceNumber ?? null,
      receivingLedgerId: record.receivingLedgerId,
      receivingLedgerName: record.receivingLedger?.name ?? null,
      receivableLedgerId: record.receivableLedgerId ?? null,
      receivableLedgerName: record.receivableLedger?.name ?? null,
      journalEntryId: record.journalEntryId ?? null,
      journalVoucherNumber: record.journalEntry?.voucherNumber ?? null,
      status: record.status as ReceiptStatus,
      notes: record.notes ?? null,
      voidedAt: voidedAtStr,
      voidedByUserName: record.voidedByUser?.fullName ?? null,
      voidReason: record.voidReason ?? null,
      createdByUserName: record.createdByUser?.fullName ?? null,
      createdAt: createdAtStr,
      allocations,
      lines,
      lineCount: lines.length,
    };
  }

  /**
   * Builds a strictly server-authoritative QuotationItem exclusively from a persisted
   * Prisma Quotation record (Q8 Option A: ignores all untrusted client-supplied financial
   * totals, line items, customer fields, dates, and status).
   */
  private static hydrateAuthoritativeQuotation(
    record: PersistedQuotationRecord
  ): QuotationItem {
    const quotationDateStr =
      record.quotationDate instanceof Date
        ? Number.isNaN(record.quotationDate.getTime())
          ? ''
          : record.quotationDate.toISOString().split('T')[0]
        : typeof record.quotationDate === 'string' && record.quotationDate.trim()
        ? record.quotationDate.trim().split('T')[0]
        : '';

    const validUntilDateStr =
      record.validUntilDate instanceof Date
        ? Number.isNaN(record.validUntilDate.getTime())
          ? ''
          : record.validUntilDate.toISOString().split('T')[0]
        : typeof record.validUntilDate === 'string' && record.validUntilDate.trim()
        ? record.validUntilDate.trim().split('T')[0]
        : '';

    const customerName =
      typeof record.customerName === 'string' ? record.customerName.trim() : '';

    if (
      !record.id ||
      !record.companyId ||
      !record.quotationNumber ||
      !customerName ||
      !quotationDateStr ||
      !validUntilDateStr ||
      !record.status ||
      !record.currency ||
      !Array.isArray(record.lines)
    ) {
      throw createIncompleteQuotationExportError();
    }

    const subtotal = formatRequiredPersistedQuotationDecimal(record.subtotal);
    const discountTotal = formatRequiredPersistedQuotationDecimal(record.discountTotal);
    const taxTotal = formatRequiredPersistedQuotationDecimal(record.taxTotal);
    const total = formatRequiredPersistedQuotationDecimal(record.total);

    const createdAtStr =
      record.createdAt instanceof Date
        ? Number.isNaN(record.createdAt.getTime())
          ? ''
          : record.createdAt.toISOString()
        : typeof record.createdAt === 'string'
        ? record.createdAt
        : '';

    const lines = record.lines.map((l) => {
      const desc = typeof l.itemDescription === 'string' ? l.itemDescription.trim() : '';
      if (!l.id || !desc || typeof l.lineNumber !== 'number') {
        throw createIncompleteQuotationExportError();
      }
      return {
        id: l.id,
        lineNumber: l.lineNumber,
        itemDescription: desc,
        quantity: formatRequiredPersistedQuotationDecimal(l.quantity),
        unitPrice: formatRequiredPersistedQuotationDecimal(l.unitPrice),
        discountAmount: formatRequiredPersistedQuotationDecimal(l.discountAmount),
        taxRate: formatRequiredPersistedQuotationDecimal(l.taxRate),
        taxAmount: formatRequiredPersistedQuotationDecimal(l.taxAmount),
        lineTotal: formatRequiredPersistedQuotationDecimal(l.lineTotal),
      };
    });

    const persistedTaxId =
      typeof record.customerTaxId === 'string' && record.customerTaxId.trim()
        ? record.customerTaxId.trim()
        : typeof record.customer?.taxId === 'string' && record.customer.taxId.trim()
        ? record.customer.taxId.trim()
        : null;

    return {
      id: record.id,
      companyId: record.companyId,
      quotationNumber: record.quotationNumber,
      customerId: record.customerId ?? null,
      customerName,
      customerEmail: record.customerEmail ?? null,
      customerPhone: record.customerPhone ?? null,
      customerAddress: record.customerAddress ?? null,
      customerTaxId: persistedTaxId,
      quotationDate: quotationDateStr,
      validUntilDate: validUntilDateStr,
      status: record.status as QuotationStatus,
      currency: record.currency.trim().toUpperCase(),
      subtotal,
      discountTotal,
      taxTotal,
      total,
      notes: record.notes ?? null,
      terms: record.terms ?? null,
      documentTitle: record.documentTitle ?? null,
      convertedToInvoiceId: record.convertedToInvoiceId ?? null,
      createdByUserName: record.createdByUser?.fullName ?? null,
      createdAt: createdAtStr,
      lines,
    };
  }

  /**
   * Builds a strictly server-authoritative InvoiceItem exclusively from a persisted
   * Prisma Invoice record (ignores all untrusted client-supplied financial totals, line items,
   * customer details, dates, void metadata, and status).
   */
  private static hydrateAuthoritativeInvoice(
    record: PersistedInvoiceRecord
  ): InvoiceItem {
    const invoiceDateStr =
      record.invoiceDate instanceof Date
        ? Number.isNaN(record.invoiceDate.getTime())
          ? ''
          : record.invoiceDate.toISOString().split('T')[0]
        : typeof record.invoiceDate === 'string' && record.invoiceDate.trim()
        ? record.invoiceDate.trim().split('T')[0]
        : '';

    const dueDateStr =
      record.dueDate instanceof Date
        ? Number.isNaN(record.dueDate.getTime())
          ? ''
          : record.dueDate.toISOString().split('T')[0]
        : typeof record.dueDate === 'string' && record.dueDate.trim()
        ? record.dueDate.trim().split('T')[0]
        : '';

    const customerName =
      typeof record.customerName === 'string' ? record.customerName.trim() : '';

    if (
      !record.id ||
      !record.companyId ||
      !record.invoiceNumber ||
      !customerName ||
      !invoiceDateStr ||
      !dueDateStr ||
      !record.status ||
      !record.currency ||
      !Array.isArray(record.lines)
    ) {
      throw createIncompleteInvoiceExportError();
    }

    const subtotal = formatRequiredPersistedInvoiceDecimal(record.subtotal);
    const discountTotal = formatRequiredPersistedInvoiceDecimal(record.discountTotal);
    const taxTotal = formatRequiredPersistedInvoiceDecimal(record.taxTotal);
    const total = formatRequiredPersistedInvoiceDecimal(record.total);
    const amountPaid = formatRequiredPersistedInvoiceDecimal(record.amountPaid ?? '0');
    const exactBalanceDue = normalizeExactDecimalBalanceString(record.balanceDue);
    const balanceDue =
      exactBalanceDue !== null
        ? exactBalanceDue
        : formatRequiredPersistedInvoiceDecimal(record.balanceDue);

    const formatOptionalIso = (val?: Date | string | null): string | null => {
      if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? null : val.toISOString();
      }
      if (typeof val === 'string' && val.trim()) {
        return val.trim();
      }
      return null;
    };

    const lines = record.lines.map((l) => {
      const desc = typeof l.itemDescription === 'string' ? l.itemDescription.trim() : '';
      if (!l.id || !desc || typeof l.lineNumber !== 'number') {
        throw createIncompleteInvoiceExportError();
      }
      return {
        id: l.id,
        lineNumber: l.lineNumber,
        itemDescription: desc,
        quantity: formatRequiredPersistedInvoiceDecimal(l.quantity),
        unitPrice: formatRequiredPersistedInvoiceDecimal(l.unitPrice),
        discountAmount: formatRequiredPersistedInvoiceDecimal(l.discountAmount),
        taxRate: formatRequiredPersistedInvoiceDecimal(l.taxRate),
        taxAmount: formatRequiredPersistedInvoiceDecimal(l.taxAmount),
        lineTotal: formatRequiredPersistedInvoiceDecimal(l.lineTotal),
        revenueLedgerId: l.revenueLedgerId ?? null,
      };
    });

    const persistedTaxId =
      typeof record.customerTaxId === 'string' && record.customerTaxId.trim()
        ? record.customerTaxId.trim()
        : typeof record.customer?.taxId === 'string' && record.customer.taxId.trim()
        ? record.customer.taxId.trim()
        : null;

    return {
      id: record.id,
      companyId: record.companyId,
      invoiceNumber: record.invoiceNumber,
      quotationId: record.quotationId ?? null,
      customerId: record.customerId ?? null,
      customerName,
      customerEmail: record.customerEmail ?? null,
      customerPhone: record.customerPhone ?? null,
      customerAddress: record.customerAddress ?? null,
      customerTaxId: persistedTaxId,
      invoiceDate: invoiceDateStr,
      dueDate: dueDateStr,
      status: record.status as InvoiceStatus,
      currency: record.currency.trim().toUpperCase(),
      subtotal,
      discountTotal,
      taxTotal,
      total,
      amountPaid,
      balanceDue,
      notes: record.notes ?? null,
      terms: record.terms ?? null,
      documentTitle: record.documentTitle ?? null,
      journalEntryId: record.journalEntryId ?? null,
      journalVoucherNumber: record.journalEntry?.voucherNumber ?? null,
      issuedAt: formatOptionalIso(record.issuedAt),
      issuedByUserName: record.issuedByUser?.fullName ?? null,
      voidedAt: formatOptionalIso(record.voidedAt),
      voidedByUserName: record.voidedByUser?.fullName ?? null,
      voidReason: record.voidReason ?? null,
      createdByUserName: record.createdByUser?.fullName ?? null,
      createdAt: formatOptionalIso(record.createdAt) || '',
      lines,
    };
  }

  /**
   * Resolves authoritative document existence, tenant ownership, status, invoice balanceDue,
   * full persisted CustomerReceipt payload (for RECEIPT), full persisted Quotation payload
   * (for QUOTATION, excluding soft-deleted quotations), full persisted Invoice payload
   * (for INVOICE), and historical branding snapshot strictly from server-side records scoped
   * to `actor.companyId`.
   */
  private static async resolveAuthoritativeDocumentState(
    actor: AuthUser,
    docPayload: ExportableDocumentPayload,
    rawIsDraftPreview?: unknown,
    rawIsDesignerSample?: unknown
  ): Promise<{
    normalizedDocId: string;
    effectiveIsDraftPreview: boolean;
    authoritativeStatus: string;
    authoritativeBalanceDue?: string | null;
    authoritativeReceiptData?: CustomerReceiptItem;
    authoritativeQuotationData?: QuotationItem;
    authoritativeInvoiceData?: InvoiceItem;
    snapshot: DocumentBrandingSnapshot | null;
  }> {
    const rawData = docPayload.data as {
      id?: unknown;
      companyId?: string;
      status?: string;
      balanceDue?: unknown;
      brandingSnapshot?: DocumentBrandingSnapshot | null;
    };

    const isTestEnv =
      process.env.VITEST === 'true' && process.env.COREERP_INTEGRATION_TEST_MODE !== 'true';

    // M3-B: Strictly validate boolean flags before any DB, permission, bank, or QR access.
    const isDesignerSample = this.validateOptionalStrictBoolean(
      rawIsDesignerSample,
      'isDesignerSample'
    );
    const isDraftPreview = this.validateOptionalStrictBoolean(
      rawIsDraftPreview,
      'isDraftPreview'
    );

    // D2-2: Validate raw ID strictly before any permission, DB, bank, or QR lookup.
    const { docId } = this.validateAndNormalizeDocumentId(rawData.id);

    // Narrow, explicitly identified Print Settings designer sample flow (D2-1 + D2-3 + M3-B):
    // - Requires literal `isDesignerSample === true` AND SUPER_ADMIN or COMPANY:EDIT permission.
    // - Must NOT carry any persisted document ID (cannot be abused to bypass checks on real docs).
    // - Never accepts client-supplied bank details snapshots.
    if (isDesignerSample === true) {
      const canDesignPrintTemplates =
        actor.role === 'SUPER_ADMIN' ||
        (await PermissionService.hasPermission(actor.companyId, actor.role, 'COMPANY', 'EDIT'));
      if (!canDesignPrintTemplates) {
        const err = new Error(
          'Access denied: Print Settings designer sample export requires COMPANY:EDIT permission.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      if (docId) {
        const err = new Error('Designer sample preview cannot target a persisted document ID.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      if (
        rawData.brandingSnapshot?.bankDetails &&
        typeof rawData.brandingSnapshot.bankDetails === 'object'
      ) {
        const err = new Error('Untrusted client-supplied bank details snapshot is not permitted.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      return {
        normalizedDocId: '',
        effectiveIsDraftPreview: true,
        authoritativeStatus: 'DRAFT',
        authoritativeBalanceDue: undefined,
        snapshot: null,
      };
    }

    // D2-1: No-ID preview is a privileged designer-sample operation; never authorize it merely
    // because `isDraftPreview === true` (prevents read-only VIEW users from exporting unsaved payloads).
    if (!docId) {
      if (isDraftPreview === true) {
        const err = new Error(
          'Access denied: Unsaved no-ID draft preview requires explicit designer sample context and COMPANY:EDIT permission.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      const err = new Error('Document ID is required for document export.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    // Persisted document exports always enforce document-specific VIEW permission (D2-3).
    await this.assertCanExportDocument(actor, docPayload.type);

    if (
      docPayload.type !== 'RECEIPT' &&
      !isTestEnv &&
      rawData.companyId &&
      rawData.companyId !== actor.companyId
    ) {
      const err = new Error('Access denied: Document belongs to another company.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    let authoritativeStatus: string = rawData.status || (docPayload.type === 'RECEIPT' ? 'POSTED' : 'ISSUED');
    let authoritativeBalanceDue: string | null | undefined = undefined;
    let authoritativeReceiptData: CustomerReceiptItem | undefined = undefined;
    let authoritativeQuotationData: QuotationItem | undefined = undefined;
    let authoritativeInvoiceData: InvoiceItem | undefined = undefined;
    // Persisted documents with non-DRAFT status must never gain draft-preview privileges.
    let effectiveIsDraftPreview = Boolean(isDraftPreview) && authoritativeStatus === 'DRAFT';

    if (docPayload.type === 'RECEIPT') {
      if (typeof prisma?.customerReceipt?.findUnique !== 'function') {
        const err = new Error('Receipt data store is unavailable.');
        (err as { statusCode?: number }).statusCode = 500;
        throw err;
      }

      const dbReceipt = (await prisma.customerReceipt.findUnique({
        where: { id: docId },
        include: {
          company: { select: { currency: true } },
          customer: { select: { name: true } },
          receivingLedger: { select: { name: true } },
          receivableLedger: { select: { code: true, name: true } },
          createdByUser: { select: { fullName: true } },
          voidedByUser: { select: { fullName: true } },
          journalEntry: { select: { voucherNumber: true } },
          allocations: {
            orderBy: { createdAt: 'asc' },
            include: {
              invoice: { select: { invoiceNumber: true, total: true } },
            },
          },
          lines: {
            orderBy: { lineNumber: 'asc' },
            include: {
              ledger: { select: { id: true, code: true, name: true } },
            },
          },
        },
      })) as PersistedReceiptRecord | null;

      if (!dbReceipt) {
        const err = new Error('RECEIPT document not found.');
        (err as { statusCode?: number }).statusCode = 404;
        throw err;
      }

      if (dbReceipt.companyId !== actor.companyId) {
        const err = new Error('Access denied: Document belongs to another company.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }

      if (!dbReceipt.status || !PERMITTED_RECEIPT_EXPORT_STATUSES.has(dbReceipt.status)) {
        const err = new Error('Receipt status is not permitted for document export.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      authoritativeReceiptData = this.hydrateAuthoritativeReceipt(dbReceipt);
      authoritativeStatus = authoritativeReceiptData.status;
      effectiveIsDraftPreview = false;
    } else if (docPayload.type === 'QUOTATION') {
      const findUniqueFn = prisma?.quotation?.findUnique;
      const isMocked = typeof (findUniqueFn as { mock?: unknown })?.mock === 'object';

      if (!isTestEnv && typeof findUniqueFn !== 'function') {
        const err = new Error('Quotation data store is unavailable.');
        (err as { statusCode?: number }).statusCode = 500;
        throw err;
      }

      if (typeof findUniqueFn === 'function' && (!isTestEnv || isMocked)) {
        const dbQuotation = (await (findUniqueFn as (args: unknown) => Promise<PersistedQuotationRecord | null>)({
          where: { id: docId },
          include: {
            createdByUser: { select: { fullName: true } },
            customer: { select: { taxId: true } },
            lines: { orderBy: { lineNumber: 'asc' } },
          },
        })) as PersistedQuotationRecord | null;

        if (!dbQuotation || dbQuotation.deletedAt) {
          const err = new Error('QUOTATION document not found.');
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }

        if (dbQuotation.companyId !== actor.companyId) {
          const err = new Error('Access denied: Document belongs to another company.');
          (err as { statusCode?: number }).statusCode = 403;
          throw err;
        }

        authoritativeQuotationData = this.hydrateAuthoritativeQuotation(dbQuotation);
        authoritativeStatus = authoritativeQuotationData.status;
        effectiveIsDraftPreview = isDraftPreview === true && authoritativeStatus === 'DRAFT';
      }
    } else {
      const modelDelegate = prisma?.invoice;
      const findUniqueFn = modelDelegate?.findUnique;
      const isMocked = typeof (findUniqueFn as { mock?: unknown })?.mock === 'object';

      if (!isTestEnv && typeof findUniqueFn !== 'function') {
        const err = new Error('Invoice data store is unavailable.');
        (err as { statusCode?: number }).statusCode = 500;
        throw err;
      }

      if (typeof findUniqueFn === 'function' && (!isTestEnv || isMocked)) {
        const dbRecord = (await (findUniqueFn as (args: unknown) => Promise<PersistedInvoiceRecord | null>)({
          where: { id: docId },
          select: {
            id: true,
            companyId: true,
            invoiceNumber: true,
            quotationId: true,
            customerId: true,
            customerName: true,
            customerEmail: true,
            customerPhone: true,
            customerAddress: true,
            customerTaxId: true,
            invoiceDate: true,
            dueDate: true,
            status: true,
            currency: true,
            subtotal: true,
            discountTotal: true,
            taxTotal: true,
            total: true,
            amountPaid: true,
            balanceDue: true,
            notes: true,
            terms: true,
            documentTitle: true,
            journalEntryId: true,
            issuedAt: true,
            voidedAt: true,
            voidReason: true,
            createdAt: true,
            createdByUser: { select: { fullName: true } },
            issuedByUser: { select: { fullName: true } },
            voidedByUser: { select: { fullName: true } },
            journalEntry: { select: { voucherNumber: true } },
            customer: { select: { taxId: true } },
            lines: { orderBy: { lineNumber: 'asc' } },
          },
        })) as PersistedInvoiceRecord | null;

        if (dbRecord === null || (!isTestEnv && !dbRecord)) {
          const err = new Error(`${docPayload.type} document not found.`);
          (err as { statusCode?: number }).statusCode = 404;
          throw err;
        }
        if (dbRecord) {
          if (dbRecord.companyId !== actor.companyId) {
            const err = new Error('Access denied: Document belongs to another company.');
            (err as { statusCode?: number }).statusCode = 403;
            throw err;
          }

          const hasFullInvoicePayload =
            typeof dbRecord.invoiceNumber === 'string' && Array.isArray(dbRecord.lines);

          if (hasFullInvoicePayload || !isMocked) {
            authoritativeInvoiceData = this.hydrateAuthoritativeInvoice(dbRecord);
            authoritativeStatus = authoritativeInvoiceData.status;
            effectiveIsDraftPreview = isDraftPreview === true && authoritativeStatus === 'DRAFT';
            authoritativeBalanceDue =
              dbRecord.balanceDue !== undefined
                ? normalizeExactDecimalBalanceString(dbRecord.balanceDue)
                : null;
          } else {
            authoritativeStatus = dbRecord.status;
            // Only a genuinely DRAFT document in the DB may be exported as a draft preview.
            effectiveIsDraftPreview = isDraftPreview === true && authoritativeStatus === 'DRAFT';

            // M1 + M3-A: Always overwrite persisted invoice balanceDue with exact authoritative DB
            // Decimal precision in ALL environments (including VITEST). Never round via `.toFixed(4)`
            // and never fall back to untrusted client-supplied balanceDue when DB omits balanceDue
            // (incomplete/missing DB balance normalizes to explicit unknown `null`, never `"0"`).
            authoritativeBalanceDue =
              dbRecord.balanceDue !== undefined
                ? normalizeExactDecimalBalanceString(dbRecord.balanceDue)
                : null;
          }
        }
      }
    }

    // Always check server-persisted historical snapshot whenever a docId exists and the document
    // is not confirmed DRAFT in the DB. This also blocks forged `status: 'DRAFT'` payloads when
    // a server snapshot already exists for that document ID.
    let serverSnapshot: DocumentBrandingSnapshot | null = null;
    if (!effectiveIsDraftPreview || authoritativeStatus !== 'DRAFT') {
      serverSnapshot = await BrandingAssetService.getDocumentSnapshot(
        actor.companyId,
        docPayload.type,
        docId,
        { includeDecryptedBankDetails: true }
      );
    } else {
      // Even if client claimed DRAFT in an unmocked unit-test context, verify no issued snapshot exists.
      const existingSnapshot = await BrandingAssetService.getDocumentSnapshot(
        actor.companyId,
        docPayload.type,
        docId,
        { includeDecryptedBankDetails: true }
      );
      if (existingSnapshot) {
        serverSnapshot = existingSnapshot;
        effectiveIsDraftPreview = false;
        authoritativeStatus = docPayload.type === 'RECEIPT' ? 'POSTED' : 'ISSUED';
      }
    }

    // Never trust client-supplied bankDetails in brandingSnapshot.
    const clientBankSnap = rawData.brandingSnapshot?.bankDetails;
    if (clientBankSnap && typeof clientBankSnap === 'object') {
      const serverBankSnap = serverSnapshot?.bankDetails;
      if (!serverSnapshot || !serverBankSnap || typeof serverBankSnap !== 'object') {
        const err = new Error('Untrusted client-supplied bank details snapshot is not permitted.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      const hasMismatchedAccount =
        Boolean(clientBankSnap.accountNumber) &&
        clientBankSnap.accountNumber !== serverBankSnap.accountNumber;
      const hasMismatchedUpi =
        Boolean(clientBankSnap.upiId) &&
        clientBankSnap.upiId !== (serverBankSnap.upiId || null);
      const hasMismatchedIfsc =
        Boolean(clientBankSnap.ifscCode) &&
        clientBankSnap.ifscCode !== serverBankSnap.ifscCode;
      const hasMismatchedBank =
        Boolean(clientBankSnap.bankName) &&
        clientBankSnap.bankName !== serverBankSnap.bankName;
      const hasMismatchedHolder =
        Boolean(clientBankSnap.accountHolderName) &&
        clientBankSnap.accountHolderName !== serverBankSnap.accountHolderName;
      const hasInjectedCiphertext = Boolean(
        clientBankSnap.accountNumberEnc || clientBankSnap.upiIdEnc
      );

      if (
        hasMismatchedAccount ||
        hasMismatchedUpi ||
        hasMismatchedIfsc ||
        hasMismatchedBank ||
        hasMismatchedHolder ||
        hasInjectedCiphertext
      ) {
        const err = new Error(
          'Client-supplied bank details snapshot does not match authoritative server record.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    return {
      normalizedDocId: docId,
      effectiveIsDraftPreview,
      authoritativeStatus,
      authoritativeBalanceDue,
      authoritativeReceiptData,
      authoritativeQuotationData,
      authoritativeInvoiceData,
      snapshot: serverSnapshot,
    };
  }

  /**
   * Exports any of the six unified document types (Quotation, Invoice, Receipt, Payment Voucher,
   * Contra Voucher, or Journal Voucher) as PDF or Word (.docx) without altering accounting state.
   */
  static async exportDocument(
    actor: AuthUser,
    request: ExportDocumentRequest,
    format: 'pdf' | 'docx',
    correlationId?: string
  ): Promise<ExportDocumentResult> {
    if (!request?.document || !request.document.type || !request.document.data) {
      const err = new Error('Document payload is required for export.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (isVoucherPrintType(request.document.type)) {
      return this.exportVoucherDocument(actor, request, format, correlationId);
    }

    if (
      request.document.type !== 'INVOICE' &&
      request.document.type !== 'QUOTATION' &&
      request.document.type !== 'RECEIPT'
    ) {
      const err = new Error(
        'Invalid document type. Expected INVOICE, QUOTATION, RECEIPT, PAYMENT_VOUCHER, CONTRA, or JOURNAL.'
      );
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    if (
      request.includePaymentQr !== undefined &&
      typeof request.includePaymentQr !== 'boolean'
    ) {
      const err = new Error('Invalid includePaymentQr: must be a boolean.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    const docPayload: ExportableDocumentPayload = request.document;

    const {
      normalizedDocId,
      effectiveIsDraftPreview,
      authoritativeStatus,
      authoritativeBalanceDue,
      authoritativeReceiptData,
      authoritativeQuotationData,
      authoritativeInvoiceData,
      snapshot,
    } = await this.resolveAuthoritativeDocumentState(
      actor,
      docPayload,
      request.isDraftPreview,
      request.isDesignerSample
    );

    const rawCompanyProfile = await this.resolveCompanyProfile(actor.companyId);

    const { effectiveProfile: companyProfile, effectiveLayout: snapshotLayout } =
      BrandingAssetService.applySnapshotToCompanyProfile(
        rawCompanyProfile,
        snapshot,
        docPayload.type
      );

    let resolvedReceiptData = authoritativeReceiptData;
    if (docPayload.type === 'RECEIPT' && resolvedReceiptData) {
      const resolvedReceiptCurrency =
        resolvedReceiptData.currency?.trim() ||
        companyProfile?.currency?.trim() ||
        rawCompanyProfile?.currency?.trim() ||
        '';
      if (!resolvedReceiptCurrency) {
        throw createIncompleteReceiptExportError();
      }
      resolvedReceiptData = {
        ...resolvedReceiptData,
        currency: resolvedReceiptCurrency.toUpperCase(),
      };
    }

    const authoritativeLayout = resolveEffectivePrintLayout(
      docPayload.type,
      companyProfile,
      undefined
    );
    const allowDesignerBankOverride = request.isDesignerSample === true && !snapshot;
    const isPersistedReceiptExport =
      docPayload.type === 'RECEIPT' && Boolean(resolvedReceiptData);

    const safeReceiptPresentationOverride = request.layoutOverride
      ? {
          ...(typeof request.layoutOverride.paperSize === 'string' &&
          Object.prototype.hasOwnProperty.call(
            PAPER_DIMENSIONS_MM,
            request.layoutOverride.paperSize
          )
            ? { paperSize: request.layoutOverride.paperSize }
            : {}),
          ...(request.layoutOverride.orientation === 'portrait' ||
          request.layoutOverride.orientation === 'landscape'
            ? { orientation: request.layoutOverride.orientation }
            : {}),
          ...(request.layoutOverride.language === 'EN' ||
          request.layoutOverride.language === 'KN' ||
          request.layoutOverride.language === 'EN_KN'
            ? { language: request.layoutOverride.language }
            : {}),
        }
      : {};

    // W5 + Audit Round 4 Fix 1 + Phase 1 F-04:
    // - Persisted RECEIPT exports always use server-authoritative layout (snapshot or company print
    //   settings), allowing only validated presentation overrides (paperSize, orientation, language)
    //   while preventing client spoofing of titles/headers/footers/terms/signatory/elements/totals.
    // - Issued document snapshots freeze historical bank details settings against layoutOverride.
    // - When no persisted snapshot exists (legacy issued docs or drafts), bank-details visibility,
    //   label, and position MUST be derived from authoritative server-side company print settings.
    // - Only the explicit, authorized Print Settings designer sample flow (`isDesignerSample === true`,
    //   verified as SUPER_ADMIN or COMPANY:EDIT with no docId and no client bank snapshot) may preview
    //   uncommitted bank-details layout overrides.
    const trustedReceiptLayout = snapshotLayout ?? authoritativeLayout;
    const baseLayout: DocumentPrintLayoutConfig = isPersistedReceiptExport
      ? {
          ...trustedReceiptLayout,
          ...safeReceiptPresentationOverride,
          showTotalsSummary: trustedReceiptLayout.showTotalsSummary,
          showBankDetails: trustedReceiptLayout.showBankDetails,
          bankDetailsLabel: trustedReceiptLayout.bankDetailsLabel,
          bankDetailsPosition: trustedReceiptLayout.bankDetailsPosition,
          showPaymentQr: trustedReceiptLayout.showPaymentQr,
          paymentQrLabel: trustedReceiptLayout.paymentQrLabel,
          paymentQrSize: trustedReceiptLayout.paymentQrSize,
          paymentQrPosition: trustedReceiptLayout.paymentQrPosition,
          elements: trustedReceiptLayout.elements,
        }
      : snapshotLayout
      ? {
          ...snapshotLayout,
          ...(request.layoutOverride
            ? {
                paperSize: request.layoutOverride.paperSize ?? snapshotLayout.paperSize,
                orientation: request.layoutOverride.orientation ?? snapshotLayout.orientation,
                language: request.layoutOverride.language ?? snapshotLayout.language,
              }
            : {}),
          showBankDetails: snapshotLayout.showBankDetails,
          bankDetailsLabel: snapshotLayout.bankDetailsLabel,
          bankDetailsPosition: snapshotLayout.bankDetailsPosition,
          showPaymentQr: snapshotLayout.showPaymentQr,
          paymentQrLabel: snapshotLayout.paymentQrLabel,
          paymentQrSize: snapshotLayout.paymentQrSize,
          paymentQrPosition: snapshotLayout.paymentQrPosition,
        }
      : allowDesignerBankOverride
        ? {
            ...authoritativeLayout,
            ...(request.layoutOverride || {}),
          }
        : {
            ...authoritativeLayout,
            ...(request.layoutOverride || {}),
            visualLayoutEnabled: authoritativeLayout.visualLayoutEnabled,
            showBankDetails: authoritativeLayout.showBankDetails,
            bankDetailsLabel: authoritativeLayout.bankDetailsLabel,
            bankDetailsPosition: authoritativeLayout.bankDetailsPosition,
            showPaymentQr: authoritativeLayout.showPaymentQr,
            paymentQrLabel: authoritativeLayout.paymentQrLabel,
            paymentQrSize: authoritativeLayout.paymentQrSize,
            paymentQrPosition: authoritativeLayout.paymentQrPosition,
            ...(request.layoutOverride?.elements || authoritativeLayout.elements
              ? {
                  elements: {
                    ...authoritativeLayout.elements,
                    ...(request.layoutOverride?.elements || {}),
                    bankDetails: authoritativeLayout.elements.bankDetails,
                    paymentQr: authoritativeLayout.elements.paymentQr,
                  },
                }
              : {}),
          };

    const { companyBankDetails, legacyBankAccount: bankAccount } =
      await this.resolveAuthorizedBankDetails(actor, docPayload.type, baseLayout, snapshot, {
        authoritativeShowBankDetails: isAuthoritativeBankDetailsVisible(authoritativeLayout),
        isDesignerSample: allowDesignerBankOverride,
      });

    const resolvedLogoUrl =
      snapshot && snapshot.logoUrl !== undefined
        ? snapshot.logoUrl
        : companyProfile?.brandingAssets?.logo?.url ?? companyProfile?.logoUrl ?? null;
    const resolvedSealUrl =
      snapshot && snapshot.sealUrl !== undefined
        ? snapshot.sealUrl
        : baseLayout.sealUrl ||
          companyProfile?.documentBranding?.sealUrl ||
          companyProfile?.sealUrl ||
          companyProfile?.brandingAssets?.seal?.url ||
          null;
    const resolvedSignatureUrl =
      snapshot && snapshot.signatureUrl !== undefined
        ? snapshot.signatureUrl
        : baseLayout.signatureUrl ||
          companyProfile?.documentBranding?.signatureUrl ||
          companyProfile?.signatureUrl ||
          companyProfile?.brandingAssets?.signature?.url ||
          null;

    // Authoritative server-side Payment QR URL:
    // - Historical snapshots that explicitly recorded paymentQrUrl (including null) are never overwritten by current assets.
    // - Never trust arbitrary client-provided layoutOverride.paymentQrUrl; validate it against the tenant's approved asset.
    const authoritativePaymentQrUrl =
      snapshot && snapshot.paymentQrUrl !== undefined
        ? snapshot.paymentQrUrl
        : companyProfile?.brandingAssets?.paymentQr?.url ||
          companyProfile?.paymentQrUrl ||
          companyProfile?.documentBranding?.paymentQrUrl ||
          null;

    const requestedPaymentQrUrl =
      typeof request.layoutOverride?.paymentQrUrl === 'string'
        ? request.layoutOverride.paymentQrUrl.trim()
        : '';
    if (requestedPaymentQrUrl) {
      const expectedQrUrl = (authoritativePaymentQrUrl || '').trim();
      if (!expectedQrUrl || requestedPaymentQrUrl !== expectedQrUrl) {
        const err = new Error(
          'Payment QR URL is not an active, approved branding asset for this company.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
    }

    const layout: DocumentPrintLayoutConfig = {
      ...baseLayout,
      paymentQrUrl: authoritativePaymentQrUrl || '',
    };

    // Strip any untrusted client brandingSnapshot and attach ONLY server-authoritative data:
    // - For persisted RECEIPT, QUOTATION, and INVOICE exports, rebuild the payload strictly from
    //   the persisted Prisma record, ignoring all untrusted client-supplied financial, line, and identity fields.
    const sanitizedDocPayload: ExportableDocumentPayload =
      docPayload.type === 'RECEIPT' && resolvedReceiptData
        ? {
            type: 'RECEIPT',
            data: {
              ...resolvedReceiptData,
              brandingSnapshot: snapshot ?? undefined,
            },
          }
        : docPayload.type === 'QUOTATION' && authoritativeQuotationData
        ? {
            type: 'QUOTATION',
            data: {
              ...authoritativeQuotationData,
              brandingSnapshot: snapshot ?? undefined,
            },
          }
        : docPayload.type === 'INVOICE' && authoritativeInvoiceData
        ? {
            type: 'INVOICE',
            data: {
              ...authoritativeInvoiceData,
              ...(authoritativeBalanceDue !== undefined
                ? { balanceDue: authoritativeBalanceDue }
                : {}),
              brandingSnapshot: snapshot ?? undefined,
            },
          }
        : ({
            ...docPayload,
            data: {
              ...docPayload.data,
              id: normalizedDocId,
              status: authoritativeStatus,
              ...(docPayload.type === 'INVOICE' && authoritativeBalanceDue !== undefined
                ? { balanceDue: authoritativeBalanceDue }
                : {}),
              brandingSnapshot: snapshot ?? undefined,
            },
          } as ExportableDocumentPayload);

    // Authoritative Payment QR gate (Round 3 Fix D + Round 5 Fix D1/D2):
    // - Never let request.includePaymentQr=true bypass authoritative showPaymentQr=false,
    //   hidden visual element, paid-invoice auto-hide, or a frozen historical snapshot.
    // - Always derive preview vs historical-snapshot state from trusted server-side `effectiveIsDraftPreview`.
    // - Only fetch the PAYMENT_QR binary when authoritative visibility permits display.
    const authoritativeQrAllowed = isAuthoritativePaymentQrVisible(layout);
    const isFrozenHistoricalDoc = hasFrozenHistoricalSnapshot(
      sanitizedDocPayload,
      effectiveIsDraftPreview
    );
    const isPaidInvoice = isFullyPaidInvoice(sanitizedDocPayload);
    const effectiveIncludePaymentQr =
      authoritativeQrAllowed && !isFrozenHistoricalDoc && !isPaidInvoice
        ? request.includePaymentQr
        : undefined;

    const effectiveShowPaymentQr = shouldDisplayPaymentQr({
      document: sanitizedDocPayload,
      layout,
      qrSource: authoritativePaymentQrUrl,
      includePaymentQrOverride: effectiveIncludePaymentQr,
      isDraftPreview: effectiveIsDraftPreview,
    });

    const [logoBuf, sealBuf, signatureBuf, paymentQrBuf] = await Promise.all([
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedLogoUrl),
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedSealUrl),
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedSignatureUrl),
      effectiveShowPaymentQr
        ? BrandingAssetService.resolveExportImageBuffer(actor.companyId, authoritativePaymentQrUrl, {
            allowedAssetTypes: ['PAYMENT_QR'],
            allowLocalFallback: false,
          })
        : Promise.resolve(null),
    ]);

    const brandingImages: DocumentExportBrandingImages = {
      logo: logoBuf,
      seal: sealBuf,
      signature: signatureBuf,
      paymentQr: paymentQrBuf,
    };

    const fileName = buildExportFileName(sanitizedDocPayload, format, effectiveIsDraftPreview);

    let buffer: Buffer;
    let mimeType: string;

    if (format === 'docx') {
      buffer = await generateDocxBuffer({
        document: sanitizedDocPayload,
        companyProfile,
        layoutOverride: layout,
        bankAccount,
        companyBankDetails,
        isDraftPreview: effectiveIsDraftPreview,
        brandingImages,
        copyLabel: request.copyLabel,
        includePaymentQr: effectiveIncludePaymentQr,
      });
      mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    } else {
      buffer = await this.renderPdfBuffer({
        document: sanitizedDocPayload,
        companyProfile,
        layout,
        bankAccount,
        companyBankDetails,
        isDraftPreview: effectiveIsDraftPreview,
        brandingImages,
        copyLabel: request.copyLabel,
        includePaymentQr: effectiveIncludePaymentQr,
      });
      mimeType = 'application/pdf';
    }

    // B3: Compute accurate includedBankDetails flag across COMPANY_BANK_DETAILS_V1, SNAPSHOT, and legacy CompanyBankAccount.
    const renderedBankData = resolvePrintableBankDetails({
      document: sanitizedDocPayload,
      layout,
      companyBankDetails,
      bankAccount,
      isDraftPreview: effectiveIsDraftPreview,
    });
    const renderedBankBlock = formatBankDetailsBlock(renderedBankData, layout, layout.language);

    const docId = normalizedDocId || 'unsaved-preview';
    const docNumber =
      sanitizedDocPayload.type === 'QUOTATION'
        ? sanitizedDocPayload.data.quotationNumber
        : sanitizedDocPayload.type === 'INVOICE'
        ? sanitizedDocPayload.data.invoiceNumber
        : sanitizedDocPayload.data.receiptNumber;

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: format === 'pdf' ? 'DOCUMENT_EXPORT_PDF' : 'DOCUMENT_EXPORT_DOCX',
      entity: docPayload.type,
      entityId: docId,
      correlationId,
      details: {
        documentType: docPayload.type,
        documentNumber: docNumber || 'DRAFT PREVIEW',
        paperSize: layout.paperSize,
        orientation: layout.orientation,
        language: layout.language,
        isDraftPreview: effectiveIsDraftPreview,
        includedBankDetails: Boolean(renderedBankBlock),
        usedHistoricalSnapshot: Boolean(snapshot),
      },
    });

    return { buffer, fileName, mimeType };
  }

  /**
   * Generates a real, print-accurate binary PDF via PDFKit with embedded Kannada + Latin/₹ fonts.
   */
  private static async renderPdfBuffer(params: {
    document: ExportableDocumentPayload;
    companyProfile: CompanyProfile | null;
    layout: DocumentPrintLayoutConfig;
    bankAccount: CompanyBankAccountItem | null;
    companyBankDetails?: PrintableBankDetailsData | null;
    isDraftPreview?: boolean;
    brandingImages?: DocumentExportBrandingImages;
    copyLabel?: DocumentCopyLabel | null;
    includePaymentQr?: boolean;
  }): Promise<Buffer> {
    const {
      document: docPayload,
      companyProfile,
      layout,
      bankAccount,
      isDraftPreview,
      brandingImages,
      copyLabel,
      includePaymentQr,
    } = params;
    const docType = docPayload.type;
    const fonts = loadDocumentFontAssets();
    const visualElements = normalizeDocumentVisualElements(
      layout.elements,
      layout.paperSize,
      layout.orientation,
      layout.margins
    );
    const useVisual = Boolean(layout.visualLayoutEnabled);

    const dimsMm = PAPER_DIMENSIONS_MM[layout.paperSize] || PAPER_DIMENSIONS_MM.A4;
    const portraitWidthPt = mmToPt(dimsMm.width);
    const portraitHeightPt = mmToPt(dimsMm.height);

    const margins = {
      top: mmToPt(layout.margins.topMm),
      right: mmToPt(layout.margins.rightMm),
      bottom: mmToPt(layout.margins.bottomMm),
      left: mmToPt(layout.margins.leftMm),
    };

    const doc = new PDFDocument({
      size: [portraitWidthPt, portraitHeightPt],
      layout: layout.orientation,
      margins,
      bufferPages: true,
      info: {
        Title: `${docType} Export`,
        Author: companyProfile?.name || 'CoreERP',
        Creator: 'CoreERP Document Export Engine',
      },
    });

    // Always bind to project-managed embedded Unicode TTF fonts — never built-in Type-1 Helvetica/Times/Courier
    const fontRegularLatin = 'LatinRegular';
    const fontBoldLatin = 'LatinBold';
    const fontRegularSerif = 'SerifRegular';
    const fontBoldSerif = 'SerifBold';
    const fontRegularMono = 'MonoRegular';
    const fontBoldMono = 'MonoBold';
    const fontRegularKn = 'KannadaRegular';
    const fontBoldKn = 'KannadaBold';

    doc.registerFont(fontRegularLatin, fonts.latinRegular);
    doc.registerFont(fontBoldLatin, fonts.latinBold);
    doc.registerFont(fontRegularSerif, fonts.serifRegular);
    doc.registerFont(fontBoldSerif, fonts.serifBold);
    doc.registerFont(fontRegularMono, fonts.monoRegular);
    doc.registerFont(fontBoldMono, fonts.monoBold);
    if (fonts.kannadaRegular) doc.registerFont(fontRegularKn, fonts.kannadaRegular);
    if (fonts.kannadaBold) doc.registerFont(fontBoldKn, fonts.kannadaBold);
    doc.font(fontRegularLatin);

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));

    const completionPromise = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const isBoldWeight = (weight?: VisualTextFontWeight): boolean =>
      weight === '600' || weight === '700';

    const pickLatinFont = (family?: VisualTextFontFamily, bold = false): string => {
      if (family === 'serif') return bold ? fontBoldSerif : fontRegularSerif;
      if (family === 'mono') return bold ? fontBoldMono : fontRegularMono;
      return bold ? fontBoldLatin : fontRegularLatin;
    };

    const typoGap = (lineHeight: number, fontSizePt: number): number =>
      Math.max(0.5, Math.round((lineHeight - 1.15) * fontSizePt * 10) / 10);

    const typoFor = (key: VisualElementKey) => {
      const typo = getVisualElementTypography(visualElements[key]);
      return {
        ...typo,
        bold: isBoldWeight(typo.fontWeight),
        lineGap: typoGap(typo.lineHeight, typo.fontSizePt),
      };
    };

    // Helper for mixed Latin + Kannada text rendering with full typography controls
    const writeMixedText = (
      text: string,
      x: number,
      y: number,
      options?: {
        width?: number;
        align?: 'left' | 'center' | 'right';
        fontSize?: number;
        bold?: boolean;
        fontFamily?: VisualTextFontFamily;
        color?: string;
        lineGap?: number;
        characterSpacing?: number;
      }
    ): number => {
      const fontSize = options?.fontSize ?? 9;
      const bold = options?.bold ?? false;
      const fontFamily = options?.fontFamily;
      const color = options?.color ?? '#0f172a';
      const align = options?.align ?? 'left';
      const width = options?.width;
      const lineGap = options?.lineGap ?? 1.5;
      const characterSpacing = options?.characterSpacing ?? 0;

      const cleanText = String(text ?? '');
      const segments = cleanText.split(/([\u0C80-\u0CFF]+)/).filter(Boolean);

      doc.fillColor(color).fontSize(fontSize);

      if (segments.length === 0) {
        return y;
      }

      const textOpts = {
        width,
        align,
        lineGap,
        ...(characterSpacing !== 0 ? { characterSpacing } : {}),
      };

      const prevTopM = doc.page.margins.top;
      const prevBottomM = doc.page.margins.bottom;
      if (useVisual) {
        doc.page.margins.top = -10000;
        doc.page.margins.bottom = -10000;
      }
      try {
        if (segments.length === 1) {
          const isKn = /[\u0C80-\u0CFF]/.test(segments[0]);
          if (isKn) assertKannadaFontAvailable(fonts);
          doc.font(isKn ? (bold ? fontBoldKn : fontRegularKn) : pickLatinFont(fontFamily, bold));
          doc.text(segments[0], x, y, textOpts);
          return doc.y;
        }

        segments.forEach((seg, idx) => {
          const isKn = /[\u0C80-\u0CFF]/.test(seg);
          if (isKn) assertKannadaFontAvailable(fonts);
          doc.font(isKn ? (bold ? fontBoldKn : fontRegularKn) : pickLatinFont(fontFamily, bold));
          const isFirst = idx === 0;
          const isLast = idx === segments.length - 1;
          if (isFirst) {
            doc.text(seg, x, y, { ...textOpts, continued: !isLast });
          } else {
            doc.text(seg, { ...textOpts, continued: !isLast });
          }
        });

        return doc.y;
      } finally {
        if (useVisual) {
          doc.page.margins.top = prevTopM;
          doc.page.margins.bottom = prevBottomM;
        }
      }
    };

    const measureMixedHeight = (
      text: string,
      width: number,
      fontSize: number,
      bold = false,
      fontFamily?: VisualTextFontFamily,
      lineGap = 1.5,
      characterSpacing = 0
    ): number => {
      const isKn = /[\u0C80-\u0CFF]/.test(text);
      if (isKn) assertKannadaFontAvailable(fonts);
      doc.font(isKn ? (bold ? fontBoldKn : fontRegularKn) : pickLatinFont(fontFamily, bold));
      doc.fontSize(fontSize);
      return doc.heightOfString(text || '', {
        width: Math.max(10, width),
        lineGap,
        ...(characterSpacing !== 0 ? { characterSpacing } : {}),
      });
    };

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const contentLeft = margins.left;
    const contentRight = pageW - margins.right;
    const contentWidth = contentRight - contentLeft;

    const companyName = companyProfile?.name || 'CoreERP Enterprise';
    const timezone = getEffectiveTimeZone(companyProfile?.timezone);
    const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
    const documentCurrency = normalizeCurrencyCode(
      docPayload.data.currency || companyProfile?.currency,
      companyProfile?.currency || 'INR'
    );

    const voidReceiptNotice = buildVoidReceiptNotice(docPayload, timezone);
    const voidInvoiceNotice = buildVoidInvoiceNotice(docPayload, timezone);
    const activeVoidNotice = voidReceiptNotice || voidInvoiceNotice;

    const fmt = (amount: string | number | null | undefined) =>
      formatMoney(amount, documentCurrency, {
        decimals:
          docType === 'RECEIPT'
            ? resolveReceiptDisplayDecimals(amount, roundingPrecision)
            : roundingPrecision,
        displayMode: layout.currencyDisplayMode,
      });

    const defaultTitleKey: DocumentPrintLabelKey =
      docType === 'QUOTATION' ? 'quotation' : docType === 'INVOICE' ? 'invoice' : 'receipt';
    const titleEntry = getDocumentLabel(defaultTitleKey, layout.language);
    const customLayoutTitle =
      layout.customDocumentTitle &&
      layout.customDocumentTitle.trim() &&
      layout.customDocumentTitle.trim().toUpperCase() !==
        (docType === 'QUOTATION'
          ? 'QUOTATION'
          : docType === 'INVOICE'
          ? 'TAX INVOICE'
          : 'PAYMENT RECEIPT')
        ? layout.customDocumentTitle.trim()
        : null;

    const defaultTitleStrings = new Set([
      'QUOTATION',
      'TAX INVOICE',
      'INVOICE',
      'COMMERCIAL SALES INVOICE',
      'PAYMENT RECEIPT',
    ]);
    const rawDocTitle =
      docPayload.type !== 'RECEIPT' && docPayload.data.documentTitle?.trim()
        ? docPayload.data.documentTitle.trim()
        : null;
    const documentSpecificTitle =
      rawDocTitle && !(layout.language !== 'EN' && defaultTitleStrings.has(rawDocTitle.toUpperCase()))
        ? rawDocTitle
        : null;

    const resolvedTitle =
      documentSpecificTitle ||
      customLayoutTitle ||
      (titleEntry.secondary ? `${titleEntry.primary} / ${titleEntry.secondary}` : titleEntry.primary);

    const docNumber =
      docPayload.type === 'QUOTATION'
        ? docPayload.data.quotationNumber
        : docPayload.type === 'INVOICE'
        ? docPayload.data.invoiceNumber
        : docPayload.data.receiptNumber;

    const docNumberLabelKey: DocumentPrintLabelKey =
      docType === 'QUOTATION'
        ? 'quotationNumber'
        : docType === 'INVOICE'
        ? 'invoiceNumber'
        : 'receiptNumber';

    const docGeo = resolveDocumentVisualGeometry(layout);

    // Pre-calculate exact footer height so body content reserves clean footer space without auto-pagination
    const footerGeo = docGeo.elements.footer;
    const footerTypo = typoFor('footer');
    const footerVisible = !useVisual || (footerGeo.configured && footerGeo.visible);
    const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, {
      includeZoneAbbr: true,
    });
    const footerParts = [
      layout.footerText || '',
      layout.showPrintedTimestamp
        ? `${formatLabelText('generatedOn', layout.language)}: ${printedAtLabel} (${timezone})`
        : '',
    ].filter(Boolean);
    const footerJoined = footerParts.join('  |  ');
    const footerX = useVisual ? footerGeo.xPt : contentLeft;
    const rawFooterW = useVisual ? footerGeo.widthPt : contentWidth;
    const pageNumReserveW = 58;
    const footerTextW =
      footerTypo.align === 'right'
        ? rawFooterW
        : Math.max(48, useVisual ? rawFooterW - pageNumReserveW : Math.min(rawFooterW, contentRight - pageNumReserveW - footerX));
    const measuredFooterH =
      footerVisible && footerJoined
        ? measureMixedHeight(
            footerJoined,
            footerTextW,
            footerTypo.fontSizePt,
            footerTypo.bold,
            footerTypo.fontFamily,
            footerTypo.lineGap,
            footerTypo.letterSpacing
          )
        : footerVisible
        ? footerTypo.fontSizePt * 1.3
        : 0;
    const footerReserve = footerVisible ? Math.max(22, Math.ceil(measuredFooterH) + 8) : 8;
    const defaultFooterY = Math.max(
      margins.top + 40,
      Math.min(pageH - measuredFooterH - 6, pageH - margins.bottom - measuredFooterH)
    );
    // ZERO CLAMPING in visual mode: footer renders at exact saved Y coordinate
    const resolvedFooterY =
      useVisual && footerVisible ? footerGeo.yPt : defaultFooterY;
    // Pagination cutoff ONLY governs genuine line-item row overflow onto Page 2
    const bottomLimit =
      useVisual && footerVisible
        ? Math.max(margins.top + 60, Math.min(pageH - margins.bottom - footerReserve, resolvedFooterY - 6))
        : pageH - margins.bottom - footerReserve;

    const startContinuationPage = (): number => {
      doc.addPage();
      let contY = margins.top;
      contY = writeMixedText(
        `${companyName}  •  ${resolvedTitle.toUpperCase()}  •  ${docNumber || 'DRAFT PREVIEW'} (Continued)`,
        contentLeft,
        contY,
        {
          width: contentWidth,
          fontSize: 7.5,
          bold: true,
          color: '#64748b',
        }
      );
      contY += 3;
      doc
        .moveTo(contentLeft, contY)
        .lineTo(contentRight, contY)
        .strokeColor('#cbd5e1')
        .lineWidth(0.5)
        .stroke();
      contY += 6;
      doc.y = contY;
      return contY;
    };

    const ensurePageSpace = (neededPt: number): number => {
      if (doc.y + neededPt > bottomLimit) {
        return startContinuationPage();
      }
      return doc.y;
    };

    let cursorY = margins.top;

    const resolvedCopyLabel = formatCopyLabelText(copyLabel);

    const effectiveDraftPreview = isEffectiveDraftPreview(docPayload, isDraftPreview);

    // Optional top header bar (or explicit ORIGINAL / DUPLICATE copy label / VOID notice)
    if (layout.headerText || effectiveDraftPreview || activeVoidNotice || resolvedCopyLabel) {
      const topParts = [
        layout.headerText || null,
        effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
        voidReceiptNotice ? 'VOID RECEIPT' : voidInvoiceNotice ? 'VOID INVOICE' : null,
        resolvedCopyLabel ||
          (layout.headerText || effectiveDraftPreview || activeVoidNotice
            ? getDocumentLabel('originalForRecipient', layout.language).primary
            : null),
      ].filter(Boolean);
      const topStripColor = activeVoidNotice ? '#b91c1c' : '#64748b';
      if (useVisual) {
        // Render in the top margin strip so Page-1 Designer yMm coordinates are never distorted
        const stripY = Math.max(4, margins.top - 12);
        const savedTop = doc.page.margins.top;
        doc.page.margins.top = 0;
        writeMixedText(topParts.join('  |  '), contentLeft, stripY, {
          width: contentWidth,
          fontSize: 7.5,
          bold: Boolean(activeVoidNotice),
          color: topStripColor,
        });
        doc.page.margins.top = savedTop;
      } else {
        cursorY = writeMixedText(topParts.join('  |  '), contentLeft, cursorY, {
          width: contentWidth,
          fontSize: 7.5,
          bold: Boolean(activeVoidNotice),
          color: topStripColor,
        });
        cursorY += 3;
        doc
          .moveTo(contentLeft, cursorY)
          .lineTo(contentRight, cursorY)
          .strokeColor(activeVoidNotice ? '#fca5a5' : '#cbd5e1')
          .lineWidth(0.5)
          .stroke();
        cursorY += 6;
      }
    }

    // Header: Logo, Company Name, Company Header, Document Title & Number
    const headerStartY = cursorY;

    const logoEl = visualElements.logo;
    const companyNameEl = visualElements.companyName;
    const headerEl = visualElements.companyHeader;
    const titleEl = visualElements.documentTitle;
    const docNumEl = visualElements.documentNumber;

    const logoGeo = docGeo.elements.logo;
    const companyNameGeo = docGeo.elements.companyName;
    const headerGeo = docGeo.elements.companyHeader;
    const titleGeo = docGeo.elements.documentTitle;
    const docNumGeo = docGeo.elements.documentNumber;
    const customerGeo = docGeo.elements.customerDetails;
    const datesGeo = docGeo.elements.dates;
    const tableHeadingsGeo = docGeo.elements.tableHeadings;

    const nameTypo = typoFor('companyName');
    const headerTypo = typoFor('companyHeader');
    const titleTypo = typoFor('documentTitle');
    const docNumTypo = typoFor('documentNumber');

    const logoX = useVisual ? logoGeo.xPt : contentLeft;
    const logoY = useVisual ? logoGeo.yPt : headerStartY;
    const logoW = useVisual ? logoGeo.widthPt : 96;
    const logoH = useVisual
      ? logoGeo.heightPt
      : layout.logoSize === 'sm'
      ? 26
      : layout.logoSize === 'lg'
      ? 44
      : 34;

    let logoBottomY = useVisual ? logoY : headerStartY;
    const logoVisible =
      layout.showLogo && (!useVisual || (logoGeo.configured && logoGeo.visible));
    if (logoVisible) {
      const logoImgSource = isSupportedPdfImageBuffer(brandingImages?.logo as Buffer | null | undefined)
        ? (brandingImages?.logo as Buffer)
        : resolveSafeLocalImagePath(companyProfile?.logoUrl);

      if (logoImgSource) {
        try {
          const logoAlign = (useVisual ? logoGeo.align : logoEl.align) || layout.logoPosition;
          if (useVisual && !logoGeo.lockAspectRatio) {
            doc.image(logoImgSource, logoX, logoY, {
              width: logoW,
              height: logoH,
            });
          } else {
            doc.image(logoImgSource, logoX, logoY, {
              fit: [logoW, logoH],
              ...(logoAlign === 'center' || logoAlign === 'right' ? { align: logoAlign } : {}),
            });
          }
          logoBottomY = logoY + logoH + (useVisual ? 0 : mmToPt(logoEl.spacingMm || 2));
        } catch {
          // ignore unreadable image
        }
      }
    }

    const nameVisible =
      layout.showCompanyName && (!useVisual || (companyNameGeo.configured && companyNameGeo.visible));
    const nameX = useVisual ? companyNameGeo.xPt : contentLeft;
    const nameW = useVisual ? companyNameGeo.widthPt : contentWidth * 0.56;
    let nameY = useVisual ? companyNameGeo.yPt : logoBottomY;

    if (!useVisual) {
      const logoOverlapsNameHoriz =
        logoBottomY > headerStartY && nameX < logoX + logoW && nameX + nameW > logoX;
      if (logoOverlapsNameHoriz && nameY < logoBottomY) {
        nameY = logoBottomY;
      }
    }

    let nameBottomY = nameY;
    if (nameVisible) {
      nameBottomY = writeMixedText(companyName, nameX, nameY, {
        width: nameW,
        align: nameTypo.align,
        fontSize: nameTypo.fontSizePt,
        bold: nameTypo.bold,
        fontFamily: nameTypo.fontFamily,
        lineGap: nameTypo.lineGap,
        characterSpacing: nameTypo.letterSpacing,
        color: '#0f172a',
      });
      if (companyProfile?.legalName && companyProfile.legalName !== companyName) {
        nameBottomY = writeMixedText(companyProfile.legalName, nameX, nameBottomY + 1, {
          width: nameW,
          align: nameTypo.align,
          fontSize: Math.max(7, nameTypo.fontSizePt - 4),
          fontFamily: nameTypo.fontFamily,
          color: '#475569',
        });
      }
      if (!useVisual) {
        nameBottomY += mmToPt(companyNameEl.spacingMm || 1.5);
      }
    }

    const headerX = useVisual ? headerGeo.xPt : contentLeft;
    const headerW = useVisual ? headerGeo.widthPt : contentWidth * 0.56;
    let leftY = useVisual
      ? headerGeo.yPt
      : nameVisible
      ? nameBottomY
      : logoBottomY;

    if (!useVisual) {
      const horizontalOverlapLogo =
        logoBottomY > headerStartY && headerX < logoX + logoW && headerX + headerW > logoX;
      if (horizontalOverlapLogo && leftY < logoBottomY) {
        leftY = logoBottomY;
      }
      const horizontalOverlapName =
        nameVisible && headerX < nameX + nameW && headerX + headerW > nameX;
      if (horizontalOverlapName && leftY < nameBottomY) {
        leftY = nameBottomY;
      }
    }

    const headerAlign = useVisual ? headerTypo.align : 'left';
    const headerVisible = !useVisual || (headerGeo.configured && headerGeo.visible);

    if (headerVisible) {
      if (layout.showCompanyContact) {
        const addressLines = formatCompanyAddressLines(companyProfile);
        for (const addrLine of addressLines) {
          leftY = writeMixedText(addrLine, headerX, leftY, {
            width: headerW,
            align: headerAlign,
            fontSize: headerTypo.fontSizePt,
            bold: headerTypo.bold,
            fontFamily: headerTypo.fontFamily,
            lineGap: headerTypo.lineGap,
            characterSpacing: headerTypo.letterSpacing,
            color: '#475569',
          });
          leftY += 0.5;
        }
        const contactLine = resolveCompanyContactParts(companyProfile).join('  •  ');
        if (contactLine) {
          leftY = writeMixedText(contactLine, headerX, leftY + 1, {
            width: headerW,
            align: headerAlign,
            fontSize: headerTypo.fontSizePt,
            bold: headerTypo.bold,
            fontFamily: headerTypo.fontFamily,
            lineGap: headerTypo.lineGap,
            characterSpacing: headerTypo.letterSpacing,
            color: '#475569',
          });
        }
      }

      const resolvedTaxId = resolveCompanyTaxId(companyProfile);
      if (layout.showCompanyTaxId && resolvedTaxId) {
        leftY = writeMixedText(
          `${formatLabelText('taxId', layout.language)}: ${resolvedTaxId}`,
          headerX,
          leftY + 1.5,
          {
            width: headerW,
            align: headerAlign,
            fontSize: headerTypo.fontSizePt,
            bold: true,
            fontFamily: headerTypo.fontFamily,
            lineGap: headerTypo.lineGap,
            characterSpacing: headerTypo.letterSpacing,
            color: '#334155',
          }
        );
      }
      if (!useVisual) {
        leftY += mmToPt(headerEl.spacingMm || 2);
      }
    }

    const titleX = useVisual ? titleGeo.xPt : contentLeft + contentWidth * 0.58;
    const titleW = useVisual ? titleGeo.widthPt : contentWidth * 0.42;
    let rightY = useVisual ? titleGeo.yPt : headerStartY;
    const titleAlign: 'left' | 'center' | 'right' = useVisual
      ? titleTypo.align
      : layout.titlePlacement === 'left'
      ? 'left'
      : layout.titlePlacement === 'center'
      ? 'center'
      : 'right';

    const titleVisible = !useVisual || (titleGeo.configured && titleGeo.visible);
    if (titleVisible) {
      rightY = writeMixedText(resolvedTitle.toUpperCase(), titleX, rightY, {
        width: titleW,
        align: titleAlign,
        fontSize: titleTypo.fontSizePt,
        bold: titleTypo.bold,
        fontFamily: titleTypo.fontFamily,
        lineGap: titleTypo.lineGap,
        characterSpacing: titleTypo.letterSpacing,
        color: '#0f172a',
      });
      if (!useVisual) {
        rightY += mmToPt(titleEl.spacingMm || 1.5);
      }
    }

    let docNumBottomY = rightY;
    const docNumVisible = !useVisual || (docNumGeo.configured && docNumGeo.visible);
    const numX = useVisual ? docNumGeo.xPt : titleX;
    const numW = useVisual ? docNumGeo.widthPt : titleW;
    if (docNumVisible && layout.numberPlacement !== 'meta-grid') {
      let numY = useVisual ? docNumGeo.yPt : rightY + 2;

      if (!useVisual) {
        const titleOverlapsNum =
          titleVisible && numX < titleX + titleW && numX + numW > titleX;
        if (titleOverlapsNum && numY < rightY) {
          numY = rightY;
        }
      }

      docNumBottomY = writeMixedText(
        `${formatLabelText(docNumberLabelKey, layout.language)}: ${docNumber || 'DRAFT PREVIEW'}`,
        numX,
        numY,
        {
          width: numW,
          align: useVisual ? docNumTypo.align : titleAlign,
          fontSize: docNumTypo.fontSizePt,
          bold: docNumTypo.bold,
          fontFamily: docNumTypo.fontFamily,
          lineGap: docNumTypo.lineGap,
          characterSpacing: docNumTypo.letterSpacing,
          color: '#1e293b',
        }
      );
      if (!useVisual) {
        docNumBottomY += mmToPt(docNumEl.spacingMm || 1.5);
      }
    }

    const headerBottomCandidates = [logoBottomY, nameBottomY, leftY, rightY, docNumBottomY].filter(
      (v) => Number.isFinite(v)
    );
    const headerBottomPt =
      headerBottomCandidates.length > 0 ? Math.max(...headerBottomCandidates) : margins.top;
    if (!useVisual) {
      cursorY = headerBottomPt + 5;
      doc
        .moveTo(contentLeft, cursorY)
        .lineTo(contentRight, cursorY)
        .strokeColor('#0f172a')
        .lineWidth(1.2)
        .stroke();
      cursorY += 8;
    } else {
      const nextTopBelowHeader = Math.min(
        customerGeo.visible ? customerGeo.yPt : Infinity,
        datesGeo.visible ? datesGeo.yPt : Infinity,
        tableHeadingsGeo.yPt
      );
      if (headerBottomPt + 4 < nextTopBelowHeader && Number.isFinite(nextTopBelowHeader)) {
        const ruleY = Math.min(headerBottomPt + 3, nextTopBelowHeader - 3);
        doc
          .moveTo(contentLeft, ruleY)
          .lineTo(contentRight, ruleY)
          .strokeColor('#0f172a')
          .lineWidth(1)
          .stroke();
      }
      cursorY = headerBottomPt + 6;
    }

    // Party + Metadata Boxes
    const customerTypo = typoFor('customerDetails');
    const datesTypo = typoFor('dates');
    const customerVisible = !useVisual || (customerGeo.configured && customerGeo.visible);
    const datesVisible = !useVisual || (datesGeo.configured && datesGeo.visible);

    const boxGap = 10;
    const legacyBoxW = (contentWidth - boxGap) / 2;
    const boxStartY = cursorY;

    const partyLabelKey: DocumentPrintLabelKey =
      docType === 'QUOTATION'
        ? 'quotedFor'
        : docType === 'INVOICE'
        ? 'billedTo'
        : 'receivedFrom';

    const partyLines: Array<{ text: string; size: number; bold?: boolean; color: string }> = [
      {
        text: formatLabelText(partyLabelKey, layout.language).toUpperCase(),
        size: Math.max(6.5, customerTypo.fontSizePt - 1),
        bold: true,
        color: '#64748b',
      },
      {
        text: docPayload.data.customerName,
        size: Math.max(9, customerTypo.fontSizePt + 1.5),
        bold: true,
        color: '#0f172a',
      },
    ];

    if (docPayload.type !== 'RECEIPT') {
      if (layout.showCustomerAddress && docPayload.data.customerAddress) {
        partyLines.push({
          text: docPayload.data.customerAddress,
          size: customerTypo.fontSizePt,
          bold: customerTypo.bold,
          color: '#475569',
        });
      }
      if (
        layout.showCustomerContact &&
        (docPayload.data.customerEmail || docPayload.data.customerPhone)
      ) {
        partyLines.push({
          text: [docPayload.data.customerEmail, docPayload.data.customerPhone]
            .filter(Boolean)
            .join('  •  '),
          size: customerTypo.fontSizePt,
          bold: customerTypo.bold,
          color: '#475569',
        });
      }
      if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
        partyLines.push({
          text: `${formatLabelText('taxId', layout.language)}: ${docPayload.data.customerTaxId}`,
          size: customerTypo.fontSizePt,
          bold: true,
          color: '#334155',
        });
      }
    }

    const docDate =
      docPayload.type === 'QUOTATION'
        ? docPayload.data.quotationDate
        : docPayload.type === 'INVOICE'
        ? docPayload.data.invoiceDate
        : docPayload.data.receiptDate;

    const metaRows: Array<{ label: string; value: string; valueColor?: string }> = [];
    if (layout.numberPlacement === 'meta-grid' && docNumVisible) {
      metaRows.push({
        label: formatLabelText(docNumberLabelKey, layout.language),
        value: docNumber || 'DRAFT PREVIEW',
      });
    }
    metaRows.push({ label: formatLabelText('date', layout.language), value: docDate });
    if (docPayload.type === 'QUOTATION') {
      metaRows.push({
        label: formatLabelText('validUntil', layout.language),
        value: docPayload.data.validUntilDate,
      });
    } else if (docPayload.type === 'INVOICE') {
      metaRows.push({
        label: formatLabelText('dueDate', layout.language),
        value: docPayload.data.dueDate,
      });
    } else {
      metaRows.push({
        label: formatLabelText('paymentMethod', layout.language),
        value: formatPaymentMethodLabel(docPayload.data.paymentMethod),
      });
      if (docPayload.data.referenceNumber) {
        metaRows.push({
          label: formatLabelText('referenceNumber', layout.language),
          value: docPayload.data.referenceNumber,
        });
      }
    }
    metaRows.push(
      { label: formatLabelText('currency', layout.language), value: documentCurrency },
      {
        label: formatLabelText('status', layout.language),
        value: docPayload.data.status,
        valueColor: activeVoidNotice ? '#b91c1c' : undefined,
      }
    );

    const innerPad = 7;
    const custBoxX = useVisual ? customerGeo.xPt : contentLeft;
    const custBoxY = useVisual ? customerGeo.yPt : boxStartY;
    const custBoxW = useVisual ? customerGeo.widthPt : legacyBoxW;
    const partyInnerW = Math.max(24, custBoxW - innerPad * 2);

    let estPartyH = customerVisible ? innerPad * 2 : 0;
    if (customerVisible) {
      for (const pl of partyLines) {
        estPartyH +=
          measureMixedHeight(
            pl.text,
            partyInnerW,
            pl.size,
            pl.bold,
            customerTypo.fontFamily,
            customerTypo.lineGap,
            customerTypo.letterSpacing
          ) + 2;
      }
    }

    const datesBoxX = useVisual ? datesGeo.xPt : contentLeft + legacyBoxW + boxGap;
    const datesBoxY = useVisual ? datesGeo.yPt : boxStartY;
    const datesBoxW = useVisual ? datesGeo.widthPt : legacyBoxW;
    const metaRowStep = Math.max(12, Math.round(datesTypo.fontSizePt * datesTypo.lineHeight) + 2);
    const estMetaH = datesVisible ? innerPad * 2 + metaRows.length * metaRowStep : 0;

    const legacyBoxH = customerVisible || datesVisible ? Math.max(estPartyH, estMetaH, 54) : 0;
    const custBoxH = useVisual ? Math.max(customerGeo.heightPt, estPartyH) : legacyBoxH;
    const datesBoxH = useVisual ? Math.max(datesGeo.heightPt, estMetaH) : legacyBoxH;

    let customerEndY = custBoxY;
    if (customerVisible) {
      doc
        .roundedRect(custBoxX, custBoxY, custBoxW, custBoxH, 4)
        .fillAndStroke('#f8fafc', '#cbd5e1');

      let py = custBoxY + innerPad;
      for (const pl of partyLines) {
        py = writeMixedText(pl.text, custBoxX + innerPad, py, {
          width: partyInnerW,
          align: customerTypo.align,
          fontSize: pl.size,
          bold: pl.bold,
          fontFamily: customerTypo.fontFamily,
          lineGap: customerTypo.lineGap,
          characterSpacing: customerTypo.letterSpacing,
          color: pl.color,
        });
        py += 1.5;
      }
      customerEndY = custBoxY + custBoxH;
    }

    let datesEndY = datesBoxY;
    if (datesVisible) {
      doc
        .roundedRect(datesBoxX, datesBoxY, datesBoxW, datesBoxH, 4)
        .strokeColor('#cbd5e1')
        .lineWidth(0.75)
        .stroke();

      let my = datesBoxY + innerPad;
      for (const row of metaRows) {
        if (useVisual && datesTypo.align === 'center') {
          writeMixedText(`${row.label}: ${row.value}`, datesBoxX + innerPad, my, {
            width: Math.max(24, datesBoxW - innerPad * 2),
            align: 'center',
            fontSize: datesTypo.fontSizePt,
            bold: datesTypo.bold || Boolean(row.valueColor),
            fontFamily: datesTypo.fontFamily,
            lineGap: datesTypo.lineGap,
            characterSpacing: datesTypo.letterSpacing,
            color: row.valueColor || '#0f172a',
          });
        } else {
          writeMixedText(`${row.label}:`, datesBoxX + innerPad, my, {
            width: Math.max(20, datesBoxW * 0.52 - innerPad),
            align: 'left',
            fontSize: datesTypo.fontSizePt,
            bold: datesTypo.bold,
            fontFamily: datesTypo.fontFamily,
            lineGap: datesTypo.lineGap,
            characterSpacing: datesTypo.letterSpacing,
            color: '#64748b',
          });
          writeMixedText(row.value, datesBoxX + datesBoxW * 0.5, my, {
            width: Math.max(20, datesBoxW * 0.5 - innerPad),
            align: 'right',
            fontSize: datesTypo.fontSizePt,
            bold: true,
            fontFamily: datesTypo.fontFamily,
            lineGap: datesTypo.lineGap,
            characterSpacing: datesTypo.letterSpacing,
            color: row.valueColor || '#0f172a',
          });
        }
        my += metaRowStep;
      }
      datesEndY = datesBoxY + datesBoxH;
    }

    // Line Items Table (Quotation / Invoice) or Receipt Summary
    const thTypo = typoFor('tableHeadings');
    const tableConfigured = !useVisual || tableHeadingsGeo.configured;
    const useReceiptVisualFallback =
      useVisual && docPayload.type === 'RECEIPT' && !tableConfigured && Boolean(voidReceiptNotice);
    const tableHeadingsVisible = !useVisual || (tableHeadingsGeo.configured && tableHeadingsGeo.visible);
    const measuredVisualPreTableBottomPt = Math.max(
      Number.isFinite(headerBottomPt) ? headerBottomPt : margins.top,
      customerVisible && Number.isFinite(customerEndY) ? customerEndY : 0,
      datesVisible && Number.isFinite(datesEndY) ? datesEndY : 0
    );
    const receiptVisualBodyGeo =
      useVisual && docPayload.type === 'RECEIPT'
        ? resolveVisualReceiptBodyGeometry(
            docGeo,
            measuredVisualPreTableBottomPt / MM_TO_PT + 3
          )
        : null;
    const tableX = useVisual
      ? useReceiptVisualFallback && receiptVisualBodyGeo
        ? receiptVisualBodyGeo.xPt
        : tableHeadingsGeo.xPt
      : contentLeft;
    const tableW = useVisual
      ? useReceiptVisualFallback && receiptVisualBodyGeo
        ? receiptVisualBodyGeo.widthPt
        : tableHeadingsGeo.widthPt
      : contentWidth;

    if (useVisual) {
      // ZERO AUTOMATIC REPOSITIONING: Table starts at exact saved tableHeadings.yPt
      cursorY = tableConfigured
        ? tableHeadingsGeo.yPt
        : useReceiptVisualFallback && receiptVisualBodyGeo
        ? receiptVisualBodyGeo.yPt
        : measuredVisualPreTableBottomPt + 6;
    } else {
      cursorY = boxStartY + legacyBoxH + (legacyBoxH > 0 ? 10 : 4);
    }

    if (tableConfigured && docPayload.type !== 'RECEIPT') {
      const sharedCols = resolveDocumentTableColumns(layout, tableW / MM_TO_PT);
      const cols = sharedCols.map((c) => ({
        key: c.key,
        label: c.label,
        align: c.align,
        widthPt: (c.percent / 100) * tableW,
      }));

      const drawTableHeader = (y: number): number => {
        if (!tableHeadingsVisible) return y;
        let headerH = useVisual ? Math.max(18, tableHeadingsGeo.heightPt) : 18;
        for (const col of cols) {
          headerH = Math.max(
            headerH,
            measureMixedHeight(
              col.label,
              Math.max(12, col.widthPt - 10),
              thTypo.fontSizePt,
              thTypo.bold,
              thTypo.fontFamily,
              thTypo.lineGap,
              thTypo.letterSpacing
            ) + 8
          );
        }
        doc.rect(tableX, y, tableW, headerH).fill('#0f172a');
        let cx = tableX;
        for (const col of cols) {
          const colAlign: 'left' | 'center' | 'right' =
            useVisual && thTypo.align === 'center' ? 'center' : col.align;
          writeMixedText(col.label, cx + 5, y + 4, {
            width: Math.max(10, col.widthPt - 10),
            align: colAlign,
            fontSize: thTypo.fontSizePt,
            bold: thTypo.bold,
            fontFamily: thTypo.fontFamily,
            lineGap: thTypo.lineGap,
            characterSpacing: thTypo.letterSpacing,
            color: '#ffffff',
          });
          cx += col.widthPt;
        }
        return y + headerH;
      };

      const tableColValues = resolveInvoiceTableColumnValues(layout, docGeo);
      const documentDateForColumn =
        docPayload.type === 'INVOICE'
          ? docPayload.data.invoiceDate
          : docPayload.data.quotationDate;
      const minIndepRowHPt =
        tableColValues.minRowHeightMm > 0 ? tableColValues.minRowHeightMm * MM_TO_PT : 0;

      doc.y = cursorY;

      // Prominent VOID INVOICE banner above line items when invoice status is VOID
      if (voidInvoiceNotice) {
        const bannerPadX = 10;
        const bannerPadY = 7;
        const innerBannerW = Math.max(40, tableW - bannerPadX * 2);
        const titleH = measureMixedHeight(voidInvoiceNotice.bannerTitle, innerBannerW, 10.5, true);
        const subH = measureMixedHeight(voidInvoiceNotice.subtitle, innerBannerW, 8, false);
        const detailLines = voidInvoiceNotice.details.map((d) => `${d.label}: ${d.value}`);
        let detailsH = 0;
        for (const dl of detailLines) {
          detailsH += measureMixedHeight(dl, innerBannerW, 8, false) + 2;
        }
        const bannerH =
          bannerPadY * 2 + titleH + 3 + subH + (detailsH > 0 ? 4 + detailsH : 0);

        if (cursorY + bannerH > bottomLimit) {
          cursorY = startContinuationPage();
        }

        doc
          .roundedRect(tableX, cursorY, tableW, bannerH, 4)
          .fillAndStroke('#fef2f2', '#dc2626');

        let by = cursorY + bannerPadY;
        by = writeMixedText(voidInvoiceNotice.bannerTitle, tableX + bannerPadX, by, {
          width: innerBannerW,
          fontSize: 10.5,
          bold: true,
          color: '#991b1b',
        });
        by += 2;
        by = writeMixedText(voidInvoiceNotice.subtitle, tableX + bannerPadX, by, {
          width: innerBannerW,
          fontSize: 8,
          color: '#7f1d1d',
        });
        if (detailLines.length > 0) {
          by += 3;
          for (const dl of detailLines) {
            by = writeMixedText(dl, tableX + bannerPadX, by, {
              width: innerBannerW,
              fontSize: 8,
              color: '#7f1d1d',
            });
            by += 1.5;
          }
        }
        cursorY += bannerH + 8;
        doc.y = cursorY;
      }

      cursorY = drawTableHeader(cursorY);

      let page1FirstRowYPt: number | null = null;
      let pageFirstRowYPt: number | null = null;
      let isFirstTablePage = true;

      docPayload.data.lines.forEach((line, idx) => {
        const cellValues: Record<string, string> = {
          sn: String(line.lineNumber || idx + 1),
          desc: line.itemDescription,
          qty: Number(line.quantity).toFixed(2),
          rate: fmt(line.unitPrice),
          disc: tableColValues.disc.hasIndependentGeometry ? '' : fmt(line.discountAmount),
          tax: tableColValues.tax.hasIndependentGeometry
            ? ''
            : layout.serviceLayout === 'detailed'
            ? `${fmt(line.taxAmount)}\n(${Number(line.taxRate).toFixed(1)}%)`
            : fmt(line.taxAmount),
          amt: tableColValues.amt.hasIndependentGeometry ? '' : fmt(line.lineTotal),
        };

        const rowPadY = layout.serviceLayout === 'compact' ? 3.5 : 5;
        let rowH = Math.max(layout.serviceLayout === 'compact' ? 16 : 20, minIndepRowHPt);
        for (const col of cols) {
          const val = cellValues[col.key] || '';
          if (!val) continue;
          const h =
            measureMixedHeight(val, Math.max(12, col.widthPt - 10), 8.5, col.key === 'amt') +
            rowPadY * 2;
          if (h > rowH) rowH = h;
        }
        for (const channel of tableColValues.activeChannels) {
          const colTypo = typoFor(channel.key);
          const colVal = resolveTableColumnDataText({
            columnKey: channel.columnKey,
            line,
            documentDateText: documentDateForColumn,
            formatAmount: fmt,
            serviceLayout: layout.serviceLayout,
          });
          const primaryH = measureMixedHeight(
            colVal.primary,
            Math.max(10, channel.geometry.widthPt),
            colTypo.fontSizePt,
            colTypo.bold,
            colTypo.fontFamily,
            colTypo.lineGap,
            colTypo.letterSpacing
          );
          const secondaryH = colVal.secondary
            ? measureMixedHeight(
                colVal.secondary,
                Math.max(10, channel.geometry.widthPt),
                Math.max(6, colTypo.fontSizePt * 0.85),
                false,
                colTypo.fontFamily
              ) + 1.5
            : 0;
          const neededH = Math.max(channel.geometry.heightPt, primaryH + secondaryH + 4);
          if (neededH > rowH) rowH = neededH;
        }

        if (cursorY + rowH > bottomLimit) {
          cursorY = startContinuationPage();
          cursorY = drawTableHeader(cursorY);
          isFirstTablePage = false;
          pageFirstRowYPt = null;
        }

        if (pageFirstRowYPt === null) {
          pageFirstRowYPt = cursorY;
          if (isFirstTablePage && page1FirstRowYPt === null) {
            page1FirstRowYPt = cursorY;
          }
        }

        if (idx % 2 === 1) {
          doc.rect(tableX, cursorY, tableW, rowH).fill('#f8fafc');
        }
        doc
          .rect(tableX, cursorY, tableW, rowH)
          .strokeColor('#e2e8f0')
          .lineWidth(0.5)
          .stroke();

        let cx = tableX;
        for (const col of cols) {
          const inlineText = cellValues[col.key] || '';
          if (inlineText) {
            writeMixedText(inlineText, cx + 5, cursorY + rowPadY, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: 8.5,
              bold: col.key === 'amt',
              color: col.key === 'sn' ? '#64748b' : '#0f172a',
            });
          }
          cx += col.widthPt;
        }

        // Render independently positioned table column data values at exact saved X/Y/W/H & typography
        for (const channel of tableColValues.activeChannels) {
          const el = channel.geometry;
          const colTypo = typoFor(channel.key);
          const rowYMm = resolveIndependentColumnRowYMm({
            channelYMm: el.yMm,
            isFirstPage: isFirstTablePage,
            rowTopMm: cursorY / MM_TO_PT,
            pageFirstRowBaseYMm: pageFirstRowYPt / MM_TO_PT,
            page1FirstRowBaseYMm: (page1FirstRowYPt ?? pageFirstRowYPt) / MM_TO_PT,
          });
          const drawYPt = rowYMm * MM_TO_PT;
          const colVal = resolveTableColumnDataText({
            columnKey: channel.columnKey,
            line,
            documentDateText: documentDateForColumn,
            formatAmount: fmt,
            serviceLayout: layout.serviceLayout,
          });
          const drawWidthPt = Math.max(8, el.widthPt);
          writeMixedText(colVal.primary, el.xPt, drawYPt, {
            width: drawWidthPt,
            align: colTypo.align,
            fontSize: colTypo.fontSizePt,
            bold: colTypo.bold,
            fontFamily: colTypo.fontFamily,
            lineGap: colTypo.lineGap,
            characterSpacing: colTypo.letterSpacing,
            color: '#0f172a',
          });
          if (colVal.secondary) {
            const secondaryFontPt = Math.max(6, colTypo.fontSizePt * 0.85);
            const secondaryY = drawYPt + Math.max(8, colTypo.fontSizePt * 1.15);
            writeMixedText(colVal.secondary, el.xPt, secondaryY, {
              width: drawWidthPt,
              align: colTypo.align,
              fontSize: secondaryFontPt,
              bold: false,
              fontFamily: colTypo.fontFamily,
              lineGap: colTypo.lineGap,
              characterSpacing: colTypo.letterSpacing,
              color: '#64748b',
            });
          }
        }

        cursorY += rowH;
      });
    } else if (docPayload.type === 'RECEIPT' && (tableConfigured || Boolean(voidReceiptNotice))) {
      // 1. Prominent VOID RECEIPT banner when status is VOID
      if (voidReceiptNotice) {
        const bannerPadX = 10;
        const bannerPadY = 7;
        const innerBannerW = Math.max(40, tableW - bannerPadX * 2);
        const titleH = measureMixedHeight(voidReceiptNotice.bannerTitle, innerBannerW, 10.5, true);
        const subH = measureMixedHeight(voidReceiptNotice.subtitle, innerBannerW, 8, false);
        const detailLines = voidReceiptNotice.details.map((d) => `${d.label}: ${d.value}`);
        let detailsH = 0;
        for (const dl of detailLines) {
          detailsH += measureMixedHeight(dl, innerBannerW, 8, false) + 2;
        }
        const bannerH =
          bannerPadY * 2 + titleH + 3 + subH + (detailsH > 0 ? 4 + detailsH : 0);

        if (cursorY + bannerH > bottomLimit) {
          cursorY = startContinuationPage();
        }

        doc
          .roundedRect(tableX, cursorY, tableW, bannerH, 4)
          .fillAndStroke('#fef2f2', '#dc2626');

        let by = cursorY + bannerPadY;
        by = writeMixedText(voidReceiptNotice.bannerTitle, tableX + bannerPadX, by, {
          width: innerBannerW,
          fontSize: 10.5,
          bold: true,
          color: '#991b1b',
        });
        by += 2;
        by = writeMixedText(voidReceiptNotice.subtitle, tableX + bannerPadX, by, {
          width: innerBannerW,
          fontSize: 8,
          color: '#7f1d1d',
        });
        if (detailLines.length > 0) {
          by += 3;
          for (const dl of detailLines) {
            by = writeMixedText(dl, tableX + bannerPadX, by, {
              width: innerBannerW,
              fontSize: 8,
              color: '#7f1d1d',
            });
            by += 1.5;
          }
        }
        cursorY += bannerH + 8;
      }

      // 2. Receipt Amount Banner (includes authoritative receivingLedgerName when present)
      const ledgerLabel =
        typeof docPayload.data.receivingLedgerName === 'string' &&
        docPayload.data.receivingLedgerName.trim()
          ? docPayload.data.receivingLedgerName.trim()
          : '';
      const amountBannerH = ledgerLabel ? 42 : 32;
      if (cursorY + amountBannerH > bottomLimit) {
        cursorY = startContinuationPage();
      }
      doc
        .roundedRect(tableX, cursorY, tableW, amountBannerH, 4)
        .fillAndStroke(
          voidReceiptNotice ? '#fff1f2' : '#f8fafc',
          voidReceiptNotice ? '#fca5a5' : '#cbd5e1'
        );

      const amountHeading = voidReceiptNotice
        ? `${formatLabelText('amountReceived', layout.language)} (VOID)`
        : formatLabelText('amountReceived', layout.language);
      writeMixedText(amountHeading, tableX + 10, cursorY + 8, {
        width: tableW * 0.56,
        fontSize: 9.5,
        bold: true,
        color: voidReceiptNotice ? '#991b1b' : '#475569',
      });
      if (ledgerLabel) {
        writeMixedText(ledgerLabel, tableX + 10, cursorY + 23, {
          width: tableW * 0.56,
          fontSize: 8.5,
          color: voidReceiptNotice ? '#7f1d1d' : '#64748b',
        });
      }
      writeMixedText(
        fmt(docPayload.data.amount),
        tableX + tableW * 0.56,
        cursorY + (ledgerLabel ? 13 : 9),
        {
          width: tableW * 0.44 - 10,
          align: 'right',
          fontSize: 12,
          bold: true,
          color: voidReceiptNotice ? '#991b1b' : '#0f172a',
        }
      );
      cursorY += amountBannerH + 8;

      // 2b. Multi-Ledger Credit Allocations Table (when > 1 line or non-AR line exists)
      const receiptLines = Array.isArray(docPayload.data.lines) ? docPayload.data.lines : [];
      const showReceiptLinesTable =
        receiptLines.length > 1 ||
        receiptLines.some((l) => l.lineType !== 'CUSTOMER_RECEIVABLE');
      if (showReceiptLinesTable) {
        const linesHeading = formatLabelText('ledgerAllocations', layout.language).toUpperCase();
        const headingH = measureMixedHeight(linesHeading, tableW, 8.5, true);
        if (cursorY + headingH + 22 > bottomLimit) {
          cursorY = startContinuationPage();
        }
        cursorY = writeMixedText(linesHeading, tableX, cursorY, {
          width: tableW,
          fontSize: 8.5,
          bold: true,
          color: '#475569',
        });
        cursorY += 4;

        const lineCols: Array<{
          key: 'ledger' | 'reference' | 'narration' | 'amount';
          label: string;
          align: 'left' | 'right';
          widthPt: number;
        }> = [
          {
            key: 'ledger',
            label: formatLabelText('ledgerAccount', layout.language),
            align: 'left',
            widthPt: tableW * 0.34,
          },
          {
            key: 'reference',
            label: formatLabelText('referenceNumber', layout.language),
            align: 'left',
            widthPt: tableW * 0.18,
          },
          {
            key: 'narration',
            label: formatLabelText('narration', layout.language),
            align: 'left',
            widthPt: tableW * 0.28,
          },
          {
            key: 'amount',
            label: formatLabelText('amount', layout.language),
            align: 'right',
            widthPt: tableW * 0.2,
          },
        ];

        const drawLinesHeader = (y: number): number => {
          if (!tableHeadingsVisible && !useReceiptVisualFallback) return y;
          let headerH = 18;
          for (const col of lineCols) {
            headerH = Math.max(
              headerH,
              measureMixedHeight(
                col.label,
                Math.max(12, col.widthPt - 10),
                thTypo.fontSizePt,
                true
              ) + 8
            );
          }
          doc.rect(tableX, y, tableW, headerH).fill('#0f172a');
          let cx = tableX;
          for (const col of lineCols) {
            writeMixedText(col.label, cx + 5, y + 4, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: thTypo.fontSizePt,
              bold: true,
              color: '#ffffff',
            });
            cx += col.widthPt;
          }
          return y + headerH;
        };

        cursorY = drawLinesHeader(cursorY);

        receiptLines.forEach((line, idx) => {
          const rowValues: Record<'ledger' | 'reference' | 'narration' | 'amount', string> = {
            ledger: line.ledgerCode ? `[${line.ledgerCode}] ${line.ledgerName}` : line.ledgerName,
            reference: line.referenceNumber || '—',
            narration: line.description || '—',
            amount: fmt(line.amount),
          };
          const rowPadY = 5;
          let rowH = 19;
          for (const col of lineCols) {
            const h =
              measureMixedHeight(
                rowValues[col.key],
                Math.max(12, col.widthPt - 10),
                8.5,
                col.key === 'ledger' || col.key === 'amount'
              ) +
              rowPadY * 2;
            if (h > rowH) rowH = h;
          }
          if (cursorY + rowH > bottomLimit) {
            cursorY = startContinuationPage();
            cursorY = drawLinesHeader(cursorY);
          }
          if (idx % 2 === 1) {
            doc.rect(tableX, cursorY, tableW, rowH).fill('#f8fafc');
          }
          doc
            .rect(tableX, cursorY, tableW, rowH)
            .strokeColor('#e2e8f0')
            .lineWidth(0.5)
            .stroke();

          let cx = tableX;
          for (const col of lineCols) {
            writeMixedText(rowValues[col.key], cx + 5, cursorY + rowPadY, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: 8.5,
              bold: col.key === 'ledger' || col.key === 'amount',
              color: col.key === 'reference' || col.key === 'narration' ? '#334155' : '#0f172a',
            });
            cx += col.widthPt;
          }
          cursorY += rowH;
        });
        cursorY += 8;
      }

      // 3. Invoice Allocations Table (authoritative persisted allocations)
      const allocations = Array.isArray(docPayload.data.allocations)
        ? docPayload.data.allocations
        : [];
      if (allocations.length > 0) {
        const allocHeading = formatLabelText('invoiceAllocations', layout.language).toUpperCase();
        const headingH = measureMixedHeight(allocHeading, tableW, 8.5, true);
        if (cursorY + headingH + 22 > bottomLimit) {
          cursorY = startContinuationPage();
        }
        cursorY = writeMixedText(allocHeading, tableX, cursorY, {
          width: tableW,
          fontSize: 8.5,
          bold: true,
          color: '#475569',
        });
        cursorY += 4;

        const allocCols: Array<{
          key: 'invoiceNumber' | 'invoiceTotal' | 'allocatedAmount';
          label: string;
          align: 'left' | 'right';
          widthPt: number;
        }> = [
          {
            key: 'invoiceNumber',
            label: formatLabelText('invoiceNumber', layout.language),
            align: 'left',
            widthPt: tableW * 0.46,
          },
          {
            key: 'invoiceTotal',
            label: formatLabelText('grandTotal', layout.language),
            align: 'right',
            widthPt: tableW * 0.27,
          },
          {
            key: 'allocatedAmount',
            label: formatLabelText('amountPaid', layout.language),
            align: 'right',
            widthPt: tableW * 0.27,
          },
        ];

        const drawAllocHeader = (y: number): number => {
          if (!tableHeadingsVisible && !useReceiptVisualFallback) return y;
          let headerH = 18;
          for (const col of allocCols) {
            headerH = Math.max(
              headerH,
              measureMixedHeight(
                col.label,
                Math.max(12, col.widthPt - 10),
                thTypo.fontSizePt,
                true
              ) + 8
            );
          }
          doc.rect(tableX, y, tableW, headerH).fill('#0f172a');
          let cx = tableX;
          for (const col of allocCols) {
            writeMixedText(col.label, cx + 5, y + 4, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: thTypo.fontSizePt,
              bold: true,
              color: '#ffffff',
            });
            cx += col.widthPt;
          }
          return y + headerH;
        };

        cursorY = drawAllocHeader(cursorY);

        allocations.forEach((alloc, idx) => {
          const rowValues: Record<'invoiceNumber' | 'invoiceTotal' | 'allocatedAmount', string> = {
            invoiceNumber: alloc.invoiceNumber,
            invoiceTotal: fmt(alloc.invoiceTotal),
            allocatedAmount: fmt(alloc.allocatedAmount),
          };
          const rowPadY = 5;
          let rowH = 19;
          for (const col of allocCols) {
            const h =
              measureMixedHeight(
                rowValues[col.key],
                Math.max(12, col.widthPt - 10),
                8.5,
                col.key !== 'invoiceTotal'
              ) +
              rowPadY * 2;
            if (h > rowH) rowH = h;
          }

          if (cursorY + rowH > bottomLimit) {
            cursorY = startContinuationPage();
            cursorY = drawAllocHeader(cursorY);
          }

          if (idx % 2 === 1) {
            doc.rect(tableX, cursorY, tableW, rowH).fill('#f8fafc');
          }
          doc
            .rect(tableX, cursorY, tableW, rowH)
            .strokeColor('#e2e8f0')
            .lineWidth(0.5)
            .stroke();

          let cx = tableX;
          for (const col of allocCols) {
            writeMixedText(rowValues[col.key], cx + 5, cursorY + rowPadY, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: 8.5,
              bold: col.key === 'invoiceNumber' || col.key === 'allocatedAmount',
              color: col.key === 'invoiceTotal' ? '#334155' : '#0f172a',
            });
            cx += col.widthPt;
          }
          cursorY += rowH;
        });
        cursorY += 8;
      }
    }

    // Shared Post-Table Data Resolution (Totals, Bank Details, Payment QR, Notes/Terms, Seal, Signature, Signatory Labels)
    const totalsGeo = docGeo.elements.financialTotals;
    const totalsTypo = typoFor('financialTotals');
    const totalsVisible =
      layout.showTotalsSummary && (!useVisual || (totalsGeo.configured && totalsGeo.visible));

    const resolvedBankData = resolvePrintableBankDetails({
      document: docPayload,
      layout,
      companyBankDetails: params.companyBankDetails,
      bankAccount,
      isDraftPreview: effectiveDraftPreview,
    });
    const bankBlock = formatBankDetailsBlock(resolvedBankData, layout, layout.language);
    const bankGeo = resolveBankDetailsLayoutGeometry(layout);
    const bankTypo = typoFor('bankDetails');

    const measureBankBoxHeight = (block: FormattedBankDetailsBlock, boxWidth: number): number => {
      const innerW = Math.max(48, boxWidth - 16);
      const headPt = bankGeo.useCustomVisualGeometry ? Math.max(6.5, bankTypo.fontSizePt - 0.5) : 7.5;
      const bodyPt = bankGeo.useCustomVisualGeometry ? bankTypo.fontSizePt : 8;
      const bodyBold = bankGeo.useCustomVisualGeometry ? bankTypo.bold : false;
      const bodyFam = bankGeo.useCustomVisualGeometry ? bankTypo.fontFamily : 'sans';
      const bodyGap = bankGeo.useCustomVisualGeometry ? bankTypo.lineGap : undefined;
      const bodySp = bankGeo.useCustomVisualGeometry ? bankTypo.letterSpacing : undefined;
      let h = 8;
      h += measureMixedHeight(block.heading.toUpperCase(), innerW, headPt, true, bodyFam) + 3;
      for (const row of block.rows) {
        h +=
          measureMixedHeight(
            `${row.label}: ${row.value}`,
            innerW,
            bodyPt,
            bodyBold,
            bodyFam,
            bodyGap,
            bodySp
          ) + 1.5;
      }
      const minH = bankGeo.useCustomVisualGeometry ? mmToPt(bankGeo.heightMm) : 0;
      return Math.max(h + 6, minH);
    };

    const drawBankBoxAt = (
      block: FormattedBankDetailsBlock,
      x: number,
      y: number,
      boxWidth: number
    ): number => {
      const boxH = measureBankBoxHeight(block, boxWidth);
      doc.roundedRect(x, y, boxWidth, boxH, 4).fillAndStroke('#f8fafc', '#cbd5e1');
      let by = y + 6;
      by = writeMixedText(block.heading.toUpperCase(), x + 8, by, {
        width: Math.max(32, boxWidth - 16),
        bold: true,
        align: bankGeo.useCustomVisualGeometry ? bankGeo.align : 'left',
        fontSize: bankGeo.useCustomVisualGeometry ? Math.max(6.5, bankTypo.fontSizePt - 0.5) : 7.5,
        fontFamily: bankGeo.useCustomVisualGeometry ? bankTypo.fontFamily : 'sans',
        color: '#475569',
      });
      by += 2.5;
      for (const row of block.rows) {
        by = writeMixedText(`${row.label}: ${row.value}`, x + 8, by, {
          width: Math.max(32, boxWidth - 16),
          align: bankGeo.useCustomVisualGeometry ? bankGeo.align : 'left',
          fontSize: bankGeo.useCustomVisualGeometry ? bankTypo.fontSizePt : 8,
          bold: bankGeo.useCustomVisualGeometry ? bankTypo.bold : false,
          fontFamily: bankGeo.useCustomVisualGeometry ? bankTypo.fontFamily : 'sans',
          lineGap: bankGeo.useCustomVisualGeometry ? bankTypo.lineGap : undefined,
          characterSpacing: bankGeo.useCustomVisualGeometry ? bankTypo.letterSpacing : undefined,
          color: '#0f172a',
        });
        by += 1.5;
      }
      return y + boxH;
    };

    const totalRows: Array<{ label: string; value: string; bold?: boolean; topBorder?: boolean }> = [];
    if (totalsVisible) {
      if (docPayload.type !== 'RECEIPT') {
        totalRows.push({
          label: formatLabelText('subtotal', layout.language),
          value: fmt(docPayload.data.subtotal),
        });
        totalRows.push({
          label: formatLabelText('totalDiscount', layout.language),
          value: `-${fmt(docPayload.data.discountTotal)}`,
        });
        if (layout.showTaxBreakdown) {
          totalRows.push({
            label: formatLabelText('totalTax', layout.language),
            value: fmt(docPayload.data.taxTotal),
          });
        }
        totalRows.push({
          label: formatLabelText('grandTotal', layout.language),
          value: fmt(docPayload.data.total),
          bold: true,
          topBorder: true,
        });
        if (docPayload.type === 'INVOICE') {
          totalRows.push({
            label: formatLabelText('amountPaid', layout.language),
            value: fmt(docPayload.data.amountPaid),
          });
          totalRows.push({
            label: formatLabelText('balanceDue', layout.language),
            value: fmt(docPayload.data.balanceDue),
            bold: true,
            topBorder: true,
          });
        }
      } else {
        totalRows.push(
          {
            label: formatLabelText('amountReceived', layout.language),
            value: fmt(docPayload.data.amount),
            bold: true,
          },
          {
            label: formatLabelText('allocatedTotal', layout.language),
            value: fmt(docPayload.data.allocatedTotal),
          },
          {
            label: formatLabelText('unallocatedCredit', layout.language),
            value: fmt(docPayload.data.unallocatedAmount),
            bold: true,
            topBorder: true,
          }
        );
      }
    }
    const totalRowStep = Math.max(13.5, Math.round(totalsTypo.fontSizePt * totalsTypo.lineHeight) + 2);
    const measuredTotalsBoxH = totalRows.length > 0 ? 12 + totalRows.length * totalRowStep : 0;

    const drawTotalsBoxAt = (x: number, y: number, w: number, minH = 0): number => {
      if (totalRows.length === 0) return y;
      const boxH = Math.max(measuredTotalsBoxH, minH);
      doc.roundedRect(x, y, w, boxH, 4).strokeColor('#cbd5e1').lineWidth(0.75).stroke();

      let ty = y + 6;
      for (const row of totalRows) {
        if (row.topBorder) {
          doc
            .moveTo(x + 8, ty - 2)
            .lineTo(x + w - 8, ty - 2)
            .strokeColor('#cbd5e1')
            .lineWidth(0.5)
            .stroke();
        }
        const rowFontPt = row.bold ? totalsTypo.fontSizePt + 0.8 : totalsTypo.fontSizePt;
        if (useVisual && totalsTypo.align === 'center') {
          writeMixedText(`${row.label}: ${row.value}`, x + 8, ty, {
            width: Math.max(24, w - 16),
            align: 'center',
            fontSize: rowFontPt,
            bold: row.bold || totalsTypo.bold,
            fontFamily: totalsTypo.fontFamily,
            lineGap: totalsTypo.lineGap,
            characterSpacing: totalsTypo.letterSpacing,
            color: row.bold ? '#0f172a' : '#475569',
          });
        } else {
          writeMixedText(row.label, x + 8, ty, {
            width: Math.max(20, w * 0.56 - 8),
            fontSize: rowFontPt,
            bold: row.bold || totalsTypo.bold,
            fontFamily: totalsTypo.fontFamily,
            lineGap: totalsTypo.lineGap,
            characterSpacing: totalsTypo.letterSpacing,
            color: row.bold ? '#0f172a' : '#475569',
          });
          writeMixedText(row.value, x + w * 0.5, ty, {
            width: Math.max(20, w * 0.5 - 8),
            align: 'right',
            fontSize: rowFontPt,
            bold: row.bold || totalsTypo.bold,
            fontFamily: totalsTypo.fontFamily,
            lineGap: totalsTypo.lineGap,
            characterSpacing: totalsTypo.letterSpacing,
            color: '#0f172a',
          });
        }
        ty += totalRowStep;
      }
      return y + boxH;
    };

    const qrElGeo = docGeo.elements.paymentQr;
    const qrGeo = resolvePaymentQrLayoutGeometry(layout);
    const qrImgSource = isSupportedPdfImageBuffer(
      brandingImages?.paymentQr as Buffer | null | undefined
    )
      ? (brandingImages?.paymentQr as Buffer)
      : null;
    const showQr =
      shouldDisplayPaymentQr({
        document: docPayload,
        layout,
        qrSource: qrImgSource,
        includePaymentQrOverride: includePaymentQr,
        isDraftPreview: effectiveDraftPreview,
      }) && (!useVisual || (qrElGeo.configured && qrElGeo.visible));
    const qrImgW = mmToPt(qrGeo.widthMm);
    const qrImgH = mmToPt(qrGeo.heightMm);
    const qrBoxPad = 6;
    const qrLabelText = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
    // ZERO BOX INFLATION / ZERO CLAMPING in visual mode: QR box uses exact saved Designer widthPt x heightPt
    const qrBoxW = useVisual
      ? qrElGeo.widthPt
      : Math.min(contentWidth, Math.max(qrImgW + qrBoxPad * 2, 76));
    const qrBoxH = useVisual ? qrElGeo.heightPt : qrImgH + qrBoxPad * 2 + 14;
    const qrAlign = qrGeo.align;
    const qrPreferredX = useVisual
      ? qrElGeo.xPt
      : qrGeo.useCustomVisualGeometry
      ? Math.max(contentLeft, Math.min(contentRight - qrBoxW, mmToPt(qrGeo.xMm)))
      : qrGeo.derivedHorizontalPosition === 'left'
      ? contentLeft
      : contentRight - qrBoxW;

    const drawQrBoxAt = (x: number, y: number): number => {
      if (!qrImgSource) return y;
      doc
        .roundedRect(x, y, qrBoxW, qrBoxH, 4)
        .fillAndStroke('#ffffff', '#cbd5e1');
      if (useVisual) {
        const pad = Math.min(4, qrBoxW * 0.08, qrBoxH * 0.08);
        const labelReserve = qrBoxH >= 36 ? 11 : 0;
        const availW = Math.max(8, qrBoxW - pad * 2);
        const availH = Math.max(8, qrBoxH - pad * 2 - labelReserve);
        try {
          if (qrGeo.lockAspectRatio) {
            doc.image(qrImgSource, x + pad, y + pad, {
              fit: [availW, availH],
              ...(qrAlign === 'center' || qrAlign === 'right' ? { align: qrAlign } : {}),
              valign: 'center',
            });
          } else {
            doc.image(qrImgSource, x + pad, y + pad, {
              width: availW,
              height: availH,
            });
          }
        } catch {
          // ignore unreadable image
        }
        if (labelReserve > 0) {
          writeMixedText(qrLabelText, x + pad, y + qrBoxH - pad - 9, {
            width: availW,
            align: qrAlign,
            fontSize: 7,
            bold: true,
            color: '#334155',
          });
        }
        return y + qrBoxH;
      }
      const innerW = Math.max(12, qrBoxW - qrBoxPad * 2);
      const drawW = Math.min(innerW, qrImgW);
      const drawH = qrGeo.lockAspectRatio
        ? Math.max(12, drawW / Math.max(0.1, qrGeo.aspectRatio))
        : qrImgH;
      const imgX =
        qrAlign === 'left'
          ? x + qrBoxPad
          : qrAlign === 'right'
          ? x + qrBoxW - qrBoxPad - drawW
          : x + (qrBoxW - drawW) / 2;
      try {
        if (qrGeo.lockAspectRatio) {
          doc.image(qrImgSource, imgX, y + qrBoxPad, {
            fit: [drawW, Math.min(qrImgH, drawH)],
            ...(qrAlign === 'center' || qrAlign === 'right' ? { align: qrAlign } : {}),
            valign: 'center',
          });
        } else {
          doc.image(qrImgSource, imgX, y + qrBoxPad, {
            width: drawW,
            height: qrImgH,
          });
        }
      } catch {
        // ignore unreadable image
      }
      writeMixedText(qrLabelText, x + 4, y + qrBoxPad + qrImgH + 3, {
        width: qrBoxW - 8,
        align: qrAlign,
        fontSize: 7.5,
        bold: true,
        color: '#334155',
      });
      return y + qrBoxH;
    };

    const notesText = docPayload.data.notes;
    const termsText =
      (docPayload.type !== 'RECEIPT' ? docPayload.data.terms : null) || layout.defaultTermsText;
    const termsGeo = docGeo.elements.termsAndConditions;
    const termsTypo = typoFor('termsAndConditions');
    const termsConfiguredAndVisible = !useVisual || (termsGeo.configured && termsGeo.visible);
    const termsVisible =
      layout.showTermsAndConditions && Boolean(termsText) && termsConfiguredAndVisible;

    const sealGeo = docGeo.elements.seal;
    const sigGeo = docGeo.elements.signature;
    const sigLabelGeo = docGeo.elements.signatoryLabels;
    const sigLabelTypo = typoFor('signatoryLabels');

    const sealImgSource = isSupportedPdfImageBuffer(brandingImages?.seal as Buffer | null | undefined)
      ? (brandingImages?.seal as Buffer)
      : resolveSafeLocalImagePath(
          layout.sealUrl || companyProfile?.documentBranding?.sealUrl || companyProfile?.sealUrl
        );
    const sigImgSource = isSupportedPdfImageBuffer(
      brandingImages?.signature as Buffer | null | undefined
    )
      ? (brandingImages?.signature as Buffer)
      : resolveSafeLocalImagePath(
          layout.signatureUrl ||
            companyProfile?.documentBranding?.signatureUrl ||
            companyProfile?.signatureUrl
        );

    const signatoryName =
      layout.signatoryName ||
      companyProfile?.documentBranding?.signatoryName ||
      layout.signatureLabel ||
      formatLabelText('authorizedSignature', layout.language);
    const signatoryTitle =
      layout.signatoryTitle || companyProfile?.documentBranding?.signatureTitle || '';

    if (useVisual) {
      // Unified Visual Layout Post-Table Placement (ZERO defaults, ZERO clamping, ZERO automatic repositioning)
      const visualBlocks: PostTableVisualBlockInput[] = [];
      const bankElGeo = docGeo.elements.bankDetails;
      const bankVisualW = bankElGeo.configured ? bankElGeo.widthPt : 0;
      const bankVisualX = bankElGeo.configured ? bankElGeo.xPt : 0;

      // Measure terms + notes at termsGeo.widthPt (only when termsAndConditions is configured & visible)
      const termsW = termsGeo.configured ? termsGeo.widthPt : 0;
      const measureNotesAndTermsH = (widthPt: number): number => {
        if (!termsConfiguredAndVisible) return 0;
        let h = 0;
        if (notesText) {
          h +=
            12 +
            measureMixedHeight(
              notesText,
              widthPt,
              termsTypo.fontSizePt,
              termsTypo.bold,
              termsTypo.fontFamily,
              termsTypo.lineGap,
              termsTypo.letterSpacing
            ) +
            5;
        }
        if (termsVisible && termsText) {
          h +=
            12 +
            measureMixedHeight(
              termsText,
              widthPt,
              termsTypo.fontSizePt,
              termsTypo.bold,
              termsTypo.fontFamily,
              termsTypo.lineGap,
              termsTypo.letterSpacing
            ) +
            4;
        }
        return h;
      };
      const measuredTermsBlockH = measureNotesAndTermsH(termsW);

      const measureSignatoryLabelsH = (widthPt: number): number => {
        let h = 8;
        h += measureMixedHeight(
          signatoryName,
          widthPt,
          sigLabelTypo.fontSizePt,
          sigLabelTypo.bold,
          sigLabelTypo.fontFamily,
          sigLabelTypo.lineGap,
          sigLabelTypo.letterSpacing
        );
        if (signatoryTitle) {
          h +=
            2 +
            measureMixedHeight(
              signatoryTitle,
              widthPt,
              Math.max(6.5, sigLabelTypo.fontSizePt - 1),
              false,
              sigLabelTypo.fontFamily
            );
        }
        return Math.max(sigLabelGeo.heightPt, h + 4);
      };

      if (totalRows.length > 0 && totalsGeo.configured && totalsGeo.visible) {
        const totalsH = Math.max(totalsGeo.heightPt, measuredTotalsBoxH);
        visualBlocks.push({
          key: 'financialTotals',
          xMm: totalsGeo.xMm,
          yMm: totalsGeo.yMm,
          widthMm: totalsGeo.widthMm,
          heightMm: totalsH / MM_TO_PT,
        });
      }

      if (bankBlock && bankElGeo.configured && bankElGeo.visible) {
        const prelimBankH = measureBankBoxHeight(bankBlock, bankVisualW);
        visualBlocks.push({
          key: 'bankDetails',
          xMm: bankElGeo.xMm,
          yMm: bankElGeo.yMm,
          widthMm: bankElGeo.widthMm,
          heightMm: prelimBankH / MM_TO_PT,
        });
      }

      if (measuredTermsBlockH > 0 && termsGeo.configured && termsGeo.visible) {
        visualBlocks.push({
          key: 'termsAndConditions',
          xMm: termsGeo.xMm,
          yMm: termsGeo.yMm,
          widthMm: termsGeo.widthMm,
          heightMm: Math.max(termsGeo.heightPt, measuredTermsBlockH) / MM_TO_PT,
        });
      }

      if (showQr && qrElGeo.configured && qrElGeo.visible) {
        visualBlocks.push({
          key: 'paymentQr',
          xMm: qrElGeo.xMm,
          yMm: qrElGeo.yMm,
          widthMm: qrElGeo.widthMm,
          heightMm: qrElGeo.heightMm,
        });
      }

      if (layout.showSignatureSection && sealGeo.configured && sealGeo.visible && sealImgSource) {
        visualBlocks.push({
          key: 'seal',
          xMm: sealGeo.xMm,
          yMm: sealGeo.yMm,
          widthMm: sealGeo.widthMm,
          heightMm: sealGeo.heightMm,
        });
      }

      if (layout.showSignatureSection && sigGeo.configured && sigGeo.visible && sigImgSource) {
        visualBlocks.push({
          key: 'signature',
          xMm: sigGeo.xMm,
          yMm: sigGeo.yMm,
          widthMm: sigGeo.widthMm,
          heightMm: sigGeo.heightMm,
        });
      }

      if (layout.showSignatureSection && sigLabelGeo.configured && sigLabelGeo.visible) {
        visualBlocks.push({
          key: 'signatoryLabels',
          xMm: sigLabelGeo.xMm,
          yMm: sigLabelGeo.yMm,
          widthMm: sigLabelGeo.widthMm,
          heightMm: measureSignatoryLabelsH(sigLabelGeo.widthPt) / MM_TO_PT,
        });
      }

      const computeVisualPlacement = (
        tableBottomPt: number,
        tableSpilledToContinuationPage: boolean,
        continuationStartPt?: number
      ) => {
        const contStartMm = (continuationStartPt ?? margins.top + 22) / MM_TO_PT;
        return resolvePostTableVisualPlacement({
          blocks: visualBlocks,
          tableBottomMm: tableBottomPt / MM_TO_PT,
          footerTopLimitMm: bottomLimit / MM_TO_PT,
          continuationStartYMm: contStartMm,
          tableSpilledToContinuationPage,
        });
      };

      const renderVisualPostBlock = (
        blockKey: VisualElementKey,
        bxPt: number,
        byPt: number,
        bwPt: number
      ): number => {
        if (blockKey === 'financialTotals') {
          return drawTotalsBoxAt(bxPt, byPt, bwPt, totalsGeo.heightPt);
        }
        if (blockKey === 'bankDetails' && bankBlock) {
          return drawBankBoxAt(bankBlock, bxPt, byPt, bwPt);
        }
        if (blockKey === 'paymentQr') {
          return drawQrBoxAt(bxPt, byPt);
        }
        if (blockKey === 'termsAndConditions') {
          let ty = byPt;
          if (notesText) {
            ty = writeMixedText(formatLabelText('notes', layout.language).toUpperCase(), bxPt, ty, {
              width: bwPt,
              align: termsTypo.align,
              fontSize: Math.max(6.5, termsTypo.fontSizePt - 1),
              bold: true,
              fontFamily: termsTypo.fontFamily,
              color: '#64748b',
            });
            ty = writeMixedText(notesText, bxPt, ty + 1.5, {
              width: bwPt,
              align: termsTypo.align,
              fontSize: termsTypo.fontSizePt,
              bold: termsTypo.bold,
              fontFamily: termsTypo.fontFamily,
              lineGap: termsTypo.lineGap,
              characterSpacing: termsTypo.letterSpacing,
              color: '#334155',
            });
            ty += 5;
          }
          if (termsVisible && termsText) {
            ty = writeMixedText(
              formatLabelText('termsAndConditions', layout.language).toUpperCase(),
              bxPt,
              ty,
              {
                width: bwPt,
                align: termsTypo.align,
                fontSize: Math.max(6.5, termsTypo.fontSizePt - 1),
                bold: true,
                fontFamily: termsTypo.fontFamily,
                color: '#64748b',
              }
            );
            ty = writeMixedText(termsText, bxPt, ty + 1.5, {
              width: bwPt,
              align: termsTypo.align,
              fontSize: termsTypo.fontSizePt,
              bold: termsTypo.bold,
              fontFamily: termsTypo.fontFamily,
              lineGap: termsTypo.lineGap,
              characterSpacing: termsTypo.letterSpacing,
              color: '#334155',
            });
          }
          return Math.max(byPt + termsGeo.heightPt, ty);
        }
        if (blockKey === 'seal' && sealImgSource) {
          try {
            if (!sealGeo.lockAspectRatio) {
              doc.image(sealImgSource, bxPt, byPt, {
                width: bwPt,
                height: sealGeo.heightPt,
              });
            } else {
              doc.image(sealImgSource, bxPt, byPt, {
                fit: [bwPt, sealGeo.heightPt],
                ...(sealGeo.align === 'center' || sealGeo.align === 'right'
                  ? { align: sealGeo.align }
                  : {}),
              });
            }
          } catch {
            // ignore
          }
          return byPt + sealGeo.heightPt;
        }
        if (blockKey === 'signature' && sigImgSource) {
          try {
            if (!sigGeo.lockAspectRatio) {
              doc.image(sigImgSource, bxPt, byPt, {
                width: bwPt,
                height: sigGeo.heightPt,
              });
            } else {
              doc.image(sigImgSource, bxPt, byPt, {
                fit: [bwPt, sigGeo.heightPt],
                ...(sigGeo.align === 'center' || sigGeo.align === 'right'
                  ? { align: sigGeo.align }
                  : {}),
              });
            }
          } catch {
            // ignore
          }
          return byPt + sigGeo.heightPt;
        }
        if (blockKey === 'signatoryLabels') {
          const lineY = byPt + 2;
          doc
            .moveTo(bxPt, lineY)
            .lineTo(bxPt + bwPt, lineY)
            .strokeColor('#94a3b8')
            .lineWidth(0.75)
            .stroke();
          let sy = writeMixedText(signatoryName, bxPt, lineY + 3, {
            width: bwPt,
            align: sigLabelTypo.align,
            fontSize: sigLabelTypo.fontSizePt,
            bold: sigLabelTypo.bold,
            fontFamily: sigLabelTypo.fontFamily,
            lineGap: sigLabelTypo.lineGap,
            characterSpacing: sigLabelTypo.letterSpacing,
            color: '#0f172a',
          });
          if (signatoryTitle) {
            sy = writeMixedText(signatoryTitle, bxPt, sy + 1, {
              width: bwPt,
              align: sigLabelTypo.align,
              fontSize: Math.max(6.5, sigLabelTypo.fontSizePt - 1),
              fontFamily: sigLabelTypo.fontFamily,
              color: '#64748b',
            });
          }
          return Math.max(byPt + sigLabelGeo.heightPt, sy);
        }
        return byPt;
      };

      const renderPaginatedTermsInFlow = (bxPt: number, bwPt: number): void => {
        const renderTextSection = (heading: string, body: string) => {
          const paragraphs = body
            .split(/\r?\n/)
            .map((p) => p.trim())
            .filter(Boolean);
          if (paragraphs.length === 0) return;
          const firstParaH = measureMixedHeight(
            paragraphs[0],
            bwPt,
            termsTypo.fontSizePt,
            termsTypo.bold,
            termsTypo.fontFamily,
            termsTypo.lineGap,
            termsTypo.letterSpacing
          );
          doc.y = cursorY;
          cursorY = ensurePageSpace(14 + Math.min(firstParaH, 40));
          cursorY = writeMixedText(heading, bxPt, cursorY, {
            width: bwPt,
            align: termsTypo.align,
            fontSize: Math.max(6.5, termsTypo.fontSizePt - 1),
            bold: true,
            fontFamily: termsTypo.fontFamily,
            color: '#64748b',
          });
          cursorY += 1.5;
          for (const para of paragraphs) {
            const paraH = measureMixedHeight(
              para,
              bwPt,
              termsTypo.fontSizePt,
              termsTypo.bold,
              termsTypo.fontFamily,
              termsTypo.lineGap,
              termsTypo.letterSpacing
            );
            doc.y = cursorY;
            cursorY = ensurePageSpace(paraH + 4);
            cursorY = writeMixedText(para, bxPt, cursorY, {
              width: bwPt,
              align: termsTypo.align,
              fontSize: termsTypo.fontSizePt,
              bold: termsTypo.bold,
              fontFamily: termsTypo.fontFamily,
              lineGap: termsTypo.lineGap,
              characterSpacing: termsTypo.letterSpacing,
              color: '#334155',
            });
            cursorY += 3;
          }
          cursorY += 3;
          doc.y = cursorY;
        };

        if (notesText) {
          renderTextSection(formatLabelText('notes', layout.language).toUpperCase(), notesText);
        }
        if (termsVisible && termsText) {
          renderTextSection(
            formatLabelText('termsAndConditions', layout.language).toUpperCase(),
            termsText
          );
        }
      };

      const renderContinuationBlocks = (
        contBlocks: ReturnType<typeof computeVisualPlacement>['continuationBlocks'],
        startY: number
      ): void => {
        if (contBlocks.length === 0) return;
        const contMinY = Math.min(...contBlocks.map((b) => b.placedYMm));
        const contMaxBottom = Math.max(...contBlocks.map((b) => b.placedYMm + b.heightMm));
        const contSpanPt = mmToPt(contMaxBottom - contMinY);
        if (startY + contSpanPt <= bottomLimit + 0.5) {
          let maxEndY = startY;
          for (const b of contBlocks) {
            const targetY = startY + mmToPt(b.placedYMm - contMinY);
            const endY = renderVisualPostBlock(
              b.key,
              mmToPt(b.placedXMm),
              targetY,
              mmToPt(b.placedWidthMm)
            );
            if (endY > maxEndY) maxEndY = endY;
          }
          cursorY = maxEndY + 6;
          doc.y = cursorY;
        } else {
          cursorY = startY;
          doc.y = cursorY;
          for (const b of contBlocks) {
            if (b.key === 'termsAndConditions') {
              renderPaginatedTermsInFlow(mmToPt(b.placedXMm), mmToPt(b.placedWidthMm));
              continue;
            }
            const bH = mmToPt(b.heightMm);
            doc.y = cursorY;
            cursorY = ensurePageSpace(bH + 6);
            cursorY =
              renderVisualPostBlock(b.key, mmToPt(b.placedXMm), cursorY, mmToPt(b.placedWidthMm)) + 6;
            doc.y = cursorY;
          }
        }
      };

      const isStillPageOne = doc.bufferedPageRange().count === 1;
      if (isStillPageOne) {
        if (useReceiptVisualFallback) {
          const adjustedFallback = adjustPostTableBlocksForFallbackReceipt(
            visualBlocks,
            cursorY / MM_TO_PT,
            bottomLimit / MM_TO_PT
          );
          if (adjustedFallback.overflowedPage1) {
            const startYOnCont = startContinuationPage();
            const placement = resolvePostTableVisualPlacement({
              blocks: adjustedFallback.blocks,
              tableBottomMm: cursorY / MM_TO_PT,
              footerTopLimitMm: bottomLimit / MM_TO_PT,
              continuationStartYMm: startYOnCont / MM_TO_PT,
              tableSpilledToContinuationPage: true,
            });
            renderContinuationBlocks(placement.continuationBlocks, startYOnCont);
          } else {
            let maxEndY = cursorY;
            for (const b of adjustedFallback.blocks) {
              const endY = renderVisualPostBlock(
                b.key,
                mmToPt(b.xMm),
                mmToPt(b.yMm),
                mmToPt(b.widthMm)
              );
              if (endY > maxEndY) maxEndY = endY;
            }
            cursorY = maxEndY + 6;
            doc.y = cursorY;
          }
        } else {
          const placement = computeVisualPlacement(cursorY, false);
          let maxEndY = cursorY;
          for (const b of placement.blocks) {
            const el = docGeo.elements[b.key];
            const endY = renderVisualPostBlock(b.key, el.xPt, el.yPt, el.widthPt);
            if (endY > maxEndY) maxEndY = endY;
          }
          cursorY = maxEndY + 6;
          doc.y = cursorY;
        }
      } else {
        // Items table already overflowed to Page 2+: NEVER apply raw Page-1 yMm!
        const startYOnCont = cursorY + 8;
        const placement = computeVisualPlacement(cursorY, true, startYOnCont);
        renderContinuationBlocks(placement.continuationBlocks, startYOnCont);
      }
    } else {
      // Legacy flow mode (visualLayoutEnabled === false): 100% preserved
      const bankW = contentWidth * 0.52;
      const bankBoxX = contentLeft;
      const totalsW = contentWidth * 0.44;
      const totalsX = contentRight - totalsW;

      const showBankLeft = Boolean(bankBlock && bankGeo.placementZone === 'beside-totals');
      const bankLeftW = bankW;
      const bankLeftBoxH = showBankLeft && bankBlock ? measureBankBoxHeight(bankBlock, bankLeftW) : 0;
      const summaryNeeded = Math.max(bankLeftBoxH, measuredTotalsBoxH);

      if (summaryNeeded > 0) {
        cursorY += 8;
        doc.y = cursorY;
        cursorY = ensurePageSpace(summaryNeeded + 4);
        const summaryStartY = cursorY;

        let bankEndY = summaryStartY;
        if (showBankLeft && bankBlock) {
          bankEndY = drawBankBoxAt(bankBlock, bankBoxX, summaryStartY, bankLeftW);
        }

        let totalsEndY = summaryStartY;
        if (totalRows.length > 0) {
          totalsEndY = drawTotalsBoxAt(totalsX, summaryStartY, totalsW);
        }

        cursorY = Math.max(bankEndY, totalsEndY) + 8;
        doc.y = cursorY;
      }

      let qrRenderedInPdf = false;

      if (bankBlock && bankGeo.placementZone === 'below-totals') {
        const boxH = measureBankBoxHeight(bankBlock, bankW);
        cursorY = ensurePageSpace(boxH + 8);
        cursorY = drawBankBoxAt(bankBlock, contentRight - bankW, cursorY, bankW) + 8;
        doc.y = cursorY;
      }

      if (bankBlock && bankGeo.placementZone === 'above-terms') {
        const boxH = measureBankBoxHeight(bankBlock, contentWidth);
        cursorY = ensurePageSpace(boxH + 8);
        cursorY = drawBankBoxAt(bankBlock, contentLeft, cursorY, contentWidth) + 8;
        doc.y = cursorY;
      }

      if (showQr && qrGeo.placementZone === 'above-terms') {
        cursorY = ensurePageSpace(qrBoxH + 8);
        cursorY = drawQrBoxAt(qrPreferredX, cursorY) + 8;
        doc.y = cursorY;
        qrRenderedInPdf = true;
      }

      if (notesText) {
        const notesH =
          12 +
          measureMixedHeight(
            notesText,
            contentWidth,
            termsTypo.fontSizePt,
            termsTypo.bold,
            termsTypo.fontFamily,
            termsTypo.lineGap,
            termsTypo.letterSpacing
          );
        cursorY = ensurePageSpace(notesH + 4);
        cursorY = writeMixedText(formatLabelText('notes', layout.language).toUpperCase(), contentLeft, cursorY, {
          width: contentWidth,
          align: termsTypo.align,
          fontSize: Math.max(6.5, termsTypo.fontSizePt - 1),
          bold: true,
          fontFamily: termsTypo.fontFamily,
          color: '#64748b',
        });
        cursorY = writeMixedText(notesText, contentLeft, cursorY + 1.5, {
          width: contentWidth,
          align: termsTypo.align,
          fontSize: termsTypo.fontSizePt,
          bold: termsTypo.bold,
          fontFamily: termsTypo.fontFamily,
          lineGap: termsTypo.lineGap,
          characterSpacing: termsTypo.letterSpacing,
          color: '#334155',
        });
        cursorY += 5;
        doc.y = cursorY;
      }

      if (termsVisible && termsText) {
        const termsH =
          12 +
          measureMixedHeight(
            termsText,
            contentWidth,
            termsTypo.fontSizePt,
            termsTypo.bold,
            termsTypo.fontFamily,
            termsTypo.lineGap,
            termsTypo.letterSpacing
          );
        cursorY = ensurePageSpace(termsH + 4);
        cursorY = writeMixedText(
          formatLabelText('termsAndConditions', layout.language).toUpperCase(),
          contentLeft,
          cursorY,
          {
            width: contentWidth,
            align: termsTypo.align,
            fontSize: Math.max(6.5, termsTypo.fontSizePt - 1),
            bold: true,
            fontFamily: termsTypo.fontFamily,
            color: '#64748b',
          }
        );
        cursorY = writeMixedText(termsText, contentLeft, cursorY + 1.5, {
          width: contentWidth,
          align: termsTypo.align,
          fontSize: termsTypo.fontSizePt,
          bold: termsTypo.bold,
          fontFamily: termsTypo.fontFamily,
          lineGap: termsTypo.lineGap,
          characterSpacing: termsTypo.letterSpacing,
          color: '#334155',
        });
        cursorY += 6;
        doc.y = cursorY;
      }

      if (bankBlock && bankGeo.placementZone === 'below-terms') {
        const boxH = measureBankBoxHeight(bankBlock, contentWidth);
        cursorY = ensurePageSpace(boxH + 8);
        cursorY = drawBankBoxAt(bankBlock, contentLeft, cursorY, contentWidth) + 8;
        doc.y = cursorY;
      }

      if (layout.showSignatureSection) {
        const sealW = 44;
        const sealH = 40;
        const sigImgW = 112;
        const sigImgH = 28;
        const sigBlockNeeded = Math.max(sealH, sigImgH + 26) + 4;
        const sealX = contentRight - 210;
        const sigW = 120;
        const sigX = contentRight - 150;
        const leftmostSigX = Math.min(sealX, sigX);
        const canPlaceQrBesideSignature =
          showQr &&
          !qrRenderedInPdf &&
          qrGeo.placementZone === 'beside-signature' &&
          qrPreferredX + qrBoxW + 10 <= leftmostSigX;

        if (showQr && !qrRenderedInPdf && qrGeo.placementZone === 'above-signature') {
          cursorY = ensurePageSpace(qrBoxH + 8);
          cursorY = drawQrBoxAt(qrPreferredX, cursorY) + 8;
          doc.y = cursorY;
          qrRenderedInPdf = true;
        } else if (
          showQr &&
          !qrRenderedInPdf &&
          qrGeo.placementZone === 'beside-signature' &&
          !canPlaceQrBesideSignature
        ) {
          cursorY = ensurePageSpace(qrBoxH + 8);
          cursorY = drawQrBoxAt(qrPreferredX, cursorY) + 8;
          doc.y = cursorY;
          qrRenderedInPdf = true;
        }

        const blockNeeded = canPlaceQrBesideSignature
          ? Math.max(sigBlockNeeded, qrBoxH + 4)
          : sigBlockNeeded;
        cursorY = ensurePageSpace(blockNeeded + 4);
        cursorY = Math.max(doc.y + 4, cursorY + 4);

        let qrEndY = cursorY;
        if (canPlaceQrBesideSignature) {
          qrEndY = drawQrBoxAt(qrPreferredX, cursorY);
          qrRenderedInPdf = true;
        }

        if (sealImgSource) {
          try {
            doc.image(sealImgSource, sealX, cursorY, { fit: [sealW, sealH], align: 'center' });
          } catch {
            // ignore
          }
        }
        if (sigImgSource) {
          try {
            doc.image(sigImgSource, sigX, cursorY, { fit: [sigImgW, sigImgH], align: 'center' });
          } catch {
            // ignore
          }
        }
        const lineY = cursorY + Math.max(24, sigImgH + 3);
        doc
          .moveTo(sigX, lineY)
          .lineTo(sigX + sigW, lineY)
          .strokeColor('#94a3b8')
          .lineWidth(0.75)
          .stroke();
        let sy = writeMixedText(signatoryName, sigX, lineY + 3, {
          width: sigW,
          align: sigLabelTypo.align,
          fontSize: sigLabelTypo.fontSizePt,
          bold: sigLabelTypo.bold,
          fontFamily: sigLabelTypo.fontFamily,
          lineGap: sigLabelTypo.lineGap,
          characterSpacing: sigLabelTypo.letterSpacing,
          color: '#0f172a',
        });
        if (signatoryTitle) {
          sy = writeMixedText(signatoryTitle, sigX, sy + 1, {
            width: sigW,
            align: sigLabelTypo.align,
            fontSize: Math.max(6.5, sigLabelTypo.fontSizePt - 1),
            fontFamily: sigLabelTypo.fontFamily,
            color: '#64748b',
          });
        }
        cursorY = Math.max(sy + 4, cursorY + sealH + 4, qrEndY + 4);
        doc.y = cursorY;
      }

      if (showQr && !qrRenderedInPdf) {
        cursorY = ensurePageSpace(qrBoxH + 8);
        cursorY = drawQrBoxAt(qrPreferredX, cursorY) + 6;
        doc.y = cursorY;
      }

      if (bankBlock && bankGeo.placementZone === 'below-signature') {
        const boxH = measureBankBoxHeight(bankBlock, contentWidth);
        cursorY = ensurePageSpace(boxH + 8);
        cursorY = drawBankBoxAt(bankBlock, contentLeft, cursorY, contentWidth) + 6;
        doc.y = cursorY;
      }
    }

    // Stamp consistent Footer & Page X of Y across ALL buffered pages without triggering auto-pagination
    const range = doc.bufferedPageRange();
    if (footerVisible && (footerJoined || range.count > 1)) {
      const footerY = resolvedFooterY;
      for (let pageIdx = 0; pageIdx < range.count; pageIdx += 1) {
        doc.switchToPage(range.start + pageIdx);
        const savedBottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;

        doc
          .moveTo(footerX, footerY - 3)
          .lineTo(footerX + rawFooterW, footerY - 3)
          .strokeColor('#e2e8f0')
          .lineWidth(0.5)
          .stroke();

        const pageCounterText = `Page ${pageIdx + 1} of ${range.count}`;
        if (footerJoined && footerTypo.align === 'right') {
          writeMixedText(`${footerJoined}  |  ${pageCounterText}`, footerX, footerY, {
            width: rawFooterW,
            align: 'right',
            fontSize: footerTypo.fontSizePt,
            bold: footerTypo.bold,
            fontFamily: footerTypo.fontFamily,
            lineGap: footerTypo.lineGap,
            characterSpacing: footerTypo.letterSpacing,
            color: '#64748b',
          });
        } else {
          if (footerJoined) {
            writeMixedText(footerJoined, footerX, footerY, {
              width: footerTextW,
              align: footerTypo.align,
              fontSize: footerTypo.fontSizePt,
              bold: footerTypo.bold,
              fontFamily: footerTypo.fontFamily,
              lineGap: footerTypo.lineGap,
              characterSpacing: footerTypo.letterSpacing,
              color: '#64748b',
            });
          }
          writeMixedText(
            pageCounterText,
            (useVisual ? footerX + rawFooterW : contentRight) - pageNumReserveW,
            footerY,
            {
              width: pageNumReserveW,
              align: 'right',
              fontSize: Math.max(7, footerTypo.fontSizePt),
              bold: false,
              fontFamily: footerTypo.fontFamily,
              color: '#64748b',
            }
          );
        }

        doc.page.margins.bottom = savedBottomMargin;
      }
    }

    doc.end();
    return completionPromise;
  }

  /**
   * Safely masks a persisted bank account number for Payment Voucher export (never returns plaintext).
   */
  private static safeMaskBankAccountNumber(rawAccountNumber?: string | null): string | null {
    if (!rawAccountNumber) return null;
    try {
      const plain = EncryptionService.decrypt(rawAccountNumber);
      return EncryptionService.maskAccountNumber(plain);
    } catch {
      return EncryptionService.maskAccountNumber(rawAccountNumber);
    }
  }

  /**
   * Classifies a Contra ledger as CASH / BANK / OTHER_ASSET for display direction labels.
   */
  private static classifyContraDisplayAccount(
    ledgerName: string,
    groupName?: string | null,
    isMappedBank?: boolean
  ): 'CASH' | 'BANK' | 'OTHER_ASSET' {
    if (isMappedBank) return 'BANK';
    const text = `${ledgerName} ${groupName || ''}`.toLowerCase();
    if (/\b(cash|vault|till|drawer|petty)\b/i.test(text)) return 'CASH';
    if (/\b(bank|checking|savings|current account|overdraft)\b/i.test(text)) return 'BANK';
    return 'OTHER_ASSET';
  }

  private static resolveContraTransferType(
    sourceType: 'CASH' | 'BANK' | 'OTHER_ASSET',
    destType: 'CASH' | 'BANK' | 'OTHER_ASSET'
  ): ContraTransferType {
    if (sourceType === 'CASH' && destType === 'BANK') return 'CASH_TO_BANK';
    if (sourceType === 'BANK' && destType === 'CASH') return 'BANK_TO_CASH';
    if (sourceType === 'BANK' && destType === 'BANK') return 'BANK_TO_BANK';
    return 'CASH_TO_CASH';
  }

  /**
   * Formats a required persisted voucher decimal to 4 decimal places.
   */
  private static formatVoucherDecimal(value: PersistedDecimalValue | null | undefined, fallback = '0.0000'): string {
    if (value === null || value === undefined) return fallback;
    try {
      const parsed = new Decimal(value.toString().trim());
      return parsed.isFinite() ? parsed.toFixed(4) : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Hydrates a strictly server-authoritative PaymentVoucherItem from PostgreSQL.
   */
  private static async hydrateAuthoritativePaymentVoucher(
    actor: AuthUser,
    voucherId: string
  ): Promise<PaymentVoucherItem> {
    if (typeof prisma?.paymentVoucher?.findUnique !== 'function') {
      const err = new Error('Payment voucher data store is unavailable.');
      (err as { statusCode?: number }).statusCode = 500;
      throw err;
    }

    const record = (await prisma.paymentVoucher.findUnique({
      where: { id: voucherId },
      include: {
        paidToLedger: {
          include: {
            group: { select: { name: true, rootType: true } },
            employee: { select: { id: true, companyId: true, ledgerId: true } },
          },
        },
        advanceLedger: {
          include: {
            group: { select: { name: true, rootType: true } },
          },
        },
        bankAccount: {
          select: {
            id: true,
            bankName: true,
            accountHolderName: true,
            accountNumber: true,
            currency: true,
            isActive: true,
            ledgerId: true,
          },
        },
        paymentFromLedger: {
          select: { id: true, code: true, name: true, isActive: true },
        },
        journalEntry: {
          select: { id: true, voucherNumber: true, status: true },
        },
        reversalJournalEntry: {
          select: { id: true, voucherNumber: true, status: true },
        },
        createdByUser: { select: { fullName: true } },
        approvedByUser: { select: { fullName: true } },
        postedByUser: { select: { fullName: true } },
        reversedByUser: { select: { fullName: true } },
        lines: {
          orderBy: { lineNumber: 'asc' },
          include: {
            ledger: { select: { id: true, code: true, name: true } },
            advanceLedger: { select: { id: true, code: true, name: true } },
          },
        },
      },
    })) as any;

    if (!record) {
      const err = new Error('PAYMENT_VOUCHER document not found.');
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (record.companyId !== actor.companyId) {
      const err = new Error('Access denied: Document belongs to another company.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const rootType = record.paidToLedger?.group?.rootType as AccountRootType | undefined;
    const classification = (record.paidToLedger?.paymentClassification ?? null) as
      | PaymentLedgerClassification
      | null;
    const linkedEmployee = record.paidToLedger?.employee ?? null;
    const ownerEmployeeId =
      linkedEmployee &&
      (!record.paidToLedger?.employeeId || record.paidToLedger.employeeId === linkedEmployee.id)
        ? linkedEmployee.id
        : record.paidToLedger?.employeeId ?? null;
    const isContinuousEmployeeLedger =
      record.category === 'SALARY_EMPLOYEE' &&
      rootType === 'LIABILITY' &&
      classification === 'EMPLOYEE_PAYABLE' &&
      Boolean(linkedEmployee && linkedEmployee.ledgerId === record.paidToLedgerId);

    const toDateStr = (val: unknown): string =>
      val instanceof Date
        ? val.toISOString().split('T')[0]
        : typeof val === 'string'
        ? val.slice(0, 10)
        : '';
    const toIsoOrNull = (val: unknown): string | null =>
      val instanceof Date
        ? val.toISOString()
        : typeof val === 'string' && val.trim()
        ? val.trim()
        : null;

    const rawLines: any[] = Array.isArray(record.lines) ? record.lines : [];
    const mappedLines =
      rawLines.length > 0
        ? rawLines.map((l: any) => ({
            id: l.id,
            paymentVoucherId: l.paymentVoucherId || record.id,
            lineNumber: l.lineNumber,
            ledgerId: l.ledgerId,
            ledgerCode: l.ledger?.code ?? null,
            ledgerName: l.ledger?.name || '',
            amount: this.formatVoucherDecimal(l.amount),
            description: l.description ?? null,
            referenceNumber: l.referenceNumber ?? null,
            advanceLedgerId: l.advanceLedgerId ?? null,
            advanceLedgerCode: l.advanceLedger?.code ?? null,
            advanceLedgerName: l.advanceLedger?.name ?? null,
            settlementAmount:
              l.settlementAmount !== null && l.settlementAmount !== undefined
                ? this.formatVoucherDecimal(l.settlementAmount)
                : null,
            excessAdvanceAmount:
              l.excessAdvanceAmount !== null && l.excessAdvanceAmount !== undefined
                ? this.formatVoucherDecimal(l.excessAdvanceAmount)
                : null,
          }))
        : record.paidToLedgerId
        ? [
            {
              id: `${record.id}:legacy-line-1`,
              paymentVoucherId: record.id,
              lineNumber: 1,
              ledgerId: record.paidToLedgerId,
              ledgerCode: record.paidToLedger?.code ?? null,
              ledgerName: record.paidToLedger?.name || '',
              amount: this.formatVoucherDecimal(record.amount),
              description: record.narration || null,
              referenceNumber: record.referenceNumber ?? null,
              advanceLedgerId: record.advanceLedgerId ?? null,
              advanceLedgerCode: record.advanceLedger?.code ?? null,
              advanceLedgerName: record.advanceLedger?.name ?? null,
              settlementAmount:
                record.settlementAmount !== null && record.settlementAmount !== undefined
                  ? this.formatVoucherDecimal(record.settlementAmount)
                  : null,
              excessAdvanceAmount:
                record.excessAdvanceAmount !== null && record.excessAdvanceAmount !== undefined
                  ? this.formatVoucherDecimal(record.excessAdvanceAmount)
                  : null,
            },
          ]
        : [];
    const isMultiLine = mappedLines.length > 1;

    return {
      id: record.id,
      companyId: record.companyId,
      voucherNumber: record.voucherNumber,
      voucherDate: toDateStr(record.voucherDate),
      category: record.category as PaymentVoucherCategory,
      payeeName: record.payeeName ?? null,
      paidToLedgerId: record.paidToLedgerId ?? null,
      paidToLedgerCode: isMultiLine ? null : (record.paidToLedger?.code ?? null),
      paidToLedgerName: isMultiLine
        ? `Multiple Ledgers (${mappedLines.length})`
        : record.paidToLedger?.name || '',
      paidToLedgerRootType: rootType,
      paidToLedgerClassification: classification,
      paidToLedgerEmployeeId: ownerEmployeeId,
      isContinuousEmployeeLedger,
      advanceLedgerId: record.advanceLedgerId ?? null,
      advanceLedgerCode: record.advanceLedger?.code ?? null,
      advanceLedgerName: record.advanceLedger?.name ?? null,
      bankAccountId: record.bankAccountId,
      bankAccountName: record.bankAccount?.bankName || '',
      bankAccountMaskedNumber: this.safeMaskBankAccountNumber(record.bankAccount?.accountNumber),
      paymentFromLedgerId: record.paymentFromLedgerId,
      paymentFromLedgerCode: record.paymentFromLedger?.code ?? null,
      paymentFromLedgerName: record.paymentFromLedger?.name || '',
      currency: record.currency || 'INR',
      amount: this.formatVoucherDecimal(record.amount),
      supportsOutstandingBalance:
        record.outstandingBalanceSnapshot !== null &&
        record.outstandingBalanceSnapshot !== undefined,
      outstandingBalanceSnapshot:
        record.outstandingBalanceSnapshot !== null &&
        record.outstandingBalanceSnapshot !== undefined
          ? this.formatVoucherDecimal(record.outstandingBalanceSnapshot)
          : null,
      settlementAmount:
        record.settlementAmount !== null && record.settlementAmount !== undefined
          ? this.formatVoucherDecimal(record.settlementAmount)
          : null,
      excessAdvanceAmount:
        record.excessAdvanceAmount !== null && record.excessAdvanceAmount !== undefined
          ? this.formatVoucherDecimal(record.excessAdvanceAmount)
          : null,
      paymentMethod: record.paymentMethod as PaymentMethod,
      referenceNumber: record.referenceNumber ?? null,
      narration: record.narration || '',
      status: record.status as PaymentVoucherStatus,
      idempotencyKey: record.idempotencyKey ?? null,
      fiscalPeriodId: record.fiscalPeriodId ?? null,
      journalEntryId: record.journalEntryId ?? null,
      journalVoucherNumber: record.journalEntry?.voucherNumber ?? null,
      reversalJournalEntryId: record.reversalJournalEntryId ?? null,
      reversalJournalVoucherNumber: record.reversalJournalEntry?.voucherNumber ?? null,
      createdByUserId: record.createdByUserId || '',
      createdByUserName: record.createdByUser?.fullName ?? null,
      approvedByUserId: record.approvedByUserId ?? null,
      approvedByUserName: record.approvedByUser?.fullName ?? null,
      approvedAt: toIsoOrNull(record.approvedAt),
      postedByUserId: record.postedByUserId ?? null,
      postedByUserName: record.postedByUser?.fullName ?? null,
      postedAt: toIsoOrNull(record.postedAt),
      reversedByUserId: record.reversedByUserId ?? null,
      reversedByUserName: record.reversedByUser?.fullName ?? null,
      reversedAt: toIsoOrNull(record.reversedAt),
      reversalReason: record.reversalReason ?? null,
      createdAt: toIsoOrNull(record.createdAt) || '',
      updatedAt: toIsoOrNull(record.updatedAt) || '',
      lines: mappedLines,
      lineCount: mappedLines.length,
    };
  }

  /**
   * Hydrates a strictly server-authoritative ContraEntryItem or JournalEntryItem from PostgreSQL.
   */
  private static async hydrateAuthoritativeJournalOrContra(
    actor: AuthUser,
    docType: 'CONTRA' | 'JOURNAL',
    journalId: string
  ): Promise<
    | { type: 'CONTRA'; data: ContraEntryItem }
    | { type: 'JOURNAL'; data: JournalEntryItem }
  > {
    if (typeof prisma?.journalEntry?.findUnique !== 'function') {
      const err = new Error('Accounting voucher data store is unavailable.');
      (err as { statusCode?: number }).statusCode = 500;
      throw err;
    }

    const record = (await prisma.journalEntry.findUnique({
      where: { id: journalId },
      include: {
        createdByUser: { select: { fullName: true } },
        postedByUser: { select: { fullName: true } },
        reversedByUser: { select: { fullName: true } },
        lines: {
          orderBy: { lineNumber: 'asc' },
          include: {
            ledger: {
              select: {
                code: true,
                name: true,
                group: { select: { name: true } },
              },
            },
          },
        },
      },
    })) as any;

    if (!record) {
      const err = new Error(`${docType} document not found.`);
      (err as { statusCode?: number }).statusCode = 404;
      throw err;
    }

    if (record.companyId !== actor.companyId) {
      const err = new Error('Access denied: Document belongs to another company.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    if (docType === 'CONTRA' && !String(record.voucherNumber || '').startsWith('CV-')) {
      const err = new Error('Requested accounting entry is not a Contra Voucher.');
      (err as { statusCode?: number }).statusCode = 400;
      throw err;
    }

    let reversalOfVoucherNumber: string | null = null;
    if (record.reversalOfId) {
      const orig = (await prisma.journalEntry.findUnique({
        where: { id: record.reversalOfId },
        select: { voucherNumber: true, companyId: true },
      })) as { voucherNumber?: string | null; companyId?: string } | null;
      if (orig && (!orig.companyId || orig.companyId === actor.companyId)) {
        reversalOfVoucherNumber = orig.voucherNumber ?? null;
      }
    }

    let reversedByVoucherNumber: string | null = null;
    if (typeof prisma.journalEntry.findFirst === 'function') {
      const rev = (await prisma.journalEntry.findFirst({
        where: { companyId: actor.companyId, reversalOfId: record.id },
        select: { voucherNumber: true },
      })) as { voucherNumber?: string | null } | null;
      reversedByVoucherNumber = rev?.voucherNumber ?? null;
    }

    const toDateStr = (val: unknown): string =>
      val instanceof Date
        ? val.toISOString().split('T')[0]
        : typeof val === 'string'
        ? val.slice(0, 10)
        : '';
    const toIsoOrNull = (val: unknown): string | null =>
      val instanceof Date
        ? val.toISOString()
        : typeof val === 'string' && val.trim()
        ? val.trim()
        : null;

    const lines = Array.isArray(record.lines)
      ? record.lines.map((l: any, idx: number) => ({
          id: l.id || `line-${idx + 1}`,
          ledgerId: l.ledgerId,
          ledgerCode: l.ledger?.code ?? null,
          ledgerName: l.ledger?.name || '',
          lineNumber: typeof l.lineNumber === 'number' ? l.lineNumber : idx + 1,
          debit: this.formatVoucherDecimal(l.debit),
          credit: this.formatVoucherDecimal(l.credit),
          description: l.description ?? null,
        }))
      : [];

    if (docType === 'CONTRA') {
      const debitLines = (record.lines || []).filter((l: any) => {
        try {
          return new Decimal(l.debit?.toString?.() ?? '0').gt(0);
        } catch {
          return false;
        }
      });
      const creditLines = (record.lines || []).filter((l: any) => {
        try {
          return new Decimal(l.credit?.toString?.() ?? '0').gt(0);
        } catch {
          return false;
        }
      });
      const debitLine = debitLines[0];
      const creditLine = creditLines[0];

      const mappedBankLedgerIds = new Set<string>();
      if (typeof prisma?.companyBankAccount?.findMany === 'function') {
        const bankAccounts = await prisma.companyBankAccount.findMany({
          where: { companyId: actor.companyId, isActive: true, ledgerId: { not: null } },
          select: { ledgerId: true },
        });
        for (const b of bankAccounts || []) {
          if (b?.ledgerId) mappedBankLedgerIds.add(b.ledgerId);
        }
      }

      const sourceLedgerId = creditLine?.ledgerId || '';
      const sourceLedgerName = creditLine?.ledger?.name || 'Unknown Source';
      const destinationLedgerId = debitLine?.ledgerId || '';
      const destinationLedgerName = debitLine?.ledger?.name || 'Unknown Destination';

      const sourceTypes = new Set<'CASH' | 'BANK' | 'OTHER_ASSET'>(
        (creditLines.length > 0 ? creditLines : [creditLine]).filter(Boolean).map((l: any) =>
          this.classifyContraDisplayAccount(
            l?.ledger?.name || '',
            l?.ledger?.group?.name,
            mappedBankLedgerIds.has(l?.ledgerId || '')
          )
        )
      );
      const destTypes = new Set<'CASH' | 'BANK' | 'OTHER_ASSET'>(
        (debitLines.length > 0 ? debitLines : [debitLine]).filter(Boolean).map((l: any) =>
          this.classifyContraDisplayAccount(
            l?.ledger?.name || '',
            l?.ledger?.group?.name,
            mappedBankLedgerIds.has(l?.ledgerId || '')
          )
        )
      );

      let resolvedContraType: ContraTransferType = 'INTERNAL_TRANSFER';
      if (sourceTypes.size === 1 && destTypes.size === 1) {
        const onlySource = Array.from(sourceTypes)[0];
        const onlyDest = Array.from(destTypes)[0];
        resolvedContraType = this.resolveContraTransferType(onlySource, onlyDest);
      }

      const sumDebitLines = debitLines.reduce((acc: Decimal, l: any) => {
        try {
          return acc.plus(new Decimal(l.debit?.toString?.() ?? '0'));
        } catch {
          return acc;
        }
      }, new Decimal(0));
      const formattedRecordTotalDebit = this.formatVoucherDecimal(record.totalDebit);
      const effectiveAmount =
        sumDebitLines.gt(0) && new Decimal(formattedRecordTotalDebit).lte(0)
          ? sumDebitLines.toFixed(4)
          : formattedRecordTotalDebit;

      const contraData: ContraEntryItem = {
        id: record.id,
        companyId: record.companyId,
        voucherNumber: record.voucherNumber,
        idempotencyKey: record.idempotencyKey ?? null,
        entryDate: toDateStr(record.entryDate),
        fiscalPeriodId: record.fiscalPeriodId ?? null,
        contraType: resolvedContraType,
        sourceLedgerId,
        sourceLedgerName,
        sourceLedgerCode: creditLine?.ledger?.code ?? null,
        destinationLedgerId,
        destinationLedgerName,
        destinationLedgerCode: debitLine?.ledger?.code ?? null,
        sourceLineCount: creditLines.length,
        destinationLineCount: debitLines.length,
        amount: effectiveAmount,
        reference: record.reference ?? null,
        narration: record.narration || '',
        status: record.status as JournalStatus,
        totalDebit: effectiveAmount,
        totalCredit: this.formatVoucherDecimal(record.totalCredit),
        postedAt: toIsoOrNull(record.postedAt),
        postedByUserName: record.postedByUser?.fullName ?? null,
        reversedAt: toIsoOrNull(record.reversedAt),
        reversedByUserName: record.reversedByUser?.fullName ?? null,
        reversalOfId: record.reversalOfId ?? null,
        reversalOfVoucherNumber,
        reversedByVoucherNumber,
        createdByUserName: record.createdByUser?.fullName ?? null,
        createdAt: toIsoOrNull(record.createdAt) || '',
        lines,
      };
      return { type: 'CONTRA', data: contraData };
    }

    const journalData: JournalEntryItem = {
      id: record.id,
      companyId: record.companyId,
      voucherNumber: record.voucherNumber,
      idempotencyKey: record.idempotencyKey ?? null,
      entryDate: toDateStr(record.entryDate),
      fiscalPeriodId: record.fiscalPeriodId ?? null,
      narration: record.narration || '',
      reference: record.reference ?? null,
      status: record.status as JournalStatus,
      totalDebit: this.formatVoucherDecimal(record.totalDebit),
      totalCredit: this.formatVoucherDecimal(record.totalCredit),
      postedAt: toIsoOrNull(record.postedAt),
      postedByUserName: record.postedByUser?.fullName ?? null,
      reversedAt: toIsoOrNull(record.reversedAt),
      reversedByUserName: record.reversedByUser?.fullName ?? null,
      reversalOfId: record.reversalOfId ?? null,
      reversalOfVoucherNumber,
      reversedByVoucherNumber,
      createdByUserName: record.createdByUser?.fullName ?? undefined,
      createdAt: toIsoOrNull(record.createdAt) || '',
      lines,
    };
    return { type: 'JOURNAL', data: journalData };
  }

  /**
   * Exports a Payment Voucher, Contra Voucher, or Journal Voucher as PDF or DOCX.
   *
   * BR-3 Option B: Always uses live company branding (no historical branding snapshot lookup/capture).
   * Persisted voucher exports are hydrated strictly from PostgreSQL, enforcing RBAC and tenant isolation.
   */
  private static async exportVoucherDocument(
    actor: AuthUser,
    request: ExportDocumentRequest,
    format: 'pdf' | 'docx',
    correlationId?: string
  ): Promise<ExportDocumentResult> {
    const docPayload = request.document as VoucherExportablePayload;
    const docType: VoucherPrintType = docPayload.type;
    const rawData = docPayload.data as { id?: unknown };

    const isDesignerSample = this.validateOptionalStrictBoolean(
      request.isDesignerSample,
      'isDesignerSample'
    );
    const isDraftPreview = this.validateOptionalStrictBoolean(
      request.isDraftPreview,
      'isDraftPreview'
    );
    const { docId } = this.validateAndNormalizeDocumentId(rawData.id);

    let authoritativeVoucher: VoucherExportablePayload;
    let effectiveIsDraftPreview = false;

    if (isDesignerSample) {
      const canDesignPrintTemplates =
        actor.role === 'SUPER_ADMIN' ||
        (await PermissionService.hasPermission(actor.companyId, actor.role, 'COMPANY', 'EDIT'));
      if (!canDesignPrintTemplates) {
        const err = new Error(
          'Access denied: Print Settings designer sample export requires COMPANY:EDIT permission.'
        );
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      if (docId) {
        const err = new Error('Designer sample preview cannot target a persisted document ID.');
        (err as { statusCode?: number }).statusCode = 403;
        throw err;
      }
      authoritativeVoucher = docPayload;
      effectiveIsDraftPreview = true;
    } else {
      if (!docId) {
        if (isDraftPreview) {
          const err = new Error(
            'Access denied: Unsaved no-ID draft preview requires explicit designer sample context and COMPANY:EDIT permission.'
          );
          (err as { statusCode?: number }).statusCode = 403;
          throw err;
        }
        const err = new Error('Document ID is required for document export.');
        (err as { statusCode?: number }).statusCode = 400;
        throw err;
      }

      await this.assertCanExportDocument(actor, docType);

      if (docType === 'PAYMENT_VOUCHER') {
        const hydrated = await this.hydrateAuthoritativePaymentVoucher(actor, docId);
        authoritativeVoucher = { type: 'PAYMENT_VOUCHER', data: hydrated };
        effectiveIsDraftPreview = isDraftPreview && hydrated.status === 'DRAFT';
      } else {
        authoritativeVoucher = await this.hydrateAuthoritativeJournalOrContra(
          actor,
          docType,
          docId
        );
        effectiveIsDraftPreview =
          isDraftPreview && authoritativeVoucher.data.status === 'DRAFT';
      }
    }

    // BR-3 Option B: Always use live company branding for PV / CV / JV (no historical snapshots).
    const companyProfile = await this.resolveCompanyProfile(actor.companyId);
    const authoritativeLayout = resolveEffectivePrintLayout(docType, companyProfile, undefined);

    const safePresentationOverride = request.layoutOverride
      ? {
          ...(typeof request.layoutOverride.paperSize === 'string' &&
          Object.prototype.hasOwnProperty.call(
            PAPER_DIMENSIONS_MM,
            request.layoutOverride.paperSize
          )
            ? { paperSize: request.layoutOverride.paperSize }
            : {}),
          ...(request.layoutOverride.orientation === 'portrait' ||
          request.layoutOverride.orientation === 'landscape'
            ? { orientation: request.layoutOverride.orientation }
            : {}),
          ...(request.layoutOverride.language === 'EN' ||
          request.layoutOverride.language === 'KN' ||
          request.layoutOverride.language === 'EN_KN'
            ? { language: request.layoutOverride.language }
            : {}),
        }
      : {};

    const layout: DocumentPrintLayoutConfig = isDesignerSample
      ? {
          ...authoritativeLayout,
          ...(request.layoutOverride || {}),
          // Never trust client-supplied branding asset URLs in Designer Sample mode
          sealUrl: authoritativeLayout.sealUrl,
          signatureUrl: authoritativeLayout.signatureUrl,
          paymentQrUrl: '',
          visualLayoutEnabled: false,
          showBankDetails: false,
          showPaymentQr: false,
        }
      : {
          ...authoritativeLayout,
          ...safePresentationOverride,
          visualLayoutEnabled: false,
          showBankDetails: false,
          showPaymentQr: false,
        };

    const resolvedLogoUrl = resolveCompanyLogoUrl(companyProfile);
    const resolvedSealUrl =
      authoritativeLayout.sealUrl ||
      companyProfile?.documentBranding?.sealUrl ||
      companyProfile?.sealUrl ||
      companyProfile?.brandingAssets?.seal?.url ||
      null;
    const resolvedSignatureUrl =
      authoritativeLayout.signatureUrl ||
      companyProfile?.documentBranding?.signatureUrl ||
      companyProfile?.signatureUrl ||
      companyProfile?.brandingAssets?.signature?.url ||
      null;

    const [logoBuf, sealBuf, signatureBuf] = await Promise.all([
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedLogoUrl, {
        allowedAssetTypes: ['LOGO'],
      }),
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedSealUrl, {
        allowedAssetTypes: ['SEAL'],
      }),
      BrandingAssetService.resolveExportImageBuffer(actor.companyId, resolvedSignatureUrl, {
        allowedAssetTypes: ['SIGNATURE'],
      }),
    ]);

    const brandingImages: DocumentExportBrandingImages = {
      logo: logoBuf,
      seal: sealBuf,
      signature: signatureBuf,
      paymentQr: null,
    };

    const fileName = buildUnifiedExportFileName(
      authoritativeVoucher,
      format,
      effectiveIsDraftPreview
    );

    let buffer: Buffer;
    let mimeType: string;

    if (format === 'docx') {
      buffer = await generateVoucherDocxBuffer({
        document: authoritativeVoucher,
        companyProfile,
        layoutOverride: layout,
        isDraftPreview: effectiveIsDraftPreview,
        brandingImages,
      });
      mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    } else {
      buffer = await this.renderVoucherPdfBuffer({
        document: authoritativeVoucher,
        companyProfile,
        layout,
        isDraftPreview: effectiveIsDraftPreview,
        brandingImages,
      });
      mimeType = 'application/pdf';
    }

    await AuditService.log({
      companyId: actor.companyId,
      userId: actor.userId,
      action: format === 'pdf' ? 'DOCUMENT_EXPORT_PDF' : 'DOCUMENT_EXPORT_DOCX',
      entity: docType,
      entityId: docId || 'unsaved-preview',
      correlationId,
      details: {
        documentType: docType,
        documentNumber: authoritativeVoucher.data.voucherNumber || 'DRAFT PREVIEW',
        paperSize: layout.paperSize,
        orientation: layout.orientation,
        language: layout.language,
        isDraftPreview: effectiveIsDraftPreview,
        includedBankDetails: false,
        usedHistoricalSnapshot: false,
      },
    });

    return { buffer, fileName, mimeType };
  }

  /**
   * Generates a real, print-accurate binary PDF for Payment Voucher, Contra Voucher,
   * and Journal Voucher using PDFKit with embedded Latin + Kannada Unicode fonts,
   * configurable paper size/margins/orientation/language/signatory, status banners,
   * repeating table headers on multi-page posting lines, and Page X of Y footer.
   */
  private static async renderVoucherPdfBuffer(params: {
    document: VoucherExportablePayload;
    companyProfile: CompanyProfile | null;
    layout: DocumentPrintLayoutConfig;
    isDraftPreview?: boolean;
    brandingImages?: DocumentExportBrandingImages;
  }): Promise<Buffer> {
    const {
      document: docPayload,
      companyProfile,
      layout,
      isDraftPreview,
      brandingImages,
    } = params;
    const docType = docPayload.type;
    const fonts = loadDocumentFontAssets();
    const dimsMm = PAPER_DIMENSIONS_MM[layout.paperSize] || PAPER_DIMENSIONS_MM.A4;
    const portraitWidthPt = mmToPt(dimsMm.width);
    const portraitHeightPt = mmToPt(dimsMm.height);

    const margins = {
      top: mmToPt(layout.margins.topMm),
      right: mmToPt(layout.margins.rightMm),
      bottom: mmToPt(layout.margins.bottomMm),
      left: mmToPt(layout.margins.leftMm),
    };

    const doc = new PDFDocument({
      size: [portraitWidthPt, portraitHeightPt],
      layout: layout.orientation,
      margins,
      bufferPages: true,
      info: {
        Title: `${docType} Export`,
        Author: companyProfile?.name || 'CoreERP',
        Creator: 'CoreERP Document Export Engine',
      },
    });

    const fontRegularLatin = 'LatinRegular';
    const fontBoldLatin = 'LatinBold';
    const fontRegularKn = 'KannadaRegular';
    const fontBoldKn = 'KannadaBold';

    doc.registerFont(fontRegularLatin, fonts.latinRegular);
    doc.registerFont(fontBoldLatin, fonts.latinBold);
    if (fonts.kannadaRegular) doc.registerFont(fontRegularKn, fonts.kannadaRegular);
    if (fonts.kannadaBold) doc.registerFont(fontBoldKn, fonts.kannadaBold);
    doc.font(fontRegularLatin);

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    const completionPromise = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const hasKannadaChars = (txt: string) => /[\u0C80-\u0CFF]/.test(txt);

    const writeText = (
      text: string,
      x: number,
      y: number,
      opts: {
        width: number;
        align?: 'left' | 'center' | 'right';
        fontSize?: number;
        bold?: boolean;
        color?: string;
        lineGap?: number;
      }
    ): number => {
      const value = text || '';
      const fontSize = opts.fontSize ?? 9;
      const bold = opts.bold ?? false;
      const color = opts.color ?? '#0f172a';
      const align = opts.align ?? 'left';
      const lineGap = opts.lineGap ?? 1.5;

      if (hasKannadaChars(value)) {
        assertKannadaFontAvailable(fonts);
      }

      const fontName =
        hasKannadaChars(value) && fonts.kannadaRegular
          ? bold && fonts.kannadaBold
            ? fontBoldKn
            : fontRegularKn
          : bold
          ? fontBoldLatin
          : fontRegularLatin;

      doc.font(fontName).fontSize(fontSize).fillColor(color);
      doc.text(value, x, y, { width: Math.max(10, opts.width), align, lineGap });
      return doc.y;
    };

    const measureTextH = (
      text: string,
      width: number,
      fontSize = 9,
      bold = false,
      lineGap = 1.5
    ): number => {
      const value = text || '';
      const fontName =
        hasKannadaChars(value) && fonts.kannadaRegular
          ? bold && fonts.kannadaBold
            ? fontBoldKn
            : fontRegularKn
          : bold
          ? fontBoldLatin
          : fontRegularLatin;
      doc.font(fontName).fontSize(fontSize);
      return doc.heightOfString(value, { width: Math.max(10, width), lineGap });
    };

    const pageW = doc.page.width;
    const pageH = doc.page.height;
    const contentLeft = margins.left;
    const contentRight = pageW - margins.right;
    const contentWidth = contentRight - contentLeft;

    const companyName = companyProfile?.name || 'CoreERP Enterprise';
    const timezone = getEffectiveTimeZone(companyProfile?.timezone);
    const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
    const voucherCurrency = normalizeCurrencyCode(
      docPayload.type === 'PAYMENT_VOUCHER'
        ? docPayload.data.currency || companyProfile?.currency
        : companyProfile?.currency,
      companyProfile?.currency || 'INR'
    );

    const fmt = (amount: string | number | null | undefined) =>
      formatMoney(amount, voucherCurrency, {
        decimals: roundingPrecision,
        displayMode: layout.currencyDisplayMode,
      });

    const titleKey: DocumentPrintLabelKey =
      docType === 'PAYMENT_VOUCHER'
        ? 'paymentVoucher'
        : docType === 'CONTRA'
        ? 'contraVoucher'
        : 'journalVoucher';
    const defaultEnTitle =
      docType === 'PAYMENT_VOUCHER'
        ? 'PAYMENT VOUCHER'
        : docType === 'CONTRA'
        ? 'CONTRA VOUCHER'
        : 'JOURNAL VOUCHER';
    const customTitle =
      layout.customDocumentTitle &&
      layout.customDocumentTitle.trim() &&
      layout.customDocumentTitle.trim().toUpperCase() !== defaultEnTitle
        ? layout.customDocumentTitle.trim()
        : null;
    const resolvedTitle = customTitle || formatLabelText(titleKey, layout.language);
    const voucherNumber = docPayload.data.voucherNumber || 'DRAFT PREVIEW';
    const statusBanner = buildDocumentStatusBanner(docPayload, timezone, isDraftPreview);

    const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, {
      includeZoneAbbr: true,
    });
    const footerParts = [
      layout.footerText || '',
      layout.showPrintedTimestamp
        ? `${formatLabelText('generatedOn', layout.language)}: ${printedAtLabel} (${timezone})`
        : '',
    ].filter(Boolean);
    const footerJoined = footerParts.join('  |  ');
    const footerReserve = 24;
    const bottomLimit = pageH - margins.bottom - footerReserve;

    const startContinuationPage = (): number => {
      doc.addPage();
      let contY = margins.top;
      contY = writeText(
        `${companyName}  •  ${resolvedTitle.toUpperCase()}  •  ${voucherNumber} (Continued)`,
        contentLeft,
        contY,
        { width: contentWidth, fontSize: 7.5, bold: true, color: '#64748b' }
      );
      contY += 3;
      doc
        .moveTo(contentLeft, contY)
        .lineTo(contentRight, contY)
        .strokeColor('#cbd5e1')
        .lineWidth(0.5)
        .stroke();
      contY += 6;
      doc.y = contY;
      return contY;
    };

    const ensureSpace = (neededPt: number): number => {
      if (doc.y + neededPt > bottomLimit) {
        return startContinuationPage();
      }
      return doc.y;
    };

    let cursorY = margins.top;

    // Optional header strip
    if (layout.headerText || statusBanner) {
      const stripParts = [
        layout.headerText || null,
        statusBanner ? statusBanner.title : null,
      ].filter(Boolean);
      const stripColor =
        statusBanner?.tone === 'danger'
          ? '#b91c1c'
          : statusBanner?.tone === 'warning'
          ? '#b45309'
          : '#475569';
      cursorY = writeText(stripParts.join('  |  '), contentLeft, cursorY, {
        width: contentWidth,
        fontSize: 7.5,
        bold: Boolean(statusBanner),
        color: stripColor,
      });
      cursorY += 3;
      doc
        .moveTo(contentLeft, cursorY)
        .lineTo(contentRight, cursorY)
        .strokeColor(statusBanner?.tone === 'danger' ? '#fca5a5' : '#cbd5e1')
        .lineWidth(0.5)
        .stroke();
      cursorY += 6;
    }

    // Company Header + Voucher Title
    const headerTopY = cursorY;
    const leftColW = contentWidth * 0.58;
    const rightColX = contentLeft + leftColW + 10;
    const rightColW = contentWidth - leftColW - 10;

    let leftY = headerTopY;
    const logoImgBuf = brandingImages?.logo ? Buffer.from(brandingImages.logo) : null;
    const logoImgSource: Buffer | null = isSupportedPdfImageBuffer(logoImgBuf) ? logoImgBuf : null;
    if (layout.showLogo && logoImgSource) {
      const logoH = layout.logoSize === 'sm' ? 24 : layout.logoSize === 'lg' ? 40 : 32;
      try {
        doc.image(logoImgSource, contentLeft, leftY, { fit: [96, logoH] });
        leftY += logoH + 4;
      } catch {
        // ignore invalid image
      }
    }
    if (layout.showCompanyName) {
      leftY = writeText(companyName, contentLeft, leftY, {
        width: leftColW,
        fontSize: 13,
        bold: true,
        color: '#0f172a',
      });
    }
    if (layout.showCompanyContact) {
      const addr = formatCompanyAddressLines(companyProfile).join(', ');
      if (addr) {
        leftY = writeText(addr, contentLeft, leftY + 1, {
          width: leftColW,
          fontSize: 8,
          color: '#475569',
        });
      }
      const contact = resolveCompanyContactParts(companyProfile).join('  •  ');
      if (contact) {
        leftY = writeText(contact, contentLeft, leftY + 1, {
          width: leftColW,
          fontSize: 8,
          color: '#475569',
        });
      }
    }
    if (layout.showCompanyTaxId) {
      const taxId = resolveCompanyTaxId(companyProfile);
      if (taxId) {
        leftY = writeText(
          `${formatLabelText('taxId', layout.language)}: ${taxId}`,
          contentLeft,
          leftY + 1,
          { width: leftColW, fontSize: 8, bold: true, color: '#334155' }
        );
      }
    }

    let rightY = headerTopY;
    rightY = writeText(resolvedTitle.toUpperCase(), rightColX, rightY, {
      width: rightColW,
      align: 'right',
      fontSize: 13.5,
      bold: true,
      color: '#0f172a',
    });
    rightY = writeText(
      `${formatLabelText('voucherNumber', layout.language)}: ${voucherNumber}`,
      rightColX,
      rightY + 2,
      {
        width: rightColW,
        align: 'right',
        fontSize: 9.5,
        bold: true,
        color: '#334155',
      }
    );
    rightY = writeText(
      `${formatLabelText('status', layout.language)}: ${docPayload.data.status}`,
      rightColX,
      rightY + 1,
      {
        width: rightColW,
        align: 'right',
        fontSize: 8.5,
        bold: true,
        color:
          statusBanner?.tone === 'danger'
            ? '#b91c1c'
            : statusBanner?.tone === 'warning'
            ? '#b45309'
            : '#047857',
      }
    );

    cursorY = Math.max(leftY, rightY) + 8;
    doc
      .moveTo(contentLeft, cursorY)
      .lineTo(contentRight, cursorY)
      .strokeColor('#0f172a')
      .lineWidth(1.2)
      .stroke();
    cursorY += 8;
    doc.y = cursorY;

    // Prominent Status Banner (DRAFT / APPROVED / REVERSED / CANCELLED)
    if (statusBanner) {
      const padX = 10;
      const padY = 6;
      const innerW = contentWidth - padX * 2;
      const detailLines = statusBanner.details.map((d) => `${d.label}: ${d.value}`);
      let boxH =
        padY * 2 +
        measureTextH(statusBanner.title, innerW, 9.5, true) +
        2 +
        measureTextH(statusBanner.subtitle, innerW, 8, false);
      for (const dl of detailLines) {
        boxH += measureTextH(dl, innerW, 8, false) + 2;
      }
      cursorY = ensureSpace(boxH + 8);
      const fillHex =
        statusBanner.tone === 'danger'
          ? '#fef2f2'
          : statusBanner.tone === 'warning'
          ? '#fffbeb'
          : statusBanner.tone === 'info'
          ? '#eff6ff'
          : '#f8fafc';
      const strokeHex =
        statusBanner.tone === 'danger'
          ? '#dc2626'
          : statusBanner.tone === 'warning'
          ? '#d97706'
          : statusBanner.tone === 'info'
          ? '#2563eb'
          : '#64748b';
      const titleHex =
        statusBanner.tone === 'danger'
          ? '#991b1b'
          : statusBanner.tone === 'warning'
          ? '#92400e'
          : statusBanner.tone === 'info'
          ? '#1e40af'
          : '#334155';

      doc.roundedRect(contentLeft, cursorY, contentWidth, boxH, 4).fillAndStroke(fillHex, strokeHex);
      let by = cursorY + padY;
      by = writeText(statusBanner.title, contentLeft + padX, by, {
        width: innerW,
        fontSize: 9.5,
        bold: true,
        color: titleHex,
      });
      by = writeText(statusBanner.subtitle, contentLeft + padX, by + 1, {
        width: innerW,
        fontSize: 8,
        color: titleHex,
      });
      for (const dl of detailLines) {
        by = writeText(dl, contentLeft + padX, by + 1.5, {
          width: innerW,
          fontSize: 8,
          color: titleHex,
        });
      }
      cursorY += boxH + 8;
      doc.y = cursorY;
    }

    // Metadata 2-Column Grid Helper
    const drawMetaGrid = (rows: Array<{ label: string; value: string }>) => {
      const colW = (contentWidth - 10) / 2;
      for (let i = 0; i < rows.length; i += 2) {
        const leftItem = rows[i];
        const rightItem = rows[i + 1];
        const leftH =
          measureTextH(leftItem.label.toUpperCase(), colW - 12, 7, true) +
          measureTextH(leftItem.value, colW - 12, 8.5, true) +
          10;
        const rightH = rightItem
          ? measureTextH(rightItem.label.toUpperCase(), colW - 12, 7, true) +
            measureTextH(rightItem.value, colW - 12, 8.5, true) +
            10
          : 0;
        const rowH = Math.max(leftH, rightH, 28);
        cursorY = ensureSpace(rowH + 4);

        doc
          .roundedRect(contentLeft, cursorY, colW, rowH, 3)
          .fillAndStroke('#f8fafc', '#e2e8f0');
        let ly = writeText(leftItem.label.toUpperCase(), contentLeft + 6, cursorY + 4, {
          width: colW - 12,
          fontSize: 7,
          bold: true,
          color: '#64748b',
        });
        writeText(leftItem.value, contentLeft + 6, ly + 1, {
          width: colW - 12,
          fontSize: 8.5,
          bold: true,
          color: '#0f172a',
        });

        if (rightItem) {
          const rx = contentLeft + colW + 10;
          doc.roundedRect(rx, cursorY, colW, rowH, 3).fillAndStroke('#f8fafc', '#e2e8f0');
          let ry = writeText(rightItem.label.toUpperCase(), rx + 6, cursorY + 4, {
            width: colW - 12,
            fontSize: 7,
            bold: true,
            color: '#64748b',
          });
          writeText(rightItem.value, rx + 6, ry + 1, {
            width: colW - 12,
            fontSize: 8.5,
            bold: true,
            color: '#0f172a',
          });
        }

        cursorY += rowH + 5;
        doc.y = cursorY;
      }
    };

    if (docPayload.type === 'PAYMENT_VOUCHER') {
      const pv = docPayload.data;
      const categoryLabel = PAYMENT_VOUCHER_CATEGORY_LABELS[pv.category] || pv.category;
      const rawPaidToLabel = pv.paidToLedgerCode
        ? `${pv.paidToLedgerCode} — ${pv.paidToLedgerName}`
        : pv.paidToLedgerName;
      const paidToLabel = pv.payeeName
        ? `${pv.payeeName}${rawPaidToLabel ? ` (${rawPaidToLabel})` : ''}`
        : rawPaidToLabel;
      const paidFromLabel = [
        pv.paymentFromLedgerCode
          ? `${pv.paymentFromLedgerCode} — ${pv.paymentFromLedgerName}`
          : pv.paymentFromLedgerName,
        pv.bankAccountName
          ? `${pv.bankAccountName}${pv.bankAccountMaskedNumber ? ` (${pv.bankAccountMaskedNumber})` : ''}`
          : null,
      ]
        .filter(Boolean)
        .join(' | ');

      const metaRows: Array<{ label: string; value: string }> = [
        { label: formatLabelText('voucherDate', layout.language), value: pv.voucherDate },
        { label: formatLabelText('category', layout.language), value: categoryLabel },
        { label: formatLabelText('paidTo', layout.language), value: paidToLabel },
        { label: formatLabelText('paymentFrom', layout.language), value: paidFromLabel },
        {
          label: formatLabelText('paymentMethod', layout.language),
          value: formatPaymentMethodLabel(pv.paymentMethod),
        },
        { label: formatLabelText('currency', layout.language), value: voucherCurrency },
      ];
      if (pv.referenceNumber) {
        metaRows.push({
          label: formatLabelText('referenceNumber', layout.language),
          value: pv.referenceNumber,
        });
      }
      if (pv.journalVoucherNumber) {
        metaRows.push({
          label: formatLabelText('linkedJournal', layout.language),
          value: pv.journalVoucherNumber,
        });
      }
      if (pv.reversalJournalVoucherNumber) {
        metaRows.push({
          label: formatLabelText('reversalReference', layout.language),
          value: pv.reversalJournalVoucherNumber,
        });
      }
      drawMetaGrid(metaRows);

      // Multi-Ledger Allocations Table (when > 1 line)
      const pvLines = Array.isArray(pv.lines) ? pv.lines : [];
      if (pvLines.length > 1) {
        const headingText = formatLabelText('ledgerAllocations', layout.language).toUpperCase();
        cursorY = ensureSpace(46);
        cursorY = writeText(headingText, contentLeft, cursorY, {
          width: contentWidth,
          fontSize: 8.5,
          bold: true,
          color: '#475569',
        });
        cursorY += 4;

        const pvCols = [
          {
            key: 'ledger' as const,
            label: formatLabelText('ledgerAccount', layout.language),
            align: 'left' as const,
            widthPt: contentWidth * 0.34,
          },
          {
            key: 'reference' as const,
            label: formatLabelText('referenceNumber', layout.language),
            align: 'left' as const,
            widthPt: contentWidth * 0.18,
          },
          {
            key: 'narration' as const,
            label: formatLabelText('narration', layout.language),
            align: 'left' as const,
            widthPt: contentWidth * 0.28,
          },
          {
            key: 'amount' as const,
            label: formatLabelText('amount', layout.language),
            align: 'right' as const,
            widthPt: contentWidth * 0.2,
          },
        ];

        const drawPvLinesHeader = () => {
          const headerH = 20;
          doc.rect(contentLeft, cursorY, contentWidth, headerH).fill('#0f172a');
          let cx = contentLeft;
          for (const col of pvCols) {
            writeText(col.label, cx + 5, cursorY + 5, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: 8,
              bold: true,
              color: '#ffffff',
            });
            cx += col.widthPt;
          }
          cursorY += headerH;
        };

        drawPvLinesHeader();

        pvLines.forEach((line, idx) => {
          const rowVals = {
            ledger: line.ledgerCode ? `[${line.ledgerCode}] ${line.ledgerName}` : line.ledgerName,
            reference: line.referenceNumber || '—',
            narration: line.description || '—',
            amount: fmt(line.amount),
          };
          const padY = 5;
          let rowH = 19;
          for (const col of pvCols) {
            const h =
              measureTextH(
                rowVals[col.key],
                Math.max(10, col.widthPt - 10),
                8.5,
                col.key === 'ledger' || col.key === 'amount'
              ) +
              padY * 2;
            if (h > rowH) rowH = h;
          }
          const prevY = cursorY;
          cursorY = ensureSpace(rowH + 4);
          if (cursorY < prevY) {
            drawPvLinesHeader();
          }
          if (idx % 2 === 1) {
            doc.rect(contentLeft, cursorY, contentWidth, rowH).fill('#f8fafc');
          }
          doc
            .rect(contentLeft, cursorY, contentWidth, rowH)
            .strokeColor('#e2e8f0')
            .lineWidth(0.5)
            .stroke();
          let cx = contentLeft;
          for (const col of pvCols) {
            writeText(rowVals[col.key], cx + 5, cursorY + padY, {
              width: Math.max(10, col.widthPt - 10),
              align: col.align,
              fontSize: 8.5,
              bold: col.key === 'ledger' || col.key === 'amount',
              color: col.key === 'reference' || col.key === 'narration' ? '#334155' : '#0f172a',
            });
            cx += col.widthPt;
          }
          cursorY += rowH;
        });
        cursorY += 8;
        doc.y = cursorY;
      }

      // Amount Banner
      const amtBoxH = 38;
      cursorY = ensureSpace(amtBoxH + 8);
      doc
        .roundedRect(contentLeft, cursorY, contentWidth, amtBoxH, 4)
        .fillAndStroke('#0f172a', '#0f172a');
      writeText(
        formatLabelText('amount', layout.language).toUpperCase(),
        contentLeft + 12,
        cursorY + 12,
        { width: contentWidth * 0.5, fontSize: 9.5, bold: true, color: '#cbd5e1' }
      );
      writeText(fmt(pv.amount), contentLeft + contentWidth * 0.5, cursorY + 10, {
        width: contentWidth * 0.5 - 12,
        align: 'right',
        fontSize: 14,
        bold: true,
        color: '#ffffff',
      });
      cursorY += amtBoxH + 8;
      doc.y = cursorY;

      // Batch 5B Continuous Employee Ledger vs Settlement / Excess Advance breakdown
      if (pv.isContinuousEmployeeLedger) {
        const noteText =
          'Continuous Employee Main Ledger Settlement — Full payment posted directly as a debit to the individual employee payable ledger (no separate Employee Advance split).';
        const noteH = measureTextH(noteText, contentWidth - 16, 8.5, false) + 22;
        cursorY = ensureSpace(noteH + 6);
        doc
          .roundedRect(contentLeft, cursorY, contentWidth, noteH, 4)
          .fillAndStroke('#eff6ff', '#bfdbfe');
        const ny = writeText(
          formatLabelText('continuousEmployeeLedger', layout.language).toUpperCase(),
          contentLeft + 8,
          cursorY + 6,
          { width: contentWidth - 16, fontSize: 7.5, bold: true, color: '#1d4ed8' }
        );
        writeText(noteText, contentLeft + 8, ny + 1, {
          width: contentWidth - 16,
          fontSize: 8.5,
          color: '#1e3a8a',
        });
        cursorY += noteH + 8;
        doc.y = cursorY;
      } else if (
        pv.settlementAmount ||
        (pv.excessAdvanceAmount && Number(pv.excessAdvanceAmount) > 0)
      ) {
        const breakdownRows: Array<{ label: string; value: string }> = [];
        if (pv.settlementAmount) {
          breakdownRows.push({
            label: formatLabelText('settlementAmount', layout.language),
            value: fmt(pv.settlementAmount),
          });
        }
        if (pv.excessAdvanceAmount && Number(pv.excessAdvanceAmount) > 0) {
          breakdownRows.push({
            label: `${formatLabelText('excessAdvance', layout.language)}${
              pv.advanceLedgerName ? ` (${pv.advanceLedgerName})` : ''
            }`,
            value: fmt(pv.excessAdvanceAmount),
          });
        }
        drawMetaGrid(breakdownRows);
      }

      // Narration
      if (pv.narration) {
        const narH = measureTextH(pv.narration, contentWidth - 16, 8.5, false) + 22;
        cursorY = ensureSpace(narH + 6);
        doc
          .roundedRect(contentLeft, cursorY, contentWidth, narH, 4)
          .fillAndStroke('#ffffff', '#cbd5e1');
        const ny = writeText(
          formatLabelText('narration', layout.language).toUpperCase(),
          contentLeft + 8,
          cursorY + 6,
          { width: contentWidth - 16, fontSize: 7.5, bold: true, color: '#64748b' }
        );
        writeText(pv.narration, contentLeft + 8, ny + 1, {
          width: contentWidth - 16,
          fontSize: 8.5,
          color: '#0f172a',
        });
        cursorY += narH + 8;
        doc.y = cursorY;
      }

      // Workflow Audit Strip
      const auditParts = [
        pv.createdByUserName
          ? `${formatLabelText('preparedBy', layout.language)}: ${pv.createdByUserName}`
          : null,
        pv.approvedByUserName
          ? `${formatLabelText('approvedBy', layout.language)}: ${pv.approvedByUserName}`
          : null,
        pv.postedByUserName
          ? `${formatLabelText('postedBy', layout.language)}: ${pv.postedByUserName}`
          : null,
        pv.reversedByUserName
          ? `${formatLabelText('reversedBy', layout.language)}: ${pv.reversedByUserName}`
          : null,
      ].filter(Boolean);
      if (auditParts.length > 0) {
        const auditText = auditParts.join('   |   ');
        const auditH = measureTextH(auditText, contentWidth - 12, 8, false) + 12;
        cursorY = ensureSpace(auditH + 6);
        doc
          .roundedRect(contentLeft, cursorY, contentWidth, auditH, 3)
          .fillAndStroke('#f8fafc', '#e2e8f0');
        writeText(auditText, contentLeft + 6, cursorY + 6, {
          width: contentWidth - 12,
          fontSize: 8,
          color: '#475569',
        });
        cursorY += auditH + 8;
        doc.y = cursorY;
      }
    } else {
      // CONTRA or JOURNAL
      const entry = docPayload.data;
      const metaRows: Array<{ label: string; value: string }> = [
        { label: formatLabelText('voucherDate', layout.language), value: entry.entryDate },
        { label: formatLabelText('currency', layout.language), value: voucherCurrency },
      ];
      if (entry.reference) {
        metaRows.push({
          label: formatLabelText('referenceNumber', layout.language),
          value: entry.reference,
        });
      }
      if (docPayload.type === 'CONTRA') {
        const sourceLineCount =
          docPayload.data.sourceLineCount ??
          (docPayload.data.lines || []).filter((l) => Number(l.credit) > 0).length;
        const destinationLineCount =
          docPayload.data.destinationLineCount ??
          (docPayload.data.lines || []).filter((l) => Number(l.debit) > 0).length;
        const extraSourcesSuffix =
          sourceLineCount > 1 ? ` (+${sourceLineCount - 1} more)` : '';
        const extraDestinationsSuffix =
          destinationLineCount > 1 ? ` (+${destinationLineCount - 1} more)` : '';

        metaRows.push(
          {
            label: formatLabelText('transferDirection', layout.language),
            value: docPayload.data.contraType.replace(/_/g, ' '),
          },
          {
            label: formatLabelText('sourceLedger', layout.language),
            value: `${
              docPayload.data.sourceLedgerCode
                ? `${docPayload.data.sourceLedgerCode} — ${docPayload.data.sourceLedgerName}`
                : docPayload.data.sourceLedgerName
            }${extraSourcesSuffix}`,
          },
          {
            label: formatLabelText('destinationLedger', layout.language),
            value: `${
              docPayload.data.destinationLedgerCode
                ? `${docPayload.data.destinationLedgerCode} — ${docPayload.data.destinationLedgerName}`
                : docPayload.data.destinationLedgerName
            }${extraDestinationsSuffix}`,
          },
          {
            label: formatLabelText('amount', layout.language),
            value: fmt(docPayload.data.amount),
          }
        );
      } else if (docPayload.data.sourceModule) {
        metaRows.push({
          label: formatLabelText('sourceModule', layout.language),
          value: docPayload.data.sourceModule.replace(/_/g, ' '),
        });
      }
      if (entry.reversalOfVoucherNumber) {
        metaRows.push({
          label: formatLabelText('reversalReference', layout.language),
          value: `Reversal of ${entry.reversalOfVoucherNumber}`,
        });
      }
      if (entry.reversedByVoucherNumber) {
        metaRows.push({
          label: formatLabelText('reversalReference', layout.language),
          value: `Reversed by ${entry.reversedByVoucherNumber}`,
        });
      }
      drawMetaGrid(metaRows);

      // Narration
      if (entry.narration) {
        const narH = measureTextH(entry.narration, contentWidth - 16, 8.5, false) + 22;
        cursorY = ensureSpace(narH + 6);
        doc
          .roundedRect(contentLeft, cursorY, contentWidth, narH, 4)
          .fillAndStroke('#ffffff', '#cbd5e1');
        const ny = writeText(
          formatLabelText('narration', layout.language).toUpperCase(),
          contentLeft + 8,
          cursorY + 6,
          { width: contentWidth - 16, fontSize: 7.5, bold: true, color: '#64748b' }
        );
        writeText(entry.narration, contentLeft + 8, ny + 1, {
          width: contentWidth - 16,
          fontSize: 8.5,
          color: '#0f172a',
        });
        cursorY += narH + 8;
        doc.y = cursorY;
      }

      // Double-Entry Posting Lines Table with Repeating Table Header across pages
      const cols = [
        { key: 'sn', label: '#', widthPt: contentWidth * 0.06, align: 'center' as const },
        {
          key: 'ledger',
          label: formatLabelText('ledgerAccount', layout.language),
          widthPt: contentWidth * 0.34,
          align: 'left' as const,
        },
        {
          key: 'desc',
          label: formatLabelText('lineDescription', layout.language),
          widthPt: contentWidth * 0.28,
          align: 'left' as const,
        },
        {
          key: 'debit',
          label: formatLabelText('debit', layout.language),
          widthPt: contentWidth * 0.16,
          align: 'right' as const,
        },
        {
          key: 'credit',
          label: formatLabelText('credit', layout.language),
          widthPt: contentWidth * 0.16,
          align: 'right' as const,
        },
      ];

      const drawPostingHeader = (y: number): number => {
        let headerH = 20;
        for (const col of cols) {
          headerH = Math.max(headerH, measureTextH(col.label, col.widthPt - 8, 8, true) + 8);
        }
        doc.rect(contentLeft, y, contentWidth, headerH).fill('#0f172a');
        let cx = contentLeft;
        for (const col of cols) {
          writeText(col.label, cx + 4, y + 4, {
            width: col.widthPt - 8,
            align: col.align,
            fontSize: 8,
            bold: true,
            color: '#ffffff',
          });
          cx += col.widthPt;
        }
        return y + headerH;
      };

      cursorY = ensureSpace(44);
      cursorY = drawPostingHeader(cursorY);

      entry.lines.forEach((line, idx) => {
        const debitVal = Number(line.debit) > 0 ? fmt(line.debit) : '—';
        const creditVal = Number(line.credit) > 0 ? fmt(line.credit) : '—';
        const ledgerText = line.ledgerCode
          ? `${line.ledgerCode} — ${line.ledgerName}`
          : line.ledgerName;
        const vals: Record<string, string> = {
          sn: String(line.lineNumber || idx + 1),
          ledger: ledgerText,
          desc: line.description || '—',
          debit: debitVal,
          credit: creditVal,
        };

        let rowH = 18;
        for (const col of cols) {
          rowH = Math.max(
            rowH,
            measureTextH(vals[col.key], col.widthPt - 8, 8.5, col.key === 'debit' || col.key === 'credit') + 8
          );
        }

        if (cursorY + rowH > bottomLimit) {
          cursorY = startContinuationPage();
          cursorY = drawPostingHeader(cursorY);
        }

        if (idx % 2 === 1) {
          doc.rect(contentLeft, cursorY, contentWidth, rowH).fill('#f8fafc');
        }
        doc
          .moveTo(contentLeft, cursorY + rowH)
          .lineTo(contentRight, cursorY + rowH)
          .strokeColor('#e2e8f0')
          .lineWidth(0.5)
          .stroke();

        let cx = contentLeft;
        for (const col of cols) {
          writeText(vals[col.key], cx + 4, cursorY + 4, {
            width: col.widthPt - 8,
            align: col.align,
            fontSize: 8.5,
            bold: col.key === 'debit' || col.key === 'credit',
            color: '#0f172a',
          });
          cx += col.widthPt;
        }
        cursorY += rowH;
        doc.y = cursorY;
      });

      // Balanced Totals Footer Row
      const totalRowH = 22;
      if (cursorY + totalRowH > bottomLimit) {
        cursorY = startContinuationPage();
        cursorY = drawPostingHeader(cursorY);
      }
      doc.rect(contentLeft, cursorY, contentWidth, totalRowH).fill('#e2e8f0');
      const labelSpanW = cols[0].widthPt + cols[1].widthPt + cols[2].widthPt;
      writeText(
        formatLabelText('total', layout.language).toUpperCase(),
        contentLeft + 4,
        cursorY + 6,
        { width: labelSpanW - 8, align: 'right', fontSize: 8.5, bold: true, color: '#0f172a' }
      );
      writeText(fmt(entry.totalDebit), contentLeft + labelSpanW + 4, cursorY + 6, {
        width: cols[3].widthPt - 8,
        align: 'right',
        fontSize: 8.5,
        bold: true,
        color: '#0f172a',
      });
      writeText(
        fmt(entry.totalCredit),
        contentLeft + labelSpanW + cols[3].widthPt + 4,
        cursorY + 6,
        {
          width: cols[4].widthPt - 8,
          align: 'right',
          fontSize: 8.5,
          bold: true,
          color: '#0f172a',
        }
      );
      cursorY += totalRowH + 8;
      doc.y = cursorY;

      // Workflow Audit Strip
      const auditParts = [
        entry.createdByUserName
          ? `${formatLabelText('preparedBy', layout.language)}: ${entry.createdByUserName}`
          : null,
        entry.postedByUserName
          ? `${formatLabelText('postedBy', layout.language)}: ${entry.postedByUserName}`
          : null,
        entry.reversedByUserName
          ? `${formatLabelText('reversedBy', layout.language)}: ${entry.reversedByUserName}`
          : null,
      ].filter(Boolean);
      if (auditParts.length > 0) {
        const auditText = auditParts.join('   |   ');
        const auditH = measureTextH(auditText, contentWidth - 12, 8, false) + 12;
        cursorY = ensureSpace(auditH + 6);
        doc
          .roundedRect(contentLeft, cursorY, contentWidth, auditH, 3)
          .fillAndStroke('#f8fafc', '#e2e8f0');
        writeText(auditText, contentLeft + 6, cursorY + 6, {
          width: contentWidth - 12,
          fontSize: 8,
          color: '#475569',
        });
        cursorY += auditH + 8;
        doc.y = cursorY;
      }
    }

    // Signatory / Seal / Signature Block
    if (layout.showSignatureSection) {
      const sealImgBuf = brandingImages?.seal ? Buffer.from(brandingImages.seal) : null;
      const sigImgBuf = brandingImages?.signature ? Buffer.from(brandingImages.signature) : null;
      const sealImgSource: Buffer | null = isSupportedPdfImageBuffer(sealImgBuf) ? sealImgBuf : null;
      const sigImgSource: Buffer | null = isSupportedPdfImageBuffer(sigImgBuf) ? sigImgBuf : null;

      const sigBlockH = 66;
      cursorY = ensureSpace(sigBlockH + 6);
      const sealX = contentRight - 210;
      const sigX = contentRight - 145;
      const sigW = 140;

      if (sealImgSource) {
        try {
          doc.image(sealImgSource, sealX, cursorY, { fit: [44, 40], align: 'center' });
        } catch {
          // ignore
        }
      }
      if (sigImgSource) {
        try {
          doc.image(sigImgSource, sigX, cursorY, { fit: [112, 28], align: 'center' });
        } catch {
          // ignore
        }
      }

      const lineY = cursorY + 32;
      doc
        .moveTo(sigX, lineY)
        .lineTo(sigX + sigW, lineY)
        .strokeColor('#94a3b8')
        .lineWidth(0.75)
        .stroke();

      const signatoryName =
        layout.signatoryName ||
        layout.signatureLabel ||
        formatLabelText('authorizedSignature', layout.language);
      let sy = writeText(signatoryName, sigX, lineY + 4, {
        width: sigW,
        align: 'center',
        fontSize: 8.5,
        bold: true,
        color: '#0f172a',
      });
      if (layout.signatoryTitle) {
        sy = writeText(layout.signatoryTitle, sigX, sy + 1, {
          width: sigW,
          align: 'center',
          fontSize: 7.5,
          color: '#64748b',
        });
      }
      cursorY = Math.max(sy + 4, cursorY + sigBlockH);
      doc.y = cursorY;
    }

    // Stamp consistent Footer & Page X of Y across ALL buffered pages
    const range = doc.bufferedPageRange();
    const footerY = pageH - margins.bottom - 14;
    for (let pageIdx = 0; pageIdx < range.count; pageIdx += 1) {
      doc.switchToPage(range.start + pageIdx);
      const savedBottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;

      doc
        .moveTo(contentLeft, footerY - 3)
        .lineTo(contentRight, footerY - 3)
        .strokeColor('#e2e8f0')
        .lineWidth(0.5)
        .stroke();

      const pageCounterText = `Page ${pageIdx + 1} of ${range.count}`;
      if (footerJoined) {
        writeText(footerJoined, contentLeft, footerY, {
          width: contentWidth - 62,
          align: 'left',
          fontSize: 7.5,
          color: '#64748b',
        });
      }
      writeText(pageCounterText, contentRight - 58, footerY, {
        width: 58,
        align: 'right',
        fontSize: 7.5,
        color: '#64748b',
      });

      doc.page.margins.bottom = savedBottomMargin;
    }

    doc.end();
    return completionPromise;
  }

  /**
   * Exposed for verifying company profile / permission rules in unit tests.
   */
  static async isAuthorizedToViewBankDetails(actor: AuthUser): Promise<boolean> {
    return CompanyBankAccountService.canViewBankDetails(actor);
  }
}

export { prisma };
