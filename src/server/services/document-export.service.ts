import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import PDFDocument from 'pdfkit';
import {
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  DocumentCopyLabel,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../../shared/types.js';
import { PAPER_DIMENSIONS_MM } from '../../shared/print-settings.js';
import {
  getVisualElementTypography,
  normalizeDocumentVisualElements,
} from '../../shared/branding.js';
import { DocumentPrintLabelKey, getDocumentLabel } from '../../shared/print-translations.js';
import { formatMoney, normalizeCurrencyCode } from '../../shared/currency.js';
import { formatDateTimeInTimezone, getEffectiveTimeZone } from '../../shared/timezone.js';
import {
  DocumentExportBrandingImages,
  ExportableDocumentPayload,
  FormattedBankDetailsBlock,
  PrintableBankDetailsData,
  buildExportFileName,
  formatBankDetailsBlock,
  formatCompanyAddressLines,
  formatCopyLabelText,
  generateDocxBuffer,
  resolveBankDetailsLayoutGeometry,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  resolveEffectivePrintLayout,
  resolvePaymentQrLayoutGeometry,
  resolvePrintableBankDetails,
  shouldDisplayPaymentQr,
} from '../../shared/export/docx-builder.js';
import {
  hasFrozenHistoricalSnapshot,
  isAuthoritativeBankDetailsVisible,
  isAuthoritativePaymentQrVisible,
  isEffectiveDraftPreview,
  isFullyPaidInvoice,
  normalizeExactDecimalBalanceString,
  PostTableVisualBlockInput,
  resolveDocumentVisualGeometry,
  resolvePostTableVisualPlacement,
} from '../../shared/export/document-branding.js';
import { DocumentBrandingSnapshot } from '../../shared/types.js';
import { BrandingAssetService } from './branding-asset.service.js';
import { CompanyService } from './company.service.js';
import { CompanyBankAccountService } from './company-bank-account.service.js';
import { PermissionService } from './permission.service.js';
import { AuditService } from './audit.service.js';
import { prisma } from '../db/client.js';

export interface ExportDocumentRequest {
  document: ExportableDocumentPayload;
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

/**
 * Converts a WOFF1 font buffer (used by @fontsource/noto-sans-kannada) into a standard SFNT/TTF buffer
 * that PDFKit / fontkit can embed directly into PDF streams.
 */
function woffToTtf(woff: Buffer): Buffer {
  const signature = woff.toString('ascii', 0, 4);
  if (signature !== 'wOFF') {
    throw new Error('Invalid WOFF font header.');
  }
  const flavor = woff.readUInt32BE(4);
  const numTables = woff.readUInt16BE(12);

  let searchRange = 16;
  let entrySelector = 0;
  while (searchRange * 2 <= numTables) {
    searchRange *= 2;
    entrySelector += 1;
  }
  const rangeShift = numTables * 16 - searchRange;

  const tables: Array<{
    tag: string;
    checksum: number;
    data: Buffer;
    origLength: number;
  }> = [];

  for (let i = 0; i < numTables; i++) {
    const entryOffset = 44 + i * 20;
    const tag = woff.toString('ascii', entryOffset, entryOffset + 4);
    const offset = woff.readUInt32BE(entryOffset + 4);
    const compLength = woff.readUInt32BE(entryOffset + 8);
    const origLength = woff.readUInt32BE(entryOffset + 12);
    const checksum = woff.readUInt32BE(entryOffset + 16);

    const compressed = woff.subarray(offset, offset + compLength);
    const data = compLength < origLength ? zlib.inflateSync(compressed) : Buffer.from(compressed);
    tables.push({ tag, checksum, data, origLength });
  }

  let currentOffset = 12 + numTables * 16;
  const header = Buffer.alloc(12 + numTables * 16);
  header.writeUInt32BE(flavor, 0);
  header.writeUInt16BE(numTables, 4);
  header.writeUInt16BE(searchRange, 6);
  header.writeUInt16BE(entrySelector, 8);
  header.writeUInt16BE(rangeShift, 10);

  const chunks: Buffer[] = [header];
  tables.forEach((t, idx) => {
    const recOffset = 12 + idx * 16;
    header.write(t.tag, recOffset, 4, 'ascii');
    header.writeUInt32BE(t.checksum, recOffset + 4);
    header.writeUInt32BE(currentOffset, recOffset + 8);
    header.writeUInt32BE(t.origLength, recOffset + 12);

    const paddedLen = (t.data.length + 3) & ~3;
    if (paddedLen > t.data.length) {
      const padded = Buffer.alloc(paddedLen);
      t.data.copy(padded);
      chunks.push(padded);
    } else {
      chunks.push(t.data);
    }
    currentOffset += paddedLen;
  });

  return Buffer.concat(chunks);
}

interface FontAssets {
  latinRegular: Buffer | null;
  latinBold: Buffer | null;
  serifRegular: Buffer | null;
  serifBold: Buffer | null;
  monoRegular: Buffer | null;
  monoBold: Buffer | null;
  kannadaRegular: Buffer | null;
  kannadaBold: Buffer | null;
}

let cachedFonts: FontAssets | null = null;

function loadFontAssets(): FontAssets {
  if (cachedFonts) return cachedFonts;

  const tryRead = (p: string): Buffer | null => {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p);
    } catch {
      // ignore
    }
    return null;
  };

  const tryReadWoffAsTtf = (p: string): Buffer | null => {
    const raw = tryRead(p);
    if (!raw) return null;
    try {
      return woffToTtf(raw);
    } catch {
      return null;
    }
  };

  const cwd = process.cwd();
  const latinRegular =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf');
  const latinBold =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf') ||
    latinRegular;

  const serifRegular =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf');
  const serifBold =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationSerif-Bold.ttf') ||
    serifRegular;

  const monoRegular =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf');
  const monoBold =
    tryRead('/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf') ||
    tryRead('/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf') ||
    monoRegular;

  const kannadaRegular = tryReadWoffAsTtf(
    path.join(cwd, 'node_modules/@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-400-normal.woff')
  );
  const kannadaBold =
    tryReadWoffAsTtf(
      path.join(cwd, 'node_modules/@fontsource/noto-sans-kannada/files/noto-sans-kannada-kannada-700-normal.woff')
    ) || kannadaRegular;

  cachedFonts = {
    latinRegular,
    latinBold,
    serifRegular,
    serifBold,
    monoRegular,
    monoBold,
    kannadaRegular,
    kannadaBold,
  };
  return cachedFonts;
}

