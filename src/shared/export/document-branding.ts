import {
  BankDetailsPosition,
  CompanyBankAccountItem,
  CompanyBankDetailsConfig,
  CompanyProfile,
  ContraEntryItem,
  CustomerReceiptItem,
  DocumentBankDetailsSnapshot,
  DocumentBrandingSnapshot,
  DocumentLanguage,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  InvoiceItem,
  JournalEntryItem,
  PaymentVoucherItem,
  QuotationItem,
} from '../types.ts';
import {
  AllDocumentPrintType,
  createDefaultPrintSettings,
  DocumentCopyLabel,
  getDocumentLayoutFromSettings,
  PaymentQrSize,
} from '../print-settings.ts';
import { getDocumentLabel } from '../print-translations.ts';
import { formatDateTimeInTimezone } from '../timezone.ts';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  BrandingMarginsMm,
  createDefaultVisualElements,
  getEffectivePaperDimensionsMm,
  getVisualElementTypography,
  isImageVisualElement,
  isTableColumnValueElement,
  isVisualElementGeometryConfigured,
  normalizeDocumentVisualElements,
  preserveVisualElementGeometry,
  TABLE_COLUMN_VALUE_ELEMENT_KEYS,
  TableColumnValueElementKey,
  VisualElementConfig,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../branding.ts';

export type ExportableDocumentPayload =
  | { type: 'QUOTATION'; data: QuotationItem }
  | { type: 'INVOICE'; data: InvoiceItem }
  | { type: 'RECEIPT'; data: CustomerReceiptItem };

export type UnifiedExportableDocumentPayload =
  | ExportableDocumentPayload
  | { type: 'PAYMENT_VOUCHER'; data: PaymentVoucherItem }
  | { type: 'CONTRA'; data: ContraEntryItem }
  | { type: 'JOURNAL'; data: JournalEntryItem };

export interface DocumentExportBrandingImages {
  logo?: Uint8Array | Buffer | null;
  seal?: Uint8Array | Buffer | null;
  signature?: Uint8Array | Buffer | null;
  paymentQr?: Uint8Array | Buffer | null;
}

export interface PrintableBankDetailsData {
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  ifscCode?: string | null;
  branchName?: string | null;
  upiId?: string | null;
  source?: 'COMPANY_BANK_DETAILS_V1' | 'SNAPSHOT' | 'LEGACY_BANK_ACCOUNT';
}

export interface FormattedBankDetailsRow {
  key: 'accountHolder' | 'bankName' | 'accountNumber' | 'routingIfsc' | 'branchName' | 'upiId';
  label: string;
  value: string;
  mono?: boolean;
}

export interface FormattedBankDetailsBlock {
  heading: string;
  position: BankDetailsPosition;
  rows: FormattedBankDetailsRow[];
  data: PrintableBankDetailsData;
}

export interface DocumentExportContext {
  document: ExportableDocumentPayload;
  companyProfile?: CompanyProfile | null;
  layoutOverride?: DocumentPrintLayoutConfig;
  bankAccount?: CompanyBankAccountItem | null;
  companyBankDetails?: PrintableBankDetailsData | CompanyBankDetailsConfig | null;
  isDraftPreview?: boolean;
  brandingImages?: DocumentExportBrandingImages;
  copyLabel?: DocumentCopyLabel | null;
  includePaymentQr?: boolean;
}

export type CompanyAddressFields = Pick<
  CompanyProfile,
  | 'address'
  | 'addressLine1'
  | 'addressLine2'
  | 'city'
  | 'state'
  | 'postalCode'
  | 'country'
  | 'phone'
  | 'email'
  | 'website'
  | 'taxId'
  | 'taxRegistrationNumber'
>;

function cleanText(val?: string | null): string {
  return typeof val === 'string' ? val.trim() : '';
}

function normalizeForDedupe(line: string): string {
  return line.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Formats company address lines consistently across Designer Preview, Browser Print, PDF, DOCX, JPG, PNG, and XLSX.
 * Supports both legacy free-text `address` and structured fields (`addressLine1`, `addressLine2`, `city`, `state`, `postalCode`, `country`),
 * deduplicating overlapping values and omitting empty lines.
 */
export function formatCompanyAddressLines(
  profile?: Partial<CompanyAddressFields> | null
): string[] {
  if (!profile) return [];

  const line1 = cleanText(profile.addressLine1);
  const line2 = cleanText(profile.addressLine2);
  const city = cleanText(profile.city);
  const state = cleanText(profile.state);
  const postalCode = cleanText(profile.postalCode);
  const country = cleanText(profile.country);
  const freeAddress = cleanText(profile.address);

  const structuredLines: string[] = [];
  if (line1) structuredLines.push(line1);
  if (line2) structuredLines.push(line2);

  const cityState = [city, state].filter(Boolean).join(', ');
  const localityLine =
    cityState && postalCode
      ? `${cityState} - ${postalCode}`
      : cityState || postalCode;
  if (localityLine) structuredLines.push(localityLine);
  if (country) structuredLines.push(country);

  const result: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    const norm = normalizeForDedupe(trimmed);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    result.push(trimmed);
  };

  if (structuredLines.length > 0) {
    // Include free-text address lines only if they contribute distinct non-duplicate street details
    if (freeAddress) {
      const structuredJoinedNorm = normalizeForDedupe(structuredLines.join(' '));
      const freeParts = freeAddress
        .split(/\r?\n/)
        .map((p) => p.trim())
        .filter(Boolean);
      for (const part of freeParts) {
        const partNorm = normalizeForDedupe(part);
        if (
          partNorm &&
          !structuredJoinedNorm.includes(partNorm) &&
          !partNorm.includes(structuredJoinedNorm)
        ) {
          pushUnique(part);
        }
      }
    }
    for (const line of structuredLines) {
      pushUnique(line);
    }
    return result;
  }

  if (freeAddress) {
    for (const part of freeAddress.split(/\r?\n/)) {
      pushUnique(part);
    }
  }

  return result;
}

export function formatCompanyAddressText(
  profile?: Partial<CompanyAddressFields> | null,
  separator = ', '
): string {
  return formatCompanyAddressLines(profile).join(separator);
}

/**
 * Resolves the company's primary tax identifier (preferring GSTIN / taxRegistrationNumber or taxId without duplicating).
 */
export function resolveCompanyTaxId(
  profile?: Partial<Pick<CompanyProfile, 'taxId' | 'taxRegistrationNumber'>> | null
): string | null {
  if (!profile) return null;
  const reg = cleanText(profile.taxRegistrationNumber);
  const tax = cleanText(profile.taxId);
  if (reg && tax && reg.toLowerCase() !== tax.toLowerCase()) {
    return `${reg} / ${tax}`;
  }
  return reg || tax || null;
}

export function resolveCompanyContactParts(
  profile?: Partial<Pick<CompanyProfile, 'phone' | 'email' | 'website'>> | null
): string[] {
  if (!profile) return [];
  return [cleanText(profile.phone), cleanText(profile.email), cleanText(profile.website)].filter(
    Boolean
  );
}

export function resolveCompanyLogoUrl(
  profile?: Partial<Pick<CompanyProfile, 'logoUrl' | 'brandingAssets'>> | null
): string | null {
  const assetUrl = cleanText(profile?.brandingAssets?.logo?.url);
  if (assetUrl) return assetUrl;
  const legacyUrl = cleanText(profile?.logoUrl);
  return legacyUrl || null;
}

export function resolvePaymentQrDisplaySizeMm(size?: PaymentQrSize | null): number {
  if (size === 'sm') return 22;
  if (size === 'lg') return 36;
  return 28;
}

export function formatCopyLabelText(copyLabel?: DocumentCopyLabel | null): string | null {
  if (copyLabel === 'ORIGINAL') return 'ORIGINAL';
  if (copyLabel === 'DUPLICATE') return 'DUPLICATE';
  return null;
}

export interface ResolvedPaymentQrGeometry {
  visible: boolean;
  useCustomVisualGeometry: boolean;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  align: 'left' | 'center' | 'right';
  lockAspectRatio: boolean;
  aspectRatio: number;
  offsetXFromContentLeftMm: number;
  derivedHorizontalPosition: 'left' | 'center' | 'right';
  placementZone: 'above-terms' | 'beside-signature' | 'above-signature' | 'below-signature';
}

export interface ResolvedBankDetailsGeometry {
  visible: boolean;
  useCustomVisualGeometry: boolean;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  align: 'left' | 'center' | 'right';
  offsetXFromContentLeftMm: number;
  placementZone: 'beside-totals' | 'below-totals' | 'above-terms' | 'below-terms' | 'below-signature';
  typography: {
    fontSizePt: number;
    fontWeight: VisualTextFontWeight;
    fontFamily: VisualTextFontFamily;
    lineHeight: number;
    letterSpacing: number;
    align: 'left' | 'center' | 'right';
  };
}

function approxMmEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.15;
}

function isElementUnmodifiedFromDefault(
  el: VisualElementConfig,
  def: VisualElementConfig
): boolean {
  return (
    approxMmEqual(el.xMm, def.xMm) &&
    approxMmEqual(el.yMm, def.yMm) &&
    approxMmEqual(el.widthMm, def.widthMm) &&
    approxMmEqual(el.heightMm, def.heightMm) &&
    el.align === def.align &&
    el.lockAspectRatio === def.lockAspectRatio
  );
}

export const MM_TO_PT = 72 / 25.4;
export const MM_TO_TWIPS = 1440 / 25.4;
export const MM_TO_EMU = 914400 / 25.4;
export const MM_TO_PX_96 = 96 / 25.4;

export function mmToPt(mm: number): number {
  return mm * MM_TO_PT;
}

export function mmToTwips(mm: number): number {
  return Math.round(mm * MM_TO_TWIPS);
}

export function mmToEmu(mm: number): number {
  return Math.round(mm * MM_TO_EMU);
}

export function mmToPxAtDpi(mm: number, dpi = 96): number {
  return (mm * dpi) / 25.4;
}

export interface ResolvedVisualElementTypography {
  fontSizePt: number;
  fontWeight: VisualTextFontWeight;
  fontFamily: VisualTextFontFamily;
  lineHeight: number;
  letterSpacing: number;
  align: 'left' | 'center' | 'right';
}

export type BoundaryEdge = 'left' | 'right' | 'top' | 'bottom';

export interface VisualLayoutBoundaryWarning {
  key: VisualElementKey;
  exceededEdges: BoundaryEdge[];
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
}

export interface VisualLayoutOverlapPair {
  a: VisualElementKey;
  b: VisualElementKey;
}

export interface VisualLayoutValidationReport {
  unconfiguredElements: VisualElementKey[];
  outOfPageElements: VisualLayoutBoundaryWarning[];
  overlappingPairs: VisualLayoutOverlapPair[];
  hasWarnings: boolean;
}

export interface ResolvedVisualElementGeometry {
  key: VisualElementKey;
  /** True ONLY when explicit finite saved geometry exists (never synthesized from defaults in visual mode). */
  configured: boolean;
  visible: boolean;
  isImage: boolean;
  isCustomFromDefault: boolean;
  /** Exact page-origin horizontal coordinate in millimetres (NEVER clamped or defaulted in visual mode). */
  xMm: number;
  /** Exact page-origin vertical coordinate in millimetres (NEVER clamped or defaulted in visual mode). */
  yMm: number;
  widthMm: number;
  heightMm: number;
  /** Immutable saved Designer geometry (strictly equal to xMm/yMm/widthMm/heightMm). */
  savedXMm: number;
  savedYMm: number;
  savedWidthMm: number;
  savedHeightMm: number;
  /** Placed geometry (strictly equal to saved geometry — zero automatic repositioning). */
  placedXMm: number;
  placedYMm: number;
  placedWidthMm: number;
  placedHeightMm: number;
  placementStatus: 'exact' | 'unconfigured';
  exceedsPageBoundary: boolean;
  exceedsPrintableMargins: boolean;
  boundaryViolations: BoundaryEdge[];
  overlappingWith: VisualElementKey[];
  /** Signed offset from left printable margin (`xMm - margins.leftMm`) in mm (unclamped). */
  offsetXFromContentLeftMm: number;
  /** Signed offset from top printable margin (`yMm - margins.topMm`) in mm (unclamped). */
  offsetYFromContentTopMm: number;
  /** PDF / Canvas logical point coordinates (72 pt/in). */
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  offsetXFromContentLeftPt: number;
  offsetYFromContentTopPt: number;
  /** DOCX OOXML twips (1440 twips/in) & EMUs (914400 EMU/in). */
  xTwips: number;
  yTwips: number;
  widthTwips: number;
  heightTwips: number;
  offsetXFromContentLeftTwips: number;
  offsetYFromContentTopTwips: number;
  widthEmu: number;
  heightEmu: number;
  align: 'left' | 'center' | 'right';
  lockAspectRatio: boolean;
  aspectRatio: number;
  spacingMm: number;
  typography: ResolvedVisualElementTypography;
}

export interface ResolvedDocumentVisualGeometry {
  visualLayoutEnabled: boolean;
  paperSize: DocumentPrintLayoutConfig['paperSize'];
  orientation: DocumentPrintLayoutConfig['orientation'];
  paperWidthMm: number;
  paperHeightMm: number;
  paperWidthPt: number;
  paperHeightPt: number;
  paperWidthTwips: number;
  paperHeightTwips: number;
  margins: BrandingMarginsMm;
  contentLeftMm: number;
  contentTopMm: number;
  contentRightMm: number;
  contentBottomMm: number;
  contentWidthMm: number;
  contentHeightMm: number;
  contentLeftPt: number;
  contentTopPt: number;
  contentRightPt: number;
  contentBottomPt: number;
  contentWidthPt: number;
  contentHeightPt: number;
  contentWidthTwips: number;
  contentHeightTwips: number;
  validation: VisualLayoutValidationReport;
  elements: Record<VisualElementKey, ResolvedVisualElementGeometry>;
}

function roundMm2(val: number): number {
  return Math.round(val * 100) / 100;
}

function roundMm1(val: number): number {
  return Math.round(val * 10) / 10;
}

function resolveAuthoritativeVisualElementVisible(
  layout: DocumentPrintLayoutConfig,
  key: VisualElementKey,
  elVisible: boolean
): boolean {
  const useVisual = Boolean(layout.visualLayoutEnabled);
  const visualAllow = !useVisual || elVisible;
  switch (key) {
    case 'logo':
      return Boolean(layout.showLogo) && visualAllow;
    case 'companyName':
      return Boolean(layout.showCompanyName) && visualAllow;
    case 'financialTotals':
      return Boolean(layout.showTotalsSummary) && visualAllow;
    case 'seal':
    case 'signature':
    case 'signatoryLabels':
      return Boolean(layout.showSignatureSection) && visualAllow;
    case 'paymentQr':
      return Boolean(layout.showPaymentQr) && visualAllow;
    case 'bankDetails':
      return Boolean(layout.showBankDetails) && visualAllow;
    case 'termsAndConditions':
      return Boolean(layout.showTermsAndConditions) && visualAllow;
    case 'tableDiscountValues':
      return Boolean(layout.showDiscountColumn) && visualAllow;
    case 'tableTaxValues':
      return Boolean(layout.showTaxColumn) && visualAllow;
    case 'tableDateValues':
    case 'tableAmountValues':
      return visualAllow;
    default:
      return visualAllow;
  }
}

/**
 * Unified Single Source of Truth geometry resolver for ALL 16 Visual Layout Designer elements
 * across Designer Canvas, Browser Print Preview, Browser Print, PDF, DOCX, JPG, PNG, and XLSX.
 *
 * ZERO DEFAULT POSITION — ZERO AUTOMATIC REPOSITIONING CONTRACT:
 * - Page origin `(0, 0)` is the top-left corner of the physical paper sheet.
 * - When `visualLayoutEnabled` is true:
 *   1. Missing or incomplete element geometry is NEVER synthesized from defaults; it is marked
 *      `configured: false`, `visible: false`, `placementStatus: 'unconfigured'`, and recorded in
 *      `validation.unconfiguredElements`.
 *   2. Configured coordinates `(xMm, yMm)` and dimensions `(widthMm, heightMm)` are preserved
 *      VERBATIM with ZERO clamping to page or printable margin bounds. Out-of-page elements are
 *      reported in `validation.outOfPageElements` without altering coordinates.
 *   3. Overlapping elements both retain their exact saved coordinates and are reported in
 *      `validation.overlappingPairs`.
 * - Only exact unit conversions (`mm -> CSS mm`, `mm -> PDF pt`, `mm -> DOCX twips/EMU`, `mm -> Canvas px`)
 *   are performed downstream.
 */
export function resolveDocumentVisualGeometry(
  layout: DocumentPrintLayoutConfig
): ResolvedDocumentVisualGeometry {
  const { widthMm: paperWidthMm, heightMm: paperHeightMm } = getEffectivePaperDimensionsMm(
    layout.paperSize,
    layout.orientation
  );
  const margins: BrandingMarginsMm = {
    topMm: Math.max(0, Number.isFinite(layout.margins?.topMm) ? layout.margins.topMm : 14),
    rightMm: Math.max(0, Number.isFinite(layout.margins?.rightMm) ? layout.margins.rightMm : 14),
    bottomMm: Math.max(0, Number.isFinite(layout.margins?.bottomMm) ? layout.margins.bottomMm : 16),
    leftMm: Math.max(0, Number.isFinite(layout.margins?.leftMm) ? layout.margins.leftMm : 14),
  };
  const contentLeftMm = margins.leftMm;
  const contentTopMm = margins.topMm;
  const contentRightMm = Math.max(contentLeftMm + 20, paperWidthMm - margins.rightMm);
  const contentBottomMm = Math.max(contentTopMm + 20, paperHeightMm - margins.bottomMm);
  const contentWidthMm = roundMm2(contentRightMm - contentLeftMm);
  const contentHeightMm = roundMm2(contentBottomMm - contentTopMm);

  const useVisual = Boolean(layout.visualLayoutEnabled);
  const defaults = createDefaultVisualElements(
    layout.paperSize,
    layout.orientation,
    margins
  );
  const legacyNormalized = !useVisual
    ? normalizeDocumentVisualElements(layout.elements, layout.paperSize, layout.orientation, margins)
    : null;
  const rawElementsMap = (layout.elements || {}) as Partial<
    Record<VisualElementKey, Partial<VisualElementConfig> | null | undefined>
  >;

  const unconfiguredElements: VisualElementKey[] = [];
  const outOfPageElements: VisualLayoutBoundaryWarning[] = [];
  const overlappingPairs: VisualLayoutOverlapPair[] = [];

  const elements = {} as Record<VisualElementKey, ResolvedVisualElementGeometry>;
  for (const key of ALL_VISUAL_ELEMENT_KEYS) {
    const def = defaults[key];
    const isImage = isImageVisualElement(key);

    if (useVisual) {
      const rawEl = rawElementsMap[key];
      if (!isVisualElementGeometryConfigured(rawEl)) {
        // Legacy saved layouts omit the optional column-value keys without triggering false warnings;
        // if a column-value key is explicitly present with invalid/incomplete coordinates, record it.
        if (!isTableColumnValueElement(key) || rawEl !== undefined) {
          unconfiguredElements.push(key);
        }
        const fallbackTypo = getVisualElementTypography(undefined, def);
        elements[key] = {
          key,
          configured: false,
          visible: false,
          isImage,
          isCustomFromDefault: false,
          xMm: Number.NaN,
          yMm: Number.NaN,
          widthMm: Number.NaN,
          heightMm: Number.NaN,
          savedXMm: Number.NaN,
          savedYMm: Number.NaN,
          savedWidthMm: Number.NaN,
          savedHeightMm: Number.NaN,
          placedXMm: Number.NaN,
          placedYMm: Number.NaN,
          placedWidthMm: Number.NaN,
          placedHeightMm: Number.NaN,
          placementStatus: 'unconfigured',
          exceedsPageBoundary: false,
          exceedsPrintableMargins: false,
          boundaryViolations: [],
          overlappingWith: [],
          offsetXFromContentLeftMm: Number.NaN,
          offsetYFromContentTopMm: Number.NaN,
          xPt: Number.NaN,
          yPt: Number.NaN,
          widthPt: Number.NaN,
          heightPt: Number.NaN,
          offsetXFromContentLeftPt: Number.NaN,
          offsetYFromContentTopPt: Number.NaN,
          xTwips: Number.NaN,
          yTwips: Number.NaN,
          widthTwips: Number.NaN,
          heightTwips: Number.NaN,
          offsetXFromContentLeftTwips: Number.NaN,
          offsetYFromContentTopTwips: Number.NaN,
          widthEmu: Number.NaN,
          heightEmu: Number.NaN,
          align: def.align,
          lockAspectRatio: Boolean(def.lockAspectRatio),
          aspectRatio: def.aspectRatio,
          spacingMm: def.spacingMm,
          typography: fallbackTypo,
        };
        continue;
      }

      const el = preserveVisualElementGeometry({
        ...def,
        ...rawEl,
        visible: rawEl.visible ?? true,
        align:
          rawEl.align === 'left' || rawEl.align === 'center' || rawEl.align === 'right'
            ? rawEl.align
            : def.align,
        lockAspectRatio: rawEl.lockAspectRatio ?? def.lockAspectRatio,
      });

      const xMm = el.xMm;
      const yMm = el.yMm;
      const widthMm = el.widthMm;
      const heightMm = el.heightMm;
      const offsetXFromContentLeftMm = roundMm2(xMm - contentLeftMm);
      const offsetYFromContentTopMm = roundMm2(yMm - contentTopMm);
      const typography = getVisualElementTypography(el, def);
      const visible = resolveAuthoritativeVisualElementVisible(layout, key, el.visible);

      const boundaryViolations: BoundaryEdge[] = [];
      if (xMm < -0.05) boundaryViolations.push('left');
      if (yMm < -0.05) boundaryViolations.push('top');
      if (xMm + widthMm > paperWidthMm + 0.05) boundaryViolations.push('right');
      if (yMm + heightMm > paperHeightMm + 0.05) boundaryViolations.push('bottom');
      const exceedsPageBoundary = boundaryViolations.length > 0;
      const exceedsPrintableMargins =
        xMm < contentLeftMm - 0.05 ||
        yMm < contentTopMm - 0.05 ||
        xMm + widthMm > contentRightMm + 0.05 ||
        yMm + heightMm > contentBottomMm + 0.05;

      if (exceedsPageBoundary && visible) {
        outOfPageElements.push({
          key,
          exceededEdges: boundaryViolations,
          xMm,
          yMm,
          widthMm,
          heightMm,
        });
      }

      elements[key] = {
        key,
        configured: true,
        visible,
        isImage,
        isCustomFromDefault: !isElementUnmodifiedFromDefault(el, def),
        xMm,
        yMm,
        widthMm,
        heightMm,
        savedXMm: xMm,
        savedYMm: yMm,
        savedWidthMm: widthMm,
        savedHeightMm: heightMm,
        placedXMm: xMm,
        placedYMm: yMm,
        placedWidthMm: widthMm,
        placedHeightMm: heightMm,
        placementStatus: 'exact',
        exceedsPageBoundary,
        exceedsPrintableMargins,
        boundaryViolations,
        overlappingWith: [],
        offsetXFromContentLeftMm,
        offsetYFromContentTopMm,
        xPt: mmToPt(xMm),
        yPt: mmToPt(yMm),
        widthPt: mmToPt(widthMm),
        heightPt: mmToPt(heightMm),
        offsetXFromContentLeftPt: mmToPt(offsetXFromContentLeftMm),
        offsetYFromContentTopPt: mmToPt(offsetYFromContentTopMm),
        xTwips: mmToTwips(xMm),
        yTwips: mmToTwips(yMm),
        widthTwips: mmToTwips(widthMm),
        heightTwips: mmToTwips(heightMm),
        offsetXFromContentLeftTwips: mmToTwips(offsetXFromContentLeftMm),
        offsetYFromContentTopTwips: mmToTwips(offsetYFromContentTopMm),
        widthEmu: mmToEmu(widthMm),
        heightEmu: mmToEmu(heightMm),
        align: el.align,
        lockAspectRatio: Boolean(el.lockAspectRatio),
        aspectRatio:
          Number.isFinite(el.aspectRatio) && el.aspectRatio > 0
            ? Math.round(el.aspectRatio * 10000) / 10000
            : Math.round((widthMm / Math.max(0.1, heightMm)) * 10000) / 10000,
        spacingMm: el.spacingMm,
        typography,
      };
      continue;
    }

    // Legacy flow mode (`visualLayoutEnabled === false`): preserve historical defaults
    const el = legacyNormalized![key];
    const widthMm = roundMm2(el.widthMm);
    const heightMm = roundMm2(el.heightMm);
    const xMm = roundMm2(el.xMm);
    const yMm = roundMm2(el.yMm);
    const offsetXFromContentLeftMm = roundMm2(xMm - contentLeftMm);
    const offsetYFromContentTopMm = roundMm2(yMm - contentTopMm);
    const typography = getVisualElementTypography(el, def);

    elements[key] = {
      key,
      configured: true,
      visible: resolveAuthoritativeVisualElementVisible(layout, key, el.visible),
      isImage,
      isCustomFromDefault: !isElementUnmodifiedFromDefault(el, def),
      xMm,
      yMm,
      widthMm,
      heightMm,
      savedXMm: xMm,
      savedYMm: yMm,
      savedWidthMm: widthMm,
      savedHeightMm: heightMm,
      placedXMm: xMm,
      placedYMm: yMm,
      placedWidthMm: widthMm,
      placedHeightMm: heightMm,
      placementStatus: 'exact',
      exceedsPageBoundary: false,
      exceedsPrintableMargins: false,
      boundaryViolations: [],
      overlappingWith: [],
      offsetXFromContentLeftMm,
      offsetYFromContentTopMm,
      xPt: mmToPt(xMm),
      yPt: mmToPt(yMm),
      widthPt: mmToPt(widthMm),
      heightPt: mmToPt(heightMm),
      offsetXFromContentLeftPt: mmToPt(offsetXFromContentLeftMm),
      offsetYFromContentTopPt: mmToPt(offsetYFromContentTopMm),
      xTwips: mmToTwips(xMm),
      yTwips: mmToTwips(yMm),
      widthTwips: mmToTwips(widthMm),
      heightTwips: mmToTwips(heightMm),
      offsetXFromContentLeftTwips: mmToTwips(offsetXFromContentLeftMm),
      offsetYFromContentTopTwips: mmToTwips(offsetYFromContentTopMm),
      widthEmu: mmToEmu(widthMm),
      heightEmu: mmToEmu(heightMm),
      align: el.align,
      lockAspectRatio: Boolean(el.lockAspectRatio),
      aspectRatio:
        Number.isFinite(el.aspectRatio) && el.aspectRatio > 0
          ? Math.round(el.aspectRatio * 10000) / 10000
          : Math.round((widthMm / Math.max(0.1, heightMm)) * 10000) / 10000,
      spacingMm: el.spacingMm,
      typography,
    };
  }

  // Non-mutating pairwise overlap detection for configured & visible elements in visual mode
  if (useVisual) {
    const activeKeys = ALL_VISUAL_ELEMENT_KEYS.filter(
      (k) => elements[k].configured && elements[k].visible
    );
    for (let i = 0; i < activeKeys.length; i++) {
      const ka = activeKeys[i];
      const a = elements[ka];
      for (let j = i + 1; j < activeKeys.length; j++) {
        const kb = activeKeys[j];
        const b = elements[kb];
        const overlapsX = a.xMm < b.xMm + b.widthMm - 0.1 && a.xMm + a.widthMm > b.xMm + 0.1;
        const overlapsY = a.yMm < b.yMm + b.heightMm - 0.1 && a.yMm + a.heightMm > b.yMm + 0.1;
        if (overlapsX && overlapsY) {
          a.overlappingWith.push(kb);
          b.overlappingWith.push(ka);
          overlappingPairs.push({ a: ka, b: kb });
        }
      }
    }
  }

  const validation: VisualLayoutValidationReport = {
    unconfiguredElements,
    outOfPageElements,
    overlappingPairs,
    hasWarnings:
      unconfiguredElements.length > 0 ||
      outOfPageElements.length > 0 ||
      overlappingPairs.length > 0,
  };

  return {
    visualLayoutEnabled: useVisual,
    paperSize: layout.paperSize,
    orientation: layout.orientation,
    paperWidthMm,
    paperHeightMm,
    paperWidthPt: mmToPt(paperWidthMm),
    paperHeightPt: mmToPt(paperHeightMm),
    paperWidthTwips: mmToTwips(paperWidthMm),
    paperHeightTwips: mmToTwips(paperHeightMm),
    margins,
    contentLeftMm,
    contentTopMm,
    contentRightMm,
    contentBottomMm,
    contentWidthMm,
    contentHeightMm,
    contentLeftPt: mmToPt(contentLeftMm),
    contentTopPt: mmToPt(contentTopMm),
    contentRightPt: mmToPt(contentRightMm),
    contentBottomPt: mmToPt(contentBottomMm),
    contentWidthPt: mmToPt(contentWidthMm),
    contentHeightPt: mmToPt(contentHeightMm),
    contentWidthTwips: mmToTwips(contentWidthMm),
    contentHeightTwips: mmToTwips(contentHeightMm),
    validation,
    elements,
  };
}