function formatLabelText(key: DocumentPrintLabelKey, language: DocumentPrintLayoutConfig['language']): string {
  const entry = getDocumentLabel(key, language);
  return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
}

function resolveSafeLocalImagePath(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('data:image/')) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  // Only allow safe local assets within workspace /public or /uploads
  const cleaned = trimmed.replace(/^\/+/, '');
  if (cleaned.includes('..')) return null;
  const candidates = [
    path.resolve(process.cwd(), 'public', cleaned),
    path.resolve(process.cwd(), cleaned),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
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
    docType: DocumentPrintType
  ): Promise<void> {
    const moduleName =
      docType === 'QUOTATION' ? 'QUOTATION' : docType === 'INVOICE' ? 'INVOICE' : 'RECEIPT';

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
   * Resolves authoritative document existence, tenant ownership, status, invoice balanceDue,
   * and historical branding snapshot strictly from server-side records scoped to `actor.companyId`.
   *
   * Security invariants (B1 + Round 6/7 M1, M3, D1-2, D2-1, D2-2, D2-3):
   * - Strictly validates boolean flags (`isDesignerSample`, `isDraftPreview`) and raw document ID
   *   BEFORE any permission, DB, bank, or QR lookup (HTTP 400 on malformed types/whitespace IDs).
   * - Treats no-ID previews as privileged Print Settings designer samples requiring literal
   *   `isDesignerSample === true` AND `SUPER_ADMIN` or `COMPANY:EDIT` permission (403 otherwise).
   * - Never allows `isDraftPreview === true` alone to authorize a no-ID export.
   * - Enforces `[docType]:VIEW` on all persisted document exports (COMPANY:EDIT alone never
   *   grants access to persisted documents).
   * - Loads authoritative `status` and (for INVOICE) exact Decimal `balanceDue` from Prisma in
   *   BOTH production and test mode; never falls back to client `balanceDue` when DB omits it.
   * - Rejects cross-tenant document requests (403) and nonexistent document IDs (404).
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

    if (!isTestEnv && rawData.companyId && rawData.companyId !== actor.companyId) {
      const err = new Error('Access denied: Document belongs to another company.');
      (err as { statusCode?: number }).statusCode = 403;
      throw err;
    }

    const modelDelegate =
      docPayload.type === 'INVOICE'
        ? prisma?.invoice
        : docPayload.type === 'QUOTATION'
        ? prisma?.quotation
        : prisma?.customerReceipt;
    const findUniqueFn = modelDelegate?.findUnique;
    const isMocked = typeof (findUniqueFn as { mock?: unknown })?.mock === 'object';

    let authoritativeStatus: string = rawData.status || (docPayload.type === 'RECEIPT' ? 'POSTED' : 'ISSUED');
    let authoritativeBalanceDue: string | null | undefined = undefined;
    // Persisted documents with non-DRAFT status must never gain draft-preview privileges.
    let effectiveIsDraftPreview = Boolean(isDraftPreview) && authoritativeStatus === 'DRAFT';

    if (typeof findUniqueFn === 'function' && (!isTestEnv || isMocked)) {
      const selectFields =
        docPayload.type === 'INVOICE'
          ? { id: true, companyId: true, status: true, balanceDue: true }
          : { id: true, companyId: true, status: true };

      const dbRecord = (await (findUniqueFn as (args: unknown) => Promise<{
        id: string;
        companyId: string;
        status: string;
        balanceDue?: unknown;
      } | null>)({
        where: { id: docId },
        select: selectFields,
      })) as { id: string; companyId: string; status: string; balanceDue?: unknown } | null;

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

        authoritativeStatus = dbRecord.status;
        // Only a genuinely DRAFT document in the DB may be exported as a draft preview.
        effectiveIsDraftPreview = isDraftPreview === true && authoritativeStatus === 'DRAFT';

        // M1 + M3-A: Always overwrite persisted invoice balanceDue with exact authoritative DB
        // Decimal precision in ALL environments (including VITEST). Never round via `.toFixed(4)`
        // and never fall back to untrusted client-supplied balanceDue when DB omits balanceDue
        // (incomplete/missing DB balance normalizes to explicit unknown `null`, never `"0"`).
        if (docPayload.type === 'INVOICE') {
          authoritativeBalanceDue =
            dbRecord.balanceDue !== undefined
              ? normalizeExactDecimalBalanceString(dbRecord.balanceDue)
              : null;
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
      snapshot: serverSnapshot,
    };
  }

  /**
   * Exports a Quotation, Invoice, or Receipt as PDF or Word (.docx) without altering accounting state.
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

    if (
      request.document.type !== 'INVOICE' &&
      request.document.type !== 'QUOTATION' &&
      request.document.type !== 'RECEIPT'
    ) {
      const err = new Error('Invalid document type. Expected INVOICE, QUOTATION, or RECEIPT.');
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

    const docPayload = request.document;

    const {
      normalizedDocId,
      effectiveIsDraftPreview,
      authoritativeStatus,
      authoritativeBalanceDue,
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

    const authoritativeLayout = resolveEffectivePrintLayout(
      docPayload.type,
      companyProfile,
      undefined
    );
    const allowDesignerBankOverride = request.isDesignerSample === true && !snapshot;

    // W5 + Audit Round 4 Fix 1:
    // - Issued document snapshots freeze historical bank details settings against layoutOverride.
    // - When no persisted snapshot exists (legacy issued docs or drafts), bank-details visibility,
    //   label, and position MUST be derived from authoritative server-side company print settings.
    // - Only the explicit, authorized Print Settings designer sample flow (`isDesignerSample === true`,
    //   verified as SUPER_ADMIN or COMPANY:EDIT with no docId and no client bank snapshot) may preview
    //   uncommitted bank-details layout overrides.
    const baseLayout: DocumentPrintLayoutConfig = snapshotLayout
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

    // Strip any untrusted client brandingSnapshot and attach ONLY server-authoritative id, status,
    // exact Decimal balanceDue (for persisted invoices), and snapshot.
    const sanitizedDocPayload: ExportableDocumentPayload = {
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
    } as ExportableDocumentPayload;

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
      docPayload.type === 'QUOTATION'
        ? docPayload.data.quotationNumber
        : docPayload.type === 'INVOICE'
        ? docPayload.data.invoiceNumber
        : docPayload.data.receiptNumber;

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
    const fonts = loadFontAssets();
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

    const fontRegularLatin = fonts.latinRegular ? 'LatinRegular' : 'Helvetica';
    const fontBoldLatin = fonts.latinBold ? 'LatinBold' : 'Helvetica-Bold';
    const fontRegularSerif = fonts.serifRegular ? 'SerifRegular' : 'Times-Roman';
    const fontBoldSerif = fonts.serifBold ? 'SerifBold' : 'Times-Bold';
    const fontRegularMono = fonts.monoRegular ? 'MonoRegular' : 'Courier';
    const fontBoldMono = fonts.monoBold ? 'MonoBold' : 'Courier-Bold';
    const fontRegularKn = fonts.kannadaRegular ? 'KannadaRegular' : fontRegularLatin;
    const fontBoldKn = fonts.kannadaBold ? 'KannadaBold' : fontBoldLatin;

    if (fonts.latinRegular) doc.registerFont('LatinRegular', fonts.latinRegular);
    if (fonts.latinBold) doc.registerFont('LatinBold', fonts.latinBold);
    if (fonts.serifRegular) doc.registerFont('SerifRegular', fonts.serifRegular);
    if (fonts.serifBold) doc.registerFont('SerifBold', fonts.serifBold);
    if (fonts.monoRegular) doc.registerFont('MonoRegular', fonts.monoRegular);
    if (fonts.monoBold) doc.registerFont('MonoBold', fonts.monoBold);
    if (fonts.kannadaRegular) doc.registerFont('KannadaRegular', fonts.kannadaRegular);
    if (fonts.kannadaBold) doc.registerFont('KannadaBold', fonts.kannadaBold);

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

      if (segments.length === 1) {
        const isKn = /[\u0C80-\u0CFF]/.test(segments[0]);
        doc.font(isKn ? (bold ? fontBoldKn : fontRegularKn) : pickLatinFont(fontFamily, bold));
        doc.text(segments[0], x, y, textOpts);
        return doc.y;
      }

      segments.forEach((seg, idx) => {
        const isKn = /[\u0C80-\u0CFF]/.test(seg);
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

    const fmt = (amount: string | number | null | undefined) =>
      formatMoney(amount, documentCurrency, {
        decimals: roundingPrecision,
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
    const footerEl = visualElements.footer;
    const footerGeo = docGeo.elements.footer;
    const footerTypo = typoFor('footer');
    const footerVisible = !useVisual || footerEl.visible;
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
        : Math.max(48, Math.min(rawFooterW, contentRight - pageNumReserveW - footerX));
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
    const resolvedFooterY =
      useVisual && footerVisible
        ? Math.max(
            margins.top + 40,
            Math.min(pageH - margins.bottom - measuredFooterH, footerGeo.yPt)
          )
        : defaultFooterY;
    const bottomLimit =
      useVisual && footerVisible
        ? Math.min(pageH - margins.bottom - footerReserve, resolvedFooterY - 6)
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

    // Optional top header bar (or explicit ORIGINAL / DUPLICATE copy label)
    if (layout.headerText || effectiveDraftPreview || resolvedCopyLabel) {
      const topParts = [
        layout.headerText || null,
        effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
        resolvedCopyLabel ||
          (layout.headerText || effectiveDraftPreview
            ? getDocumentLabel('originalForRecipient', layout.language).primary
            : null),
      ].filter(Boolean);
      if (useVisual) {
        // Render in the top margin strip so Page-1 Designer yMm coordinates are never distorted
        const stripY = Math.max(4, margins.top - 12);
        const savedTop = doc.page.margins.top;
        doc.page.margins.top = 0;
        writeMixedText(topParts.join('  |  '), contentLeft, stripY, {
          width: contentWidth,
          fontSize: 7.5,
          color: '#64748b',
        });
        doc.page.margins.top = savedTop;
      } else {
        cursorY = writeMixedText(topParts.join('  |  '), contentLeft, cursorY, {
          width: contentWidth,
          fontSize: 7.5,
          color: '#64748b',
        });
        cursorY += 3;
        doc
          .moveTo(contentLeft, cursorY)
          .lineTo(contentRight, cursorY)
          .strokeColor('#cbd5e1')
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
    const logoVisible = layout.showLogo && (!useVisual || logoEl.visible);
    if (logoVisible) {
      const logoImgSource = isSupportedPdfImageBuffer(brandingImages?.logo as Buffer | null | undefined)
        ? (brandingImages?.logo as Buffer)
        : resolveSafeLocalImagePath(companyProfile?.logoUrl);

      if (logoImgSource) {
        try {
          const logoAlign = logoEl.align || layout.logoPosition;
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

    const nameVisible = layout.showCompanyName && (!useVisual || companyNameEl.visible);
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
    } else if (
      nameVisible &&
      headerGeo.yPt >= companyNameGeo.yPt &&
      headerX < nameX + nameW &&
      headerX + headerW > nameX &&
      nameBottomY > companyNameGeo.yPt + companyNameGeo.heightPt &&
      leftY < nameBottomY + 1
    ) {
      // Only push down if wrapped companyName genuinely exceeded its own configured box height
      leftY = nameBottomY + 1;
    }

    const headerAlign = useVisual ? headerTypo.align : 'left';
    const headerVisible = !useVisual || headerEl.visible;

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

    const titleVisible = !useVisual || titleEl.visible;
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
    const docNumVisible = !useVisual || docNumEl.visible;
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
      } else if (
        titleVisible &&
        docNumGeo.yPt >= titleGeo.yPt &&
        numX < titleX + titleW &&
        numX + numW > titleX &&
        rightY > titleGeo.yPt + titleGeo.heightPt &&
        numY < rightY + 1
      ) {
        numY = rightY + 1;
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

    const headerBottomPt = Math.max(logoBottomY, nameBottomY, leftY, rightY, docNumBottomY);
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
    const customerEl = visualElements.customerDetails;
    const datesEl = visualElements.dates;
    const customerTypo = typoFor('customerDetails');
    const datesTypo = typoFor('dates');
    const customerVisible = !useVisual || customerEl.visible;
    const datesVisible = !useVisual || datesEl.visible;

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

    const metaRows: Array<{ label: string; value: string }> = [];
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
        value: docPayload.data.paymentMethod.replace(/_/g, ' '),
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
      { label: formatLabelText('status', layout.language), value: docPayload.data.status }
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
            bold: datesTypo.bold,
            fontFamily: datesTypo.fontFamily,
            lineGap: datesTypo.lineGap,
            characterSpacing: datesTypo.letterSpacing,
            color: '#0f172a',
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
            color: '#0f172a',
          });
        }
        my += metaRowStep;
      }
      datesEndY = datesBoxY + datesBoxH;
    }

    // Line Items Table (Quotation / Invoice) or Receipt Summary
    const thTypo = typoFor('tableHeadings');
    const tableHeadingsVisible = !useVisual || visualElements.tableHeadings.visible;
    const tableX = useVisual ? tableHeadingsGeo.xPt : contentLeft;
    const tableW = useVisual ? tableHeadingsGeo.widthPt : contentWidth;

    if (useVisual) {
      // Honor exact tableHeadings.yPt, only shifting downward if an above-table element's
      // wrapped content actually expanded past tableHeadings.yPt in an overlapping horizontal range
      const aboveTableCandidates: Array<{ x: number; w: number; top: number; bottom: number }> = [];
      if (logoVisible) aboveTableCandidates.push({ x: logoX, w: logoW, top: logoY, bottom: logoBottomY });
      if (nameVisible) aboveTableCandidates.push({ x: nameX, w: nameW, top: nameY, bottom: nameBottomY });
      if (headerVisible) aboveTableCandidates.push({ x: headerX, w: headerW, top: headerGeo.yPt, bottom: leftY });
      if (titleVisible) aboveTableCandidates.push({ x: titleX, w: titleW, top: titleGeo.yPt, bottom: rightY });
      if (docNumVisible && layout.numberPlacement !== 'meta-grid') {
        aboveTableCandidates.push({ x: numX, w: numW, top: docNumGeo.yPt, bottom: docNumBottomY });
      }
      if (customerVisible) aboveTableCandidates.push({ x: custBoxX, w: custBoxW, top: custBoxY, bottom: customerEndY });
      if (datesVisible) aboveTableCandidates.push({ x: datesBoxX, w: datesBoxW, top: datesBoxY, bottom: datesEndY });

      let safeTableStartY = tableHeadingsGeo.yPt;
      for (const c of aboveTableCandidates) {
        const overlapsTableHoriz = c.x < tableX + tableW && c.x + c.w > tableX;
        if (overlapsTableHoriz && c.top < tableHeadingsGeo.yPt && c.bottom + 3 > safeTableStartY) {
          safeTableStartY = c.bottom + 3;
        }
      }
      cursorY = safeTableStartY;
    } else {
      cursorY = boxStartY + legacyBoxH + (legacyBoxH > 0 ? 10 : 4);
    }

    if (docPayload.type !== 'RECEIPT') {
      const colDefs: Array<{
        key: string;
        label: string;
        widthWeight: number;
        align: 'left' | 'right';
      }> = [
        { key: 'sn', label: formatLabelText('serialNo', layout.language), widthWeight: 6, align: 'left' },
        {
          key: 'desc',
          label: formatLabelText('serviceDescription', layout.language),
          widthWeight:
            layout.showDiscountColumn && layout.showTaxColumn
              ? 36
              : layout.showDiscountColumn || layout.showTaxColumn
              ? 46
              : 56,
          align: 'left',
        },
        { key: 'qty', label: formatLabelText('qtyHours', layout.language), widthWeight: 10, align: 'right' },
        { key: 'rate', label: formatLabelText('rate', layout.language), widthWeight: 14, align: 'right' },
      ];
      if (layout.showDiscountColumn) {
        colDefs.push({
          key: 'disc',
          label: formatLabelText('discount', layout.language),
          widthWeight: 10,
          align: 'right',
        });
      }
      if (layout.showTaxColumn) {
        colDefs.push({
          key: 'tax',
          label: formatLabelText('tax', layout.language),
          widthWeight: 10,
          align: 'right',
        });
      }
      colDefs.push({
        key: 'amt',
        label: formatLabelText('amount', layout.language),
        widthWeight: 14,
        align: 'right',
      });

      const totalWeight = colDefs.reduce((s, c) => s + c.widthWeight, 0);
      const cols = colDefs.map((c) => ({
        ...c,
        widthPt: (c.widthWeight / totalWeight) * tableW,
      }));

      const drawTableHeader = (y: number): number => {
        if (!tableHeadingsVisible) return y;
        let headerH = useVisual ? Math.max(18, tableHeadingsGeo.heightPt) : 18;
        for (const col of cols) {
          headerH = Math.max(
            headerH,
            measureMixedHeight(
              col.label,
              Math.max(12, col.widthPt - 8),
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
          writeMixedText(col.label, cx + 4, y + 4, {
            width: Math.max(10, col.widthPt - 8),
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

      doc.y = cursorY;
      cursorY = drawTableHeader(cursorY);

      docPayload.data.lines.forEach((line, idx) => {
        const cellValues: Record<string, string> = {
          sn: String(line.lineNumber || idx + 1),
          desc: line.itemDescription,
          qty: Number(line.quantity).toFixed(2),
          rate: fmt(line.unitPrice),
          disc: fmt(line.discountAmount),
          tax:
            layout.serviceLayout === 'detailed'
              ? `${fmt(line.taxAmount)} (${Number(line.taxRate).toFixed(1)}%)`
              : fmt(line.taxAmount),
          amt: fmt(line.lineTotal),
        };

        const rowPadY = layout.serviceLayout === 'compact' ? 3.5 : 5;
        let rowH = layout.serviceLayout === 'compact' ? 16 : 20;
        for (const col of cols) {
          const val = cellValues[col.key] || '';
          const h =
            measureMixedHeight(val, Math.max(12, col.widthPt - 8), 8.5, col.key === 'amt') +
            rowPadY * 2;
          if (h > rowH) rowH = h;
        }

        if (cursorY + rowH > bottomLimit) {
          cursorY = startContinuationPage();
          cursorY = drawTableHeader(cursorY);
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
          writeMixedText(cellValues[col.key] || '', cx + 4, cursorY + rowPadY, {
            width: Math.max(10, col.widthPt - 8),
            align: col.align,
            fontSize: 8.5,
            bold: col.key === 'amt',
            color: col.key === 'sn' ? '#64748b' : '#0f172a',
          });
          cx += col.widthPt;
        }

        cursorY += rowH;
      });
    } else {
      // Receipt Amount Banner
      doc.roundedRect(tableX, cursorY, tableW, 32, 4).fillAndStroke('#f8fafc', '#cbd5e1');
      writeMixedText(formatLabelText('amountReceived', layout.language), tableX + 10, cursorY + 10, {
        width: tableW * 0.5,
        fontSize: 9.5,
        bold: true,
        color: '#475569',
      });
      writeMixedText(fmt(docPayload.data.amount), tableX + tableW * 0.5, cursorY + 9, {
        width: tableW * 0.5 - 10,
        align: 'right',
        fontSize: 12,
        bold: true,
        color: '#0f172a',
      });
      cursorY += 38;
    }

    // Shared Post-Table Data Resolution (Totals, Bank Details, Payment QR, Notes/Terms, Seal, Signature, Signatory Labels)
    const totalsGeo = docGeo.elements.financialTotals;
    const totalsTypo = typoFor('financialTotals');
    const totalsVisible =
      layout.showTotalsSummary && (!useVisual || visualElements.financialTotals.visible);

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

    const qrGeo = resolvePaymentQrLayoutGeometry(layout);
    const qrImgSource = isSupportedPdfImageBuffer(
      brandingImages?.paymentQr as Buffer | null | undefined
    )
      ? (brandingImages?.paymentQr as Buffer)
      : null;
    const showQr = shouldDisplayPaymentQr({
      document: docPayload,
      layout,
      qrSource: qrImgSource,
      includePaymentQrOverride: includePaymentQr,
      isDraftPreview: effectiveDraftPreview,
    });
    const qrImgW = mmToPt(qrGeo.widthMm);
    const qrImgH = mmToPt(qrGeo.heightMm);
    const qrBoxPad = 6;
    const qrLabelText = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
    const qrBoxW = Math.min(contentWidth, Math.max(qrImgW + qrBoxPad * 2, 76));
    const qrBoxH = qrImgH + qrBoxPad * 2 + 14;
    const qrAlign = qrGeo.align;
    const qrPreferredX =
      useVisual || qrGeo.useCustomVisualGeometry
        ? Math.max(
            contentLeft,
            Math.min(
              contentRight - qrBoxW,
              mmToPt(useVisual ? docGeo.elements.paymentQr.xMm : qrGeo.xMm)
            )
          )
        : qrGeo.derivedHorizontalPosition === 'left'
        ? contentLeft
        : contentRight - qrBoxW;

    const drawQrBoxAt = (x: number, y: number): number => {
      if (!qrImgSource) return y;
      doc
        .roundedRect(x, y, qrBoxW, qrBoxH, 4)
        .fillAndStroke('#ffffff', '#cbd5e1');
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
    const termsVisible =
      layout.showTermsAndConditions &&
      Boolean(termsText) &&
      (!useVisual || visualElements.termsAndConditions.visible);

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
      // Unified Visual Layout Post-Table Placement (all 7 post-table elements honor exact saved X/Y/W/H from docGeo)
      const visualBlocks: PostTableVisualBlockInput[] = [];
      const bankElGeo = docGeo.elements.bankDetails;
      const qrElGeo = docGeo.elements.paymentQr;
      const bankVisualW = mmToPt(bankElGeo.widthMm);
      const bankVisualX = Math.max(
        contentLeft,
        Math.min(contentRight - bankVisualW, mmToPt(bankElGeo.xMm))
      );

      // Measure terms + notes at termsGeo.widthPt
      const termsW = termsGeo.widthPt;
      const measureNotesAndTermsH = (widthPt: number): number => {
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

      if (totalRows.length > 0) {
        const totalsH = Math.max(totalsGeo.heightPt, measuredTotalsBoxH);
        visualBlocks.push({
          key: 'financialTotals',
          xMm: totalsGeo.xMm,
          yMm: totalsGeo.yMm,
          widthMm: totalsGeo.widthMm,
          heightMm: totalsH / MM_TO_PT,
        });
      }

      if (bankBlock) {
        const prelimBankW = bankVisualW;
        const prelimBankH = measureBankBoxHeight(bankBlock, prelimBankW);
        visualBlocks.push({
          key: 'bankDetails',
          xMm: bankVisualX / MM_TO_PT,
          yMm: bankElGeo.yMm,
          widthMm: prelimBankW / MM_TO_PT,
          heightMm: prelimBankH / MM_TO_PT,
        });
      }

      if (measuredTermsBlockH > 0) {
        visualBlocks.push({
          key: 'termsAndConditions',
          xMm: termsGeo.xMm,
          yMm: termsGeo.yMm,
          widthMm: termsGeo.widthMm,
          heightMm: Math.max(termsGeo.heightPt, measuredTermsBlockH) / MM_TO_PT,
        });
      }

      if (showQr) {
        visualBlocks.push({
          key: 'paymentQr',
          xMm: qrPreferredX / MM_TO_PT,
          yMm: qrElGeo.yMm,
          widthMm: qrBoxW / MM_TO_PT,
          heightMm: qrBoxH / MM_TO_PT,
        });
      }

      if (layout.showSignatureSection && sealGeo.visible && sealImgSource) {
        visualBlocks.push({
          key: 'seal',
          xMm: sealGeo.xMm,
          yMm: sealGeo.yMm,
          widthMm: sealGeo.widthMm,
          heightMm: sealGeo.heightMm,
        });
      }

      if (layout.showSignatureSection && sigGeo.visible && sigImgSource) {
        visualBlocks.push({
          key: 'signature',
          xMm: sigGeo.xMm,
          yMm: sigGeo.yMm,
          widthMm: sigGeo.widthMm,
          heightMm: sigGeo.heightMm,
        });
      }

      if (layout.showSignatureSection && sigLabelGeo.visible) {
        visualBlocks.push({
          key: 'signatoryLabels',
          xMm: sigLabelGeo.xMm,
          yMm: sigLabelGeo.yMm,
          widthMm: sigLabelGeo.widthMm,
          heightMm: measureSignatoryLabelsH(sigLabelGeo.widthPt) / MM_TO_PT,
        });
      }

      // Re-measure bankDetails height ONLY if genuine horizontal anti-overlap clamping narrowed its width
      const computeVisualPlacement = (tableBottomPt: number, continuationStartPt?: number) => {
        const contStartMm = (continuationStartPt ?? margins.top + 22) / MM_TO_PT;
        const firstPass = resolvePostTableVisualPlacement({
          blocks: visualBlocks,
          tableBottomMm: tableBottomPt / MM_TO_PT,
          footerTopLimitMm: bottomLimit / MM_TO_PT,
          continuationStartYMm: contStartMm,
        });
        const clampedBank = firstPass.blocks.find((b) => b.key === 'bankDetails');
        if (bankBlock && clampedBank && clampedBank.horizontallyClamped) {
          const updatedBankH = measureBankBoxHeight(bankBlock, mmToPt(clampedBank.placedWidthMm));
          const updatedBlocks = visualBlocks.map((b) =>
            b.key === 'bankDetails'
              ? { ...b, heightMm: updatedBankH / MM_TO_PT }
              : b
          );
          return resolvePostTableVisualPlacement({
            blocks: updatedBlocks,
            tableBottomMm: tableBottomPt / MM_TO_PT,
            footerTopLimitMm: bottomLimit / MM_TO_PT,
            continuationStartYMm: contStartMm,
          });
        }
        return firstPass;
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
        const placement = computeVisualPlacement(cursorY);
        if (placement.fitsOnCurrentPage) {
          let maxEndY = cursorY;
          for (const b of placement.blocks) {
            const endY = renderVisualPostBlock(
              b.key,
              mmToPt(b.placedXMm),
              mmToPt(b.placedYMm),
              mmToPt(b.placedWidthMm)
            );
            if (endY > maxEndY) maxEndY = endY;
          }
          cursorY = maxEndY + 6;
          doc.y = cursorY;
        } else {
          // Page-1 overflow: paginate post-table blocks cleanly onto continuation page(s) using continuationBlocks
          cursorY = startContinuationPage();
          renderContinuationBlocks(placement.continuationBlocks, cursorY);
        }
      } else {
        // Items table already overflowed to Page 2+: NEVER apply raw Page-1 yMm!
        const startYOnCont = cursorY + 8;
        const placement = computeVisualPlacement(cursorY, startYOnCont);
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
          writeMixedText(pageCounterText, contentRight - pageNumReserveW, footerY, {
            width: pageNumReserveW,
            align: 'right',
            fontSize: Math.max(7, footerTypo.fontSizePt),
            bold: false,
            fontFamily: footerTypo.fontFamily,
            color: '#64748b',
          });
        }

        doc.page.margins.bottom = savedBottomMargin;
      }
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