export function resolveVisualElementGeometry(
  layout: DocumentPrintLayoutConfig,
  key: VisualElementKey
): ResolvedVisualElementGeometry {
  return resolveDocumentVisualGeometry(layout).elements[key];
}

export interface PostTableVisualBlockInput {
  key: VisualElementKey;
  xMm: number;
  yMm: number;
  widthMm: number;
  /** Rendered height in mm (max of configured heightMm and actual content height). */
  heightMm: number;
}

export type PostTableBlockPlacementStatus =
  | 'exact'
  | 'shifted-table-overlap'
  | 'clamped-footer-fit'
  | 'clamped-horizontal-collision'
  | 'overflow-continuation';

export type PostTableOverflowReason =
  | 'none'
  | 'table-overlap'
  | 'footer-overflow'
  | 'table-and-footer-overflow';

export interface PostTableCollisionReport {
  tableOverlapDetected: boolean;
  footerOverflowDetected: boolean;
  horizontalCollisionDetected: boolean;
  overlappingBlockKeys: VisualElementKey[];
  footerOverflowBlockKeys: VisualElementKey[];
  horizontallyClampedBlockKeys: VisualElementKey[];
  overflowReason: PostTableOverflowReason;
}

export interface PlacedPostTableVisualBlock extends PostTableVisualBlockInput {
  /** Immutable saved Designer page-origin X in mm. */
  savedXMm: number;
  /** Immutable saved Designer page-origin Y in mm. */
  savedYMm: number;
  /** Immutable saved Designer width in mm. */
  savedWidthMm: number;
  /** Immutable saved Designer/measured height in mm. */
  savedHeightMm: number;
  /** Final rendered X in mm (matches savedXMm). */
  placedXMm: number;
  /** Final page-origin Y in mm (when fitsOnCurrentPage is true) or continuation Y in mm. */
  placedYMm: number;
  /** Final width in mm (matches savedWidthMm unless horizontal anti-overlap clamping applied). */
  placedWidthMm: number;
  /** Explicit placement status declaring exact preservation vs collision/overflow adjustment. */
  placementStatus: PostTableBlockPlacementStatus;
  /** True only when placedXMm, placedYMm, and placedWidthMm strictly match saved Designer values. */
  isExactSavedPosition: boolean;
  /** True when the items table extended past this block's savedYMm on Page 1. */
  overlapsTable: boolean;
  /** True when this block's savedYMm + heightMm exceeded footerTopLimitMm on Page 1. */
  overflowsFooter: boolean;
  /** True when horizontal collision clamping reduced widthMm (e.g. bankDetails vs financialTotals). */
  horizontallyClamped: boolean;
}

export interface PostTableVisualPlacementResult {
  fitsOnCurrentPage: boolean;
  /** True ONLY when every block fits on Page 1 at its exact saved (xMm, yMm, widthMm) without adjustment. */
  isExactSavedLayout: boolean;
  /** Explicit placement strategy: exact Page-1 coordinates, collision-adjusted Page-1, or Page-2+ continuation. */
  placementMode: 'exact-page-1' | 'adjusted-page-1' | 'continuation-page-2-plus';
  /** Uniform positive/negative vertical shift applied (0 when exact on Page 1). */
  verticalShiftMm: number;
  /** Explicit structured diagnostics for table overlap, footer overflow, and horizontal collision. */
  diagnostics: PostTableCollisionReport;
  /** Placed blocks for active rendering (Page-1 when fitsOnCurrentPage is true; continuation when false). */
  blocks: PlacedPostTableVisualBlock[];
  /** Explicit Page-2+ continuation layout (always computed separately from Page-1 page-origin Y). */
  continuationBlocks: PlacedPostTableVisualBlock[];
}

/**
 * Shared post-table placement calculator used by Browser Print Preview, Browser Print,
 * PDF, DOCX, JPG, and PNG.
 *
 * ZERO AUTOMATIC REPOSITIONING CONTRACT:
 * 1. Saved Designer Geometry (`savedXMm`, `savedYMm`, `savedWidthMm`, `savedHeightMm`) is NEVER
 *    shifted, clamped, shrunk, or pulled vertically on Page 1.
 * 2. Table overlap, footer overlap, and horizontal overlap are reported as non-mutating
 *    `diagnostics` only.
 * 3. Continuation mode (`fitsOnCurrentPage: false`, `placementMode: 'continuation-page-2-plus'`)
 *    is entered ONLY when the items table genuinely spilled onto Page 2+ (`tableSpilledToContinuationPage`
 *    is true or `tableBottomMm > footerTopLimitMm`). On continuation pages, blocks are rebased cleanly
 *    from `continuationStartYMm` while preserving exact `savedXMm` & `savedWidthMm` (never leaking Page-1 Y).
 */
export function resolvePostTableVisualPlacement(params: {
  blocks: PostTableVisualBlockInput[];
  tableBottomMm: number;
  footerTopLimitMm: number;
  continuationStartYMm: number;
  minGapAfterTableMm?: number;
  horizontalGapMm?: number;
  allowPage1FooterRecovery?: boolean;
  tableSpilledToContinuationPage?: boolean;
}): PostTableVisualPlacementResult {
  const {
    blocks,
    tableBottomMm,
    footerTopLimitMm,
    continuationStartYMm,
    minGapAfterTableMm = 2.5,
    horizontalGapMm = 4,
    tableSpilledToContinuationPage = false,
  } = params;

  const emptyDiagnostics: PostTableCollisionReport = {
    tableOverlapDetected: false,
    footerOverflowDetected: false,
    horizontalCollisionDetected: false,
    overlappingBlockKeys: [],
    footerOverflowBlockKeys: [],
    horizontallyClampedBlockKeys: [],
    overflowReason: 'none',
  };

  if (blocks.length === 0) {
    return {
      fitsOnCurrentPage: true,
      isExactSavedLayout: true,
      placementMode: 'exact-page-1',
      verticalShiftMm: 0,
      diagnostics: emptyDiagnostics,
      blocks: [],
      continuationBlocks: [],
    };
  }

  // Phase 1: Pure, non-mutating collision & overflow diagnostics
  const totalsBlock = blocks.find((b) => b.key === 'financialTotals');
  const earliestAllowedTopMm = roundMm1(tableBottomMm + minGapAfterTableMm);

  const inspected = blocks.map((b) => {
    let horizontalCollision = false;
    if (b.key === 'bankDetails' && totalsBlock) {
      const sharesYBand =
        b.yMm < totalsBlock.yMm + totalsBlock.heightMm &&
        b.yMm + b.heightMm > totalsBlock.yMm;
      if (sharesYBand && b.xMm < totalsBlock.xMm) {
        const maxWidthBeforeTotals = totalsBlock.xMm - b.xMm - horizontalGapMm;
        if (b.widthMm > maxWidthBeforeTotals + 0.05) {
          horizontalCollision = true;
        }
      }
    }

    const overlapsTable = b.yMm < earliestAllowedTopMm - 0.05;
    const overflowsFooter = b.yMm + b.heightMm > footerTopLimitMm + 0.01;

    return {
      ...b,
      savedXMm: b.xMm,
      savedYMm: b.yMm,
      savedWidthMm: b.widthMm,
      savedHeightMm: b.heightMm,
      placedXMm: b.xMm,
      placedWidthMm: b.widthMm,
      overlapsTable,
      overflowsFooter,
      horizontallyClamped: false,
      horizontalCollision,
    };
  });

  const sorted = [...inspected].sort((a, b) =>
    a.savedYMm !== b.savedYMm ? a.savedYMm - b.savedYMm : a.savedXMm - b.savedXMm
  );

  const overlappingBlockKeys = sorted.filter((b) => b.overlapsTable).map((b) => b.key);
  const footerOverflowBlockKeys = sorted.filter((b) => b.overflowsFooter).map((b) => b.key);
  const horizontalCollisionBlockKeys = sorted
    .filter((b) => b.horizontalCollision)
    .map((b) => b.key);

  const tableOverlapDetected = overlappingBlockKeys.length > 0;
  const footerOverflowDetected = footerOverflowBlockKeys.length > 0;
  const horizontalCollisionDetected = horizontalCollisionBlockKeys.length > 0;
  const overflowReason: PostTableOverflowReason =
    tableOverlapDetected && footerOverflowDetected
      ? 'table-and-footer-overflow'
      : tableOverlapDetected
      ? 'table-overlap'
      : footerOverflowDetected
      ? 'footer-overflow'
      : 'none';

  const diagnostics: PostTableCollisionReport = {
    tableOverlapDetected,
    footerOverflowDetected,
    horizontalCollisionDetected,
    overlappingBlockKeys,
    footerOverflowBlockKeys,
    horizontallyClampedBlockKeys: [],
    overflowReason,
  };

  // Phase 2: Continuation layout (ONLY used when the items table genuinely spilled past Page 1)
  const minBlockYMm = Math.min(...sorted.map((b) => b.savedYMm));
  const rebaseDelta = roundMm1(continuationStartYMm - minBlockYMm);
  const continuationBlocks: PlacedPostTableVisualBlock[] = sorted.map((b) => ({
    key: b.key,
    xMm: b.xMm,
    yMm: b.yMm,
    widthMm: b.widthMm,
    heightMm: b.heightMm,
    savedXMm: b.savedXMm,
    savedYMm: b.savedYMm,
    savedWidthMm: b.savedWidthMm,
    savedHeightMm: b.savedHeightMm,
    placedXMm: b.savedXMm,
    placedYMm: roundMm1(b.savedYMm + rebaseDelta),
    placedWidthMm: b.savedWidthMm,
    placementStatus: 'overflow-continuation',
    isExactSavedPosition: false,
    overlapsTable: b.overlapsTable,
    overflowsFooter: b.overflowsFooter,
    horizontallyClamped: false,
  }));

  const tableExceededPage1 =
    Boolean(tableSpilledToContinuationPage) || tableBottomMm > footerTopLimitMm + 0.05;

  if (tableExceededPage1) {
    return {
      fitsOnCurrentPage: false,
      isExactSavedLayout: false,
      placementMode: 'continuation-page-2-plus',
      verticalShiftMm: rebaseDelta,
      diagnostics,
      blocks: continuationBlocks,
      continuationBlocks,
    };
  }

  // Phase 3: Exact Page-1 placement — NEVER move, clamp, or shrink ANY user-configured block
  const exactBlocks: PlacedPostTableVisualBlock[] = sorted.map((b) => ({
    key: b.key,
    xMm: b.xMm,
    yMm: b.yMm,
    widthMm: b.widthMm,
    heightMm: b.heightMm,
    savedXMm: b.savedXMm,
    savedYMm: b.savedYMm,
    savedWidthMm: b.savedWidthMm,
    savedHeightMm: b.savedHeightMm,
    placedXMm: b.savedXMm,
    placedYMm: b.savedYMm,
    placedWidthMm: b.savedWidthMm,
    placementStatus: 'exact',
    isExactSavedPosition: true,
    overlapsTable: b.overlapsTable,
    overflowsFooter: b.overflowsFooter,
    horizontallyClamped: false,
  }));

  return {
    fitsOnCurrentPage: true,
    isExactSavedLayout: true,
    placementMode: 'exact-page-1',
    verticalShiftMm: 0,
    diagnostics,
    blocks: exactBlocks,
    continuationBlocks,
  };
}

/**
 * Single Source of Truth for Payment QR layout geometry across Print Preview, Browser Print,
 * PDF, JPG, PNG, and DOCX.
 * In visual mode, honors exact saved coordinates/dimensions with ZERO clamping and ZERO default
 * coordinate substitution when unconfigured. Preserves legacy `paymentQrSize` / `paymentQrPosition`
 * behavior when `visualLayoutEnabled === false`.
 */
export function resolvePaymentQrLayoutGeometry(
  layout: DocumentPrintLayoutConfig
): ResolvedPaymentQrGeometry {
  const docGeo = resolveDocumentVisualGeometry(layout);
  const {
    contentLeftMm,
    contentRightMm,
    contentWidthMm,
  } = docGeo;

  const useVisual = Boolean(layout.visualLayoutEnabled);
  const qrDocEl = docGeo.elements.paymentQr;

  if (useVisual) {
    if (!qrDocEl.configured) {
      return {
        visible: false,
        useCustomVisualGeometry: false,
        xMm: Number.NaN,
        yMm: Number.NaN,
        widthMm: Number.NaN,
        heightMm: Number.NaN,
        align: 'center',
        lockAspectRatio: true,
        aspectRatio: 1,
        offsetXFromContentLeftMm: Number.NaN,
        derivedHorizontalPosition: 'right',
        placementZone: 'above-signature',
      };
    }

    const widthMm = qrDocEl.widthMm;
    const heightMm = qrDocEl.heightMm;
    const xMm = qrDocEl.xMm;
    const yMm = qrDocEl.yMm;
    const align = qrDocEl.align;
    const offsetXFromContentLeftMm = qrDocEl.offsetXFromContentLeftMm;

    const centerRatio = (xMm + widthMm / 2 - contentLeftMm) / Math.max(1, contentWidthMm);
    const derivedHorizontalPosition: 'left' | 'center' | 'right' =
      centerRatio < 0.36 ? 'left' : centerRatio > 0.64 ? 'right' : 'center';

    let placementZone: ResolvedPaymentQrGeometry['placementZone'] = 'above-signature';
    const termsEl = docGeo.elements.termsAndConditions;
    const sigEl = docGeo.elements.signature;
    const sigLabelsEl = docGeo.elements.signatoryLabels;
    const sealEl = docGeo.elements.seal;
    const termsY = termsEl.configured ? termsEl.yMm : Number.POSITIVE_INFINITY;
    const sigY = sigEl.configured ? sigEl.yMm : Number.POSITIVE_INFINITY;
    const sigBottomY =
      sigEl.configured
        ? sigEl.yMm + sigEl.heightMm + (sigLabelsEl.configured ? sigLabelsEl.heightMm : 0)
        : Number.POSITIVE_INFINITY;
    const sigLeftX =
      sigEl.configured
        ? Math.min(sealEl.configured && sealEl.visible ? sealEl.xMm : sigEl.xMm, sigEl.xMm)
        : Number.POSITIVE_INFINITY;

    if (yMm < termsY) {
      placementZone = 'above-terms';
    } else if (
      yMm >= sigBottomY - 2 ||
      (sigEl.configured && yMm >= sigY + sigEl.heightMm && yMm + heightMm >= sigBottomY - 2)
    ) {
      placementZone = 'below-signature';
    } else if (xMm + widthMm + 4 <= sigLeftX) {
      placementZone = 'beside-signature';
    } else {
      placementZone = 'above-signature';
    }

    return {
      visible: Boolean(layout.showPaymentQr) && qrDocEl.visible,
      useCustomVisualGeometry: true,
      xMm,
      yMm,
      widthMm,
      heightMm,
      align,
      lockAspectRatio: qrDocEl.lockAspectRatio,
      aspectRatio: qrDocEl.aspectRatio,
      offsetXFromContentLeftMm,
      derivedHorizontalPosition,
      placementZone,
    };
  }

  // Legacy flow mode (`visualLayoutEnabled === false`)
  const defaults = createDefaultVisualElements(
    layout.paperSize,
    layout.orientation,
    layout.margins
  );
  const legacySizeMm = resolvePaymentQrDisplaySizeMm(layout.paymentQrSize);
  const legacyPos = layout.paymentQrPosition === 'bottom-left' ? 'bottom-left' : 'bottom-right';
  const legacyXMm =
    legacyPos === 'bottom-left'
      ? contentLeftMm
      : Math.max(contentLeftMm, contentRightMm - legacySizeMm);
  const offsetXFromContentLeftMm = roundMm2(legacyXMm - contentLeftMm);

  return {
    visible: Boolean(layout.showPaymentQr),
    useCustomVisualGeometry: false,
    xMm: legacyXMm,
    yMm: defaults.paymentQr.yMm,
    widthMm: legacySizeMm,
    heightMm: legacySizeMm,
    align: legacyPos === 'bottom-left' ? 'left' : 'center',
    lockAspectRatio: true,
    aspectRatio: 1,
    offsetXFromContentLeftMm,
    derivedHorizontalPosition: legacyPos === 'bottom-left' ? 'left' : 'right',
    placementZone: legacyPos === 'bottom-left' ? 'beside-signature' : 'above-signature',
  };
}

/**
 * Authoritative bank visibility gate combining the master `showBankDetails` toggle
 * with the visual element `elements.bankDetails` configured + visible state when visual layout is active.
 */
export function isAuthoritativeBankDetailsVisible(
  layout?: DocumentPrintLayoutConfig | null
): boolean {
  if (!layout || !layout.showBankDetails) {
    return false;
  }
  if (layout.visualLayoutEnabled) {
    const raw = layout.elements?.bankDetails;
    if (!isVisualElementGeometryConfigured(raw) || raw.visible === false) {
      return false;
    }
  }
  return true;
}

/**
 * Single Source of Truth for Bank Details layout geometry across Print Preview, Browser Print,
 * PDF, JPG, PNG, and DOCX.
 * In visual mode, honors exact saved coordinates/dimensions with ZERO clamping and ZERO default
 * substitution when unconfigured. Preserves legacy `bankDetailsPosition` when `visualLayoutEnabled === false`.
 */
export function resolveBankDetailsLayoutGeometry(
  layout: DocumentPrintLayoutConfig
): ResolvedBankDetailsGeometry {
  const docGeo = resolveDocumentVisualGeometry(layout);
  const {
    contentLeftMm,
    contentRightMm,
    contentWidthMm,
  } = docGeo;

  const useVisual = Boolean(layout.visualLayoutEnabled);
  const bankDocEl = docGeo.elements.bankDetails;
  const legacyPos = resolveBankDetailsPosition(layout.bankDetailsPosition);

  if (useVisual) {
    if (!bankDocEl.configured) {
      return {
        visible: false,
        useCustomVisualGeometry: false,
        xMm: Number.NaN,
        yMm: Number.NaN,
        widthMm: Number.NaN,
        heightMm: Number.NaN,
        align: 'left',
        offsetXFromContentLeftMm: Number.NaN,
        placementZone: 'beside-totals',
        typography: bankDocEl.typography,
      };
    }

    const xMm = bankDocEl.xMm;
    const yMm = bankDocEl.yMm;
    const widthMm = bankDocEl.widthMm;
    const heightMm = bankDocEl.heightMm;
    const align = bankDocEl.align;
    const offsetXFromContentLeftMm = bankDocEl.offsetXFromContentLeftMm;

    let placementZone: ResolvedBankDetailsGeometry['placementZone'] = 'beside-totals';
    const totalsEl = docGeo.elements.financialTotals;
    const termsEl = docGeo.elements.termsAndConditions;
    const sigEl = docGeo.elements.signature;
    const sigLabelsEl = docGeo.elements.signatoryLabels;

    const totalsBottomY = totalsEl.configured ? totalsEl.yMm + totalsEl.heightMm : Number.NEGATIVE_INFINITY;
    const termsY = termsEl.configured ? termsEl.yMm : Number.POSITIVE_INFINITY;
    const sigBottomY =
      sigEl.configured
        ? sigEl.yMm + sigEl.heightMm + (sigLabelsEl.configured ? sigLabelsEl.heightMm : 0)
        : Number.POSITIVE_INFINITY;
    const overlapsTotalsX =
      totalsEl.configured &&
      xMm < totalsEl.xMm + totalsEl.widthMm + 2 &&
      xMm + widthMm > totalsEl.xMm - 2;
    const isRightAlignedUnderTotals =
      widthMm <= contentWidthMm * 0.72 &&
      (xMm + widthMm >= contentRightMm - 6 || xMm >= contentLeftMm + contentWidthMm * 0.35);

    if (yMm < termsY) {
      if (!overlapsTotalsX && yMm < totalsBottomY) {
        placementZone = 'beside-totals';
      } else if (yMm >= totalsBottomY - 4 && isRightAlignedUnderTotals) {
        placementZone = 'below-totals';
      } else {
        placementZone = 'above-terms';
      }
    } else if (
      yMm >= sigBottomY - 2 ||
      (sigEl.configured && yMm >= sigEl.yMm && yMm + heightMm >= sigBottomY - 2)
    ) {
      placementZone = 'below-signature';
    } else {
      placementZone = 'below-terms';
    }

    return {
      visible: isAuthoritativeBankDetailsVisible(layout),
      useCustomVisualGeometry: true,
      xMm,
      yMm,
      widthMm,
      heightMm,
      align,
      offsetXFromContentLeftMm,
      placementZone,
      typography: bankDocEl.typography,
    };
  }

  // Legacy flow mode (`visualLayoutEnabled === false`)
  const defaults = createDefaultVisualElements(
    layout.paperSize,
    layout.orientation,
    layout.margins
  );
  const legacyWidthMm =
    legacyPos === 'above-terms' || legacyPos === 'below-terms'
      ? contentWidthMm
      : Math.round(contentWidthMm * 0.5 * 10) / 10;
  const legacyXMm =
    legacyPos === 'bottom-right'
      ? Math.max(contentLeftMm, contentRightMm - legacyWidthMm)
      : contentLeftMm;
  const placementZone: ResolvedBankDetailsGeometry['placementZone'] =
    legacyPos === 'bottom-right'
      ? 'below-totals'
      : legacyPos === 'above-terms'
      ? 'above-terms'
      : legacyPos === 'below-terms'
      ? 'below-terms'
      : 'beside-totals';

  return {
    visible: isAuthoritativeBankDetailsVisible(layout),
    useCustomVisualGeometry: false,
    xMm: legacyXMm,
    yMm: defaults.bankDetails.yMm,
    widthMm: legacyWidthMm,
    heightMm: defaults.bankDetails.heightMm,
    align: 'left',
    offsetXFromContentLeftMm: roundMm2(legacyXMm - contentLeftMm),
    placementZone,
    typography: bankDocEl.typography,
  };
}

/**
 * Determines whether Payment QR is authoritatively enabled on a print layout.
 * Both the legacy master toggle (`showPaymentQr`) and the visual element configured + visible
 * state (when `visualLayoutEnabled` is true) must permit display.
 */
export function isAuthoritativePaymentQrVisible(
  layout?: DocumentPrintLayoutConfig | null
): boolean {
  if (!layout || !layout.showPaymentQr) {
    return false;
  }
  if (layout.visualLayoutEnabled) {
    const raw = layout.elements?.paymentQr;
    if (!isVisualElementGeometryConfigured(raw) || raw.visible === false) {
      return false;
    }
  }
  return true;
}

const STRICT_DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/**
 * Converts a finite JavaScript number into an exact base-10 decimal string without
 * scientific notation or fixed-decimal truncation (e.g., `0.00004` -> `"0.00004"`,
 * `1e-5` -> `"0.00001"`). Never rounds positive values down to `"0.0000"`.
 */
function finiteNumberToExactDecimalString(num: number): string {
  if (Object.is(num, -0) || num === 0) return '0';
  const raw = num.toString();
  if (!/[eE]/.test(raw)) return raw;
  const match = raw.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) return raw;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exp = Number.parseInt(match[4], 10);
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Extracts a canonical, exact base-10 decimal string from an explicitly supplied
 * finite numeric value (string, finite number, or Prisma Decimal / Decimal-like object).
 * - Rejects `undefined`, `null`, empty/whitespace strings, booleans, arrays, plain objects,
 *   non-decimal radix strings (`"0x0"`, `"0b0"`, `"0o0"`), `NaN`, `Infinity`, `-Infinity`,
 *   and malformed strings by returning `null`.
 * - Preserves full Prisma `Decimal(18, 4)` precision by preferring custom `.toString()`
 *   over lossy `.toNumber()` and never rounding via `.toFixed(4)`.
 */
export function normalizeExactDecimalBalanceString(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number') {
    return Number.isFinite(value) ? finiteNumberToExactDecimalString(value) : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const match = trimmed.match(STRICT_DECIMAL_PATTERN);
    if (!match) return null;
    // Reject absurd exponents that would represent non-finite magnitudes
    if (match[5] !== undefined) {
      const exp = Number.parseInt(match[5], 10);
      if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) return null;
    }
    return trimmed;
  }

  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as { toString?: unknown; toNumber?: unknown };
    // Prefer custom toString() (e.g., Prisma Decimal) to preserve exact 18-digit decimal precision
    if (typeof obj.toString === 'function' && obj.toString !== Object.prototype.toString) {
      try {
        const strVal = (obj.toString as () => unknown)();
        if (typeof strVal === 'string') {
          const normalized = normalizeExactDecimalBalanceString(strVal);
          if (normalized !== null) return normalized;
        }
      } catch {
        return null;
      }
    }
    if (typeof obj.toNumber === 'function') {
      try {
        const parsed = (obj.toNumber as () => unknown)();
        if (typeof parsed === 'number' && Number.isFinite(parsed)) {
          return finiteNumberToExactDecimalString(parsed);
        }
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * Determines the exact mathematical sign (`-1`, `0`, or `1`) of an explicitly supplied
 * finite decimal balance without IEEE-754 precision loss or rounding to zero.
 * Returns `null` when the value is missing, blank, non-finite, or malformed.
 */
export function parseExactDecimalBalanceSign(value: unknown): -1 | 0 | 1 | null {
  const normalized = normalizeExactDecimalBalanceString(value);
  if (normalized === null) return null;
  const match = normalized.match(STRICT_DECIMAL_PATTERN);
  if (!match) return null;

  const signChar = match[1];
  const digits = `${match[2] || ''}${match[3] || ''}${match[4] || ''}`;
  const hasNonZeroDigit = /[1-9]/.test(digits);
  if (!hasNonZeroDigit) return 0;
  return signChar === '-' ? -1 : 1;
}

/**
 * Parses an explicitly supplied finite numeric balance amount.
 * Returns `null` for `undefined`, `null`, empty/whitespace strings, booleans,
 * arrays/plain objects, non-decimal literals (`"0x0"`), `NaN`, `Infinity`, `-Infinity`,
 * or malformed strings so missing or malformed values are never coerced to `0`.
 */
export function parseExplicitFiniteBalance(value: unknown): number | null {
  const normalized = normalizeExactDecimalBalanceString(value);
  if (normalized === null) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Returns true when the document is a fully paid Invoice (`status === 'PAID'` or an
 * explicitly supplied finite Decimal `balanceDue <= 0`).
 * Uses exact base-10 Decimal sign comparison so tiny positive balances (e.g. `0.00004`)
 * and large `Decimal(18, 4)` values are never rounded to zero or distorted by IEEE-754 floats.
 * Never treats `null`, `undefined`, empty/whitespace strings, or malformed/non-finite
 * values as zero, and never classifies non-INVOICE documents as paid.
 * Fully paid invoices must always hide Payment QR regardless of client overrides or request parameters.
 */
export function isFullyPaidInvoice(document: ExportableDocumentPayload): boolean {
  if (document.type !== 'INVOICE') return false;
  if (document.data.status === 'PAID') return true;
  const exactSign = parseExactDecimalBalanceSign(
    (document.data as { balanceDue?: unknown }).balanceDue
  );
  return exactSign !== null && exactSign <= 0;
}

/**
 * Normalizes `isDraftPreview` against persisted document identity and status.
 * Requires strict literal boolean `true` so truthy non-boolean values (e.g., `"false"`)
 * never activate draft preview privileges.
 * A persisted non-DRAFT document (non-empty `id` with status other than `'DRAFT'`,
 * e.g. ISSUED, PAID, SENT, POSTED) MUST NOT gain draft/designer preview privileges
 * merely by passing `isDraftPreview: true`.
 * Legitimate preview mode applies only to unsaved/designer-sample payloads without a
 * persisted `id`, or documents whose authoritative status is `'DRAFT'`.
 */
export function isEffectiveDraftPreview(
  document: ExportableDocumentPayload,
  isDraftPreview?: boolean
): boolean {
  if (isDraftPreview !== true) return false;
  const rawId = (document.data as { id?: string | null }).id;
  const hasPersistedId = typeof rawId === 'string' && rawId.trim().length > 0;
  if (hasPersistedId && document.data.status !== 'DRAFT') {
    return false;
  }
  return true;
}

/**
 * Identifies genuine persisted historical snapshot-backed issued documents whose
 * branding and Payment QR visibility are immutable:
 * - Must not be a legitimate draft/designer preview (`!isEffectiveDraftPreview(document, isDraftPreview)`).
 * - Must have a non-empty persisted document `id`.
 * - Must not have `status === 'DRAFT'`.
 * - Must carry a non-null historical `brandingSnapshot` object.
 */
export function hasFrozenHistoricalSnapshot(
  document: ExportableDocumentPayload,
  isDraftPreview?: boolean
): boolean {
  if (isEffectiveDraftPreview(document, isDraftPreview)) return false;
  const rawId = (document.data as { id?: string | null }).id;
  if (typeof rawId !== 'string' || !rawId.trim()) return false;
  if (document.data.status === 'DRAFT') return false;
  const snapshot = document.data.brandingSnapshot;
  return Boolean(snapshot && typeof snapshot === 'object');
}

/**
 * Determines whether the uploaded UPI Payment QR image should be displayed on a document.
 * - Always false if no QR image source is available.
 * - Never allows `includePaymentQrOverride: true` to bypass an authoritative OFF layout
 *   (`showPaymentQr === false` or hidden `elements.paymentQr.visible === false`).
 * - Always false for fully paid invoices (`status === 'PAID'` or `balanceDue <= 0`),
 *   including historical snapshot-backed invoices and legacy non-snapshot invoices;
 *   cannot be overridden by client flags or request parameters.
 * - For genuine persisted historical snapshot-backed issued documents, ignores
 *   `includePaymentQrOverride` (both `false` and `true`) and forged `isDraftPreview: true`
 *   so frozen snapshot QR visibility remains immutable across Browser Print, JPG/PNG, PDF, and DOCX.
 * - For non-snapshot unpaid documents, drafts, and authorized designer previews, honors
 *   `includePaymentQrOverride` only where authoritative layout and paid-invoice rules permit it.
 */
export function shouldDisplayPaymentQr(options: {
  document: ExportableDocumentPayload;
  layout: DocumentPrintLayoutConfig;
  qrSource?: unknown;
  includePaymentQrOverride?: boolean;
  isDraftPreview?: boolean;
}): boolean {
  const { document, layout, qrSource, includePaymentQrOverride, isDraftPreview } = options;
  if (!qrSource) return false;
  if (typeof qrSource === 'string' && !qrSource.trim()) return false;

  if (!isAuthoritativePaymentQrVisible(layout)) {
    return false;
  }

  // Fully paid invoices must always hide Payment QR and cannot be overridden.
  if (isFullyPaidInvoice(document)) {
    return false;
  }

  const isFrozenSnapshot = hasFrozenHistoricalSnapshot(document, isDraftPreview);
  if (!isFrozenSnapshot && includePaymentQrOverride !== undefined) {
    return Boolean(includePaymentQrOverride);
  }

  return true;
}

export function resolveBankDetailsPosition(
  position?: BankDetailsPosition | string | null
): BankDetailsPosition {
  if (
    position === 'bottom-left' ||
    position === 'bottom-right' ||
    position === 'above-terms' ||
    position === 'below-terms'
  ) {
    return position;
  }
  return 'bottom-left';
}

function isEncryptedEnvelope(value?: string | null): boolean {
  return typeof value === 'string' && value.trim().startsWith('enc:v1:');
}

function normalizeSnapshotBankDetails(
  raw: DocumentBankDetailsSnapshot | null | undefined
): PrintableBankDetailsData | null {
  if (!raw) return null;
  const accountHolderName = cleanText(raw.accountHolderName);
  const bankName = cleanText(raw.bankName);
  const rawAcc = cleanText(raw.accountNumber);
  const accountNumber = rawAcc && !isEncryptedEnvelope(rawAcc) ? rawAcc : '';
  const ifscCode = cleanText(raw.ifscCode);
  const branchName = cleanText(raw.branchName);
  const rawUpi = cleanText(raw.upiId);
  const upiId = rawUpi && !isEncryptedEnvelope(rawUpi) ? rawUpi : null;

  if (!accountHolderName && !bankName && !accountNumber) return null;
  return {
    accountHolderName,
    bankName,
    accountNumber,
    ifscCode: ifscCode || null,
    branchName: branchName || null,
    upiId,
    source: 'SNAPSHOT',
  };
}

function normalizeCompanyBankDetailsInput(
  raw: PrintableBankDetailsData | CompanyBankDetailsConfig | null | undefined
): PrintableBankDetailsData | null {
  if (!raw) return null;
  const accountHolderName = cleanText(raw.accountHolderName);
  const bankName = cleanText(raw.bankName);
  const rawAcc = cleanText(raw.accountNumber);
  const accountNumber = rawAcc && !isEncryptedEnvelope(rawAcc) ? rawAcc : '';
  const ifscCode = cleanText(raw.ifscCode);
  const branchName = cleanText(raw.branchName);
  const rawUpi = cleanText(raw.upiId);
  const upiId = rawUpi && !isEncryptedEnvelope(rawUpi) ? rawUpi : null;

  if (!accountHolderName && !bankName && !accountNumber) return null;
  return {
    accountHolderName,
    bankName,
    accountNumber,
    ifscCode: ifscCode || null,
    branchName: branchName || null,
    upiId,
    source:
      'source' in raw && raw.source ? raw.source : 'COMPANY_BANK_DETAILS_V1',
  };
}

function normalizeLegacyBankAccount(
  bankAccount: CompanyBankAccountItem | null | undefined
): PrintableBankDetailsData | null {
  if (!bankAccount) return null;
  const accountHolderName = cleanText(bankAccount.accountHolderName);
  const bankName = cleanText(bankAccount.bankName);
  const accountNumber = cleanText(bankAccount.accountNumber);
  const ifscCode = cleanText(bankAccount.routingCode);
  const branchName = cleanText(bankAccount.branchName);
  const upiId = cleanText(bankAccount.upiId) || null;
  if (!accountHolderName && !bankName && !accountNumber) return null;
  return {
    accountHolderName,
    bankName,
    accountNumber,
    ifscCode: ifscCode || null,
    branchName: branchName || null,
    upiId,
    source: 'LEGACY_BANK_ACCOUNT',
  };
}

/**
 * Resolves the authoritative bank details for document print/export using tri-state snapshot semantics:
 * - If `layout.showBankDetails` is false -> always returns `null` (omits bank block and reserves no space).
 * - If an immutable historical snapshot is active:
 *   - `snapshot.bankDetails === null` -> explicitly hidden/unconfigured at issuance -> returns `null`.
 *   - `snapshot.bankDetails` is an object -> uses the frozen bank details captured at issuance.
 *   - `snapshot.bankDetails === undefined` -> legacy pre-enhancement snapshot -> NEVER injects newly
 *     configured `COMPANY_BANK_DETAILS_V1`; only honors legacy `CompanyBankAccount` if explicitly present.
 * - For Draft / Live documents -> prefers `COMPANY_BANK_DETAILS_V1`, falling back to legacy `bankAccount`.
 */
export function resolvePrintableBankDetails(options: {
  document: ExportableDocumentPayload;
  layout: DocumentPrintLayoutConfig;
  companyBankDetails?: PrintableBankDetailsData | CompanyBankDetailsConfig | null;
  bankAccount?: CompanyBankAccountItem | null;
  isDraftPreview?: boolean;
}): PrintableBankDetailsData | null {
  const { document, layout, companyBankDetails, bankAccount, isDraftPreview } = options;
  if (!isAuthoritativeBankDetailsVisible(layout)) {
    return null;
  }

  const snapshot =
    !isEffectiveDraftPreview(document, isDraftPreview) && document.data.status !== 'DRAFT'
      ? document.data.brandingSnapshot || null
      : null;

  if (snapshot) {
    if (snapshot.bankDetails === null) {
      return null;
    }
    if (snapshot.bankDetails !== undefined) {
      const fromSnapshot = normalizeSnapshotBankDetails(snapshot.bankDetails);
      if (fromSnapshot && fromSnapshot.accountNumber) {
        return fromSnapshot;
      }
      // Standard GET document responses sanitize snapshot.bankDetails (stripping plaintext
      // accountNumber/upiId). For Browser Print / client export, accept ONLY a server-authorized
      // snapshot print payload (`source === 'SNAPSHOT'`), never falling back to live settings.
      const authorizedSnapshotPrint =
        companyBankDetails &&
        'source' in companyBankDetails &&
        companyBankDetails.source === 'SNAPSHOT'
          ? normalizeCompanyBankDetailsInput(companyBankDetails)
          : null;
      if (authorizedSnapshotPrint && authorizedSnapshotPrint.accountNumber) {
        return authorizedSnapshotPrint;
      }
      return null;
    }
    // Legacy snapshot (`snapshot.bankDetails === undefined`):
    // Never inject newly configured COMPANY_BANK_DETAILS_V1; allow only legacy bankAccount if passed.
    return normalizeLegacyBankAccount(bankAccount);
  }

  const normalizedSingle = normalizeCompanyBankDetailsInput(companyBankDetails);
  if (normalizedSingle) {
    return normalizedSingle;
  }

  return normalizeLegacyBankAccount(bankAccount);
}

/**
 * Produces a consistent heading, position, and ordered field list for all print & export renderers
 * (Browser Print, PDF, JPG, PNG, DOCX, XLSX).
 */
export function formatBankDetailsBlock(
  bankDetails: PrintableBankDetailsData | null | undefined,
  layout: DocumentPrintLayoutConfig,
  language?: DocumentLanguage
): FormattedBankDetailsBlock | null {
  if (
    !layout.showBankDetails ||
    (layout.visualLayoutEnabled && layout.elements?.bankDetails?.visible === false) ||
    !bankDetails
  ) {
    return null;
  }

  const lang = language || layout.language || 'EN';
  const formatLocLabel = (
    key: 'bankDetails' | 'accountHolder' | 'bankName' | 'accountNumber' | 'routingIfsc' | 'branchName' | 'upiId'
  ): string => {
    const entry = getDocumentLabel(key, lang);
    return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
  };

  const rows: FormattedBankDetailsRow[] = [];
  if (cleanText(bankDetails.accountHolderName)) {
    rows.push({
      key: 'accountHolder',
      label: formatLocLabel('accountHolder'),
      value: cleanText(bankDetails.accountHolderName),
    });
  }
  if (cleanText(bankDetails.bankName)) {
    rows.push({
      key: 'bankName',
      label: formatLocLabel('bankName'),
      value: cleanText(bankDetails.bankName),
    });
  }
  if (cleanText(bankDetails.accountNumber)) {
    rows.push({
      key: 'accountNumber',
      label: formatLocLabel('accountNumber'),
      value: cleanText(bankDetails.accountNumber),
      mono: true,
    });
  }
  if (cleanText(bankDetails.ifscCode)) {
    rows.push({
      key: 'routingIfsc',
      label: formatLocLabel('routingIfsc'),
      value: cleanText(bankDetails.ifscCode),
      mono: true,
    });
  }
  if (cleanText(bankDetails.branchName)) {
    rows.push({
      key: 'branchName',
      label: formatLocLabel('branchName'),
      value: cleanText(bankDetails.branchName),
    });
  }
  if (cleanText(bankDetails.upiId)) {
    rows.push({
      key: 'upiId',
      label: formatLocLabel('upiId'),
      value: cleanText(bankDetails.upiId),
      mono: true,
    });
  }

  if (rows.length === 0) {
    return null;
  }

  const customHeading = cleanText(layout.bankDetailsLabel);
  const heading = customHeading || formatLocLabel('bankDetails');

  return {
    heading,
    position: resolveBankDetailsPosition(layout.bankDetailsPosition),
    rows,
    data: bankDetails,
  };
}

function hasSnapshotAddressData(snapshot: DocumentBrandingSnapshot): boolean {
  return Boolean(
    cleanText(snapshot.address) ||
      cleanText(snapshot.addressLine1) ||
      cleanText(snapshot.addressLine2) ||
      cleanText(snapshot.city) ||
      cleanText(snapshot.state) ||
      cleanText(snapshot.postalCode) ||
      cleanText(snapshot.country)
  );
}

/**
 * Merges a historical DocumentBrandingSnapshot onto a current CompanyProfile safely:
 * - Preserves explicitly stored historical snapshot values, including explicit `null` for branding assets
 *   (`logoUrl`, `sealUrl`, `signatureUrl`, `paymentQrUrl`) and contact fields (`phone`, `email`, `website`, `legalName`).
 * - Falls back to current CompanyProfile ONLY for the approved legacy address case (when a legacy snapshot
 *   has no address data) and for pre-enhancement legacy snapshots that did not record `taxRegistrationNumber`.
 * - Preserves intentionally hidden branding toggles stored on `snapshot.layout`.
 */
export function mergeSnapshotIntoCompanyProfile(
  baseProfileInput: CompanyProfile | null | undefined,
  snapshot: DocumentBrandingSnapshot
): CompanyProfile {
  const baseProfile: CompanyProfile = baseProfileInput || {
    id: 'snapshot-company',
    code: 'SNAPSHOT',
    name: snapshot.companyName,
    currency: 'INR',
    timezone: 'Asia/Kolkata',
  };

  const snapshotHasAddress = hasSnapshotAddressData(snapshot);
  const snapshotHasTax = Boolean(
    cleanText(snapshot.taxId) || cleanText(snapshot.taxRegistrationNumber)
  );
  const isLegacyWithoutTaxRegField = snapshot.taxRegistrationNumber === undefined;

  const resolvedLogoUrl =
    snapshot.logoUrl !== undefined ? snapshot.logoUrl : baseProfile.logoUrl ?? null;
  const resolvedSealUrl =
    snapshot.sealUrl !== undefined ? snapshot.sealUrl : baseProfile.sealUrl ?? null;
  const resolvedSignatureUrl =
    snapshot.signatureUrl !== undefined ? snapshot.signatureUrl : baseProfile.signatureUrl ?? null;
  const resolvedPaymentQrUrl =
    snapshot.paymentQrUrl !== undefined
      ? snapshot.paymentQrUrl
      : baseProfile.paymentQrUrl ?? baseProfile.brandingAssets?.paymentQr?.url ?? null;

  return {
    ...baseProfile,
    name: cleanText(snapshot.companyName) ? snapshot.companyName : baseProfile.name,
    legalName: snapshot.legalName !== undefined ? snapshot.legalName : baseProfile.legalName,
    taxId: snapshotHasTax
      ? (snapshot.taxId ?? null)
      : snapshot.taxId !== undefined
      ? snapshot.taxId
      : baseProfile.taxId,
    taxRegistrationNumber: snapshotHasTax
      ? (snapshot.taxRegistrationNumber ?? null)
      : isLegacyWithoutTaxRegField && !snapshotHasAddress
      ? (baseProfile.taxRegistrationNumber ?? null)
      : snapshot.taxRegistrationNumber !== undefined
      ? snapshot.taxRegistrationNumber
      : null,
    address: snapshotHasAddress ? (snapshot.address ?? null) : baseProfile.address,
    addressLine1: snapshotHasAddress ? (snapshot.addressLine1 ?? null) : baseProfile.addressLine1,
    addressLine2: snapshotHasAddress ? (snapshot.addressLine2 ?? null) : baseProfile.addressLine2,
    city: snapshotHasAddress ? (snapshot.city ?? null) : baseProfile.city,
    state: snapshotHasAddress ? (snapshot.state ?? null) : baseProfile.state,
    postalCode: snapshotHasAddress ? (snapshot.postalCode ?? null) : baseProfile.postalCode,
    country: snapshotHasAddress ? (snapshot.country ?? null) : baseProfile.country,
    phone: snapshot.phone !== undefined ? snapshot.phone : baseProfile.phone,
    email: snapshot.email !== undefined ? snapshot.email : baseProfile.email,
    website: snapshot.website !== undefined ? snapshot.website : baseProfile.website,
    logoUrl: resolvedLogoUrl,
    sealUrl: resolvedSealUrl,
    signatureUrl: resolvedSignatureUrl,
    paymentQrUrl: resolvedPaymentQrUrl,
    brandingAssets: {
      version: 1,
      logo:
        resolvedLogoUrl && baseProfile.brandingAssets?.logo?.url === resolvedLogoUrl
          ? baseProfile.brandingAssets.logo
          : null,
      seal:
        resolvedSealUrl && baseProfile.brandingAssets?.seal?.url === resolvedSealUrl
          ? baseProfile.brandingAssets.seal
          : null,
      signature:
        resolvedSignatureUrl && baseProfile.brandingAssets?.signature?.url === resolvedSignatureUrl
          ? baseProfile.brandingAssets.signature
          : null,
      paymentQr:
        resolvedPaymentQrUrl && baseProfile.brandingAssets?.paymentQr?.url === resolvedPaymentQrUrl
          ? baseProfile.brandingAssets.paymentQr
          : null,
    },
    documentBranding: {
      logoSize: snapshot.layout?.logoSize || baseProfile.documentBranding?.logoSize || 'md',
      logoAlignment:
        snapshot.layout?.logoPosition || baseProfile.documentBranding?.logoAlignment || 'left',
      sealUrl: resolvedSealUrl,
      signatureUrl: resolvedSignatureUrl,
      paymentQrUrl: resolvedPaymentQrUrl,
      signatoryName:
        snapshot.signatoryName !== undefined
          ? snapshot.signatoryName
          : baseProfile.documentBranding?.signatoryName ?? null,
      signatureTitle:
        snapshot.signatoryTitle !== undefined
          ? snapshot.signatoryTitle
          : baseProfile.documentBranding?.signatureTitle ?? null,
    },
  };
}

export function resolveEffectivePrintLayout(
  docType: AllDocumentPrintType,
  companyProfile?: CompanyProfile | null,
  layoutOverride?: DocumentPrintLayoutConfig
): DocumentPrintLayoutConfig {
  if (layoutOverride) return layoutOverride;
  return getDocumentLayoutFromSettings(
    companyProfile?.printSettings,
    docType,
    companyProfile || undefined
  );
}

export function resolveDocumentEffectiveBranding(
  docPayload: ExportableDocumentPayload,
  companyProfile?: CompanyProfile | null,
  layoutOverride?: DocumentPrintLayoutConfig,
  isDraftPreview?: boolean
): {
  effectiveProfile: CompanyProfile | null;
  layout: DocumentPrintLayoutConfig;
} {
  const snapshot =
    !isEffectiveDraftPreview(docPayload, isDraftPreview) && docPayload.data.status !== 'DRAFT'
      ? docPayload.data.brandingSnapshot || null
      : null;

  if (!snapshot) {
    return {
      effectiveProfile: companyProfile || null,
      layout: resolveEffectivePrintLayout(docPayload.type, companyProfile, layoutOverride),
    };
  }

  const effectiveProfile = mergeSnapshotIntoCompanyProfile(companyProfile, snapshot);

  const layout: DocumentPrintLayoutConfig = snapshot.layout
    ? {
        ...snapshot.layout,
        ...(layoutOverride?.paperSize ? { paperSize: layoutOverride.paperSize } : {}),
        ...(layoutOverride?.orientation ? { orientation: layoutOverride.orientation } : {}),
        ...(layoutOverride?.language ? { language: layoutOverride.language } : {}),
        // Preserve immutable historical bank details & Payment QR settings from the frozen snapshot
        showBankDetails: snapshot.layout.showBankDetails,
        bankDetailsLabel: snapshot.layout.bankDetailsLabel,
        bankDetailsPosition: snapshot.layout.bankDetailsPosition,
        showPaymentQr: snapshot.layout.showPaymentQr,
        paymentQrLabel: snapshot.layout.paymentQrLabel,
        paymentQrSize: snapshot.layout.paymentQrSize,
        paymentQrPosition: snapshot.layout.paymentQrPosition,
      }
    : layoutOverride ||
      resolveEffectivePrintLayout(docPayload.type, effectiveProfile, undefined);

  return {
    effectiveProfile,
    layout,
  };
}

export interface VoidReceiptNoticeDetail {
  label: string;
  value: string;
}

export interface VoidReceiptNoticeData {
  bannerTitle: string;
  subtitle: string;
  details: VoidReceiptNoticeDetail[];
}

/**
 * Builds authoritative VOID notice metadata for cancelled receipts across PDF, DOCX, and print preview.
 * Returns null for non-receipt documents or non-VOID receipts, and never invents missing metadata.
 */
export function buildVoidReceiptNotice(
  doc: ExportableDocumentPayload,
  timezone?: string
): VoidReceiptNoticeData | null {
  if (doc.type !== 'RECEIPT' || doc.data.status !== 'VOID') {
    return null;
  }

  const details: VoidReceiptNoticeDetail[] = [];

  if (typeof doc.data.voidReason === 'string' && doc.data.voidReason.trim()) {
    details.push({
      label: 'Void Reason',
      value: doc.data.voidReason.trim(),
    });
  }

  if (typeof doc.data.voidedAt === 'string' && doc.data.voidedAt.trim()) {
    const rawVoidedAt = doc.data.voidedAt.trim();
    const formattedVoidedAt = formatDateTimeInTimezone(rawVoidedAt, timezone, {
      includeZoneAbbr: true,
      fallback: '',
    });
    if (formattedVoidedAt) {
      details.push({
        label: 'Voided On',
        value: formattedVoidedAt,
      });
    }
  }

  if (typeof doc.data.voidedByUserName === 'string' && doc.data.voidedByUserName.trim()) {
    details.push({
      label: 'Voided By',
      value: doc.data.voidedByUserName.trim(),
    });
  }

  return {
    bannerTitle: 'VOID RECEIPT — CANCELLED / NOT VALID',
    subtitle: 'This receipt has been voided and is no longer valid as proof of payment.',
    details,
  };
}

/**
 * Builds authoritative VOID notice metadata for voided Sales Invoices across PDF, DOCX, and print preview.
 * Mirrors buildVoidReceiptNotice semantics without inventing missing metadata.
 */
export function buildVoidInvoiceNotice(
  doc: ExportableDocumentPayload | UnifiedExportableDocumentPayload,
  timezone?: string
): VoidReceiptNoticeData | null {
  if (doc.type !== 'INVOICE' || doc.data.status !== 'VOID') {
    return null;
  }

  const details: VoidReceiptNoticeDetail[] = [];

  if (typeof doc.data.voidReason === 'string' && doc.data.voidReason.trim()) {
    details.push({
      label: 'Void Reason',
      value: doc.data.voidReason.trim(),
    });
  }

  if (typeof doc.data.voidedAt === 'string' && doc.data.voidedAt.trim()) {
    const formattedVoidedAt = formatDateTimeInTimezone(doc.data.voidedAt.trim(), timezone, {
      includeZoneAbbr: true,
      fallback: '',
    });
    if (formattedVoidedAt) {
      details.push({
        label: 'Voided On',
        value: formattedVoidedAt,
      });
    }
  }

  if (typeof doc.data.voidedByUserName === 'string' && doc.data.voidedByUserName.trim()) {
    details.push({
      label: 'Voided By',
      value: doc.data.voidedByUserName.trim(),
    });
  }

  return {
    bannerTitle: 'VOID INVOICE — CANCELLED / NOT VALID',
    subtitle: 'This sales invoice has been voided and is no longer valid for payment.',
    details,
  };
}

export type DocumentStatusBannerTone = 'danger' | 'warning' | 'info' | 'neutral';

export interface DocumentStatusBannerData {
  tone: DocumentStatusBannerTone;
  badgeText: string;
  title: string;
  subtitle?: string;
  details: VoidReceiptNoticeDetail[];
}

/**
 * Builds document-type-aware status banner metadata for all six CoreERP document types.
 * Returns null for standard active/issued/posted documents that do not require an alert banner.
 */
export function buildDocumentStatusBanner(
  doc: UnifiedExportableDocumentPayload,
  timezone?: string,
  isDraftPreview?: boolean
): DocumentStatusBannerData | null {
  if (doc.type === 'RECEIPT') {
    const voidNotice = buildVoidReceiptNotice(doc, timezone);
    if (voidNotice) {
      return {
        tone: 'danger',
        badgeText: 'VOID',
        title: voidNotice.bannerTitle,
        subtitle: voidNotice.subtitle,
        details: voidNotice.details,
      };
    }
    return null;
  }

  if (doc.type === 'INVOICE') {
    const voidNotice = buildVoidInvoiceNotice(doc, timezone);
    if (voidNotice) {
      return {
        tone: 'danger',
        badgeText: 'VOID',
        title: voidNotice.bannerTitle,
        subtitle: voidNotice.subtitle,
        details: voidNotice.details,
      };
    }
    if (isDraftPreview || doc.data.status === 'DRAFT') {
      return {
        tone: 'warning',
        badgeText: 'DRAFT',
        title: 'DRAFT INVOICE — NOT ISSUED / NOT POSTED',
        subtitle: 'This draft invoice has not been issued or posted to accounting.',
        details: [],
      };
    }
    return null;
  }

  if (doc.type === 'QUOTATION') {
    if (isDraftPreview || doc.data.status === 'DRAFT') {
      return {
        tone: 'warning',
        badgeText: 'DRAFT',
        title: 'DRAFT QUOTATION — NON-ACCOUNTING ESTIMATE',
        subtitle: 'Draft quotation preview. Not an accounting or tax invoice.',
        details: [],
      };
    }
    if (doc.data.status === 'REJECTED') {
      return {
        tone: 'danger',
        badgeText: 'REJECTED',
        title: 'REJECTED QUOTATION — NOT ACCEPTED',
        subtitle: 'This quotation was rejected and is no longer open for conversion.',
        details: [],
      };
    }
    if (doc.data.status === 'EXPIRED') {
      return {
        tone: 'neutral',
        badgeText: 'EXPIRED',
        title: 'EXPIRED QUOTATION — VALIDITY PERIOD ENDED',
        subtitle: 'This quotation has passed its validity period.',
        details: [],
      };
    }
    return null;
  }

  if (doc.type === 'PAYMENT_VOUCHER') {
    const pv = doc.data;
    if (pv.status === 'DRAFT') {
      return {
        tone: 'warning',
        badgeText: 'DRAFT',
        title: 'DRAFT PAYMENT VOUCHER — NOT APPROVED OR POSTED',
        subtitle: 'This payment voucher is a draft and has not been posted to the general ledger.',
        details: [],
      };
    }
    if (pv.status === 'APPROVED') {
      const details: VoidReceiptNoticeDetail[] = [];
      if (pv.approvedByUserName?.trim()) {
        details.push({ label: 'Approved By', value: pv.approvedByUserName.trim() });
      }
      return {
        tone: 'info',
        badgeText: 'APPROVED',
        title: 'APPROVED PAYMENT VOUCHER — PENDING LEDGER POSTING',
        subtitle: 'Approved for payment but not yet posted to the general ledger.',
        details,
      };
    }
    if (pv.status === 'REVERSED') {
      const details: VoidReceiptNoticeDetail[] = [];
      if (pv.reversalReason?.trim()) {
        details.push({ label: 'Reversal Reason', value: pv.reversalReason.trim() });
      }
      if (pv.reversalJournalVoucherNumber?.trim()) {
        details.push({ label: 'Reversal Journal', value: pv.reversalJournalVoucherNumber.trim() });
      }
      if (pv.reversedAt?.trim()) {
        const formatted = formatDateTimeInTimezone(pv.reversedAt.trim(), timezone, {
          includeZoneAbbr: true,
          fallback: '',
        });
        if (formatted) details.push({ label: 'Reversed On', value: formatted });
      }
      if (pv.reversedByUserName?.trim()) {
        details.push({ label: 'Reversed By', value: pv.reversedByUserName.trim() });
      }
      return {
        tone: 'danger',
        badgeText: 'REVERSED',
        title: 'REVERSED PAYMENT VOUCHER — CANCELLED IN GENERAL LEDGER',
        subtitle: 'This payment voucher has been reversed via a counter-posting journal entry.',
        details,
      };
    }
    if (pv.status === 'CANCELLED') {
      const details: VoidReceiptNoticeDetail[] = [];
      if (pv.reversalReason?.trim()) {
        details.push({ label: 'Cancellation Reason', value: pv.reversalReason.trim() });
      }
      return {
        tone: 'danger',
        badgeText: 'CANCELLED',
        title: 'CANCELLED PAYMENT VOUCHER — NOT VALID',
        subtitle: 'This payment voucher was cancelled prior to ledger posting.',
        details,
      };
    }
    return null;
  }

  // CONTRA and JOURNAL
  const entry = doc.data;
  if (entry.status === 'DRAFT') {
    return {
      tone: 'warning',
      badgeText: 'DRAFT',
      title: 'DRAFT VOUCHER — NOT POSTED TO GENERAL LEDGER',
      subtitle: 'This voucher is in draft status and has no accounting ledger impact until posted.',
      details: [],
    };
  }
  if (entry.status === 'REVERSED') {
    const details: VoidReceiptNoticeDetail[] = [];
    if (entry.reversedByVoucherNumber?.trim()) {
      details.push({ label: 'Reversed By Voucher', value: entry.reversedByVoucherNumber.trim() });
    }
    if (entry.reversedByUserName?.trim()) {
      details.push({ label: 'Reversed By', value: entry.reversedByUserName.trim() });
    }
    if (entry.reversedAt?.trim()) {
      const formatted = formatDateTimeInTimezone(entry.reversedAt.trim(), timezone, {
        includeZoneAbbr: true,
        fallback: '',
      });
      if (formatted) details.push({ label: 'Reversed On', value: formatted });
    }
    return {
      tone: 'danger',
      badgeText: 'REVERSED',
      title: entry.reversedByVoucherNumber
        ? `REVERSED VOUCHER — Reversed by ${entry.reversedByVoucherNumber}`
        : 'REVERSED VOUCHER',
      subtitle: 'This accounting voucher has been reversed and superseded by a reversal entry.',
      details,
    };
  }
  return null;
}

export interface ResolvedVisualReceiptBodyGeometry {
  usedFallback: boolean;
  xMm: number;
  yMm: number;
  widthMm: number;
  offsetXFromContentLeftMm: number;
  offsetYFromContentTopMm: number;
  xPt: number;
  yPt: number;
  widthPt: number;
  widthTwips: number;
  offsetXFromContentLeftTwips: number;
}

const VISUAL_RECEIPT_HEADER_ANCHOR_KEYS: readonly VisualElementKey[] = [
  'logo',
  'companyName',
  'companyHeader',
  'documentTitle',
  'documentNumber',
  'customerDetails',
  'dates',
];

/**
 * Resolves guaranteed-finite geometry for rendering a receipt body (including VOID banners
 * and invoice allocations) in visual layout mode.
 * - Preserves exact saved tableHeadings coordinates when tableHeadings is validly configured.
 * - Falls back to finite content-area geometry below configured header/party/dates elements
 *   when tableHeadings is unconfigured or contains non-finite coordinates.
 */
export function resolveVisualReceiptBodyGeometry(
  docGeo: ResolvedDocumentVisualGeometry,
  fallbackStartYMm?: number
): ResolvedVisualReceiptBodyGeometry {
  const safeContentLeftMm =
    Number.isFinite(docGeo.contentLeftMm) && docGeo.contentLeftMm >= 0
      ? docGeo.contentLeftMm
      : 14;
  const safeContentTopMm =
    Number.isFinite(docGeo.contentTopMm) && docGeo.contentTopMm >= 0
      ? docGeo.contentTopMm
      : 14;
  const safeContentWidthMm =
    Number.isFinite(docGeo.contentWidthMm) && docGeo.contentWidthMm > 0
      ? docGeo.contentWidthMm
      : 182;

  const tableGeo = docGeo.elements?.tableHeadings;
  const hasValidTableGeo = Boolean(
    tableGeo &&
      tableGeo.configured &&
      Number.isFinite(tableGeo.xMm) &&
      Number.isFinite(tableGeo.yMm) &&
      Number.isFinite(tableGeo.widthMm) &&
      tableGeo.widthMm > 0
  );

  if (hasValidTableGeo) {
    const xMm = tableGeo.xMm;
    const yMm = tableGeo.yMm;
    const widthMm = tableGeo.widthMm;
    const offsetXFromContentLeftMm = Number.isFinite(tableGeo.offsetXFromContentLeftMm)
      ? tableGeo.offsetXFromContentLeftMm
      : roundMm2(xMm - safeContentLeftMm);
    const offsetYFromContentTopMm = Number.isFinite(tableGeo.offsetYFromContentTopMm)
      ? tableGeo.offsetYFromContentTopMm
      : roundMm2(yMm - safeContentTopMm);
    return {
      usedFallback: false,
      xMm,
      yMm,
      widthMm,
      offsetXFromContentLeftMm,
      offsetYFromContentTopMm,
      xPt: Number.isFinite(tableGeo.xPt) ? tableGeo.xPt : mmToPt(xMm),
      yPt: Number.isFinite(tableGeo.yPt) ? tableGeo.yPt : mmToPt(yMm),
      widthPt:
        Number.isFinite(tableGeo.widthPt) && tableGeo.widthPt > 0
          ? tableGeo.widthPt
          : mmToPt(widthMm),
      widthTwips:
        Number.isFinite(tableGeo.widthTwips) && tableGeo.widthTwips > 0
          ? tableGeo.widthTwips
          : Math.max(240, mmToTwips(widthMm)),
      offsetXFromContentLeftTwips: Number.isFinite(tableGeo.offsetXFromContentLeftTwips)
        ? Math.max(0, tableGeo.offsetXFromContentLeftTwips)
        : Math.max(0, mmToTwips(offsetXFromContentLeftMm)),
    };
  }

  let maxHeaderBottomMm = safeContentTopMm;
  for (const key of VISUAL_RECEIPT_HEADER_ANCHOR_KEYS) {
    const el = docGeo.elements?.[key];
    if (
      el &&
      el.configured &&
      el.visible &&
      Number.isFinite(el.yMm) &&
      Number.isFinite(el.heightMm) &&
      el.heightMm > 0
    ) {
      const elBottom = el.yMm + el.heightMm;
      if (elBottom > maxHeaderBottomMm) {
        maxHeaderBottomMm = elBottom;
      }
    }
  }

  let startYMm = maxHeaderBottomMm > safeContentTopMm ? roundMm2(maxHeaderBottomMm + 4) : safeContentTopMm;
  if (typeof fallbackStartYMm === 'number' && Number.isFinite(fallbackStartYMm)) {
    startYMm = roundMm2(Math.max(startYMm, fallbackStartYMm));
  }
  startYMm = roundMm2(Math.max(safeContentTopMm, startYMm));

  const xMm = safeContentLeftMm;
  const widthMm = safeContentWidthMm;
  const offsetYFromContentTopMm = roundMm2(startYMm - safeContentTopMm);

  return {
    usedFallback: true,
    xMm,
    yMm: startYMm,
    widthMm,
    offsetXFromContentLeftMm: 0,
    offsetYFromContentTopMm,
    xPt: mmToPt(xMm),
    yPt: mmToPt(startYMm),
    widthPt: mmToPt(widthMm),
    widthTwips: Math.max(240, mmToTwips(widthMm)),
    offsetXFromContentLeftTwips: 0,
  };
}

/**
 * Estimates wrapped line count for a string given an approximate characters-per-line budget.
 */
function estimateWrappedTextLines(text: string, charsPerLine: number): number {
  const safeCpl = Math.max(12, Math.floor(charsPerLine));
  const normalized = typeof text === 'string' ? text.trim() : '';
  if (!normalized) return 1;
  return normalized
    .split(/\r?\n/)
    .reduce(
      (sum, segment) => sum + Math.max(1, Math.ceil(Math.max(1, segment.trim().length) / safeCpl)),
      0
    );
}

/**
 * Shared estimated height in millimeters for the VOID receipt notice banner
 * across DOCX and Print Preview visual pagination, accounting for wrapped
 * title, subtitle, and detail rows (including long voidReason values).
 */
export function estimateVoidReceiptBannerHeightMm(
  notice: VoidReceiptNoticeData | null | undefined,
  boxWidthMm = 180
): number {
  if (!notice) return 0;
  const safeBoxWidthMm = Number.isFinite(boxWidthMm) && boxWidthMm > 0 ? boxWidthMm : 180;
  // Horizontal box padding (~4mm per side across Print Preview & DOCX cells)
  const innerWidthMm = Math.max(30, safeBoxWidthMm - 8);
  // Calibrated against ~10pt bold uppercase title (~2.1mm/char) and ~8pt body text (~1.55mm/char)
  const titleCharsPerLine = Math.max(14, Math.floor(innerWidthMm / 2.1));
  const bodyCharsPerLine = Math.max(18, Math.floor(innerWidthMm / 1.55));

  const titleLines = estimateWrappedTextLines(notice.bannerTitle, titleCharsPerLine);
  const subtitleLines = estimateWrappedTextLines(notice.subtitle, bodyCharsPerLine);
  const details = Array.isArray(notice.details) ? notice.details : [];
  const detailLines = details.reduce(
    (sum, detail) =>
      sum + estimateWrappedTextLines(`${detail.label}: ${detail.value}`, bodyCharsPerLine),
    0
  );

  // Base vertical padding + inter-section gaps:
  // ~6mm top/bottom padding, 4.4mm per title line, 3.8mm per subtitle/detail line,
  // plus divider + row spacing when detail rows are present.
  const detailsHeightMm =
    details.length > 0 ? 2.0 + detailLines * 3.8 + details.length * 0.7 : 0;
  const totalHeightMm = 6.0 + titleLines * 4.4 + subtitleLines * 3.8 + detailsHeightMm;
  return roundMm2(Math.max(0, totalHeightMm));
}

/**
 * Resolves vertical collisions between a fallback VOID receipt body (rendered when
 * tableHeadings is unconfigured) and configured post-table visual blocks using
 * horizontal-band collision push-down.
 *
 * - Preserves horizontal sibling alignment for side-by-side blocks (e.g. bankDetails +
 *   financialTotals, or seal + signature).
 * - Pushes down only bands that actually collide with the receipt body or with a
 *   previously shifted overlapping block.
 * - Leaves distant non-colliding blocks (e.g. bottom signatoryLabels) at their exact
 *   saved Y coordinate instead of applying a uniform page-wide delta.
 * - Flags `overflowedPage1` only when the receipt body itself exceeds `footerTopLimitMm`
 *   or when a shifted block is pushed past `footerTopLimitMm`.
 */
export function adjustPostTableBlocksForFallbackReceipt<
  T extends { xMm?: number; yMm: number; widthMm?: number; heightMm: number }
>(
  blocks: T[],
  receiptBottomMm: number,
  footerTopLimitMm: number
): { blocks: T[]; overflowedPage1: boolean } {
  if (!Number.isFinite(receiptBottomMm)) {
    return { blocks, overflowedPage1: false };
  }
  const hasFooterLimit = Number.isFinite(footerTopLimitMm);
  const receiptOverflowed = hasFooterLimit && receiptBottomMm > footerTopLimitMm + 0.5;
  if (blocks.length === 0) {
    return { blocks, overflowedPage1: receiptOverflowed };
  }

  const minGapMm = 3;
  const receiptFloorYMm = roundMm2(receiptBottomMm + minGapMm);

  interface IndexedBlock {
    origIdx: number;
    block: T;
    savedYMm: number;
    wasNonFiniteY: boolean;
    heightMm: number;
    hasHorizontalBounds: boolean;
    xMm: number;
    widthMm: number;
  }

  const indexed: IndexedBlock[] = blocks.map((block, origIdx) => {
    const wasNonFiniteY = !Number.isFinite(block.yMm);
    const savedYMm = wasNonFiniteY ? receiptFloorYMm : roundMm2(block.yMm);
    const heightMm =
      Number.isFinite(block.heightMm) && block.heightMm > 0 ? roundMm2(block.heightMm) : 0;
    const hasHorizontalBounds =
      typeof block.xMm === 'number' &&
      Number.isFinite(block.xMm) &&
      typeof block.widthMm === 'number' &&
      Number.isFinite(block.widthMm) &&
      block.widthMm > 0;
    return {
      origIdx,
      block,
      savedYMm,
      wasNonFiniteY,
      heightMm,
      hasHorizontalBounds,
      xMm: hasHorizontalBounds ? (block.xMm as number) : 0,
      widthMm: hasHorizontalBounds ? (block.widthMm as number) : 0,
    };
  });

  const horizontallyDistinct = (a: IndexedBlock, b: IndexedBlock): boolean => {
    if (!a.hasHorizontalBounds || !b.hasHorizontalBounds) return false;
    return a.xMm + a.widthMm <= b.xMm + 0.5 || b.xMm + b.widthMm <= a.xMm + 0.5;
  };

  // Sort top-to-bottom (left-to-right tie-breaker) to form horizontal bands
  const sorted = [...indexed].sort((a, b) =>
    a.savedYMm !== b.savedYMm
      ? a.savedYMm - b.savedYMm
      : a.xMm !== b.xMm
      ? a.xMm - b.xMm
      : a.origIdx - b.origIdx
  );

  interface HorizontalBand {
    minSavedYMm: number;
    members: IndexedBlock[];
  }

  const used = new Set<number>();
  const bands: HorizontalBand[] = [];

  for (const entry of sorted) {
    if (used.has(entry.origIdx)) continue;
    const members: IndexedBlock[] = [entry];
    used.add(entry.origIdx);

    let bandMinY = entry.savedYMm;
    let bandMaxBottom = entry.savedYMm + Math.max(0.1, entry.heightMm);

    for (const candidate of sorted) {
      if (used.has(candidate.origIdx)) continue;
      const candTop = candidate.savedYMm;
      const candBottom = candidate.savedYMm + Math.max(0.1, candidate.heightMm);
      const overlapsBandY = candTop < bandMaxBottom - 0.1 && candBottom > bandMinY + 0.1;
      if (!overlapsBandY) continue;
      // Only merge into the same horizontal band when horizontally distinct from ALL current members
      if (members.every((member) => horizontallyDistinct(member, candidate))) {
        members.push(candidate);
        used.add(candidate.origIdx);
        bandMinY = Math.min(bandMinY, candTop);
        bandMaxBottom = Math.max(bandMaxBottom, candBottom);
      }
    }

    bands.push({
      minSavedYMm: Math.min(...members.map((m) => m.savedYMm)),
      members,
    });
  }

  bands.sort((a, b) => a.minSavedYMm - b.minSavedYMm);

  interface PlacedBlockRecord {
    entry: IndexedBlock;
    placedYMm: number;
    shifted: boolean;
  }

  const placedRecords: PlacedBlockRecord[] = [];
  const placedByOrigIdx = new Map<number, number>();
  let anyShiftedOverflowed = false;

  for (const band of bands) {
    let requiredShiftMm = 0;

    for (const member of band.members) {
      // 1. Must clear the fallback receipt body
      if (member.savedYMm < receiptFloorYMm) {
        requiredShiftMm = Math.max(requiredShiftMm, roundMm2(receiptFloorYMm - member.savedYMm));
      }

      // 2. Must clear any previously shifted block whose horizontal span overlaps this member
      for (const prev of placedRecords) {
        if (!prev.shifted) continue;
        if (horizontallyDistinct(prev.entry, member)) continue;
        const prevFloorYMm = roundMm2(prev.placedYMm + prev.entry.heightMm + minGapMm);
        if (member.savedYMm < prevFloorYMm) {
          requiredShiftMm = Math.max(requiredShiftMm, roundMm2(prevFloorYMm - member.savedYMm));
        }
      }
    }

    const bandShifted = requiredShiftMm > 0.05;
    for (const member of band.members) {
      const placedYMm = bandShifted
        ? roundMm2(member.savedYMm + requiredShiftMm)
        : member.savedYMm;
      const memberShifted = bandShifted || member.wasNonFiniteY;
      placedByOrigIdx.set(member.origIdx, placedYMm);
      placedRecords.push({
        entry: member,
        placedYMm,
        shifted: memberShifted,
      });
      if (memberShifted && hasFooterLimit && placedYMm + member.heightMm > footerTopLimitMm + 0.5) {
        anyShiftedOverflowed = true;
      }
    }
  }

  const adjusted = blocks.map((block, origIdx) => {
    const placedYMm = placedByOrigIdx.get(origIdx);
    if (placedYMm === undefined || (Number.isFinite(block.yMm) && Math.abs(placedYMm - block.yMm) <= 0.001)) {
      return block;
    }
    return {
      ...block,
      yMm: placedYMm,
    };
  });

  return {
    blocks: adjusted,
    overflowedPage1: receiptOverflowed || anyShiftedOverflowed,
  };
}

/**
 * Defensively formats a payment method enum value for display without crashing on missing values.
 */
export function formatPaymentMethodLabel(method: unknown): string {
  if (typeof method !== 'string') {
    return '—';
  }
  const trimmed = method.trim();
  if (!trimmed) {
    return '—';
  }
  return trimmed.replace(/_/g, ' ');
}

/**
 * Resolves display decimals for receipt monetary values so persisted 4-decimal sub-cent amounts
 * are never silently rounded away, while standard 2-decimal amounts preserve company precision.
 */
export function resolveReceiptDisplayDecimals(
  amount: string | number | null | undefined,
  basePrecision = 2
): number {
  const safeBase =
    typeof basePrecision === 'number' && Number.isFinite(basePrecision)
      ? Math.max(0, Math.min(4, Math.floor(basePrecision)))
      : 2;

  if (amount === null || amount === undefined) {
    return safeBase;
  }

  const raw = typeof amount === 'number' ? (Number.isFinite(amount) ? String(amount) : '') : String(amount);
  const cleaned = raw.replace(/,/g, '').trim();
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx === -1) {
    return safeBase;
  }

  const fractionalPart = cleaned.slice(dotIdx + 1).replace(/[^0-9].*$/, '').replace(/0+$/, '');
  const significantDigits = Math.min(4, fractionalPart.length);
  return Math.max(safeBase, significantDigits);
}

export function buildExportFileName(
  doc: ExportableDocumentPayload,
  extension: 'pdf' | 'docx' | 'xlsx' | 'jpg' | 'png' | 'zip',
  isDraftPreview?: boolean
): string {
  const rawNumber =
    doc.type === 'QUOTATION'
      ? doc.data.quotationNumber
      : doc.type === 'INVOICE'
      ? doc.data.invoiceNumber
      : doc.data.receiptNumber;
  const fallback =
    doc.type === 'QUOTATION' ? 'Quotation' : doc.type === 'INVOICE' ? 'Invoice' : 'Receipt';
  const safeBase = (rawNumber || fallback)
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const effectiveDraft = isEffectiveDraftPreview(doc, isDraftPreview);
  const isVoidCommercial =
    !effectiveDraft &&
    ((doc.type === 'RECEIPT' && doc.data.status === 'VOID') ||
      (doc.type === 'INVOICE' && doc.data.status === 'VOID'));
  const suffix = effectiveDraft ? '-DRAFT-PREVIEW' : isVoidCommercial ? '-VOID' : '';
  return `${safeBase || fallback}${suffix}.${extension}`;
}

export function buildUnifiedExportFileName(
  doc: UnifiedExportableDocumentPayload,
  extension: 'pdf' | 'docx' | 'xlsx' | 'jpg' | 'png' | 'zip',
  isDraftPreview?: boolean
): string {
  if (doc.type === 'QUOTATION' || doc.type === 'INVOICE' || doc.type === 'RECEIPT') {
    return buildExportFileName(doc, extension, isDraftPreview);
  }
  const rawNumber = doc.data.voucherNumber;
  const fallback =
    doc.type === 'PAYMENT_VOUCHER'
      ? 'Payment-Voucher'
      : doc.type === 'CONTRA'
      ? 'Contra-Voucher'
      : 'Journal-Voucher';
  const safeBase = (rawNumber || fallback)
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const status = doc.data.status;
  const suffix =
    status === 'DRAFT'
      ? '-DRAFT'
      : status === 'REVERSED'
      ? '-REVERSED'
      : status === 'CANCELLED'
      ? '-CANCELLED'
      : '';
  return `${safeBase || fallback}${suffix}.${extension}`;
}

export type DocumentTableColumnKey = 'sn' | 'desc' | 'qty' | 'rate' | 'disc' | 'tax' | 'amt';

export interface DocumentTableColumnSpec {
  key: DocumentTableColumnKey;
  label: string;
  align: 'left' | 'right';
  percent: number;
  widthMm: number;
  cellPadXPt: number;
  cellPadXTwips: number;
}

/**
 * Shared line-item table column sizing contract across Preview, Print, PDF, DOCX, JPG, and PNG.
 * Allocates dedicated, non-overlapping widths for Discount, Tax (including detailed `(rate%)`),
 * and Amount columns with consistent horizontal cell padding.
 */
export function resolveDocumentTableColumns(
  layout: DocumentPrintLayoutConfig,
  tableWidthMm = 180
): DocumentTableColumnSpec[] {
  const safeTableWidthMm = Number.isFinite(tableWidthMm) && tableWidthMm > 0 ? tableWidthMm : 180;
  const formatColLabel = (
    key: 'serialNo' | 'serviceDescription' | 'qtyHours' | 'rate' | 'discount' | 'tax' | 'amount'
  ): string => {
    const lbl = getDocumentLabel(key, layout.language);
    return lbl.secondary ? `${lbl.primary} / ${lbl.secondary}` : lbl.primary;
  };

  const snPct = 5;
  const qtyPct = 8.5;
  const ratePct = 13.5;
  const discPct = layout.showDiscountColumn ? 13 : 0;
  const taxPct = layout.showTaxColumn
    ? layout.serviceLayout === 'detailed'
      ? 16.5
      : 13.5
    : 0;
  const amtPct = 16;
  const descPct = Math.max(24, roundMm2(100 - (snPct + qtyPct + ratePct + discPct + taxPct + amtPct)));

  const raw: Array<{ key: DocumentTableColumnKey; label: string; align: 'left' | 'right'; pct: number }> = [
    { key: 'sn', label: formatColLabel('serialNo'), align: 'left', pct: snPct },
    { key: 'desc', label: formatColLabel('serviceDescription'), align: 'left', pct: descPct },
    { key: 'qty', label: formatColLabel('qtyHours'), align: 'right', pct: qtyPct },
    { key: 'rate', label: formatColLabel('rate'), align: 'right', pct: ratePct },
  ];
  if (layout.showDiscountColumn) {
    raw.push({ key: 'disc', label: formatColLabel('discount'), align: 'right', pct: discPct });
  }
  if (layout.showTaxColumn) {
    raw.push({ key: 'tax', label: formatColLabel('tax'), align: 'right', pct: taxPct });
  }
  raw.push({ key: 'amt', label: formatColLabel('amount'), align: 'right', pct: amtPct });

  const sumPct = raw.reduce((acc, c) => acc + c.pct, 0) || 100;
  return raw.map((c) => {
    const percent = Math.round((c.pct / sumPct) * 10000) / 100;
    return {
      key: c.key,
      label: c.label,
      align: c.align,
      percent,
      widthMm: roundMm2((percent / 100) * safeTableWidthMm),
      cellPadXPt: 5,
      cellPadXTwips: 95,
    };
  });
}

export type IndependentTableColumnKey = 'date' | 'disc' | 'tax' | 'amt';

export interface ResolvedTableColumnValueChannel {
  key: TableColumnValueElementKey;
  columnKey: IndependentTableColumnKey;
  geometry: ResolvedVisualElementGeometry;
  /** True when the layout is in visual mode and this column-value element has saved coordinates. */
  hasIndependentGeometry: boolean;
  /** True when independently configured AND visible (should render at exact X/Y/W/H for every row). */
  renderIndependently: boolean;
  /** True when independently configured AND hidden (suppresses both inline and independent value text). */
  explicitlyHidden: boolean;
}

export interface ResolvedInvoiceTableColumnValues {
  date: ResolvedTableColumnValueChannel;
  disc: ResolvedTableColumnValueChannel;
  tax: ResolvedTableColumnValueChannel;
  amt: ResolvedTableColumnValueChannel;
  byKey: Record<TableColumnValueElementKey, ResolvedTableColumnValueChannel>;
  activeChannels: ResolvedTableColumnValueChannel[];
  /** Minimum per-row height (in mm) needed to prevent vertically stacked independent column values from colliding. */
  minRowHeightMm: number;
}

const COLUMN_VALUE_KEY_TO_COL: Record<TableColumnValueElementKey, IndependentTableColumnKey> = {
  tableDateValues: 'date',
  tableDiscountValues: 'disc',
  tableTaxValues: 'tax',
  tableAmountValues: 'amt',
};

/**
 * Resolves independent positioning, sizing, typography, and visibility for invoice table
 * Date, Discount, Tax, and Amount data values from the single authoritative geometry source.
 *
 * Legacy saved layouts that omit these keys report `hasIndependentGeometry: false`, preserving
 * normal inline table cell rendering for Discount, Tax, and Amount with zero regressions.
 */
export function resolveInvoiceTableColumnValues(
  layout: DocumentPrintLayoutConfig,
  existingGeo?: ResolvedDocumentVisualGeometry
): ResolvedInvoiceTableColumnValues {
  const docGeo = existingGeo ?? resolveDocumentVisualGeometry(layout);
  const useVisual = Boolean(layout.visualLayoutEnabled);

  const buildChannel = (key: TableColumnValueElementKey): ResolvedTableColumnValueChannel => {
    const geometry = docGeo.elements[key];
    const hasIndependentGeometry = useVisual && geometry.configured;
    const renderIndependently = hasIndependentGeometry && geometry.visible;
    const explicitlyHidden = hasIndependentGeometry && !geometry.visible;
    return {
      key,
      columnKey: COLUMN_VALUE_KEY_TO_COL[key],
      geometry,
      hasIndependentGeometry,
      renderIndependently,
      explicitlyHidden,
    };
  };

  const date = buildChannel('tableDateValues');
  const disc = buildChannel('tableDiscountValues');
  const tax = buildChannel('tableTaxValues');
  const amt = buildChannel('tableAmountValues');

  const byKey: Record<TableColumnValueElementKey, ResolvedTableColumnValueChannel> = {
    tableDateValues: date,
    tableDiscountValues: disc,
    tableTaxValues: tax,
    tableAmountValues: amt,
  };

  const activeChannels = TABLE_COLUMN_VALUE_ELEMENT_KEYS.map((k) => byKey[k]).filter(
    (c) => c.renderIndependently
  );

  const minRowHeightMm = activeChannels.reduce(
    (maxH, ch) => Math.max(maxH, Number.isFinite(ch.geometry.heightMm) ? ch.geometry.heightMm : 0),
    0
  );

  return {
    date,
    disc,
    tax,
    amt,
    byKey,
    activeChannels,
    minRowHeightMm: roundMm2(minRowHeightMm),
  };
}

/**
 * Resolves the formatted primary (and optional secondary, e.g. detailed tax rate) text
 * for an invoice/quotation line item's independent column data value.
 */
export function resolveTableColumnDataText(params: {
  columnKey: IndependentTableColumnKey;
  line: {
    discountAmount: string | number;
    taxAmount: string | number;
    taxRate: string | number;
    lineTotal: string | number;
    date?: string | null;
  };
  documentDateText: string;
  formatAmount: (v: unknown) => string;
  serviceLayout: DocumentPrintLayoutConfig['serviceLayout'];
}): { primary: string; secondary: string | null; combined: string } {
  const { columnKey, line, documentDateText, formatAmount, serviceLayout } = params;
  if (columnKey === 'date') {
    const val = (line.date && String(line.date).trim()) || documentDateText || '—';
    return { primary: val, secondary: null, combined: val };
  }
  if (columnKey === 'disc') {
    const val = formatAmount(line.discountAmount);
    return { primary: val, secondary: null, combined: val };
  }
  if (columnKey === 'tax') {
    const primary = formatAmount(line.taxAmount);
    const secondary =
      serviceLayout === 'detailed' ? `(${Number(line.taxRate ?? 0).toFixed(1)}%)` : null;
    return {
      primary,
      secondary,
      combined: secondary ? `${primary} ${secondary}` : primary,
    };
  }
  const val = formatAmount(line.lineTotal);
  return { primary: val, secondary: null, combined: val };
}

/**
 * Computes exact Y coordinate (in mm) for row `rowIndexOnPage` of an independent column value element.
 * - On Page 1 (`isFirstPage === true`): Row 0 is ALWAYS at exact saved `channel.geometry.yMm`,
 *   and row `i` is at `channel.geometry.yMm + rowDeltaFromFirstRowMm` (zero clamping, zero shifting).
 * - On Continuation Pages (`isFirstPage === false`): preserves the user's relative vertical offset
 *   from Page 1's first data row (`yMm - page1FirstRowBaseYMm`) when within table proximity,
 *   anchored cleanly to the continuation page's row top.
 */
export function resolveIndependentColumnRowYMm(params: {
  channelYMm: number;
  isFirstPage: boolean;
  rowTopMm: number;
  pageFirstRowBaseYMm: number;
  page1FirstRowBaseYMm: number;
}): number {
  const { channelYMm, isFirstPage, rowTopMm, pageFirstRowBaseYMm, page1FirstRowBaseYMm } = params;
  const rowDeltaMm = rowTopMm - pageFirstRowBaseYMm;
  if (isFirstPage) {
    return roundMm2(channelYMm + rowDeltaMm);
  }
  const relOffset = channelYMm - page1FirstRowBaseYMm;
  const appliedOffset = Math.abs(relOffset) <= 25 ? relOffset : 0;
  return roundMm2(rowTopMm + appliedOffset);
}


