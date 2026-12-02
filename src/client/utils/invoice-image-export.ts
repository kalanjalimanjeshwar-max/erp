/**
 * Lazy-loaded zero-dependency Canvas 2D exporter for JPG & PNG document downloads.
 * Supports A4/A5/Letter, Portrait/Landscape, Standard (150 DPI) / High (300 DPI) quality,
 * optional ORIGINAL/DUPLICATE copy labels, dynamic Discount/Tax columns, full visual-layout
 * visibility controls, measured text wrapping & pagination with zero footer overlap,
 * uploaded UPI Payment QR images (exact aspect ratio, never auto-generated), and automatic
 * multi-page pagination packaged into a ZIP archive.
 */

import {
  getEffectivePaperDimensionsMm,
  normalizeDocumentVisualElements,
  type TableColumnValueElementKey,
} from '../../shared/branding.ts';
import { formatMoney, normalizeCurrencyCode } from '../../shared/currency.ts';
import { getDocumentLabel, DocumentPrintLabelKey } from '../../shared/print-translations.ts';
import { formatDateTimeInTimezone, getEffectiveTimeZone } from '../../shared/timezone.ts';
import {
  BankDetailsPosition,
  DocumentLanguage,
  DocumentPrintLayoutConfig,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../../shared/types.ts';
import {
  buildExportFileName,
  DocumentExportContext,
  formatBankDetailsBlock,
  FormattedBankDetailsBlock,
  formatCompanyAddressLines,
  formatCopyLabelText,
  type IndependentTableColumnKey,
  isEffectiveDraftPreview,
  PostTableVisualBlockInput,
  PostTableVisualPlacementResult,
  resolveBankDetailsLayoutGeometry,
  ResolvedBankDetailsGeometry,
  ResolvedDocumentVisualGeometry,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  resolveDocumentEffectiveBranding,
  resolveDocumentTableColumns,
  resolveDocumentVisualGeometry,
  resolveIndependentColumnRowYMm,
  resolveInvoiceTableColumnValues,
  resolvePaymentQrLayoutGeometry,
  ResolvedPaymentQrGeometry,
  resolvePostTableVisualPlacement,
  resolvePrintableBankDetails,
  resolveTableColumnDataText,
  shouldDisplayPaymentQr,
} from '../../shared/export/document-branding.ts';
import { createZipArchive } from '../../shared/export/zip-writer.ts';

export type ImageExportFormat = 'jpg' | 'png';
export type ImageExportQuality = 'standard' | 'high';

export interface ImageExportOptions {
  format: ImageExportFormat;
  quality: ImageExportQuality;
}

export type ImageExportColumnKey = 'sn' | 'desc' | 'qty' | 'rate' | 'disc' | 'tax' | 'amt';

export interface ImageExportColumnSpec {
  key: ImageExportColumnKey;
  label: string;
  width: number;
  align: 'left' | 'right';
}

export interface ImageExportVisibility {
  showLogo: boolean;
  showCompanyName: boolean;
  showCompanyHeader: boolean;
  showDocumentTitle: boolean;
  showDocumentNumber: boolean;
  showCustomerDetails: boolean;
  showDates: boolean;
  showTableHeadings: boolean;
  showFinancialTotals: boolean;
  showTermsAndConditions: boolean;
  showSeal: boolean;
  showSignature: boolean;
  showSignatoryLabels: boolean;
  showSignatureBlock: boolean;
  showFooter: boolean;
}

export type BankDetailsFontWeight = '400' | '500' | '600' | '700';

export type TextMeasurerPt = (
  text: string,
  fontPt: number,
  boldOrWeight?: boolean | BankDetailsFontWeight
) => number;

export interface PlannedVisualElementPlacement {
  key: VisualElementKey;
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  align: 'left' | 'center' | 'right';
  visible: boolean;
}

export interface PlannedTableColumnValuePlacement {
  key: TableColumnValueElementKey;
  columnKey: IndependentTableColumnKey;
  rowIndex: number;
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
  align: 'left' | 'center' | 'right';
  fontSizePt: number;
  fontWeight: VisualTextFontWeight;
  fontFamily: VisualTextFontFamily;
  primaryText: string;
  secondaryText: string | null;
}

export interface PlannedImagePage<TLine = unknown> {
  pageNumber: number;
  totalPages: number;
  lines: TLine[];
  includeSummaryAndFooter: boolean;
  includeBankAndTotals: boolean;
  includeBankBottomRight: boolean;
  includeBankAboveTerms: boolean;
  includeBankBelowTerms: boolean;
  includeBankBelowSignature?: boolean;
  includeQrAboveTerms?: boolean;
  notesHeading: boolean;
  notesLines: string[];
  termsHeading: boolean;
  termsLines: string[];
  includeQrAndSignature: boolean;
  maxContentBottomPt: number;
  footerTopPt: number;
  visualMode?: boolean;
  tableXPt?: number;
  tableStartYPt?: number;
  tableWidthPt?: number;
  plannedElements?: PlannedVisualElementPlacement[];
  plannedColumnValues?: PlannedTableColumnValuePlacement[];
}

export interface ImagePagePlan<TLine = unknown> {
  widthMm: number;
  heightMm: number;
  dpi: number;
  widthPx: number;
  heightPx: number;
  effectiveShowQr: boolean;
  effectiveIsDraftPreview: boolean;
  qrReservedPt: number;
  qrStackedAboveSignature: boolean;
  qrGeometry: ResolvedPaymentQrGeometry;
  effectiveShowBankDetails: boolean;
  bankDetailsPosition: BankDetailsPosition | null;
  bankReservedPt: number;
  bankGeometry: ResolvedBankDetailsGeometry;
  visualGeometry?: ResolvedDocumentVisualGeometry;
  postTablePlacement?: PostTableVisualPlacementResult;
  visibility: ImageExportVisibility;
  columns: ImageExportColumnSpec[];
  pages: PlannedImagePage<TLine>[];
}

const MM_PER_INCH = 25.4;
const PT_PER_MM = 72 / MM_PER_INCH;

function mmToPt(mm: number): number {
  return mm * PT_PER_MM;
}

function mmToPx(mm: number, dpi: number): number {
  return Math.round((mm / MM_PER_INCH) * dpi);
}

function resolveCanvasFontFamily(family: VisualTextFontFamily): string {
  if (family === 'serif') {
    return `Georgia, 'Times New Roman', 'Noto Sans Kannada', serif`;
  }
  if (family === 'mono') {
    return `'JetBrains Mono', ui-monospace, Menlo, Consolas, 'Noto Sans Kannada', monospace`;
  }
  if (family === 'noto-kannada') {
    return `'Noto Sans Kannada', 'Plus Jakarta Sans', Arial, sans-serif`;
  }
  return `'Plus Jakarta Sans', 'Noto Sans Kannada', Arial, sans-serif`;
}

/**
 * Resolves a safe canvas Y position in pixels for custom visual `yMm` coordinates:
 * - Never applies Page-1 Designer absolute `yMm` onto continuation pages of multi-page documents.
 * - Never jumps downward past `footerTopPx - boxHPx - reservedBelowPx`, preventing Notes/Terms
 *   truncation and Footer/Signature overlap.
 */
export function computeSafeCanvasTargetY(params: {
  isSinglePage: boolean;
  currentYPx: number;
  targetYPx: number;
  boxHPx: number;
  footerTopPx: number;
  reservedBelowPx: number;
}): number {
  if (!params.isSinglePage) {
    return params.currentYPx;
  }
  const maxSafeY = params.footerTopPx - params.boxHPx - Math.max(0, params.reservedBelowPx);
  if (params.targetYPx >= params.currentYPx && maxSafeY >= params.currentYPx) {
    return Math.min(params.targetYPx, maxSafeY);
  }
  return params.currentYPx;
}

export interface ResolvedCanvasBankBoxGeometry {
  bankBoxWidth: number;
  bankBoxX: number;
  bankStandaloneWidth: number;
  bankBesideWidth: number;
  bankMinH: number;
  totalsWidth: number;
  totalsX: number;
}

export interface MeasuredBankDetailsBox {
  bodyPt: number;
  headPt: number;
  bodyWeight: BankDetailsFontWeight;
  align: 'left' | 'center' | 'right';
  headingLines: string[];
  wrappedBankLines: string[];
  headStep: number;
  rowStep: number;
  contentH: number;
  bankH: number;
}

/**
 * Shared Bank Details horizontal box geometry (X, nominal width, standalone width,
 * and clamped `beside-totals` width) used identically by BOTH `planImageExportPages()`
 * and `generateDocumentImageExport()` so line wrapping and vertical height cannot diverge.
 */
export function resolveCanvasBankBoxGeometry(params: {
  bankGeo: ResolvedBankDetailsGeometry;
  left: number;
  right: number;
  contentWidth: number;
  toUnitFromMm: (mmVal: number) => number;
  toUnitFromPt: (ptVal: number) => number;
}): ResolvedCanvasBankBoxGeometry {
  const { bankGeo, left, right, contentWidth, toUnitFromMm, toUnitFromPt } = params;
  const minW = toUnitFromPt(72);
  const gap = toUnitFromPt(8);
  const bankBoxWidth = bankGeo.useCustomVisualGeometry
    ? Math.min(contentWidth, Math.max(minW, toUnitFromMm(bankGeo.widthMm)))
    : contentWidth * 0.5;
  const bankBoxX = bankGeo.useCustomVisualGeometry
    ? Math.max(left, Math.min(right - bankBoxWidth, toUnitFromMm(bankGeo.xMm)))
    : left;
  const totalsWidth = contentWidth * 0.45;
  const totalsX = right - totalsWidth;
  const bankBesideWidth = bankGeo.useCustomVisualGeometry
    ? Math.min(bankBoxWidth, Math.max(minW, totalsX - bankBoxX - gap))
    : contentWidth * 0.5;
  const bankStandaloneWidth = bankGeo.useCustomVisualGeometry ? bankBoxWidth : contentWidth;
  const bankMinH = bankGeo.useCustomVisualGeometry ? toUnitFromMm(bankGeo.heightMm) : 0;

  return {
    bankBoxWidth,
    bankBoxX,
    bankStandaloneWidth,
    bankBesideWidth,
    bankMinH,
    totalsWidth,
    totalsX,
  };
}

/**
 * Shared Bank Details box measurement helper used by BOTH `planImageExportPages()` (in pt)
 * and `generateDocumentImageExport()` (in px). Applies the exact configured typography
 * (font size, font weight `'400' | '500' | '600' | '700'`, line height, alignment, padding,
 * and minimum box height) so planned reservations match actual rendered canvas output.
 */
export function measureBankDetailsBoxLayout(params: {
  block: FormattedBankDetailsBlock;
  boxWidth: number;
  bankGeo: ResolvedBankDetailsGeometry;
  bankMinH: number;
  toUnitFromPt: (ptVal: number) => number;
  wrapText: (
    text: string,
    maxWidth: number,
    fontPt: number,
    weight: BankDetailsFontWeight
  ) => string[];
}): MeasuredBankDetailsBox {
  const { block, boxWidth, bankGeo, bankMinH, toUnitFromPt, wrapText } = params;
  const innerW = Math.max(toUnitFromPt(48), boxWidth - toUnitFromPt(14));
  const bodyPt = bankGeo.useCustomVisualGeometry ? bankGeo.typography.fontSizePt : 8;
  const headPt = bankGeo.useCustomVisualGeometry ? Math.max(6.5, bodyPt - 0.5) : 7.5;
  const rawWeight = bankGeo.useCustomVisualGeometry ? bankGeo.typography.fontWeight : '400';
  const bodyWeight: BankDetailsFontWeight =
    rawWeight === '700' || rawWeight === '600' || rawWeight === '500' ? rawWeight : '400';
  const align = bankGeo.useCustomVisualGeometry ? bankGeo.align : 'left';

  const headingLines = wrapText(block.heading.toUpperCase(), innerW, headPt, '700');
  const wrappedBankLines = block.rows.flatMap((row) =>
    wrapText(`${row.label}: ${row.value}`, innerW, bodyPt, bodyWeight)
  );
  const headStep = toUnitFromPt(headPt + 3);
  const rowStep = toUnitFromPt(
    Math.max(
      10.5,
      bodyPt * (bankGeo.useCustomVisualGeometry ? bankGeo.typography.lineHeight : 1.35)
    )
  );
  const contentH =
    toUnitFromPt(12) +
    Math.max(1, headingLines.length) * headStep +
    wrappedBankLines.length * rowStep;
  const bankH = Math.max(bankMinH, contentH);

  return {
    bodyPt,
    headPt,
    bodyWeight,
    align,
    headingLines,
    wrappedBankLines,
    headStep,
    rowStep,
    contentH,
    bankH,
  };
}

function formatLabel(
  key: DocumentPrintLabelKey,
  lang: DocumentLanguage
): string {
  const entry = getDocumentLabel(key, lang);
  return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
}

/**
 * Conservative fallback text width estimator (in points) used when planning without a DOM Canvas
 * (e.g., deterministic unit tests in Node). Slightly overestimates wide/non-Latin glyphs so
 * planned pagination never clips or overflows into the footer.
 */
export function defaultMeasureTextPt(
  text: string,
  fontPt: number,
  boldOrWeight: boolean | BankDetailsFontWeight = false
): number {
  if (!text) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 32) {
      units += 0.3;
    } else if (code >= 0x0c80 && code <= 0x0cff) {
      // Kannada glyphs tend to be wider than Latin glyphs
      units += 0.72;
    } else if (code > 127) {
      units += 0.68;
    } else if (code >= 65 && code <= 90) {
      units += 0.64;
    } else if ('ilI1.,:;|!'.includes(text[i])) {
      units += 0.32;
    } else if ('mwMW'.includes(text[i])) {
      units += 0.8;
    } else {
      units += 0.56;
    }
  }
  const weightFactor =
    boldOrWeight === true || boldOrWeight === '700'
      ? 1.07
      : boldOrWeight === '600'
      ? 1.04
      : boldOrWeight === '500'
      ? 1.02
      : 1.0;
  return units * fontPt * weightFactor;
}

/**
 * Resolves effective element visibility flags for JPG/PNG export, combining standard
 * layout toggles with Visual Designer element visibility when `visualLayoutEnabled` is active.
 */
export function resolveImageExportVisibility(
  layout: DocumentPrintLayoutConfig
): ImageExportVisibility {
  const useVisual = Boolean(layout.visualLayoutEnabled);
  const docGeo = useVisual ? resolveDocumentVisualGeometry(layout) : null;
  const visual = docGeo ? docGeo.elements : null;
  const isVis = (key: VisualElementKey): boolean =>
    !useVisual || Boolean(visual && visual[key].configured && visual[key].visible);

  const showSeal = Boolean(layout.showSignatureSection && isVis('seal'));
  const showSignature = Boolean(layout.showSignatureSection && isVis('signature'));
  const showSignatoryLabels = Boolean(layout.showSignatureSection && isVis('signatoryLabels'));

  return {
    showLogo: Boolean(layout.showLogo && isVis('logo')),
    showCompanyName: Boolean(layout.showCompanyName && isVis('companyName')),
    showCompanyHeader: isVis('companyHeader'),
    showDocumentTitle: isVis('documentTitle'),
    showDocumentNumber: isVis('documentNumber'),
    showCustomerDetails: isVis('customerDetails'),
    showDates: isVis('dates'),
    showTableHeadings: isVis('tableHeadings'),
    showFinancialTotals: Boolean(layout.showTotalsSummary && isVis('financialTotals')),
    showTermsAndConditions: Boolean(layout.showTermsAndConditions && isVis('termsAndConditions')),
    showSeal,
    showSignature,
    showSignatoryLabels,
    showSignatureBlock: showSeal || showSignature || showSignatoryLabels,
    showFooter: isVis('footer'),
  };
}

/**
 * Builds the line-item table column definitions for Quotations/Invoices from the single
 * shared `resolveDocumentTableColumns` specification, normalizing widths to `contentWidth`
 * so Discount, Tax (including detailed `(rate%)`), and Amount never collide.
 */
export function resolveImageExportColumns(
  layout: DocumentPrintLayoutConfig,
  contentWidth: number
): ImageExportColumnSpec[] {
  const sharedCols = resolveDocumentTableColumns(layout, contentWidth / PT_PER_MM);
  return sharedCols.map((c) => ({
    key: c.key,
    label: c.label.toUpperCase(),
    width: (c.percent / 100) * contentWidth,
    align: c.align,
  }));
}

/**
 * Deterministic multi-line cell text wrapper for Canvas 2D table cells (numeric & text).
 * Guarantees every rendered line fits strictly within `maxInnerWidth` so adjacent
 * right-aligned columns (Discount, Tax, Amount) NEVER bleed into one another.
 */
export function layoutImageTableCellLines(
  primaryText: string,
  maxInnerWidth: number,
  measureFn: (s: string) => number,
  secondaryLine?: string
): string[] {
  const safeWidth = Math.max(12, maxInnerWidth);
  const lines = wrapTextByWidth(primaryText, safeWidth, measureFn);
  if (secondaryLine && secondaryLine.trim()) {
    lines.push(...wrapTextByWidth(secondaryLine.trim(), safeWidth, measureFn));
  }
  return lines.length > 0 ? lines : [''];
}

/**
 * Wraps multi-line text to fit within `maxWidthPt` using `measurePt`.
 * Safely breaks unbreakable long tokens (e.g., long URLs/codes) so no line overflows.
 */
export function wrapTextByWidth(
  text: string,
  maxWidthPt: number,
  measurePt: (s: string) => number
): string[] {
  const safeMax = Math.max(24, maxWidthPt);
  const paragraphs = String(text || '').split(/\r?\n/);
  const lines: string[] = [];

  const pushWrappedWord = (word: string): string => {
    if (measurePt(word) <= safeMax) return word;
    let chunk = '';
    for (let i = 0; i < word.length; i++) {
      const next = chunk + word[i];
      if (chunk && measurePt(next) > safeMax) {
        lines.push(chunk);
        chunk = word[i];
      } else {
        chunk = next;
      }
    }
    return chunk;
  };

  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let current = pushWrappedWord(words[0]);
    for (let i = 1; i < words.length; i++) {
      const next = `${current} ${words[i]}`;
      if (measurePt(next) <= safeMax) {
        current = next;
      } else {
        if (current) lines.push(current);
        current = pushWrappedWord(words[i]);
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function resolveQrSourceFromContext(
  context: DocumentExportContext,
  layout: DocumentPrintLayoutConfig,
  effectiveProfile: ReturnType<typeof resolveDocumentEffectiveBranding>['effectiveProfile']
): string {
  const url =
    layout.paymentQrUrl ||
    effectiveProfile?.documentBranding?.paymentQrUrl ||
    effectiveProfile?.paymentQrUrl ||
    effectiveProfile?.brandingAssets?.paymentQr?.url ||
    '';
  if (url) return url;
  if (context.brandingImages?.paymentQr && context.brandingImages.paymentQr.length > 0) {
    return 'buffer';
  }
  return '';
}

/**
 * Deterministically plans single-page or multi-page pagination geometry for JPG/PNG rendering
 * using real measured text heights (or conservative fallback measurements in Node tests).
 * Guarantees that every page satisfies `maxContentBottomPt <= footerTopPt` (zero footer overlap)
 * and reserves QR space strictly according to `shouldDisplayPaymentQr(...)`.
 */
export function planImageExportPages(
  context: DocumentExportContext,
  quality: ImageExportQuality = 'standard',
  options?: { measureTextPt?: TextMeasurerPt }
): ImagePagePlan {
  const {
    document: docPayload,
    layoutOverride,
    bankAccount,
    isDraftPreview,
    copyLabel,
    includePaymentQr,
  } = context;
  const effectiveDraftPreview = isEffectiveDraftPreview(docPayload, isDraftPreview);
  const { effectiveProfile, layout } = resolveDocumentEffectiveBranding(
    docPayload,
    context.companyProfile,
    layoutOverride,
    effectiveDraftPreview
  );

  const measurePt: TextMeasurerPt = options?.measureTextPt || defaultMeasureTextPt;
  const visibility = resolveImageExportVisibility(layout);

  const { widthMm, heightMm } = getEffectivePaperDimensionsMm(
    layout.paperSize,
    layout.orientation
  );
  const dpi = quality === 'high' ? 300 : 150;
  const widthPx = mmToPx(widthMm, dpi);
  const heightPx = mmToPx(heightMm, dpi);

  const pageWidthPt = mmToPt(widthMm);
  const pageHeightPt = mmToPt(heightMm);
  const leftPt = mmToPt(layout.margins.leftMm);
  const rightPt = pageWidthPt - mmToPt(layout.margins.rightMm);
  const topPt = mmToPt(layout.margins.topMm);
  const bottomPt = pageHeightPt - mmToPt(layout.margins.bottomMm);
  const contentWidthPt = Math.max(120, rightPt - leftPt);

  // Reserve clean separation above the footer separator line so content never touches or clips it
  const footerReservePt = visibility.showFooter ? 24 : 4;
  const footerTopPt = Math.max(topPt + 60, bottomPt - footerReservePt);

  const columns =
    docPayload.type === 'RECEIPT'
      ? []
      : resolveImageExportColumns(layout, contentWidthPt);
  const descColWidthPt =
    columns.find((c) => c.key === 'desc')?.width || contentWidthPt * 0.42;

  const companyName = effectiveProfile?.name || 'CoreERP Enterprise';
  const resolvedCopyLabel = formatCopyLabelText(copyLabel);
  const resolvedLogoUrl =
    effectiveProfile?.brandingAssets?.logo?.url || effectiveProfile?.logoUrl || '';
  const hasLogo = Boolean(
    visibility.showLogo &&
      (resolvedLogoUrl || (context.brandingImages?.logo && context.brandingImages.logo.length > 0))
  );
  const resolvedSealUrl =
    layout.sealUrl ||
    effectiveProfile?.documentBranding?.sealUrl ||
    effectiveProfile?.sealUrl ||
    effectiveProfile?.brandingAssets?.seal?.url ||
    '';
  const hasSeal = Boolean(
    visibility.showSeal &&
      (resolvedSealUrl || (context.brandingImages?.seal && context.brandingImages.seal.length > 0))
  );
  const resolvedSigUrl =
    layout.signatureUrl ||
    effectiveProfile?.documentBranding?.signatureUrl ||
    effectiveProfile?.signatureUrl ||
    effectiveProfile?.brandingAssets?.signature?.url ||
    '';
  const hasSigImage = Boolean(
    visibility.showSignature &&
      (resolvedSigUrl ||
        (context.brandingImages?.signature && context.brandingImages.signature.length > 0))
  );

  // Compute exact Page 1 header & party box height in points
  let page1StartY = topPt;
  if (layout.headerText || effectiveDraftPreview || resolvedCopyLabel) {
    page1StartY += 20;
  }

  const leftColW = contentWidthPt * 0.58;
  let leftHeaderY = page1StartY;
  if (hasLogo) {
    const logoH = layout.logoSize === 'sm' ? 28 : layout.logoSize === 'lg' ? 48 : 36;
    leftHeaderY += logoH + 5;
  }
  if (visibility.showCompanyName) {
    const nameLines = wrapTextByWidth(companyName, leftColW, (s) => measurePt(s, 14, true));
    leftHeaderY += Math.max(1, nameLines.length) * 17;
    if (effectiveProfile?.legalName && effectiveProfile.legalName !== companyName) {
      const legalLines = wrapTextByWidth(effectiveProfile.legalName, leftColW, (s) =>
        measurePt(s, 9, false)
      );
      leftHeaderY += Math.max(1, legalLines.length) * 12;
    }
  }
  if (visibility.showCompanyHeader) {
    if (layout.showCompanyContact) {
      for (const addrLine of formatCompanyAddressLines(effectiveProfile)) {
        const wrapped = wrapTextByWidth(addrLine, leftColW, (s) => measurePt(s, 8.5, false));
        leftHeaderY += Math.max(1, wrapped.length) * 11.5;
      }
      const contactLine = resolveCompanyContactParts(effectiveProfile).join('  •  ');
      if (contactLine) {
        const wrapped = wrapTextByWidth(contactLine, leftColW, (s) => measurePt(s, 8.5, false));
        leftHeaderY += Math.max(1, wrapped.length) * 11.5;
      }
    }
    const resolvedTaxId = resolveCompanyTaxId(effectiveProfile);
    if (layout.showCompanyTaxId && resolvedTaxId) {
      leftHeaderY += 12;
    }
  }

  let rightHeaderY = page1StartY;
  if (visibility.showDocumentTitle) {
    rightHeaderY += 20;
  }
  if (visibility.showDocumentNumber) {
    rightHeaderY += 14;
  }

  page1StartY = Math.max(leftHeaderY, rightHeaderY) + 16;

  // Party & Metadata boxes height (if either box is visible)
  if (visibility.showCustomerDetails || visibility.showDates) {
    const boxGap = 10;
    const boxW = (contentWidthPt - boxGap) / 2;
    let partyBoxH = 0;
    if (visibility.showCustomerDetails) {
      const partyLines: string[] = [docPayload.data.customerName || ''];
      if (docPayload.type !== 'RECEIPT') {
        if (layout.showCustomerAddress && docPayload.data.customerAddress) {
          partyLines.push(docPayload.data.customerAddress);
        }
        if (layout.showCustomerContact) {
          const cLine = [docPayload.data.customerEmail, docPayload.data.customerPhone]
            .filter(Boolean)
            .join(' • ');
          if (cLine) partyLines.push(cLine);
        }
        if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
          partyLines.push(`Tax ID: ${docPayload.data.customerTaxId}`);
        }
      }
      const wrappedParty = partyLines.flatMap((l) =>
        wrapTextByWidth(l, boxW - 14, (s) => measurePt(s, 8.5, false))
      );
      partyBoxH = 22 + Math.max(1, wrappedParty.length) * 11.5;
    }

    let metaBoxH = 0;
    if (visibility.showDates) {
      const metaRowCount =
        docPayload.type === 'RECEIPT'
          ? 4 + (docPayload.data.referenceNumber ? 1 : 0)
          : 4;
      metaBoxH = 16 + metaRowCount * 13;
    }

    page1StartY += Math.max(partyBoxH, metaBoxH) + 12;
  }

  const continuationStartY = topPt + 23;
  const tableHeaderH = visibility.showTableHeadings ? 20 : 0;
  const rowPadPt = layout.serviceLayout === 'compact' ? 4 : 6;

  // Measure every line / receipt allocation row height
  const allItems: unknown[] =
    docPayload.type === 'RECEIPT'
      ? Array.isArray(docPayload.data.allocations)
        ? docPayload.data.allocations
        : []
      : Array.isArray(docPayload.data.lines)
      ? docPayload.data.lines
      : [];

  const planRoundingPrecision = effectiveProfile?.roundingPrecision ?? 2;
  const docCurrencyForPlan = normalizeCurrencyCode(
    docPayload.data.currency || effectiveProfile?.currency,
    effectiveProfile?.currency || 'INR'
  );
  const fmtPlan = (v: unknown) =>
    formatMoney(Number(v ?? 0), docCurrencyForPlan, {
      decimals: planRoundingPrecision,
      displayMode: layout.currencyDisplayMode,
    });
  const measureInvoiceRowHeightPt = (
    line: {
      itemDescription?: string | null;
      quantity: unknown;
      unitPrice: unknown;
      discountAmount: unknown;
      taxAmount: unknown;
      taxRate: unknown;
      lineTotal: unknown;
    },
    colsForRow: ImageExportColumnSpec[]
  ): number => {
    let maxLines = 1;
    for (const col of colsForRow) {
      const innerW = Math.max(12, col.width - 10);
      let cellLines: string[];
      if (col.key === 'desc') {
        cellLines = wrapTextByWidth(line.itemDescription || '', innerW, (s) =>
          measurePt(s, 8.5, false)
        );
      } else if (col.key === 'qty') {
        cellLines = layoutImageTableCellLines(String(line.quantity), innerW, (s) =>
          measurePt(s, 8.5, false)
        );
      } else if (col.key === 'rate') {
        cellLines = layoutImageTableCellLines(fmtPlan(line.unitPrice), innerW, (s) =>
          measurePt(s, 8.5, false)
        );
      } else if (col.key === 'disc') {
        cellLines = layoutImageTableCellLines(fmtPlan(line.discountAmount), innerW, (s) =>
          measurePt(s, 8.5, false)
        );
      } else if (col.key === 'tax') {
        cellLines = layoutImageTableCellLines(
          fmtPlan(line.taxAmount),
          innerW,
          (s) => measurePt(s, 8.5, false),
          layout.serviceLayout === 'detailed'
            ? `(${Number(line.taxRate).toFixed(1)}%)`
            : undefined
        );
      } else if (col.key === 'amt') {
        cellLines = layoutImageTableCellLines(fmtPlan(line.lineTotal), innerW, (s) =>
          measurePt(s, 8.5, '600')
        );
      } else {
        cellLines = ['1'];
      }
      if (cellLines.length > maxLines) {
        maxLines = cellLines.length;
      }
    }
    return Math.max(18, maxLines * 11 + rowPadPt * 2);
  };

  const rowHeightsPt = allItems.map((rawItem) => {
    if (docPayload.type === 'RECEIPT') {
      return 20;
    }
    return measureInvoiceRowHeightPt(
      rawItem as (typeof docPayload.data.lines)[number],
      columns
    );
  });

  // Compute summary sub-blocks (Bank Details, Totals, Notes, Terms, QR + Signature)
  // When showBankDetails is OFF, bankBlock is null and zero height is reserved.
  const resolvedBankData = resolvePrintableBankDetails({
    document: docPayload,
    layout,
    companyBankDetails: context.companyBankDetails,
    bankAccount,
    isDraftPreview: effectiveDraftPreview,
  });
  const bankBlock = formatBankDetailsBlock(resolvedBankData, layout, layout.language);
  const bankGeo = resolveBankDetailsLayoutGeometry(layout);
  const bankBoxGeoPt = resolveCanvasBankBoxGeometry({
    bankGeo,
    left: leftPt,
    right: rightPt,
    contentWidth: contentWidthPt,
    toUnitFromMm: mmToPt,
    toUnitFromPt: (v) => v,
  });

  const measureBankBlockPt = (block: FormattedBankDetailsBlock, boxW: number): number =>
    measureBankDetailsBoxLayout({
      block,
      boxWidth: boxW,
      bankGeo,
      bankMinH: bankBoxGeoPt.bankMinH,
      toUnitFromPt: (v) => v,
      wrapText: (text, maxW, fontPt, weight) =>
        wrapTextByWidth(text, maxW, (s) => measurePt(s, fontPt, weight)),
    }).bankH;

  const bankPos = bankBlock ? bankBlock.position : null;
  const bankZone = bankBlock ? bankGeo.placementZone : null;
  const bankLeftH =
    bankBlock && bankZone === 'beside-totals'
      ? measureBankBlockPt(bankBlock, bankBoxGeoPt.bankBesideWidth)
      : 0;
  const bankBottomRightH =
    bankBlock && bankZone === 'below-totals'
      ? measureBankBlockPt(bankBlock, bankBoxGeoPt.bankBoxWidth) + 10
      : 0;
  const bankAboveTermsH =
    bankBlock && bankZone === 'above-terms'
      ? measureBankBlockPt(bankBlock, bankBoxGeoPt.bankStandaloneWidth) + 10
      : 0;
  const bankBelowTermsH =
    bankBlock && bankZone === 'below-terms'
      ? measureBankBlockPt(bankBlock, bankBoxGeoPt.bankStandaloneWidth) + 10
      : 0;
  const bankBelowSigH =
    bankBlock && bankZone === 'below-signature'
      ? measureBankBlockPt(bankBlock, bankBoxGeoPt.bankStandaloneWidth) + 10
      : 0;
  const bankReservedPt =
    bankLeftH + bankBottomRightH + bankAboveTermsH + bankBelowTermsH + bankBelowSigH;

  let totalsBoxH = 0;
  if (visibility.showFinancialTotals) {
    const totalRowCount =
      docPayload.type === 'RECEIPT'
        ? 3
        : 2 + (layout.showTaxBreakdown ? 1 : 0) + 1 + (docPayload.type === 'INVOICE' ? 2 : 0);
    totalsBoxH = 12 + totalRowCount * 14;
  }
  const bankAndTotalsH =
    Math.max(bankLeftH, totalsBoxH) > 0 ? Math.max(bankLeftH, totalsBoxH) + 12 : 0;

  const notesText = docPayload.data.notes?.trim() || '';
  const notesWrappedLines = notesText
    ? wrapTextByWidth(notesText, contentWidthPt, (s) => measurePt(s, 8, false))
    : [];

  const termsText =
    ((docPayload.type !== 'RECEIPT' ? docPayload.data.terms : null) || layout.defaultTermsText || '').trim();
  const termsWrappedLines =
    visibility.showTermsAndConditions && termsText
      ? wrapTextByWidth(termsText, contentWidthPt, (s) => measurePt(s, 8, false))
      : [];

  // QR visibility & space reservation strictly honors shouldDisplayPaymentQr(...)
  const qrGeo = resolvePaymentQrLayoutGeometry(layout);
  const qrSource = resolveQrSourceFromContext(context, layout, effectiveProfile);
  const effectiveShowQr = shouldDisplayPaymentQr({
    document: docPayload,
    layout,
    qrSource,
    includePaymentQrOverride: includePaymentQr,
    isDraftPreview: effectiveDraftPreview,
  });
  const qrWidthPt = mmToPt(qrGeo.widthMm);
  const qrHeightPt = mmToPt(qrGeo.heightMm);
  const qrBoxWPt = effectiveShowQr ? Math.min(contentWidthPt, Math.max(qrWidthPt + 12, 76)) : 0;
  const qrBoxH = effectiveShowQr ? qrHeightPt + 12 + 14 : 0;
  const qrAboveTermsH = effectiveShowQr && qrGeo.placementZone === 'above-terms' ? qrBoxH + 10 : 0;
  const qrPreferredXPt = qrGeo.useCustomVisualGeometry
    ? Math.max(leftPt, Math.min(rightPt - qrBoxWPt, mmToPt(qrGeo.xMm)))
    : qrGeo.derivedHorizontalPosition === 'left'
    ? leftPt
    : rightPt - qrBoxWPt;

  const sigTitle =
    layout.signatoryTitle || effectiveProfile?.documentBranding?.signatureTitle || '';
  let sigBlockH = 0;
  if (visibility.showSignatureBlock) {
    let sy = hasSigImage ? 33 : 24;
    if (visibility.showSignatoryLabels) {
      sy += 4 + 11 + (sigTitle ? 10 : 0);
    }
    sigBlockH = Math.max(sy, hasSeal ? 48 : 0);
  }

  const sigBoxWPt = 130;
  const sealReservePt = hasSeal && visibility.showSeal ? 56 : 0;
  const leftmostSigOrSealXPt = rightPt - sigBoxWPt - sealReservePt;
  const qrCollidesWithSigOrSeal =
    effectiveShowQr &&
    visibility.showSignatureBlock &&
    qrGeo.placementZone === 'beside-signature' &&
    qrPreferredXPt + qrBoxWPt + 8 > leftmostSigOrSealXPt;

  const qrInSigSection = effectiveShowQr && qrGeo.placementZone !== 'above-terms';
  const qrReservedPt = effectiveShowQr
    ? (qrGeo.placementZone === 'above-signature' || qrCollidesWithSigOrSeal) &&
      visibility.showSignatureBlock
      ? qrBoxH + 10
      : qrBoxH
    : 0;

  let qrAndSigBlockH = 0;
  if (qrInSigSection && visibility.showSignatureBlock) {
    qrAndSigBlockH =
      qrGeo.placementZone === 'beside-signature' && !qrCollidesWithSigOrSeal
        ? Math.max(qrBoxH, sigBlockH) + 8
        : qrBoxH + 10 + sigBlockH + 8;
  } else if (qrInSigSection) {
    qrAndSigBlockH = qrBoxH + 8;
  } else if (visibility.showSignatureBlock) {
    qrAndSigBlockH = sigBlockH + 8;
  }

  interface MutablePage {
    lines: unknown[];
    includeBankAndTotals: boolean;
    includeBankBottomRight: boolean;
    includeBankAboveTerms: boolean;
    includeBankBelowTerms: boolean;
    includeBankBelowSignature: boolean;
    includeQrAboveTerms: boolean;
    notesHeading: boolean;
    notesLines: string[];
    termsHeading: boolean;
    termsLines: string[];
    includeQrAndSignature: boolean;
    cursorPt: number;
  }

  const makePage = (isFirst: boolean): MutablePage => ({
    lines: [],
    includeBankAndTotals: false,
    includeBankBottomRight: false,
    includeBankAboveTerms: false,
    includeBankBelowTerms: false,
    includeBankBelowSignature: false,
    includeQrAboveTerms: false,
    notesHeading: false,
    notesLines: [],
    termsHeading: false,
    termsLines: [],
    includeQrAndSignature: false,
    cursorPt: isFirst ? page1StartY : continuationStartY,
  });

  const pages: MutablePage[] = [makePage(true)];
  let activePage = pages[0];

  // 1. Place table rows with exact measured heights
  if (allItems.length > 0) {
    // Ensure page 1 can fit table header + first row; otherwise break cleanly
    if (activePage.cursorPt + tableHeaderH + rowHeightsPt[0] > footerTopPt && pages.length === 1) {
      // If page 1 header is huge, move table to page 2 only when page 1 has meaningful content
      if (activePage.cursorPt > topPt + 40) {
        activePage = makePage(false);
        pages.push(activePage);
      }
    }

    let tableOpenOnPage = false;
    for (let i = 0; i < allItems.length; i++) {
      const rowH = rowHeightsPt[i];
      const neededH = (tableOpenOnPage ? 0 : tableHeaderH) + rowH;
      if (activePage.cursorPt + neededH > footerTopPt && (activePage.lines.length > 0 || pages.length > 1 || activePage.cursorPt > continuationStartY)) {
        // Close table spacing on previous page if it had rows
        if (activePage.lines.length > 0) {
          activePage.cursorPt = Math.min(footerTopPt, activePage.cursorPt + 8);
        }
        activePage = makePage(false);
        pages.push(activePage);
        tableOpenOnPage = false;
      }

      if (!tableOpenOnPage) {
        activePage.cursorPt += tableHeaderH;
        tableOpenOnPage = true;
      }
      activePage.lines.push(allItems[i]);
      activePage.cursorPt += rowH;
    }

    // Spacing after the table
    if (activePage.lines.length > 0) {
      activePage.cursorPt = Math.min(footerTopPt, activePage.cursorPt + 12);
    }
  }

  const ensureSpaceOrNewPage = (requiredPt: number) => {
    if (requiredPt <= 0) return;
    if (activePage.cursorPt + requiredPt > footerTopPt) {
      const pageHasContent =
        activePage.lines.length > 0 ||
        activePage.includeBankAndTotals ||
        activePage.includeBankBottomRight ||
        activePage.includeBankAboveTerms ||
        activePage.includeBankBelowTerms ||
        activePage.notesLines.length > 0 ||
        activePage.termsLines.length > 0 ||
        activePage.includeQrAndSignature ||
        pages.length === 1;
      if (pageHasContent && activePage.cursorPt > continuationStartY) {
        activePage = makePage(false);
        pages.push(activePage);
      }
    }
  };

  // 2. Place Bank Details (bottom-left) & Financial Totals
  if (bankAndTotalsH > 0) {
    ensureSpaceOrNewPage(bankAndTotalsH);
    activePage.includeBankAndTotals = true;
    activePage.cursorPt += bankAndTotalsH;
  }

  // 2b. Place Bank Details (bottom-right) directly beneath Totals
  if (bankBottomRightH > 0) {
    ensureSpaceOrNewPage(bankBottomRightH);
    activePage.includeBankBottomRight = true;
    activePage.cursorPt += bankBottomRightH;
  }

  // 2c. Place Bank Details (above-terms)
  if (bankAboveTermsH > 0) {
    ensureSpaceOrNewPage(bankAboveTermsH);
    activePage.includeBankAboveTerms = true;
    activePage.cursorPt += bankAboveTermsH;
  }

  // 2d. Place Payment QR (above-terms) if positioned above Terms in Designer
  if (qrAboveTermsH > 0) {
    ensureSpaceOrNewPage(qrAboveTermsH);
    activePage.includeQrAboveTerms = true;
    activePage.cursorPt += qrAboveTermsH;
  }

  // 3. Place Notes (paginating line-by-line if long)
  if (notesWrappedLines.length > 0) {
    const lineH = 10.5;
    let idx = 0;
    while (idx < notesWrappedLines.length) {
      const headingH = idx === 0 ? 10 : 10;
      if (activePage.cursorPt + headingH + lineH > footerTopPt) {
        activePage = makePage(false);
        pages.push(activePage);
      }
      activePage.notesHeading = true;
      activePage.cursorPt += headingH;
      while (idx < notesWrappedLines.length && activePage.cursorPt + lineH <= footerTopPt) {
        activePage.notesLines.push(notesWrappedLines[idx]);
        activePage.cursorPt += lineH;
        idx++;
      }
      if (idx >= notesWrappedLines.length) {
        activePage.cursorPt = Math.min(footerTopPt, activePage.cursorPt + 5);
      }
    }
  }

  // 4. Place Terms & Conditions (paginating line-by-line if long)
  if (termsWrappedLines.length > 0) {
    const lineH = 10.5;
    let idx = 0;
    while (idx < termsWrappedLines.length) {
      const headingH = 10;
      if (activePage.cursorPt + headingH + lineH > footerTopPt) {
        activePage = makePage(false);
        pages.push(activePage);
      }
      activePage.termsHeading = true;
      activePage.cursorPt += headingH;
      while (idx < termsWrappedLines.length && activePage.cursorPt + lineH <= footerTopPt) {
        activePage.termsLines.push(termsWrappedLines[idx]);
        activePage.cursorPt += lineH;
        idx++;
      }
      if (idx >= termsWrappedLines.length) {
        activePage.cursorPt = Math.min(footerTopPt, activePage.cursorPt + 8);
      }
    }
  }

  // 4b. Place Bank Details (below-terms) above Payment QR & Signature
  if (bankBelowTermsH > 0) {
    ensureSpaceOrNewPage(bankBelowTermsH);
    activePage.includeBankBelowTerms = true;
    activePage.cursorPt += bankBelowTermsH;
  }

  // 5. Place Payment QR & Signature/Seal Block
  if (qrAndSigBlockH > 0) {
    ensureSpaceOrNewPage(qrAndSigBlockH);
    activePage.includeQrAndSignature = true;
    activePage.cursorPt += qrAndSigBlockH;
  }

  // 6. Place Bank Details (below-signature) if positioned below Signature in Designer
  if (bankBelowSigH > 0) {
    ensureSpaceOrNewPage(bankBelowSigH);
    activePage.includeBankBelowSignature = true;
    activePage.cursorPt += bankBelowSigH;
  }

  const useVisual = Boolean(layout.visualLayoutEnabled);
  const docVisualGeo = useVisual ? resolveDocumentVisualGeometry(layout) : undefined;

  if (useVisual && docVisualGeo) {
    const els = docVisualGeo.elements;
    const visualTableGeo = els.tableHeadings;
    const hasConfiguredTable = visualTableGeo.configured;
    const visualTableXPt = hasConfiguredTable ? visualTableGeo.xPt : leftPt;
    const visualTableWidthPt = hasConfiguredTable ? visualTableGeo.widthPt : contentWidthPt;
    const visualColumns =
      docPayload.type === 'RECEIPT' || !hasConfiguredTable
        ? []
        : resolveImageExportColumns(layout, visualTableWidthPt);

    // ZERO CLAMPING: Footer renders at exact saved Y coordinate when configured & visible.
    const visualFooterGeo = els.footer;
    const hasConfiguredFooter = visualFooterGeo.configured && visibility.showFooter;
    const resolvedVisualFooterYPt = hasConfiguredFooter ? visualFooterGeo.yPt : bottomPt;
    // Pagination boundary ONLY governs when overflowing line-item rows break to Page 2.
    const visualFooterTopPt = hasConfiguredFooter
      ? Math.max(topPt + 60, Math.min(bottomPt - 4, resolvedVisualFooterYPt - 6))
      : Math.max(topPt + 60, bottomPt - 4);

    // Build exact Page-1 header/metadata visual placements (ZERO defaults, ZERO clamping, ZERO shifting)
    const page1HeaderPlacements: PlannedVisualElementPlacement[] = [];
    const registerExactPlacement = (key: VisualElementKey) => {
      const el = els[key];
      if (!el.configured || !el.visible) return;
      page1HeaderPlacements.push({
        key,
        xPt: el.xPt,
        yPt: el.yPt,
        widthPt: el.widthPt,
        heightPt: el.heightPt,
        align: el.align,
        visible: true,
      });
    };

    if (hasLogo && els.logo.configured) {
      registerExactPlacement('logo');
    }
    if (visibility.showCompanyName && els.companyName.configured) {
      registerExactPlacement('companyName');
    }
    if (visibility.showCompanyHeader && els.companyHeader.configured) {
      registerExactPlacement('companyHeader');
    }
    if (visibility.showDocumentTitle && els.documentTitle.configured) {
      registerExactPlacement('documentTitle');
    }
    if (visibility.showDocumentNumber && els.documentNumber.configured) {
      registerExactPlacement('documentNumber');
    }
    if (visibility.showCustomerDetails && els.customerDetails.configured) {
      registerExactPlacement('customerDetails');
    }
    if (visibility.showDates && els.dates.configured) {
      registerExactPlacement('dates');
    }

    // ZERO AUTOMATIC REPOSITIONING: Table ALWAYS starts at exact saved tableHeadings.yPt on Page 1.
    const visualPage1TableStartYPt = hasConfiguredTable ? visualTableGeo.yPt : topPt;
    const tableColValues = resolveInvoiceTableColumnValues(layout, docVisualGeo);
    const minIndepRowHPt =
      tableColValues.minRowHeightMm > 0 ? mmToPt(tableColValues.minRowHeightMm) : 0;
    const documentDateForColumn =
      docPayload.type === 'INVOICE'
        ? docPayload.data.invoiceDate
        : docPayload.type === 'QUOTATION'
        ? docPayload.data.quotationDate
        : docPayload.data.receiptDate;

    const visualRowHeightsPt = allItems.map((rawItem) => {
      if (docPayload.type === 'RECEIPT') {
        return 20;
      }
      const baseH = measureInvoiceRowHeightPt(
        rawItem as (typeof docPayload.data.lines)[number],
        visualColumns
      );
      return Math.max(baseH, minIndepRowHPt);
    });

    interface VisualMutablePage {
      lines: unknown[];
      tableStartYPt: number;
      includeBankAndTotals: boolean;
      includeBankBottomRight: boolean;
      includeBankAboveTerms: boolean;
      includeBankBelowTerms: boolean;
      includeBankBelowSignature: boolean;
      includeQrAboveTerms: boolean;
      notesHeading: boolean;
      notesLines: string[];
      termsHeading: boolean;
      termsLines: string[];
      includeQrAndSignature: boolean;
      cursorPt: number;
      plannedElements: PlannedVisualElementPlacement[];
      plannedColumnValues: PlannedTableColumnValuePlacement[];
    }

    const makeVisualPage = (isFirst: boolean): VisualMutablePage => ({
      lines: [],
      tableStartYPt: isFirst ? visualPage1TableStartYPt : continuationStartY,
      includeBankAndTotals: false,
      includeBankBottomRight: false,
      includeBankAboveTerms: false,
      includeBankBelowTerms: false,
      includeBankBelowSignature: false,
      includeQrAboveTerms: false,
      notesHeading: false,
      notesLines: [],
      termsHeading: false,
      termsLines: [],
      includeQrAndSignature: false,
      cursorPt: isFirst ? visualPage1TableStartYPt : continuationStartY,
      plannedElements: isFirst ? [...page1HeaderPlacements] : [],
      plannedColumnValues: [],
    });

    const vPages: VisualMutablePage[] = [makeVisualPage(true)];
    let vActive = vPages[0];
    const ptToMm = (valPt: number) => (valPt * 25.4) / 72;

    // Paginate line items / receipt allocations starting at exact tableHeadings Y (only when configured)
    if (hasConfiguredTable && allItems.length > 0) {
      let tableOpen = false;
      let page1FirstRowBaseYPt: number | null = null;
      let pageFirstRowBaseYPt: number | null = null;
      const registeredColElementOnPage1 = new Set<TableColumnValueElementKey>();

      for (let i = 0; i < allItems.length; i++) {
        const rowH = visualRowHeightsPt[i];
        const neededH = (tableOpen ? 0 : tableHeaderH) + rowH;
        if (
          vActive.cursorPt + neededH > visualFooterTopPt &&
          vActive.lines.length > 0
        ) {
          vActive.cursorPt = Math.min(visualFooterTopPt, vActive.cursorPt + 8);
          vActive = makeVisualPage(false);
          vPages.push(vActive);
          tableOpen = false;
          pageFirstRowBaseYPt = null;
        }
        if (!tableOpen) {
          vActive.tableStartYPt = vActive.cursorPt;
          vActive.plannedElements.push({
            key: 'tableHeadings',
            xPt: visualTableXPt,
            yPt: vActive.cursorPt,
            widthPt: visualTableWidthPt,
            heightPt: visualTableGeo.heightPt,
            align: visualTableGeo.align,
            visible: visibility.showTableHeadings,
          });
          vActive.cursorPt += tableHeaderH;
          tableOpen = true;
        }
        const rowTopPt = vActive.cursorPt;
        const isPage1Now = vPages.length === 1;
        if (pageFirstRowBaseYPt === null) {
          pageFirstRowBaseYPt = rowTopPt;
          if (isPage1Now && page1FirstRowBaseYPt === null) {
            page1FirstRowBaseYPt = rowTopPt;
          }
        }
        if (docPayload.type !== 'RECEIPT' && tableColValues.activeChannels.length > 0) {
          const lineItem = allItems[i] as (typeof docPayload.data.lines)[number];
          for (const channel of tableColValues.activeChannels) {
            const el = channel.geometry;
            const rowYMm = resolveIndependentColumnRowYMm({
              channelYMm: el.yMm,
              isFirstPage: isPage1Now,
              rowTopMm: ptToMm(rowTopPt),
              pageFirstRowBaseYMm: ptToMm(pageFirstRowBaseYPt),
              page1FirstRowBaseYMm: ptToMm(page1FirstRowBaseYPt ?? pageFirstRowBaseYPt),
            });
            const colVal = resolveTableColumnDataText({
              columnKey: channel.columnKey,
              line: lineItem,
              documentDateText: documentDateForColumn,
              formatAmount: fmtPlan,
              serviceLayout: layout.serviceLayout,
            });
            vActive.plannedColumnValues.push({
              key: channel.key,
              columnKey: channel.columnKey,
              rowIndex: i,
              xPt: el.xPt,
              yPt: mmToPt(rowYMm),
              widthPt: el.widthPt,
              heightPt: el.heightPt,
              align: el.typography.align,
              fontSizePt: el.typography.fontSizePt,
              fontWeight: el.typography.fontWeight,
              fontFamily: el.typography.fontFamily,
              primaryText: colVal.primary,
              secondaryText: colVal.secondary,
            });
            if (isPage1Now && !registeredColElementOnPage1.has(channel.key)) {
              registeredColElementOnPage1.add(channel.key);
              vActive.plannedElements.push({
                key: channel.key,
                xPt: el.xPt,
                yPt: el.yPt,
                widthPt: el.widthPt,
                heightPt: el.heightPt,
                align: el.align,
                visible: true,
              });
            }
          }
        }
        vActive.lines.push(allItems[i]);
        vActive.cursorPt += rowH;
      }
      if (vActive.lines.length > 0) {
        vActive.cursorPt = Math.min(visualFooterTopPt, vActive.cursorPt + 10);
      }
    } else if (hasConfiguredTable) {
      // Even with 0 lines, record exact configured tableHeadings position on Page 1
      vActive.plannedElements.push({
        key: 'tableHeadings',
        xPt: visualTableXPt,
        yPt: vActive.tableStartYPt,
        widthPt: visualTableWidthPt,
        heightPt: visualTableGeo.heightPt,
        align: visualTableGeo.align,
        visible: visibility.showTableHeadings,
      });
    }

    // Measure post-table blocks strictly from exact saved Designer geometry (ZERO defaults, ZERO clamping, ZERO inflation)
    const totalsGeo = els.financialTotals;
    const hasConfiguredTotals = totalsGeo.configured && visibility.showFinancialTotals;
    const visualTotalsHPt = hasConfiguredTotals ? Math.max(totalsGeo.heightPt, totalsBoxH) : 0;

    const hasConfiguredBank = Boolean(bankBlock && els.bankDetails.configured && els.bankDetails.visible);
    const visualBankSavedWPt = hasConfiguredBank ? els.bankDetails.widthPt : 0;
    const visualBankHPt =
      hasConfiguredBank && bankBlock ? measureBankBlockPt(bankBlock, visualBankSavedWPt) : 0;

    const termsGeo = els.termsAndConditions;
    const hasConfiguredTermsEl = termsGeo.configured && termsGeo.visible;
    const termsBodyPt = termsGeo.typography.fontSizePt;
    const termsWeight = termsGeo.typography.fontWeight;
    const termsLineStepPt = Math.max(10.5, termsBodyPt * termsGeo.typography.lineHeight);
    const vNotesWrapped =
      hasConfiguredTermsEl && notesText
        ? wrapTextByWidth(notesText, Math.max(40, termsGeo.widthPt), (s) =>
            measurePt(s, termsBodyPt, termsWeight)
          )
        : [];
    const vTermsWrapped =
      hasConfiguredTermsEl && visibility.showTermsAndConditions && termsText
        ? wrapTextByWidth(termsText, Math.max(40, termsGeo.widthPt), (s) =>
            measurePt(s, termsBodyPt, termsWeight)
          )
        : [];
    const hasVisualTermsOrNotes =
      hasConfiguredTermsEl && (vNotesWrapped.length > 0 || vTermsWrapped.length > 0);
    const visualTermsHPt = hasVisualTermsOrNotes
      ? Math.max(
          termsGeo.heightPt,
          (vNotesWrapped.length > 0 ? 11 + vNotesWrapped.length * termsLineStepPt + 5 : 0) +
            (vTermsWrapped.length > 0 ? 11 + vTermsWrapped.length * termsLineStepPt + 6 : 0)
        )
      : 0;

    // ZERO QR BOX INFLATION / ZERO X-CLAMPING: Payment QR renders strictly inside saved els.paymentQr bounds
    const hasConfiguredQr = Boolean(
      effectiveShowQr && els.paymentQr.configured && els.paymentQr.visible
    );
    const visualQrBoxWPt = hasConfiguredQr ? els.paymentQr.widthPt : 0;
    const visualQrBoxHPt = hasConfiguredQr ? els.paymentQr.heightPt : 0;
    const hasConfiguredSeal = Boolean(hasSeal && els.seal.configured && els.seal.visible);
    const hasConfiguredSigImage = Boolean(
      hasSigImage && els.signature.configured && els.signature.visible
    );
    const hasConfiguredSigLabel = Boolean(
      visibility.showSignatoryLabels &&
        els.signatoryLabels.configured &&
        els.signatoryLabels.visible
    );
    const visualSealHPt = hasConfiguredSeal ? els.seal.heightPt : 0;
    const visualSigImgHPt = hasConfiguredSigImage ? els.signature.heightPt : 0;
    const visualSigLabelHPt = hasConfiguredSigLabel
      ? Math.max(
          els.signatoryLabels.heightPt,
          10 +
            Math.max(
              11,
              els.signatoryLabels.typography.fontSizePt *
                els.signatoryLabels.typography.lineHeight
            ) +
            (sigTitle ? 10 : 0)
        )
      : 0;

    const postInputs: PostTableVisualBlockInput[] = [];
    if (hasConfiguredTotals) {
      postInputs.push({
        key: 'financialTotals',
        xMm: totalsGeo.xMm,
        yMm: totalsGeo.yMm,
        widthMm: totalsGeo.widthMm,
        heightMm: visualTotalsHPt / PT_PER_MM,
      });
    }
    if (hasConfiguredBank) {
      postInputs.push({
        key: 'bankDetails',
        xMm: els.bankDetails.xMm,
        yMm: els.bankDetails.yMm,
        widthMm: els.bankDetails.widthMm,
        heightMm: visualBankHPt / PT_PER_MM,
      });
    }
    if (hasVisualTermsOrNotes) {
      postInputs.push({
        key: 'termsAndConditions',
        xMm: termsGeo.xMm,
        yMm: termsGeo.yMm,
        widthMm: termsGeo.widthMm,
        heightMm: visualTermsHPt / PT_PER_MM,
      });
    }
    if (hasConfiguredQr) {
      postInputs.push({
        key: 'paymentQr',
        xMm: els.paymentQr.xMm,
        yMm: els.paymentQr.yMm,
        widthMm: els.paymentQr.widthMm,
        heightMm: els.paymentQr.heightMm,
      });
    }
    if (hasConfiguredSeal) {
      postInputs.push({
        key: 'seal',
        xMm: els.seal.xMm,
        yMm: els.seal.yMm,
        widthMm: els.seal.widthMm,
        heightMm: els.seal.heightMm,
      });
    }
    if (hasConfiguredSigImage) {
      postInputs.push({
        key: 'signature',
        xMm: els.signature.xMm,
        yMm: els.signature.yMm,
        widthMm: els.signature.widthMm,
        heightMm: els.signature.heightMm,
      });
    }
    if (hasConfiguredSigLabel) {
      postInputs.push({
        key: 'signatoryLabels',
        xMm: els.signatoryLabels.xMm,
        yMm: els.signatoryLabels.yMm,
        widthMm: els.signatoryLabels.widthMm,
        heightMm: els.signatoryLabels.heightMm,
      });
    }

    const tableSpilledToContinuationPage = vPages.length > 1;
    const visualPostPlacement: PostTableVisualPlacementResult | undefined =
      postInputs.length > 0
        ? resolvePostTableVisualPlacement({
            blocks: postInputs,
            tableBottomMm: vActive.cursorPt / PT_PER_MM,
            footerTopLimitMm: visualFooterTopPt / PT_PER_MM,
            continuationStartYMm: continuationStartY / PT_PER_MM,
            tableSpilledToContinuationPage,
          })
        : undefined;
    const placedBankBlock = visualPostPlacement?.blocks.find((b) => b.key === 'bankDetails');
    const resolvedBankPlacedWPt = hasConfiguredBank ? els.bankDetails.widthPt : 0;
    const resolvedBankPlacedHPt = hasConfiguredBank ? visualBankHPt : 0;

    let placedOnPage1Exactly = false;
    if (!tableSpilledToContinuationPage && visualPostPlacement && visualPostPlacement.fitsOnCurrentPage) {
      placedOnPage1Exactly = true;
      let maxBottom = vActive.cursorPt;
      for (const b of visualPostPlacement.blocks) {
        const el = els[b.key];
        // EXACT SAVED COORDINATES & DIMENSIONS — ZERO CLAMPING, ZERO SHIFTING, ZERO INFLATION
        const xPt = el.xPt;
        const yPt = el.yPt;
        const wPt = el.widthPt;
        const hPt = el.heightPt;
        vActive.plannedElements.push({
          key: b.key,
          xPt,
          yPt,
          widthPt: wPt,
          heightPt: hPt,
          align: el.align,
          visible: true,
        });
        maxBottom = Math.max(maxBottom, yPt + hPt);
        if (b.key === 'financialTotals') {
          vActive.includeBankAndTotals = true;
        } else if (b.key === 'bankDetails') {
          if (bankZone === 'beside-totals') vActive.includeBankAndTotals = true;
          else if (bankZone === 'below-totals') vActive.includeBankBottomRight = true;
          else if (bankZone === 'above-terms') vActive.includeBankAboveTerms = true;
          else if (bankZone === 'below-terms') vActive.includeBankBelowTerms = true;
          else if (bankZone === 'below-signature') vActive.includeBankBelowSignature = true;
        } else if (b.key === 'paymentQr') {
          if (qrGeo.placementZone === 'above-terms') vActive.includeQrAboveTerms = true;
          else vActive.includeQrAndSignature = true;
        } else if (b.key === 'termsAndConditions') {
          if (vNotesWrapped.length > 0) {
            vActive.notesHeading = true;
            vActive.notesLines = [...vNotesWrapped];
          }
          if (vTermsWrapped.length > 0) {
            vActive.termsHeading = true;
            vActive.termsLines = [...vTermsWrapped];
          }
        } else if (b.key === 'seal' || b.key === 'signature' || b.key === 'signatoryLabels') {
          vActive.includeQrAndSignature = true;
        }
      }
      vActive.cursorPt = Math.min(visualFooterTopPt, maxBottom);
    }

    if (!placedOnPage1Exactly && postInputs.length > 0) {
      // Multi-page continuation placement using shared continuationBlocks ordering & horizontal geometry:
      // NEVER apply Page-1 yMm to Page 2+; preserve placedXMm, placedWidthMm, align & typography
      const continuationBlocks = visualPostPlacement?.continuationBlocks || [];
      const continuationByKey = new Map(continuationBlocks.map((b) => [b.key, b]));
      const ensureVisualSpace = (reqPt: number) => {
        if (reqPt <= 0) return;
        if (vActive.cursorPt + reqPt > visualFooterTopPt && vActive.cursorPt > continuationStartY) {
          vActive = makeVisualPage(false);
          vPages.push(vActive);
        }
      };

      type FlowItem = {
        sortYMm: number;
        kind: 'bank-and-totals' | 'single' | 'terms-paginated' | 'sig-cluster';
        key?: VisualElementKey;
      };
      const flowItems: FlowItem[] = [];
      const handled = new Set<VisualElementKey>();

      const bankAndTotalsShareRow = Boolean(
        bankBlock &&
          visibility.showFinancialTotals &&
          placedBankBlock &&
          Math.abs(els.bankDetails.yMm - totalsGeo.yMm) <= 12 &&
          (placedBankBlock.placedXMm + placedBankBlock.placedWidthMm <= totalsGeo.xMm + 0.5 ||
            totalsGeo.xMm + totalsGeo.widthMm <= placedBankBlock.placedXMm + 0.5)
      );

      if (bankAndTotalsShareRow && bankBlock && visibility.showFinancialTotals) {
        flowItems.push({
          sortYMm: Math.min(els.bankDetails.yMm, totalsGeo.yMm),
          kind: 'bank-and-totals',
        });
        handled.add('bankDetails');
        handled.add('financialTotals');
      }

      // Group seal/signature/signatoryLabels when they occupy the same signature cluster
      const sigKeys: VisualElementKey[] = [];
      if (hasSeal) sigKeys.push('seal');
      if (hasSigImage) sigKeys.push('signature');
      if (visibility.showSignatoryLabels) sigKeys.push('signatoryLabels');
      if (sigKeys.length > 0) {
        const minSigYMm = Math.min(...sigKeys.map((k) => els[k].yMm));
        const maxSigYMm = Math.max(...sigKeys.map((k) => els[k].yMm));
        if (maxSigYMm - minSigYMm <= 40) {
          flowItems.push({ sortYMm: minSigYMm, kind: 'sig-cluster' });
          sigKeys.forEach((k) => handled.add(k));
        }
      }

      const orderedKeys =
        continuationBlocks.length > 0
          ? continuationBlocks.map((b) => b.key)
          : postInputs.map((b) => b.key);

      for (const key of orderedKeys) {
        if (handled.has(key)) continue;
        if (key === 'termsAndConditions') {
          flowItems.push({ sortYMm: els.termsAndConditions.yMm, kind: 'terms-paginated' });
        } else {
          flowItems.push({ sortYMm: els[key].yMm, kind: 'single', key });
        }
      }
      flowItems.sort((a, b) => a.sortYMm - b.sortYMm);

      for (const item of flowItems) {
        if (item.kind === 'bank-and-totals' && bankBlock) {
          const contBank = continuationByKey.get('bankDetails');
          const contTotals = continuationByKey.get('financialTotals');
          const rowH = Math.max(resolvedBankPlacedHPt, visualTotalsHPt);
          ensureVisualSpace(rowH + 10);
          const rowY = vActive.cursorPt;
          vActive.includeBankAndTotals = true;
          vActive.plannedElements.push({
            key: 'bankDetails',
            xPt: contBank ? mmToPt(contBank.placedXMm) : els.bankDetails.xPt,
            yPt: rowY,
            widthPt: resolvedBankPlacedWPt,
            heightPt: resolvedBankPlacedHPt,
            align: els.bankDetails.align,
            visible: true,
          });
          vActive.plannedElements.push({
            key: 'financialTotals',
            xPt: contTotals ? mmToPt(contTotals.placedXMm) : totalsGeo.xPt,
            yPt: rowY,
            widthPt: contTotals ? mmToPt(contTotals.placedWidthMm) : totalsGeo.widthPt,
            heightPt: visualTotalsHPt,
            align: totalsGeo.align,
            visible: true,
          });
          vActive.cursorPt = Math.min(visualFooterTopPt, rowY + rowH + 10);
        } else if (item.kind === 'terms-paginated') {
          // Paginate notes & terms line-by-line strictly within termsGeo.widthPt and above visualFooterTopPt
          if (vNotesWrapped.length > 0) {
            let idx = 0;
            while (idx < vNotesWrapped.length) {
              const headingH = 11;
              if (vActive.cursorPt + headingH + termsLineStepPt > visualFooterTopPt) {
                vActive = makeVisualPage(false);
                vPages.push(vActive);
              }
              const startY = vActive.cursorPt;
              vActive.notesHeading = true;
              vActive.cursorPt += headingH;
              const pageNotes: string[] = [];
              while (idx < vNotesWrapped.length && vActive.cursorPt + termsLineStepPt <= visualFooterTopPt) {
                pageNotes.push(vNotesWrapped[idx]);
                vActive.notesLines.push(vNotesWrapped[idx]);
                vActive.cursorPt += termsLineStepPt;
                idx++;
              }
              vActive.plannedElements.push({
                key: 'termsAndConditions',
                xPt: termsGeo.xPt,
                yPt: startY,
                widthPt: termsGeo.widthPt,
                heightPt: Math.max(12, vActive.cursorPt - startY),
                align: termsGeo.align,
                visible: true,
              });
              if (idx >= vNotesWrapped.length) {
                vActive.cursorPt = Math.min(visualFooterTopPt, vActive.cursorPt + 5);
              }
            }
          }
          if (vTermsWrapped.length > 0) {
            let idx = 0;
            while (idx < vTermsWrapped.length) {
              const headingH = 11;
              if (vActive.cursorPt + headingH + termsLineStepPt > visualFooterTopPt) {
                vActive = makeVisualPage(false);
                vPages.push(vActive);
              }
              const startY = vActive.cursorPt;
              vActive.termsHeading = true;
              vActive.cursorPt += headingH;
              while (idx < vTermsWrapped.length && vActive.cursorPt + termsLineStepPt <= visualFooterTopPt) {
                vActive.termsLines.push(vTermsWrapped[idx]);
                vActive.cursorPt += termsLineStepPt;
                idx++;
              }
              const existingTermsPlacement = vActive.plannedElements.find(
                (pe) => pe.key === 'termsAndConditions'
              );
              if (existingTermsPlacement) {
                existingTermsPlacement.heightPt = Math.max(
                  existingTermsPlacement.heightPt,
                  vActive.cursorPt - existingTermsPlacement.yPt
                );
              } else {
                vActive.plannedElements.push({
                  key: 'termsAndConditions',
                  xPt: termsGeo.xPt,
                  yPt: startY,
                  widthPt: termsGeo.widthPt,
                  heightPt: Math.max(12, vActive.cursorPt - startY),
                  align: termsGeo.align,
                  visible: true,
                });
              }
              if (idx >= vTermsWrapped.length) {
                vActive.cursorPt = Math.min(visualFooterTopPt, vActive.cursorPt + 6);
              }
            }
          }
        } else if (item.kind === 'sig-cluster') {
          const minClusterYPt = Math.min(...sigKeys.map((k) => els[k].yPt));
          const maxClusterBottomPt = Math.max(
            ...sigKeys.map((k) => {
              const h =
                k === 'seal'
                  ? visualSealHPt
                  : k === 'signature'
                  ? visualSigImgHPt
                  : visualSigLabelHPt;
              return els[k].yPt + h;
            })
          );
          const clusterH = Math.max(18, maxClusterBottomPt - minClusterYPt);
          ensureVisualSpace(clusterH + 8);
          const baseY = vActive.cursorPt;
          vActive.includeQrAndSignature = true;
          for (const sk of sigKeys) {
            const h =
              sk === 'seal'
                ? visualSealHPt
                : sk === 'signature'
                ? visualSigImgHPt
                : visualSigLabelHPt;
            const relY = Math.max(0, els[sk].yPt - minClusterYPt);
            vActive.plannedElements.push({
              key: sk,
              xPt: els[sk].xPt,
              yPt: Math.min(visualFooterTopPt - h, baseY + relY),
              widthPt: els[sk].widthPt,
              heightPt: h,
              align: els[sk].align,
              visible: true,
            });
          }
          vActive.cursorPt = Math.min(visualFooterTopPt, baseY + clusterH + 8);
        } else if (item.kind === 'single' && item.key) {
          const k = item.key;
          const el = els[k];
          const contBlock = continuationByKey.get(k);
          let wPt = contBlock ? mmToPt(contBlock.placedWidthMm) : el.widthPt;
          let hPt = el.heightPt;
          let xPt = contBlock ? mmToPt(contBlock.placedXMm) : el.xPt;
          if (k === 'financialTotals') {
            hPt = visualTotalsHPt;
          } else if (k === 'bankDetails' && bankBlock) {
            wPt = resolvedBankPlacedWPt;
            hPt = resolvedBankPlacedHPt;
          } else if (k === 'paymentQr') {
            wPt = visualQrBoxWPt;
            hPt = visualQrBoxHPt;
            xPt = contBlock ? mmToPt(contBlock.placedXMm) : els.paymentQr.xPt;
          } else if (k === 'signatoryLabels') {
            hPt = visualSigLabelHPt;
          }
          ensureVisualSpace(hPt + 8);
          const yPt = vActive.cursorPt;
          vActive.plannedElements.push({
            key: k,
            xPt,
            yPt,
            widthPt: wPt,
            heightPt: hPt,
            align: el.align,
            visible: true,
          });
          if (k === 'financialTotals') vActive.includeBankAndTotals = true;
          else if (k === 'bankDetails') {
            if (bankZone === 'beside-totals') vActive.includeBankAndTotals = true;
            else if (bankZone === 'below-totals') vActive.includeBankBottomRight = true;
            else if (bankZone === 'above-terms') vActive.includeBankAboveTerms = true;
            else if (bankZone === 'below-terms') vActive.includeBankBelowTerms = true;
            else if (bankZone === 'below-signature') vActive.includeBankBelowSignature = true;
          } else if (k === 'paymentQr') {
            if (qrGeo.placementZone === 'above-terms') vActive.includeQrAboveTerms = true;
            else vActive.includeQrAndSignature = true;
          } else if (k === 'seal' || k === 'signature' || k === 'signatoryLabels') {
            vActive.includeQrAndSignature = true;
          }
          vActive.cursorPt = Math.min(visualFooterTopPt, yPt + hPt + 8);
        }
      }
    }

    // Add footer placement at exact saved coordinates on every page when configured & visible
    const vTotalPages = vPages.length;
    for (const vp of vPages) {
      if (hasConfiguredFooter) {
        vp.plannedElements.push({
          key: 'footer',
          xPt: visualFooterGeo.xPt,
          yPt: visualFooterGeo.yPt,
          widthPt: visualFooterGeo.widthPt,
          heightPt: visualFooterGeo.heightPt,
          align: visualFooterGeo.align,
          visible: true,
        });
      }
    }

    return {
      widthMm,
      heightMm,
      dpi,
      widthPx,
      heightPx,
      effectiveShowQr,
      effectiveIsDraftPreview: effectiveDraftPreview,
      qrReservedPt,
      qrStackedAboveSignature:
        effectiveShowQr &&
        visibility.showSignatureBlock &&
        (qrGeo.placementZone === 'above-signature' || qrCollidesWithSigOrSeal),
      qrGeometry: qrGeo,
      effectiveShowBankDetails: Boolean(bankBlock),
      bankDetailsPosition: bankPos,
      bankReservedPt: resolvedBankPlacedHPt,
      bankGeometry: bankGeo,
      visualGeometry: docVisualGeo,
      postTablePlacement: visualPostPlacement,
      visibility,
      columns: visualColumns,
      pages: vPages.map((p, idx) => ({
        pageNumber: idx + 1,
        totalPages: vTotalPages,
        lines: p.lines,
        includeSummaryAndFooter:
          p.includeBankAndTotals ||
          p.includeBankBottomRight ||
          p.includeBankAboveTerms ||
          p.includeBankBelowTerms ||
          p.includeBankBelowSignature ||
          p.includeQrAboveTerms ||
          p.notesLines.length > 0 ||
          p.termsLines.length > 0 ||
          p.includeQrAndSignature ||
          idx === vTotalPages - 1,
        includeBankAndTotals: p.includeBankAndTotals,
        includeBankBottomRight: p.includeBankBottomRight,
        includeBankAboveTerms: p.includeBankAboveTerms,
        includeBankBelowTerms: p.includeBankBelowTerms,
        includeBankBelowSignature: p.includeBankBelowSignature,
        includeQrAboveTerms: p.includeQrAboveTerms,
        notesHeading: p.notesHeading,
        notesLines: p.notesLines,
        termsHeading: p.termsHeading,
        termsLines: p.termsLines,
        includeQrAndSignature: p.includeQrAndSignature,
        maxContentBottomPt: Math.min(p.cursorPt, visualFooterTopPt),
        footerTopPt: visualFooterTopPt,
        visualMode: true,
        tableXPt: visualTableXPt,
        tableStartYPt: p.tableStartYPt,
        tableWidthPt: visualTableWidthPt,
        plannedElements: p.plannedElements,
        plannedColumnValues: p.plannedColumnValues,
      })),
    };
  }

  const totalPages = pages.length;
  return {
    widthMm,
    heightMm,
    dpi,
    widthPx,
    heightPx,
    effectiveShowQr,
    effectiveIsDraftPreview: effectiveDraftPreview,
    qrReservedPt,
    qrStackedAboveSignature:
      effectiveShowQr &&
      visibility.showSignatureBlock &&
      (qrGeo.placementZone === 'above-signature' || qrCollidesWithSigOrSeal),
    qrGeometry: qrGeo,
    effectiveShowBankDetails: Boolean(bankBlock),
    bankDetailsPosition: bankPos,
    bankReservedPt,
    bankGeometry: bankGeo,
    visibility,
    columns,
    pages: pages.map((p, idx) => ({
      pageNumber: idx + 1,
      totalPages,
      lines: p.lines,
      includeSummaryAndFooter:
        p.includeBankAndTotals ||
        p.includeBankBottomRight ||
        p.includeBankAboveTerms ||
        p.includeBankBelowTerms ||
        p.includeBankBelowSignature ||
        p.includeQrAboveTerms ||
        p.notesLines.length > 0 ||
        p.termsLines.length > 0 ||
        p.includeQrAndSignature ||
        idx === totalPages - 1,
      includeBankAndTotals: p.includeBankAndTotals,
      includeBankBottomRight: p.includeBankBottomRight,
      includeBankAboveTerms: p.includeBankAboveTerms,
      includeBankBelowTerms: p.includeBankBelowTerms,
      includeBankBelowSignature: p.includeBankBelowSignature,
      includeQrAboveTerms: p.includeQrAboveTerms,
      notesHeading: p.notesHeading,
      notesLines: p.notesLines,
      termsHeading: p.termsHeading,
      termsLines: p.termsLines,
      includeQrAndSignature: p.includeQrAndSignature,
      maxContentBottomPt: Math.min(p.cursorPt, footerTopPt),
      footerTopPt,
    })),
  };
}

/**
 * Packages rendered page buffers into either a single image payload or a multi-page ZIP archive.
 */
export function packageRenderedImagePages(
  docPayload: DocumentExportContext['document'],
  pageBuffers: Uint8Array[],
  format: ImageExportFormat,
  isDraftPreview?: boolean
): {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
  pageCount: number;
  isZip: boolean;
} {
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const ext = format === 'png' ? 'png' : 'jpg';
  const effectiveDraftPreview = isEffectiveDraftPreview(docPayload, isDraftPreview);

  if (pageBuffers.length <= 1) {
    return {
      bytes: pageBuffers[0] || new Uint8Array(0),
      fileName: buildExportFileName(docPayload, ext, effectiveDraftPreview),
      mimeType,
      pageCount: Math.max(1, pageBuffers.length),
      isZip: false,
    };
  }

  const baseFileName = buildExportFileName(docPayload, ext, effectiveDraftPreview).replace(
    new RegExp(`\\.${ext}$`),
    ''
  );
  const zipEntries = pageBuffers.map((data, idx) => ({
    name: `${baseFileName}-page-${idx + 1}.${ext}`,
    data,
  }));

  return {
    bytes: createZipArchive(zipEntries),
    fileName: `${baseFileName}-${ext}-pages.zip`,
    mimeType: 'application/zip',
    pageCount: pageBuffers.length,
    isZip: true,
  };
}

async function loadImageBitmap(src?: string | null): Promise<HTMLImageElement | null> {
  if (!src || typeof window === 'undefined') return null;
  try {
    let objectUrl: string | null = null;
    let imgSrc = src;

    if (src.startsWith('/')) {
      const resp = await fetch(src, { credentials: 'include' });
      if (!resp.ok) return null;
      const blob = await resp.blob();
      objectUrl = URL.createObjectURL(blob);
      imgSrc = objectUrl;
    }

    return await new Promise<HTMLImageElement | null>((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        resolve(img);
      };
      img.onerror = () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        resolve(null);
      };
      img.src = imgSrc;
    });
  } catch {
    return null;
  }
}

function drawContainedImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number,
  align: 'left' | 'center' | 'right' = 'left'
) {
  const ratio = img.naturalWidth / Math.max(1, img.naturalHeight);
  let drawW = boxW;
  let drawH = drawW / ratio;
  if (drawH > boxH) {
    drawH = boxH;
    drawW = drawH * ratio;
  }
  const x =
    align === 'center'
      ? boxX + (boxW - drawW) / 2
      : align === 'right'
      ? boxX + (boxW - drawW)
      : boxX;
  const y = boxY + (boxH - drawH) / 2;
  ctx.drawImage(img, x, y, drawW, drawH);
}

/**
 * Renders the document to crisp single-page JPG/PNG or a multi-page ZIP archive of page images.
 */
export async function generateDocumentImageExport(
  context: DocumentExportContext,
  options: ImageExportOptions
): Promise<{
  blob: Blob;
  fileName: string;
  pageCount: number;
  isZip: boolean;
}> {
  if (typeof document === 'undefined') {
    throw new Error('Image export requires a browser Canvas context.');
  }

  const {
    document: docPayload,
    layoutOverride,
    bankAccount,
    isDraftPreview,
    copyLabel,
    includePaymentQr,
  } = context;
  const effectiveDraftPreview = isEffectiveDraftPreview(docPayload, isDraftPreview);
  const { effectiveProfile, layout } = resolveDocumentEffectiveBranding(
    docPayload,
    context.companyProfile,
    layoutOverride,
    effectiveDraftPreview
  );

  const dpi = options.quality === 'high' ? 300 : 150;
  const scale = dpi / 72; // 1pt -> px at chosen DPI
  const pt = (v: number) => v * scale;
  const mm = (v: number) => mmToPx(v, dpi);
  const sansFont = `'Plus Jakarta Sans', 'Noto Sans Kannada', Arial, sans-serif`;

  // Use a real Canvas 2D context for exact font measurement during pagination planning
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const canvasMeasurePt: TextMeasurerPt = measureCtx
    ? (text: string, fontPt: number, boldOrWeight = false) => {
        const weightStr =
          typeof boldOrWeight === 'string'
            ? boldOrWeight
            : boldOrWeight
            ? '700'
            : '400';
        measureCtx.font = `${weightStr} ${pt(fontPt)}px ${sansFont}`;
        return measureCtx.measureText(text).width / scale;
      }
    : defaultMeasureTextPt;

  const plan = planImageExportPages(context, options.quality, {
    measureTextPt: canvasMeasurePt,
  });
  const visibility = plan.visibility;

  const resolvedLogoUrl =
    effectiveProfile?.brandingAssets?.logo?.url || effectiveProfile?.logoUrl || '';
  const resolvedSealUrl =
    layout.sealUrl ||
    effectiveProfile?.documentBranding?.sealUrl ||
    effectiveProfile?.sealUrl ||
    effectiveProfile?.brandingAssets?.seal?.url ||
    '';
  const resolvedSignatureUrl =
    layout.signatureUrl ||
    effectiveProfile?.documentBranding?.signatureUrl ||
    effectiveProfile?.signatureUrl ||
    effectiveProfile?.brandingAssets?.signature?.url ||
    '';
  const resolvedPaymentQrUrl =
    layout.paymentQrUrl ||
    effectiveProfile?.documentBranding?.paymentQrUrl ||
    effectiveProfile?.paymentQrUrl ||
    effectiveProfile?.brandingAssets?.paymentQr?.url ||
    '';

  const showQr = shouldDisplayPaymentQr({
    document: docPayload,
    layout,
    qrSource: resolvedPaymentQrUrl,
    includePaymentQrOverride: includePaymentQr,
    isDraftPreview: effectiveDraftPreview,
  });

  const [logoImg, sealImg, sigImg, qrImg] = await Promise.all([
    visibility.showLogo ? loadImageBitmap(resolvedLogoUrl) : Promise.resolve(null),
    visibility.showSeal ? loadImageBitmap(resolvedSealUrl) : Promise.resolve(null),
    visibility.showSignature ? loadImageBitmap(resolvedSignatureUrl) : Promise.resolve(null),
    showQr ? loadImageBitmap(resolvedPaymentQrUrl) : Promise.resolve(null),
  ]);

  const companyName = effectiveProfile?.name || 'CoreERP Enterprise';
  const timezone = getEffectiveTimeZone(effectiveProfile?.timezone);
  const roundingPrecision = effectiveProfile?.roundingPrecision ?? 2;
  const docCurrency = normalizeCurrencyCode(
    docPayload.data.currency || effectiveProfile?.currency,
    effectiveProfile?.currency || 'INR'
  );
  const fmt = (val: string | number | null | undefined) =>
    formatMoney(val, docCurrency, {
      decimals: roundingPrecision,
      displayMode: layout.currencyDisplayMode,
    });
  const docNumber =
    docPayload.type === 'QUOTATION'
      ? docPayload.data.quotationNumber
      : docPayload.type === 'INVOICE'
      ? docPayload.data.invoiceNumber
      : docPayload.data.receiptNumber;
  const defaultTitleKey: DocumentPrintLabelKey =
    docPayload.type === 'QUOTATION'
      ? 'quotation'
      : docPayload.type === 'INVOICE'
      ? 'invoice'
      : 'receipt';
  const resolvedTitle =
    (docPayload.type !== 'RECEIPT' && docPayload.data.documentTitle?.trim()) ||
    layout.customDocumentTitle?.trim() ||
    formatLabel(defaultTitleKey, layout.language);
  const resolvedCopyLabel = formatCopyLabelText(copyLabel);
  const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, { includeZoneAbbr: true });

  const pageBuffers: Uint8Array[] = [];
  const mimeType = options.format === 'png' ? 'image/png' : 'image/jpeg';
  const jpegQuality = options.quality === 'high' ? 0.94 : 0.85;

  for (const page of plan.pages) {
    const canvas = document.createElement('canvas');
    canvas.width = plan.widthPx;
    canvas.height = plan.heightPx;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to initialize 2D canvas context.');

    const wrapForCtx = (
      text: string,
      maxWidthPx: number,
      fontPt: number,
      boldOrWeight: boolean | BankDetailsFontWeight = false
    ): string[] => {
      const weightStr =
        typeof boldOrWeight === 'string'
          ? boldOrWeight
          : boldOrWeight
          ? '700'
          : '400';
      ctx.font = `${weightStr} ${pt(fontPt)}px ${sansFont}`;
      return wrapTextByWidth(text, maxWidthPx / scale, (s) => ctx.measureText(s).width / scale);
    };

    // Crisp white paper background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const left = mm(layout.margins.leftMm);
    const right = canvas.width - mm(layout.margins.rightMm);
    const top = mm(layout.margins.topMm);
    const bottom = canvas.height - mm(layout.margins.bottomMm);
    const contentW = right - left;
    const footerTopPx = pt(page.footerTopPt);
    let y = top;

    // Visual Layout Designer mode: draw every planned element at its exact unified coordinates
    if (page.visualMode && plan.visualGeometry && page.plannedElements) {
      const vEls = plan.visualGeometry.elements;
      const placedMap = new Map<VisualElementKey, PlannedVisualElementPlacement>();
      for (const pe of page.plannedElements) {
        if (!placedMap.has(pe.key)) {
          placedMap.set(pe.key, pe);
        }
      }

      const fontStrFor = (key: VisualElementKey, overrideSizePt?: number, overrideWeight?: string) => {
        const t = vEls[key].typography;
        const fSize = overrideSizePt ?? t.fontSizePt;
        const fWeight = overrideWeight ?? t.fontWeight;
        return `${fWeight} ${pt(fSize)}px ${resolveCanvasFontFamily(t.fontFamily)}`;
      };
      const wrapForVisual = (
        key: VisualElementKey,
        text: string,
        maxWidthPx: number,
        overrideSizePt?: number,
        overrideWeight?: string
      ): string[] => {
        ctx.font = fontStrFor(key, overrideSizePt, overrideWeight);
        return wrapTextByWidth(text, maxWidthPx / scale, (s) => ctx.measureText(s).width / scale);
      };
      const anchorXFor = (xPx: number, wPx: number, align: 'left' | 'center' | 'right', padPx = 0) =>
        align === 'center' ? xPx + wPx / 2 : align === 'right' ? xPx + wPx - padPx : xPx + padPx;

      // Optional top margin strip (Page 1) or continuation banner (Page 2+) without shifting Page-1 yMm
      if (page.pageNumber === 1 && (layout.headerText || effectiveDraftPreview || resolvedCopyLabel)) {
        const stripY = Math.max(pt(3), top - pt(12));
        ctx.font = `600 ${pt(7.5)}px ${sansFont}`;
        ctx.fillStyle = '#475569';
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        const parts = [
          layout.headerText || null,
          effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
          resolvedCopyLabel,
        ].filter(Boolean);
        ctx.fillText(parts.join('  |  '), left, stripY);
      } else if (page.pageNumber > 1) {
        ctx.font = `700 ${pt(8)}px ${sansFont}`;
        ctx.fillStyle = '#64748b';
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.fillText(
          `${companyName}  •  ${resolvedTitle.toUpperCase()}  •  ${docNumber || 'DRAFT PREVIEW'} (Page ${page.pageNumber} of ${page.totalPages})`,
          left,
          top
        );
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.5));
        ctx.beginPath();
        ctx.moveTo(left, top + pt(13));
        ctx.lineTo(right, top + pt(13));
        ctx.stroke();
      }

      // 1. Logo
      const pLogo = placedMap.get('logo');
      if (pLogo && logoImg && visibility.showLogo) {
        const lx = pt(pLogo.xPt);
        const ly = pt(pLogo.yPt);
        const lw = pt(pLogo.widthPt);
        const lh = pt(pLogo.heightPt);
        if (vEls.logo.lockAspectRatio) {
          drawContainedImage(ctx, logoImg, lx, ly, lw, lh, pLogo.align);
        } else {
          ctx.drawImage(logoImg, lx, ly, lw, lh);
        }
      }

      // 2. Company Name
      const pCompName = placedMap.get('companyName');
      if (pCompName && visibility.showCompanyName) {
        const t = vEls.companyName.typography;
        const cx = pt(pCompName.xPt);
        let cy = pt(pCompName.yPt);
        const cw = pt(pCompName.widthPt);
        const ax = anchorXFor(cx, cw, pCompName.align);
        ctx.fillStyle = '#0f172a';
        ctx.textBaseline = 'top';
        ctx.textAlign = pCompName.align;
        const step = pt(Math.max(12, t.fontSizePt * t.lineHeight));
        for (const line of wrapForVisual('companyName', companyName, cw)) {
          ctx.font = fontStrFor('companyName');
          ctx.fillText(line, ax, cy);
          cy += step;
        }
        if (effectiveProfile?.legalName && effectiveProfile.legalName !== companyName) {
          const subSize = Math.max(7.5, t.fontSizePt - 4);
          ctx.fillStyle = '#475569';
          for (const line of wrapForVisual('companyName', effectiveProfile.legalName, cw, subSize, '400')) {
            ctx.font = fontStrFor('companyName', subSize, '400');
            ctx.fillText(line, ax, cy);
            cy += pt(11);
          }
        }
        ctx.textAlign = 'left';
      }

      // 3. Company Header
      const pCompHeader = placedMap.get('companyHeader');
      if (pCompHeader && visibility.showCompanyHeader) {
        const t = vEls.companyHeader.typography;
        const hx = pt(pCompHeader.xPt);
        let hy = pt(pCompHeader.yPt);
        const hw = pt(pCompHeader.widthPt);
        const ax = anchorXFor(hx, hw, pCompHeader.align);
        const step = pt(Math.max(10, t.fontSizePt * t.lineHeight));
        ctx.textBaseline = 'top';
        ctx.textAlign = pCompHeader.align;
        if (layout.showCompanyContact) {
          ctx.fillStyle = '#475569';
          for (const addrLine of formatCompanyAddressLines(effectiveProfile)) {
            for (const wrapped of wrapForVisual('companyHeader', addrLine, hw)) {
              ctx.font = fontStrFor('companyHeader');
              ctx.fillText(wrapped, ax, hy);
              hy += step;
            }
          }
          const contactLine = resolveCompanyContactParts(effectiveProfile).join('  •  ');
          if (contactLine) {
            for (const wrapped of wrapForVisual('companyHeader', contactLine, hw)) {
              ctx.font = fontStrFor('companyHeader');
              ctx.fillText(wrapped, ax, hy);
              hy += step;
            }
          }
        }
        const resolvedTaxId = resolveCompanyTaxId(effectiveProfile);
        if (layout.showCompanyTaxId && resolvedTaxId) {
          ctx.fillStyle = '#334155';
          ctx.font = fontStrFor('companyHeader', t.fontSizePt, '600');
          ctx.fillText(`${formatLabel('taxId', layout.language)}: ${resolvedTaxId}`, ax, hy);
        }
        ctx.textAlign = 'left';
      }

      // 4. Document Title
      const pTitle = placedMap.get('documentTitle');
      if (pTitle && visibility.showDocumentTitle) {
        const t = vEls.documentTitle.typography;
        const tx = pt(pTitle.xPt);
        let ty = pt(pTitle.yPt);
        const tw = pt(pTitle.widthPt);
        const ax = anchorXFor(tx, tw, pTitle.align);
        const step = pt(Math.max(14, t.fontSizePt * t.lineHeight));
        ctx.fillStyle = '#0f172a';
        ctx.textBaseline = 'top';
        ctx.textAlign = pTitle.align;
        for (const wrapped of wrapForVisual('documentTitle', resolvedTitle.toUpperCase(), tw)) {
          ctx.font = fontStrFor('documentTitle');
          ctx.fillText(wrapped, ax, ty);
          ty += step;
        }
        ctx.textAlign = 'left';
      }

      // 5. Document Number
      const pDocNum = placedMap.get('documentNumber');
      if (pDocNum && visibility.showDocumentNumber) {
        const t = vEls.documentNumber.typography;
        const nx = pt(pDocNum.xPt);
        const ny = pt(pDocNum.yPt);
        const nw = pt(pDocNum.widthPt);
        const nh = pt(pDocNum.heightPt);
        const ax = anchorXFor(nx, nw, pDocNum.align, pt(6));
        ctx.fillStyle = '#f1f5f9';
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.fillRect(nx, ny, nw, nh);
        ctx.strokeRect(nx, ny, nw, nh);
        const numLabelKey: DocumentPrintLabelKey =
          docPayload.type === 'QUOTATION'
            ? 'quotationNumber'
            : docPayload.type === 'INVOICE'
            ? 'invoiceNumber'
            : 'receiptNumber';
        ctx.textBaseline = 'top';
        ctx.textAlign = pDocNum.align;
        ctx.font = `600 ${pt(Math.max(6.5, t.fontSizePt - 2))}px ${resolveCanvasFontFamily(t.fontFamily)}`;
        ctx.fillStyle = '#64748b';
        ctx.fillText(formatLabel(numLabelKey, layout.language).toUpperCase(), ax, ny + pt(4));
        ctx.font = fontStrFor('documentNumber');
        ctx.fillStyle = '#0f172a';
        ctx.fillText(docNumber || 'DRAFT PREVIEW', ax, ny + pt(13));
        ctx.textAlign = 'left';
      }

      // 6. Customer Details
      const pCust = placedMap.get('customerDetails');
      if (pCust && visibility.showCustomerDetails) {
        const t = vEls.customerDetails.typography;
        const bx = pt(pCust.xPt);
        const by = pt(pCust.yPt);
        const bw = pt(pCust.widthPt);
        const bh = pt(pCust.heightPt);
        const ax = anchorXFor(bx, bw, pCust.align, pt(7));
        ctx.fillStyle = '#f8fafc';
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.fillRect(bx, by, bw, bh);
        ctx.strokeRect(bx, by, bw, bh);
        ctx.textBaseline = 'top';
        ctx.textAlign = pCust.align;
        let py = by + pt(6);
        const partyHeadingKey: DocumentPrintLabelKey =
          docPayload.type === 'QUOTATION'
            ? 'quotedFor'
            : docPayload.type === 'INVOICE'
            ? 'billedTo'
            : 'receivedFrom';
        ctx.font = `700 ${pt(Math.max(6.5, t.fontSizePt - 1))}px ${resolveCanvasFontFamily(t.fontFamily)}`;
        ctx.fillStyle = '#64748b';
        ctx.fillText(formatLabel(partyHeadingKey, layout.language).toUpperCase(), ax, py);
        py += pt(11);
        const partyLines: string[] = [docPayload.data.customerName];
        if (docPayload.type !== 'RECEIPT') {
          if (layout.showCustomerAddress && docPayload.data.customerAddress) {
            partyLines.push(docPayload.data.customerAddress);
          }
          if (layout.showCustomerContact) {
            const cLine = [docPayload.data.customerEmail, docPayload.data.customerPhone]
              .filter(Boolean)
              .join(' • ');
            if (cLine) partyLines.push(cLine);
          }
          if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
            partyLines.push(`Tax ID: ${docPayload.data.customerTaxId}`);
          }
        }
        const wrappedParty = partyLines.flatMap((l) =>
          wrapForVisual('customerDetails', l, Math.max(pt(40), bw - pt(14)))
        );
        const step = pt(Math.max(10.5, t.fontSizePt * t.lineHeight));
        wrappedParty.forEach((line, idx) => {
          ctx.font =
            idx === 0
              ? fontStrFor('customerDetails', t.fontSizePt + 0.5, '700')
              : fontStrFor('customerDetails');
          ctx.fillStyle = idx === 0 ? '#0f172a' : '#475569';
          ctx.fillText(line, ax, py);
          py += step;
        });
        ctx.textAlign = 'left';
      }

      // 7. Dates & Metadata
      const pDates = placedMap.get('dates');
      if (pDates && visibility.showDates) {
        const t = vEls.dates.typography;
        const mx = pt(pDates.xPt);
        const myStart = pt(pDates.yPt);
        const mw = pt(pDates.widthPt);
        const mh = pt(pDates.heightPt);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.strokeRect(mx, myStart, mw, mh);
        const metaRows: Array<[string, string]> = [
          [
            formatLabel('date', layout.language),
            docPayload.type === 'QUOTATION'
              ? docPayload.data.quotationDate
              : docPayload.type === 'INVOICE'
              ? docPayload.data.invoiceDate
              : docPayload.data.receiptDate,
          ],
        ];
        if (docPayload.type === 'INVOICE') {
          metaRows.push([formatLabel('dueDate', layout.language), docPayload.data.dueDate]);
        } else if (docPayload.type === 'QUOTATION') {
          metaRows.push([formatLabel('validUntil', layout.language), docPayload.data.validUntilDate]);
        } else {
          metaRows.push([
            formatLabel('paymentMethod', layout.language),
            docPayload.data.paymentMethod.replace(/_/g, ' '),
          ]);
          if (docPayload.data.referenceNumber) {
            metaRows.push([
              formatLabel('referenceNumber', layout.language),
              docPayload.data.referenceNumber,
            ]);
          }
        }
        metaRows.push([formatLabel('currency', layout.language), docCurrency]);
        metaRows.push([formatLabel('status', layout.language), docPayload.data.status]);
        const step = pt(Math.max(11.5, t.fontSizePt * t.lineHeight));
        let my = myStart + pt(6);
        ctx.textBaseline = 'top';
        for (const [k, v] of metaRows) {
          ctx.textAlign = 'left';
          ctx.font = fontStrFor('dates', t.fontSizePt, '400');
          ctx.fillStyle = '#64748b';
          ctx.fillText(`${k}:`, mx + pt(7), my);
          ctx.textAlign = 'right';
          ctx.font = fontStrFor('dates', t.fontSizePt, '600');
          ctx.fillStyle = '#0f172a';
          ctx.fillText(v, mx + mw - pt(7), my);
          my += step;
        }
        ctx.textAlign = 'left';
      }

      // 8. Items Table at exact configured tableHeadings X/Y/W
      const pTable = placedMap.get('tableHeadings');
      const tableX = pt(pTable ? pTable.xPt : vEls.tableHeadings.xPt);
      const tableW = pt(pTable ? pTable.widthPt : vEls.tableHeadings.widthPt);
      const tableRight = tableX + tableW;
      let tableY = pt(pTable ? pTable.yPt : vEls.tableHeadings.yPt);
      if (pTable && page.lines.length > 0) {
        const headerH = pt(20);
        const thTypo = vEls.tableHeadings.typography;
        if (docPayload.type !== 'RECEIPT') {
          const cols = resolveImageExportColumns(layout, tableW);
          const cellPadX = pt(5);
          if (visibility.showTableHeadings) {
            ctx.fillStyle = '#0f172a';
            ctx.fillRect(tableX, tableY, tableW, headerH);
            ctx.fillStyle = '#ffffff';
            ctx.font = fontStrFor('tableHeadings', Math.min(thTypo.fontSizePt, 8.5), '700');
            ctx.textBaseline = 'middle';
            let cx = tableX;
            for (const col of cols) {
              ctx.textAlign = col.align;
              const maxHeaderW = Math.max(pt(10), col.width - cellPadX * 2);
              const tx = col.align === 'right' ? cx + col.width - cellPadX : cx + cellPadX;
              ctx.fillText(col.label, tx, tableY + headerH / 2, maxHeaderW);
              cx += col.width;
            }
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            tableY += headerH;
          }

          const tableColValues = resolveInvoiceTableColumnValues(layout, plan.visualGeometry);
          const minIndepRowHPx =
            tableColValues.minRowHeightMm > 0 ? pt(mmToPt(tableColValues.minRowHeightMm)) : 0;
          const rowPad = layout.serviceLayout === 'compact' ? pt(4) : pt(6);
          const measureCellPx = (text: string, weight: '400' | '600' = '400', sizePt = 8.5) => {
            ctx.font = `${weight} ${pt(sizePt)}px ${sansFont}`;
            return ctx.measureText(text).width;
          };
          page.lines.forEach((rawLine, idx) => {
            const line = rawLine as (typeof docPayload.data.lines)[number];
            const cellLinesByKey = new Map<ImageExportColumnKey, { lines: string[]; secondaryStartIdx: number }>();
            let maxLineCount = 1;

            for (const col of cols) {
              const innerW = Math.max(pt(12), col.width - cellPadX * 2);
              if (col.key === 'sn') {
                cellLinesByKey.set('sn', { lines: [String(line.lineNumber || idx + 1)], secondaryStartIdx: 99 });
              } else if (col.key === 'desc') {
                const lines = wrapForCtx(line.itemDescription || '', innerW, 8.5, false);
                cellLinesByKey.set('desc', { lines: lines.length ? lines : [''], secondaryStartIdx: 99 });
              } else if (col.key === 'qty') {
                const lines = layoutImageTableCellLines(String(line.quantity), innerW, (s) => measureCellPx(s, '400'));
                cellLinesByKey.set('qty', { lines, secondaryStartIdx: 99 });
              } else if (col.key === 'rate') {
                const lines = layoutImageTableCellLines(fmt(line.unitPrice), innerW, (s) => measureCellPx(s, '400'));
                cellLinesByKey.set('rate', { lines, secondaryStartIdx: 99 });
              } else if (col.key === 'disc') {
                const lines = tableColValues.disc.hasIndependentGeometry
                  ? ['']
                  : layoutImageTableCellLines(fmt(line.discountAmount), innerW, (s) => measureCellPx(s, '400'));
                cellLinesByKey.set('disc', { lines, secondaryStartIdx: 99 });
              } else if (col.key === 'tax') {
                if (tableColValues.tax.hasIndependentGeometry) {
                  cellLinesByKey.set('tax', { lines: [''], secondaryStartIdx: 99 });
                } else {
                  const primaryLines = layoutImageTableCellLines(fmt(line.taxAmount), innerW, (s) => measureCellPx(s, '400'));
                  const secondaryStartIdx = primaryLines.length;
                  const lines =
                    layout.serviceLayout === 'detailed'
                      ? [
                          ...primaryLines,
                          ...layoutImageTableCellLines(
                            `(${Number(line.taxRate).toFixed(1)}%)`,
                            innerW,
                            (s) => measureCellPx(s, '400', 7.5)
                          ),
                        ]
                      : primaryLines;
                  cellLinesByKey.set('tax', { lines, secondaryStartIdx });
                }
              } else if (col.key === 'amt') {
                const lines = tableColValues.amt.hasIndependentGeometry
                  ? ['']
                  : layoutImageTableCellLines(fmt(line.lineTotal), innerW, (s) => measureCellPx(s, '600'));
                cellLinesByKey.set('amt', { lines, secondaryStartIdx: 99 });
              }
              const count = cellLinesByKey.get(col.key)?.lines.length || 1;
              if (count > maxLineCount) maxLineCount = count;
            }

            const rowH = Math.max(pt(18), maxLineCount * pt(11) + rowPad * 2, minIndepRowHPx);
            if (idx % 2 === 1) {
              ctx.fillStyle = '#f8fafc';
              ctx.fillRect(tableX, tableY, tableW, rowH);
            }
            ctx.textBaseline = 'top';
            let colX = tableX;
            for (const col of cols) {
              const innerW = Math.max(pt(12), col.width - cellPadX * 2);
              const cell = cellLinesByKey.get(col.key);
              const drawX = col.align === 'right' ? colX + col.width - cellPadX : colX + cellPadX;
              ctx.textAlign = col.align;
              (cell?.lines || []).forEach((lineText, li) => {
                if (!lineText) return;
                const isSecondaryTax = col.key === 'tax' && li >= (cell?.secondaryStartIdx ?? 99);
                ctx.fillStyle = isSecondaryTax ? '#64748b' : '#0f172a';
                ctx.font =
                  col.key === 'amt'
                    ? `600 ${pt(8.5)}px ${sansFont}`
                    : isSecondaryTax
                    ? `400 ${pt(7.5)}px ${sansFont}`
                    : `400 ${pt(8.5)}px ${sansFont}`;
                ctx.fillText(lineText, drawX, tableY + rowPad + li * pt(11), innerW);
              });
              colX += col.width;
            }
            ctx.textAlign = 'left';
            tableY += rowH;
            ctx.strokeStyle = '#e2e8f0';
            ctx.lineWidth = Math.max(1, pt(0.5));
            ctx.beginPath();
            ctx.moveTo(tableX, tableY);
            ctx.lineTo(tableRight, tableY);
            ctx.stroke();
          });

          // Draw independently positioned Date / Discount / Tax / Amount column data values at exact planned pixel coordinates
          if (page.plannedColumnValues && page.plannedColumnValues.length > 0) {
            ctx.textBaseline = 'top';
            for (const cv of page.plannedColumnValues) {
              const colX = pt(cv.xPt);
              const colY = pt(cv.yPt);
              const colW = Math.max(pt(8), pt(cv.widthPt));
              const drawX =
                cv.align === 'right'
                  ? colX + colW
                  : cv.align === 'center'
                  ? colX + colW / 2
                  : colX;
              ctx.textAlign = cv.align;
              ctx.fillStyle = '#0f172a';
              ctx.font = fontStrFor(cv.key, cv.fontSizePt, cv.fontWeight);
              ctx.fillText(cv.primaryText, drawX, colY, colW);
              if (cv.secondaryText) {
                const secSize = Math.max(6, cv.fontSizePt * 0.85);
                ctx.fillStyle = '#64748b';
                ctx.font = fontStrFor(cv.key, secSize, '400');
                ctx.fillText(
                  cv.secondaryText,
                  drawX,
                  colY + pt(Math.max(8, cv.fontSizePt * 1.15)),
                  colW
                );
              }
            }
            ctx.textAlign = 'left';
          }
        } else {
          const cols = [
            { label: '#', width: tableW * 0.08, align: 'left' as const },
            {
              label: formatLabel('invoiceNumber', layout.language).toUpperCase(),
              width: tableW * 0.42,
              align: 'left' as const,
            },
            {
              label: formatLabel('grandTotal', layout.language).toUpperCase(),
              width: tableW * 0.25,
              align: 'right' as const,
            },
            {
              label: formatLabel('amountPaid', layout.language).toUpperCase(),
              width: tableW * 0.25,
              align: 'right' as const,
            },
          ];
          if (visibility.showTableHeadings) {
            ctx.fillStyle = '#0f172a';
            ctx.fillRect(tableX, tableY, tableW, headerH);
            ctx.fillStyle = '#ffffff';
            ctx.font = fontStrFor('tableHeadings', Math.min(thTypo.fontSizePt, 8.5), '700');
            ctx.textBaseline = 'middle';
            let cx = tableX;
            for (const col of cols) {
              ctx.textAlign = col.align;
              ctx.fillText(
                col.label,
                col.align === 'right' ? cx + col.width - pt(5) : cx + pt(5),
                tableY + headerH / 2
              );
              cx += col.width;
            }
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            tableY += headerH;
          }
          page.lines.forEach((rawAlloc, idx) => {
            const alloc = rawAlloc as (typeof docPayload.data.allocations)[number];
            const rowH = pt(20);
            if (idx % 2 === 1) {
              ctx.fillStyle = '#f8fafc';
              ctx.fillRect(tableX, tableY, tableW, rowH);
            }
            ctx.font = `400 ${pt(8.5)}px ${sansFont}`;
            ctx.fillStyle = '#0f172a';
            ctx.fillText(String(idx + 1), tableX + pt(5), tableY + pt(5));
            ctx.fillText(alloc.invoiceNumber, tableX + cols[0].width + pt(5), tableY + pt(5));
            ctx.textAlign = 'right';
            ctx.fillText(
              fmt(alloc.invoiceTotal),
              tableX + cols[0].width + cols[1].width + cols[2].width - pt(5),
              tableY + pt(5)
            );
            ctx.font = `600 ${pt(8.5)}px ${sansFont}`;
            ctx.fillText(fmt(alloc.allocatedAmount), tableRight - pt(5), tableY + pt(5));
            ctx.textAlign = 'left';
            tableY += rowH;
          });
        }
      }

      // 9. Financial Totals
      const pTotals = placedMap.get('financialTotals');
      if (pTotals && visibility.showFinancialTotals) {
        const tx = pt(pTotals.xPt);
        const tyStart = pt(pTotals.yPt);
        const tw = pt(pTotals.widthPt);
        const totalRows: Array<{ label: string; value: string; bold?: boolean }> =
          docPayload.type === 'RECEIPT'
            ? [
                { label: formatLabel('amountReceived', layout.language), value: fmt(docPayload.data.amount), bold: true },
                { label: formatLabel('allocatedTotal', layout.language), value: fmt(docPayload.data.allocatedTotal) },
                { label: formatLabel('unallocatedCredit', layout.language), value: fmt(docPayload.data.unallocatedAmount) },
              ]
            : [
                { label: formatLabel('subtotal', layout.language), value: fmt(docPayload.data.subtotal) },
                { label: formatLabel('totalDiscount', layout.language), value: `-${fmt(docPayload.data.discountTotal)}` },
                ...(layout.showTaxBreakdown
                  ? [{ label: formatLabel('totalTax', layout.language), value: fmt(docPayload.data.taxTotal) }]
                  : []),
                { label: formatLabel('grandTotal', layout.language), value: fmt(docPayload.data.total), bold: true },
                ...(docPayload.type === 'INVOICE'
                  ? [
                      { label: formatLabel('amountPaid', layout.language), value: fmt(docPayload.data.amountPaid) },
                      { label: formatLabel('balanceDue', layout.language), value: fmt(docPayload.data.balanceDue), bold: true },
                    ]
                  : []),
              ];
        const th = Math.max(pt(pTotals.heightPt), pt(12) + totalRows.length * pt(14));
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.strokeRect(tx, tyStart, tw, th);
        let ty = tyStart + pt(7);
        const tFontPt = vEls.financialTotals.typography.fontSizePt;
        ctx.textBaseline = 'top';
        for (const tr of totalRows) {
          ctx.textAlign = 'left';
          ctx.font = fontStrFor('financialTotals', tr.bold ? tFontPt + 0.5 : tFontPt, tr.bold ? '700' : '400');
          ctx.fillStyle = tr.bold ? '#0f172a' : '#475569';
          ctx.fillText(tr.label, tx + pt(7), ty);
          ctx.textAlign = 'right';
          ctx.fillStyle = '#0f172a';
          ctx.fillText(tr.value, tx + tw - pt(7), ty);
          ty += pt(14);
        }
        ctx.textAlign = 'left';
      }

      // 10. Bank Details (using shared measureBankDetailsBoxLayout for exact bold/width parity)
      const pBank = placedMap.get('bankDetails');
      if (pBank) {
        const resolvedBankDataForDraw = resolvePrintableBankDetails({
          document: docPayload,
          layout,
          companyBankDetails: context.companyBankDetails,
          bankAccount,
          isDraftPreview: effectiveDraftPreview,
        });
        const bankBlockForDraw = formatBankDetailsBlock(
          resolvedBankDataForDraw,
          layout,
          layout.language
        );
        if (bankBlockForDraw) {
          const bx = pt(pBank.xPt);
          const byStart = pt(pBank.yPt);
          const bw = pt(pBank.widthPt);
          const bankGeo = plan.bankGeometry;
          const bankMinHPx = pt(mmToPt(bankGeo.heightMm));
          const measured = measureBankDetailsBoxLayout({
            block: bankBlockForDraw,
            boxWidth: bw,
            bankGeo,
            bankMinH: bankMinHPx,
            toUnitFromPt: pt,
            wrapText: (text, maxW, fontPt, weight) => wrapForCtx(text, maxW, fontPt, weight),
          });
          ctx.fillStyle = '#f8fafc';
          ctx.strokeStyle = '#cbd5e1';
          ctx.lineWidth = Math.max(1, pt(0.75));
          ctx.fillRect(bx, byStart, bw, measured.bankH);
          ctx.strokeRect(bx, byStart, bw, measured.bankH);
          const textAnchorX = anchorXFor(bx, bw, measured.align, pt(7));
          ctx.textBaseline = 'top';
          ctx.textAlign = measured.align;
          let by = byStart + pt(6);
          ctx.font = `700 ${pt(measured.headPt)}px ${sansFont}`;
          ctx.fillStyle = '#475569';
          for (const hl of measured.headingLines) {
            ctx.fillText(hl, textAnchorX, by);
            by += measured.headStep;
          }
          ctx.font = `${measured.bodyWeight} ${pt(measured.bodyPt)}px ${sansFont}`;
          ctx.fillStyle = '#0f172a';
          for (const bl of measured.wrappedBankLines) {
            ctx.fillText(bl, textAnchorX, by);
            by += measured.rowStep;
          }
          ctx.textAlign = 'left';
        }
      }

      // 11. Terms & Conditions (+ Notes)
      const pTerms = placedMap.get('termsAndConditions');
      if (pTerms && (page.notesLines.length > 0 || page.termsLines.length > 0)) {
        const tTypo = vEls.termsAndConditions.typography;
        const tx = pt(pTerms.xPt);
        let ty = pt(pTerms.yPt);
        const tw = pt(pTerms.widthPt);
        const ax = anchorXFor(tx, tw, pTerms.align);
        const step = pt(Math.max(10.5, tTypo.fontSizePt * tTypo.lineHeight));
        ctx.textBaseline = 'top';
        ctx.textAlign = pTerms.align;
        if (page.notesLines.length > 0) {
          if (page.notesHeading) {
            ctx.font = `700 ${pt(Math.max(7, tTypo.fontSizePt - 0.5))}px ${resolveCanvasFontFamily(tTypo.fontFamily)}`;
            ctx.fillStyle = '#64748b';
            ctx.fillText(formatLabel('notes', layout.language).toUpperCase(), ax, ty);
            ty += pt(11);
          }
          ctx.font = fontStrFor('termsAndConditions');
          ctx.fillStyle = '#334155';
          for (const nl of page.notesLines) {
            if (plan.pages.length > 1 && ty + step > footerTopPx) break;
            ctx.fillText(nl, ax, ty);
            ty += step;
          }
          ty += pt(5);
        }
        if (visibility.showTermsAndConditions && page.termsLines.length > 0) {
          if (page.termsHeading) {
            ctx.font = `700 ${pt(Math.max(7, tTypo.fontSizePt - 0.5))}px ${resolveCanvasFontFamily(tTypo.fontFamily)}`;
            ctx.fillStyle = '#64748b';
            ctx.fillText(formatLabel('termsAndConditions', layout.language).toUpperCase(), ax, ty);
            ty += pt(11);
          }
          ctx.font = fontStrFor('termsAndConditions');
          ctx.fillStyle = '#334155';
          for (const tl of page.termsLines) {
            if (plan.pages.length > 1 && ty + step > footerTopPx) break;
            ctx.fillText(tl, ax, ty);
            ty += step;
          }
        }
        ctx.textAlign = 'left';
      }

      // 12. Payment QR — rendered strictly inside exact saved bounding box (ZERO box inflation)
      const pQr = placedMap.get('paymentQr');
      if (pQr && showQr && qrImg) {
        const qrGeo = plan.qrGeometry;
        const qx = pt(pQr.xPt);
        const qy = pt(pQr.yPt);
        const qrBoxW = pt(pQr.widthPt);
        const qrBoxH = pt(pQr.heightPt);
        const qrBoxPad = Math.min(pt(4), qrBoxW * 0.08, qrBoxH * 0.08);
        const labelReserve = qrBoxH >= pt(36) ? pt(11) : 0;
        const availW = Math.max(pt(8), qrBoxW - qrBoxPad * 2);
        const availH = Math.max(pt(8), qrBoxH - qrBoxPad * 2 - labelReserve);
        const qrLabelText = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.fillRect(qx, qy, qrBoxW, qrBoxH);
        ctx.strokeRect(qx, qy, qrBoxW, qrBoxH);
        if (qrGeo.lockAspectRatio) {
          drawContainedImage(ctx, qrImg, qx + qrBoxPad, qy + qrBoxPad, availW, availH, qrGeo.align);
        } else {
          ctx.drawImage(qrImg, qx + qrBoxPad, qy + qrBoxPad, availW, availH);
        }
        if (labelReserve > 0) {
          ctx.font = `700 ${pt(7)}px ${sansFont}`;
          ctx.fillStyle = '#334155';
          ctx.textBaseline = 'top';
          ctx.textAlign = qrGeo.align;
          ctx.fillText(
            qrLabelText,
            anchorXFor(qx, qrBoxW, qrGeo.align, qrBoxPad),
            qy + qrBoxH - qrBoxPad - pt(9),
            availW
          );
          ctx.textAlign = 'left';
        }
      }

      // 13. Seal
      const pSeal = placedMap.get('seal');
      if (pSeal && sealImg && visibility.showSeal) {
        const sx = pt(pSeal.xPt);
        const sy = pt(pSeal.yPt);
        const sw = pt(pSeal.widthPt);
        const sh = pt(pSeal.heightPt);
        if (vEls.seal.lockAspectRatio) {
          drawContainedImage(ctx, sealImg, sx, sy, sw, sh, pSeal.align);
        } else {
          ctx.drawImage(sealImg, sx, sy, sw, sh);
        }
      }

      // 14. Signature
      const pSig = placedMap.get('signature');
      if (pSig && sigImg && visibility.showSignature) {
        const sx = pt(pSig.xPt);
        const sy = pt(pSig.yPt);
        const sw = pt(pSig.widthPt);
        const sh = pt(pSig.heightPt);
        if (vEls.signature.lockAspectRatio) {
          drawContainedImage(ctx, sigImg, sx, sy, sw, sh, pSig.align);
        } else {
          ctx.drawImage(sigImg, sx, sy, sw, sh);
        }
      }

      // 15. Signatory Labels
      const pSigLabel = placedMap.get('signatoryLabels');
      if (pSigLabel && visibility.showSignatoryLabels) {
        const slTypo = vEls.signatoryLabels.typography;
        const sx = pt(pSigLabel.xPt);
        let sy = pt(pSigLabel.yPt);
        const sw = pt(pSigLabel.widthPt);
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx + sw, sy);
        ctx.stroke();
        sy += pt(4);
        const sigName =
          layout.signatoryName ||
          effectiveProfile?.documentBranding?.signatoryName ||
          layout.signatureLabel ||
          formatLabel('authorizedSignature', layout.language);
        const sigTitle =
          layout.signatoryTitle || effectiveProfile?.documentBranding?.signatureTitle || '';
        const ax = anchorXFor(sx, sw, pSigLabel.align);
        ctx.textBaseline = 'top';
        ctx.textAlign = pSigLabel.align;
        ctx.font = fontStrFor('signatoryLabels');
        ctx.fillStyle = '#0f172a';
        ctx.fillText(sigName, ax, sy);
        sy += pt(Math.max(11, slTypo.fontSizePt * slTypo.lineHeight));
        if (sigTitle) {
          ctx.font = fontStrFor('signatoryLabels', Math.max(7, slTypo.fontSizePt - 1), '400');
          ctx.fillStyle = '#64748b';
          ctx.fillText(sigTitle, ax, sy);
        }
        ctx.textAlign = 'left';
      }

      // 16. Footer
      const pFooter = placedMap.get('footer');
      if (pFooter && visibility.showFooter) {
        const fx = pt(pFooter.xPt);
        const fy = pt(pFooter.yPt);
        const fw = pt(pFooter.widthPt);
        ctx.strokeStyle = '#e2e8f0';
        ctx.lineWidth = Math.max(1, pt(0.5));
        ctx.beginPath();
        ctx.moveTo(fx, fy - pt(4));
        ctx.lineTo(fx + fw, fy - pt(4));
        ctx.stroke();

        ctx.font = fontStrFor('footer');
        ctx.fillStyle = '#64748b';
        ctx.textBaseline = 'top';
        const footerParts = [
          layout.footerText || '',
          layout.showPrintedTimestamp
            ? `${formatLabel('generatedOn', layout.language)}: ${printedAtLabel} (${timezone})`
            : '',
        ].filter(Boolean);
        const pageLabel = `Page ${page.pageNumber} of ${page.totalPages}`;
        if (pFooter.align === 'center') {
          ctx.textAlign = 'center';
          ctx.fillText([...footerParts, pageLabel].join('  |  '), fx + fw / 2, fy);
        } else if (pFooter.align === 'right') {
          ctx.textAlign = 'right';
          ctx.fillText([...footerParts, pageLabel].join('  |  '), fx + fw, fy);
        } else {
          ctx.textAlign = 'left';
          if (footerParts.length > 0) {
            ctx.fillText(footerParts.join('  |  '), fx, fy);
          }
          ctx.textAlign = 'right';
          ctx.fillText(pageLabel, fx + fw, fy);
        }
        ctx.textAlign = 'left';
      }

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) =>
            b ? resolve(b) : reject(new Error(`Failed to encode ${options.format.toUpperCase()} image.`)),
          mimeType,
          options.format === 'jpg' ? jpegQuality : undefined
        );
      });
      pageBuffers.push(new Uint8Array(await blob.arrayBuffer()));
      continue;
    }

    // Optional top banner / copy label
    if (page.pageNumber === 1 && (layout.headerText || effectiveDraftPreview || resolvedCopyLabel)) {
      ctx.font = `600 ${pt(8)}px ${sansFont}`;
      ctx.fillStyle = '#475569';
      ctx.textBaseline = 'top';
      const parts = [
        layout.headerText || null,
        effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
        resolvedCopyLabel,
      ].filter(Boolean);
      ctx.fillText(parts.join('  |  '), left, y);
      y += pt(13);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(1, pt(0.5));
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      y += pt(7);
    }

    if (page.pageNumber === 1) {
      // Full Header: Company Left + Title/DocNo Right
      const headerStartY = y;
      const leftColW = contentW * 0.58;
      let leftY = headerStartY;

      if (logoImg && visibility.showLogo) {
        const logoH = layout.logoSize === 'sm' ? pt(28) : layout.logoSize === 'lg' ? pt(48) : pt(36);
        const logoW = pt(120);
        drawContainedImage(ctx, logoImg, left, leftY, logoW, logoH, layout.logoPosition);
        leftY += logoH + pt(5);
      }

      if (visibility.showCompanyName) {
        ctx.fillStyle = '#0f172a';
        ctx.textBaseline = 'top';
        for (const wrappedName of wrapForCtx(companyName, leftColW, 14, true)) {
          ctx.font = `700 ${pt(14)}px ${sansFont}`;
          ctx.fillText(wrappedName, left, leftY);
          leftY += pt(17);
        }
        if (effectiveProfile?.legalName && effectiveProfile.legalName !== companyName) {
          ctx.fillStyle = '#475569';
          for (const wrappedLegal of wrapForCtx(effectiveProfile.legalName, leftColW, 9, false)) {
            ctx.font = `400 ${pt(9)}px ${sansFont}`;
            ctx.fillText(wrappedLegal, left, leftY);
            leftY += pt(12);
          }
        }
      }

      if (visibility.showCompanyHeader) {
        if (layout.showCompanyContact) {
          ctx.fillStyle = '#475569';
          for (const addrLine of formatCompanyAddressLines(effectiveProfile)) {
            for (const wrapped of wrapForCtx(addrLine, leftColW, 8.5, false)) {
              ctx.font = `400 ${pt(8.5)}px ${sansFont}`;
              ctx.fillText(wrapped, left, leftY);
              leftY += pt(11.5);
            }
          }
          const contactLine = resolveCompanyContactParts(effectiveProfile).join('  •  ');
          if (contactLine) {
            for (const wrapped of wrapForCtx(contactLine, leftColW, 8.5, false)) {
              ctx.font = `400 ${pt(8.5)}px ${sansFont}`;
              ctx.fillText(wrapped, left, leftY);
              leftY += pt(11.5);
            }
          }
        }

        const resolvedTaxId = resolveCompanyTaxId(effectiveProfile);
        if (layout.showCompanyTaxId && resolvedTaxId) {
          ctx.font = `600 ${pt(8.5)}px ${sansFont}`;
          ctx.fillStyle = '#334155';
          ctx.fillText(
            `${formatLabel('taxId', layout.language)}: ${resolvedTaxId}`,
            left,
            leftY
          );
          leftY += pt(12);
        }
      }

      // Right column: Document Title & Number
      let rightY = headerStartY;
      ctx.textAlign = 'right';
      if (visibility.showDocumentTitle) {
        ctx.font = `700 ${pt(15)}px ${sansFont}`;
        ctx.fillStyle = '#0f172a';
        ctx.fillText(resolvedTitle.toUpperCase(), right, rightY);
        rightY += pt(20);
      }

      if (visibility.showDocumentNumber) {
        ctx.font = `700 ${pt(9.5)}px ${sansFont}`;
        ctx.fillStyle = '#1e293b';
        const numLabelKey: DocumentPrintLabelKey =
          docPayload.type === 'QUOTATION'
            ? 'quotationNumber'
            : docPayload.type === 'INVOICE'
            ? 'invoiceNumber'
            : 'receiptNumber';
        ctx.fillText(
          `${formatLabel(numLabelKey, layout.language)}: ${docNumber || 'DRAFT PREVIEW'}`,
          right,
          rightY
        );
        rightY += pt(14);
      }
      ctx.textAlign = 'left';

      y = Math.max(leftY, rightY) + pt(6);
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = Math.max(1.5, pt(1.2));
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      y += pt(10);

      // Customer + Metadata Boxes
      if (visibility.showCustomerDetails || visibility.showDates) {
        const boxGap = pt(10);
        const boxW = (contentW - boxGap) / 2;
        const boxStartY = y;

        const partyLines: string[] = [docPayload.data.customerName];
        if (docPayload.type !== 'RECEIPT') {
          if (layout.showCustomerAddress && docPayload.data.customerAddress) {
            partyLines.push(docPayload.data.customerAddress);
          }
          if (layout.showCustomerContact) {
            const cLine = [docPayload.data.customerEmail, docPayload.data.customerPhone]
              .filter(Boolean)
              .join(' • ');
            if (cLine) partyLines.push(cLine);
          }
          if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
            partyLines.push(`Tax ID: ${docPayload.data.customerTaxId}`);
          }
        }

        const metaRows: Array<[string, string]> = [
          [
            formatLabel('date', layout.language),
            docPayload.type === 'QUOTATION'
              ? docPayload.data.quotationDate
              : docPayload.type === 'INVOICE'
              ? docPayload.data.invoiceDate
              : docPayload.data.receiptDate,
          ],
        ];
        if (docPayload.type === 'INVOICE') {
          metaRows.push([formatLabel('dueDate', layout.language), docPayload.data.dueDate]);
        } else if (docPayload.type === 'QUOTATION') {
          metaRows.push([formatLabel('validUntil', layout.language), docPayload.data.validUntilDate]);
        } else {
          metaRows.push([
            formatLabel('paymentMethod', layout.language),
            docPayload.data.paymentMethod.replace(/_/g, ' '),
          ]);
          if (docPayload.data.referenceNumber) {
            metaRows.push([
              formatLabel('referenceNumber', layout.language),
              docPayload.data.referenceNumber,
            ]);
          }
        }
        metaRows.push([formatLabel('currency', layout.language), docCurrency]);
        metaRows.push([formatLabel('status', layout.language), docPayload.data.status]);

        const wrappedPartyLines = visibility.showCustomerDetails
          ? partyLines.flatMap((l) => wrapForCtx(l, boxW - pt(14), 8.5, false))
          : [];
        const partyBoxH = visibility.showCustomerDetails
          ? pt(22) + Math.max(1, wrappedPartyLines.length) * pt(11.5)
          : 0;
        const metaBoxH = visibility.showDates ? pt(16) + metaRows.length * pt(13) : 0;
        const boxH = Math.max(partyBoxH, metaBoxH);

        if (visibility.showCustomerDetails) {
          ctx.fillStyle = '#f8fafc';
          ctx.strokeStyle = '#cbd5e1';
          ctx.lineWidth = Math.max(1, pt(0.75));
          ctx.fillRect(left, boxStartY, boxW, boxH);
          ctx.strokeRect(left, boxStartY, boxW, boxH);

          let py = boxStartY + pt(6);
          ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
          ctx.fillStyle = '#64748b';
          const partyHeadingKey: DocumentPrintLabelKey =
            docPayload.type === 'QUOTATION'
              ? 'quotedFor'
              : docPayload.type === 'INVOICE'
              ? 'billedTo'
              : 'receivedFrom';
          ctx.fillText(formatLabel(partyHeadingKey, layout.language).toUpperCase(), left + pt(7), py);
          py += pt(11);

          wrappedPartyLines.forEach((line, idx) => {
            ctx.font = idx === 0 ? `700 ${pt(9.5)}px ${sansFont}` : `400 ${pt(8.5)}px ${sansFont}`;
            ctx.fillStyle = idx === 0 ? '#0f172a' : '#475569';
            ctx.fillText(line, left + pt(7), py);
            py += pt(11.5);
          });
        }

        if (visibility.showDates) {
          const metaX = left + boxW + boxGap;
          ctx.strokeStyle = '#cbd5e1';
          ctx.lineWidth = Math.max(1, pt(0.75));
          ctx.strokeRect(metaX, boxStartY, boxW, boxH);
          let my = boxStartY + pt(7);
          for (const [k, v] of metaRows) {
            ctx.font = `400 ${pt(8.5)}px ${sansFont}`;
            ctx.fillStyle = '#64748b';
            ctx.fillText(`${k}:`, metaX + pt(7), my);
            ctx.textAlign = 'right';
            ctx.font = `600 ${pt(8.5)}px ${sansFont}`;
            ctx.fillStyle = '#0f172a';
            ctx.fillText(v, metaX + boxW - pt(7), my);
            ctx.textAlign = 'left';
            my += pt(13);
          }
        }

        y = boxStartY + boxH + pt(12);
      }
    } else {
      // Continuation page compact header
      ctx.font = `700 ${pt(8)}px ${sansFont}`;
      ctx.fillStyle = '#64748b';
      ctx.textBaseline = 'top';
      ctx.fillText(
        `${companyName}  •  ${resolvedTitle.toUpperCase()}  •  ${docNumber || 'DRAFT PREVIEW'} (Page ${page.pageNumber} of ${page.totalPages})`,
        left,
        y
      );
      y += pt(13);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(1, pt(0.5));
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      y += pt(10);
    }

    // Table Section (when page has lines)
    if (page.lines.length > 0) {
      const headerH = pt(20);

      if (docPayload.type !== 'RECEIPT') {
        const cols = resolveImageExportColumns(layout, contentW);
        const cellPadX = pt(5);

        if (visibility.showTableHeadings) {
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(left, y, contentW, headerH);
          ctx.fillStyle = '#ffffff';
          ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
          ctx.textBaseline = 'middle';

          let cx = left;
          for (const col of cols) {
            ctx.textAlign = col.align;
            const maxHeaderW = Math.max(pt(10), col.width - cellPadX * 2);
            const tx = col.align === 'right' ? cx + col.width - cellPadX : cx + cellPadX;
            ctx.fillText(col.label, tx, y + headerH / 2, maxHeaderW);
            cx += col.width;
          }
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          y += headerH;
        }

        const rowPad = layout.serviceLayout === 'compact' ? pt(4) : pt(6);
        const measureFlowCellPx = (text: string, weight: '400' | '600' = '400', sizePt = 8.5) => {
          ctx.font = `${weight} ${pt(sizePt)}px ${sansFont}`;
          return ctx.measureText(text).width;
        };

        page.lines.forEach((rawLine, idx) => {
          const line = rawLine as (typeof docPayload.data.lines)[number];
          const cellLinesByKey = new Map<ImageExportColumnKey, { lines: string[]; secondaryStartIdx: number }>();
          let maxLineCount = 1;

          for (const col of cols) {
            const innerW = Math.max(pt(12), col.width - cellPadX * 2);
            if (col.key === 'sn') {
              cellLinesByKey.set('sn', { lines: [String(line.lineNumber || idx + 1)], secondaryStartIdx: 99 });
            } else if (col.key === 'desc') {
              const lines = wrapForCtx(line.itemDescription || '', innerW, 8.5, false);
              cellLinesByKey.set('desc', { lines: lines.length ? lines : [''], secondaryStartIdx: 99 });
            } else if (col.key === 'qty') {
              const lines = layoutImageTableCellLines(String(line.quantity), innerW, (s) => measureFlowCellPx(s, '400'));
              cellLinesByKey.set('qty', { lines, secondaryStartIdx: 99 });
            } else if (col.key === 'rate') {
              const lines = layoutImageTableCellLines(fmt(line.unitPrice), innerW, (s) => measureFlowCellPx(s, '400'));
              cellLinesByKey.set('rate', { lines, secondaryStartIdx: 99 });
            } else if (col.key === 'disc') {
              const lines = layoutImageTableCellLines(fmt(line.discountAmount), innerW, (s) => measureFlowCellPx(s, '400'));
              cellLinesByKey.set('disc', { lines, secondaryStartIdx: 99 });
            } else if (col.key === 'tax') {
              const primaryLines = layoutImageTableCellLines(fmt(line.taxAmount), innerW, (s) => measureFlowCellPx(s, '400'));
              const secondaryStartIdx = primaryLines.length;
              const lines =
                layout.serviceLayout === 'detailed'
                  ? [
                      ...primaryLines,
                      ...layoutImageTableCellLines(
                        `(${Number(line.taxRate).toFixed(1)}%)`,
                        innerW,
                        (s) => measureFlowCellPx(s, '400', 7.5)
                      ),
                    ]
                  : primaryLines;
              cellLinesByKey.set('tax', { lines, secondaryStartIdx });
            } else if (col.key === 'amt') {
              const lines = layoutImageTableCellLines(fmt(line.lineTotal), innerW, (s) => measureFlowCellPx(s, '600'));
              cellLinesByKey.set('amt', { lines, secondaryStartIdx: 99 });
            }
            const count = cellLinesByKey.get(col.key)?.lines.length || 1;
            if (count > maxLineCount) maxLineCount = count;
          }

          const rowH = Math.max(pt(18), maxLineCount * pt(11) + rowPad * 2);

          if (idx % 2 === 1) {
            ctx.fillStyle = '#f8fafc';
            ctx.fillRect(left, y, contentW, rowH);
          }

          ctx.textBaseline = 'top';
          let colX = left;
          for (const col of cols) {
            const innerW = Math.max(pt(12), col.width - cellPadX * 2);
            const cell = cellLinesByKey.get(col.key);
            const drawX = col.align === 'right' ? colX + col.width - cellPadX : colX + cellPadX;
            ctx.textAlign = col.align;
            (cell?.lines || []).forEach((lineText, li) => {
              const isSecondaryTax = col.key === 'tax' && li >= (cell?.secondaryStartIdx ?? 99);
              ctx.fillStyle = isSecondaryTax ? '#64748b' : '#0f172a';
              ctx.font =
                col.key === 'amt'
                  ? `600 ${pt(8.5)}px ${sansFont}`
                  : isSecondaryTax
                  ? `400 ${pt(7.5)}px ${sansFont}`
                  : `400 ${pt(8.5)}px ${sansFont}`;
              ctx.fillText(lineText, drawX, y + rowPad + li * pt(11), innerW);
            });
            colX += col.width;
          }
          ctx.textAlign = 'left';

          y += rowH;
          ctx.strokeStyle = '#e2e8f0';
          ctx.lineWidth = Math.max(1, pt(0.5));
          ctx.beginPath();
          ctx.moveTo(left, y);
          ctx.lineTo(right, y);
          ctx.stroke();
        });
      } else {
        const cols = [
          { label: '#', width: contentW * 0.08, align: 'left' as const },
          {
            label: formatLabel('invoiceNumber', layout.language).toUpperCase(),
            width: contentW * 0.42,
            align: 'left' as const,
          },
          {
            label: formatLabel('grandTotal', layout.language).toUpperCase(),
            width: contentW * 0.25,
            align: 'right' as const,
          },
          {
            label: formatLabel('amountPaid', layout.language).toUpperCase(),
            width: contentW * 0.25,
            align: 'right' as const,
          },
        ];

        if (visibility.showTableHeadings) {
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(left, y, contentW, headerH);
          ctx.fillStyle = '#ffffff';
          ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
          ctx.textBaseline = 'middle';

          let cx = left;
          for (const col of cols) {
            ctx.textAlign = col.align;
            ctx.fillText(
              col.label,
              col.align === 'right' ? cx + col.width - pt(5) : cx + pt(5),
              y + headerH / 2
            );
            cx += col.width;
          }
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          y += headerH;
        }

        page.lines.forEach((rawAlloc, idx) => {
          const alloc = rawAlloc as (typeof docPayload.data.allocations)[number];
          const rowH = pt(20);
          if (idx % 2 === 1) {
            ctx.fillStyle = '#f8fafc';
            ctx.fillRect(left, y, contentW, rowH);
          }
          ctx.font = `400 ${pt(8.5)}px ${sansFont}`;
          ctx.fillStyle = '#0f172a';
          ctx.fillText(String(idx + 1), left + pt(5), y + pt(5));
          ctx.fillText(alloc.invoiceNumber, left + cols[0].width + pt(5), y + pt(5));
          ctx.textAlign = 'right';
          ctx.fillText(
            fmt(alloc.invoiceTotal),
            left + cols[0].width + cols[1].width + cols[2].width - pt(5),
            y + pt(5)
          );
          ctx.font = `600 ${pt(8.5)}px ${sansFont}`;
          ctx.fillText(fmt(alloc.allocatedAmount), right - pt(5), y + pt(5));
          ctx.textAlign = 'left';
          y += rowH;
        });
      }

      y = Math.min(footerTopPx, y + pt(12));
    }

    const resolvedBankDataForDraw = resolvePrintableBankDetails({
      document: docPayload,
      layout,
      companyBankDetails: context.companyBankDetails,
      bankAccount,
      isDraftPreview: effectiveDraftPreview,
    });
    const bankBlockForDraw = formatBankDetailsBlock(
      resolvedBankDataForDraw,
      layout,
      layout.language
    );

    const bankGeo = plan.bankGeometry;
    const qrGeo = plan.qrGeometry;
    const bankBoxGeoPx = resolveCanvasBankBoxGeometry({
      bankGeo,
      left,
      right,
      contentWidth: contentW,
      toUnitFromMm: (mmVal) => pt(mmToPt(mmVal)),
      toUnitFromPt: pt,
    });
    const bankBoxWidthPx = bankBoxGeoPx.bankBoxWidth;
    const bankBoxXPx = bankBoxGeoPx.bankBoxX;
    const bankMinHPx = bankBoxGeoPx.bankMinH;

    const isSinglePageCanvas = page.pageNumber === 1 && page.totalPages === 1;
    const bankStandaloneWidthPx = bankBoxGeoPx.bankStandaloneWidth;

    const measureCanvasBankBox = (block: FormattedBankDetailsBlock, bw: number) =>
      measureBankDetailsBoxLayout({
        block,
        boxWidth: bw,
        bankGeo,
        bankMinH: bankMinHPx,
        toUnitFromPt: pt,
        wrapText: (text, maxW, fontPt, weight) => wrapForCtx(text, maxW, fontPt, weight),
      });

    const qrImgWPx = mm(qrGeo.widthMm);
    const qrImgHPx = mm(qrGeo.heightMm);
    const qrBoxPad = pt(6);
    const qrBoxW = Math.min(contentW, Math.max(qrImgWPx + qrBoxPad * 2, pt(76)));
    const qrBoxH = showQr && qrImg ? qrImgHPx + qrBoxPad * 2 + pt(14) : 0;
    const qrLabelText = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
    const qrPreferredXPx = qrGeo.useCustomVisualGeometry
      ? Math.max(left, Math.min(right - qrBoxW, mm(qrGeo.xMm)))
      : qrGeo.derivedHorizontalPosition === 'left'
      ? left
      : right - qrBoxW;

    const sigBoxWPx = pt(130);
    const sigXPx = right - sigBoxWPx;
    const leftmostSigOrSealXPx =
      sealImg && visibility.showSeal ? sigXPx - pt(56) : sigXPx;
    const qrInSigSectionCanvas = Boolean(showQr && qrImg && qrGeo.placementZone !== 'above-terms');
    const qrCollidesWithSigOrSealCanvas = Boolean(
      qrInSigSectionCanvas &&
        visibility.showSignatureBlock &&
        qrGeo.placementZone === 'beside-signature' &&
        (plan.qrStackedAboveSignature || qrPreferredXPx + qrBoxW + pt(8) > leftmostSigOrSealXPx)
    );
    const qrStackedWithSigCanvas = Boolean(
      qrInSigSectionCanvas &&
        visibility.showSignatureBlock &&
        (qrGeo.placementZone === 'above-signature' ||
          qrGeo.placementZone === 'below-signature' ||
          qrCollidesWithSigOrSealCanvas)
    );

    const sigTitleForBudget =
      layout.signatoryTitle || effectiveProfile?.documentBranding?.signatureTitle || '';
    const sigPlannedPx = (() => {
      if (!visibility.showSignatureBlock) return 0;
      let sy = sigImg && visibility.showSignature ? pt(33) : pt(24);
      if (visibility.showSignatoryLabels) {
        sy += pt(4 + 11 + (sigTitleForBudget ? 10 : 0));
      }
      return Math.max(sy, sealImg && visibility.showSeal ? pt(48) : 0);
    })();

    const notesPlannedPx =
      page.notesLines.length > 0
        ? (page.notesHeading ? pt(10) : 0) + page.notesLines.length * pt(10.5) + pt(5)
        : 0;
    const termsPlannedPx =
      visibility.showTermsAndConditions && page.termsLines.length > 0
        ? (page.termsHeading ? pt(10) : 0) + page.termsLines.length * pt(10.5) + pt(8)
        : 0;
    const bankBelowTermsPlannedPx =
      page.includeBankBelowTerms && bankBlockForDraw
        ? measureCanvasBankBox(bankBlockForDraw, bankStandaloneWidthPx).bankH + pt(10)
        : 0;
    const bankBelowSigPlannedPx =
      page.includeBankBelowSignature && bankBlockForDraw
        ? measureCanvasBankBox(bankBlockForDraw, bankStandaloneWidthPx).bankH + pt(10)
        : 0;
    const qrAndSigPlannedPx = !page.includeQrAndSignature
      ? 0
      : qrInSigSectionCanvas && visibility.showSignatureBlock
        ? qrStackedWithSigCanvas
          ? qrBoxH + pt(10) + sigPlannedPx + pt(8)
          : Math.max(qrBoxH, sigPlannedPx) + pt(8)
        : qrInSigSectionCanvas
          ? qrBoxH + pt(8)
          : visibility.showSignatureBlock
            ? sigPlannedPx + pt(8)
            : 0;

    const resolveSafeCanvasTargetY = (
      targetMm: number,
      boxHPx: number,
      reservedBelowPx = 0
    ): number =>
      computeSafeCanvasTargetY({
        isSinglePage: isSinglePageCanvas,
        currentYPx: y,
        targetYPx: mm(targetMm),
        boxHPx,
        footerTopPx,
        reservedBelowPx,
      });

    const drawCanvasBankBox = (
      block: FormattedBankDetailsBlock,
      bx: number,
      byStart: number,
      bw: number
    ): number => {
      const measured = measureCanvasBankBox(block, bw);
      const {
        bodyPt,
        headPt,
        bodyWeight,
        align,
        headingLines,
        wrappedBankLines,
        headStep,
        rowStep,
        bankH,
      } = measured;
      ctx.fillStyle = '#f8fafc';
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(1, pt(0.75));
      ctx.fillRect(bx, byStart, bw, bankH);
      ctx.strokeRect(bx, byStart, bw, bankH);

      const textAnchorX =
        align === 'center' ? bx + bw / 2 : align === 'right' ? bx + bw - pt(7) : bx + pt(7);
      ctx.textAlign = align;

      let by = byStart + pt(6);
      ctx.font = `700 ${pt(headPt)}px ${sansFont}`;
      ctx.fillStyle = '#475569';
      for (const hl of headingLines) {
        ctx.fillText(hl, textAnchorX, by);
        by += headStep;
      }
      ctx.font = `${bodyWeight} ${pt(bodyPt)}px ${sansFont}`;
      ctx.fillStyle = '#0f172a';
      for (const bl of wrappedBankLines) {
        ctx.fillText(bl, textAnchorX, by);
        by += rowStep;
      }
      ctx.textAlign = 'left';
      return byStart + bankH;
    };

    const drawQrBlock = (qx: number, qy: number) => {
      if (!qrImg || qrBoxH <= 0) return qy;
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = Math.max(1, pt(0.75));
      ctx.fillRect(qx, qy, qrBoxW, qrBoxH);
      ctx.strokeRect(qx, qy, qrBoxW, qrBoxH);
      const innerW = Math.max(pt(12), qrBoxW - qrBoxPad * 2);
      const drawW = Math.min(innerW, qrImgWPx);
      const imgX =
        qrGeo.align === 'left'
          ? qx + qrBoxPad
          : qrGeo.align === 'right'
          ? qx + qrBoxW - qrBoxPad - drawW
          : qx + (qrBoxW - drawW) / 2;
      if (qrGeo.lockAspectRatio) {
        drawContainedImage(ctx, qrImg, imgX, qy + qrBoxPad, drawW, qrImgHPx, qrGeo.align);
      } else {
        ctx.drawImage(qrImg, imgX, qy + qrBoxPad, drawW, qrImgHPx);
      }
      ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
      ctx.fillStyle = '#334155';
      ctx.textAlign = qrGeo.align;
      const labelAnchorX =
        qrGeo.align === 'left'
          ? qx + qrBoxPad
          : qrGeo.align === 'right'
          ? qx + qrBoxW - qrBoxPad
          : qx + qrBoxW / 2;
      ctx.fillText(qrLabelText, labelAnchorX, qy + qrBoxPad + qrImgHPx + pt(3));
      ctx.textAlign = 'left';
      return qy + qrBoxH;
    };

    // Bank Details (beside-totals) & Financial Totals (planned page placement)
    if (page.includeBankAndTotals) {
      const summaryY = y;
      const totalsW = bankBoxGeoPx.totalsWidth;
      const totalsX = bankBoxGeoPx.totalsX;
      const bankBesideW = bankBoxGeoPx.bankBesideWidth;

      let bankEndY = summaryY;
      if (bankBlockForDraw && bankGeo.placementZone === 'beside-totals') {
        bankEndY = drawCanvasBankBox(bankBlockForDraw, bankBoxXPx, summaryY, bankBesideW);
      }

      let totalsEndY = summaryY;
      if (visibility.showFinancialTotals) {
        const totalRows: Array<{ label: string; value: string; bold?: boolean }> =
          docPayload.type === 'RECEIPT'
            ? [
                {
                  label: formatLabel('amountReceived', layout.language),
                  value: fmt(docPayload.data.amount),
                  bold: true,
                },
                {
                  label: formatLabel('allocatedTotal', layout.language),
                  value: fmt(docPayload.data.allocatedTotal),
                },
                {
                  label: formatLabel('unallocatedCredit', layout.language),
                  value: fmt(docPayload.data.unallocatedAmount),
                },
              ]
            : [
                { label: formatLabel('subtotal', layout.language), value: fmt(docPayload.data.subtotal) },
                {
                  label: formatLabel('totalDiscount', layout.language),
                  value: `-${fmt(docPayload.data.discountTotal)}`,
                },
                ...(layout.showTaxBreakdown
                  ? [
                      {
                        label: formatLabel('totalTax', layout.language),
                        value: fmt(docPayload.data.taxTotal),
                      },
                    ]
                  : []),
                {
                  label: formatLabel('grandTotal', layout.language),
                  value: fmt(docPayload.data.total),
                  bold: true,
                },
                ...(docPayload.type === 'INVOICE'
                  ? [
                      {
                        label: formatLabel('amountPaid', layout.language),
                        value: fmt(docPayload.data.amountPaid),
                      },
                      {
                        label: formatLabel('balanceDue', layout.language),
                        value: fmt(docPayload.data.balanceDue),
                        bold: true,
                      },
                    ]
                  : []),
              ];

        const totalsH = pt(12) + totalRows.length * pt(14);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = Math.max(1, pt(0.75));
        ctx.strokeRect(totalsX, summaryY, totalsW, totalsH);
        let ty = summaryY + pt(7);
        for (const tr of totalRows) {
          ctx.font = tr.bold ? `700 ${pt(9)}px ${sansFont}` : `400 ${pt(8.5)}px ${sansFont}`;
          ctx.fillStyle = tr.bold ? '#0f172a' : '#475569';
          ctx.fillText(tr.label, totalsX + pt(7), ty);
          ctx.textAlign = 'right';
          ctx.fillStyle = '#0f172a';
          ctx.fillText(tr.value, totalsX + totalsW - pt(7), ty);
          ctx.textAlign = 'left';
          ty += pt(14);
        }
        totalsEndY = summaryY + totalsH;
      }

      y = Math.min(footerTopPx, Math.max(bankEndY, totalsEndY) + pt(12));
    }

    const reserveAfterPreTermsBank =
      (page.includeQrAboveTerms && showQr && qrImg ? qrBoxH + pt(10) : 0) +
      notesPlannedPx +
      termsPlannedPx +
      bankBelowTermsPlannedPx +
      qrAndSigPlannedPx +
      bankBelowSigPlannedPx;

    if (page.includeBankBottomRight && bankBlockForDraw) {
      const bx = bankGeo.useCustomVisualGeometry ? bankBoxXPx : right - bankBoxWidthPx;
      const bankBoxH = measureCanvasBankBox(bankBlockForDraw, bankBoxWidthPx).bankH;
      const by = bankGeo.useCustomVisualGeometry
        ? resolveSafeCanvasTargetY(bankGeo.yMm, bankBoxH, reserveAfterPreTermsBank + pt(10))
        : y;
      y = Math.min(
        footerTopPx,
        drawCanvasBankBox(bankBlockForDraw, bx, by, bankBoxWidthPx) + pt(10)
      );
    }

    if (page.includeBankAboveTerms && bankBlockForDraw) {
      const bw = bankGeo.useCustomVisualGeometry ? bankBoxWidthPx : contentW;
      const bx = bankGeo.useCustomVisualGeometry ? bankBoxXPx : left;
      const bankBoxH = measureCanvasBankBox(bankBlockForDraw, bw).bankH;
      const by = bankGeo.useCustomVisualGeometry
        ? resolveSafeCanvasTargetY(bankGeo.yMm, bankBoxH, reserveAfterPreTermsBank + pt(10))
        : y;
      y = Math.min(footerTopPx, drawCanvasBankBox(bankBlockForDraw, bx, by, bw) + pt(10));
    }

    if (page.includeQrAboveTerms && showQr && qrImg) {
      const reserveAfterQrAboveTerms =
        notesPlannedPx +
        termsPlannedPx +
        bankBelowTermsPlannedPx +
        qrAndSigPlannedPx +
        bankBelowSigPlannedPx;
      const qy = qrGeo.useCustomVisualGeometry
        ? resolveSafeCanvasTargetY(qrGeo.yMm, qrBoxH, reserveAfterQrAboveTerms + pt(10))
        : y;
      y = Math.min(footerTopPx, drawQrBlock(qrPreferredXPx, qy) + pt(10));
    }

    // Notes Slice (paginated cleanly above footerTopPx)
    if (page.notesLines.length > 0) {
      if (page.notesHeading) {
        ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
        ctx.fillStyle = '#64748b';
        ctx.fillText(formatLabel('notes', layout.language).toUpperCase(), left, y);
        y += pt(10);
      }
      ctx.font = `400 ${pt(8)}px ${sansFont}`;
      ctx.fillStyle = '#334155';
      for (const nl of page.notesLines) {
        if (y + pt(10.5) > footerTopPx) break;
        ctx.fillText(nl, left, y);
        y += pt(10.5);
      }
      y = Math.min(footerTopPx, y + pt(5));
    }

    // Terms & Conditions Slice (paginated cleanly above footerTopPx)
    if (visibility.showTermsAndConditions && page.termsLines.length > 0) {
      if (page.termsHeading) {
        ctx.font = `700 ${pt(7.5)}px ${sansFont}`;
        ctx.fillStyle = '#64748b';
        ctx.fillText(formatLabel('termsAndConditions', layout.language).toUpperCase(), left, y);
        y += pt(10);
      }
      ctx.font = `400 ${pt(8)}px ${sansFont}`;
      ctx.fillStyle = '#334155';
      for (const tl of page.termsLines) {
        if (y + pt(10.5) > footerTopPx) break;
        ctx.fillText(tl, left, y);
        y += pt(10.5);
      }
      y = Math.min(footerTopPx, y + pt(8));
    }

    if (page.includeBankBelowTerms && bankBlockForDraw) {
      const bw = bankGeo.useCustomVisualGeometry ? bankBoxWidthPx : contentW;
      const bx = bankGeo.useCustomVisualGeometry ? bankBoxXPx : left;
      const bankBoxH = measureCanvasBankBox(bankBlockForDraw, bw).bankH;
      const by = bankGeo.useCustomVisualGeometry
        ? resolveSafeCanvasTargetY(
            bankGeo.yMm,
            bankBoxH,
            qrAndSigPlannedPx + bankBelowSigPlannedPx + pt(10)
          )
        : y;
      y = Math.min(footerTopPx, drawCanvasBankBox(bankBlockForDraw, bx, by, bw) + pt(10));
    }

    // Payment QR + Signature & Seal Row (strictly non-overlapping against BOTH Seal and Signature)
    if (page.includeQrAndSignature) {
      const sigBoxW = sigBoxWPx;
      const sigX = sigXPx;
      const qrInSig = qrInSigSectionCanvas;
      const drawQrAboveSig =
        qrInSig &&
        (qrGeo.placementZone === 'above-signature' || qrCollidesWithSigOrSealCanvas);

      if (drawQrAboveSig) {
        const qy = qrGeo.useCustomVisualGeometry
          ? resolveSafeCanvasTargetY(
              qrGeo.yMm,
              qrBoxH,
              sigPlannedPx + bankBelowSigPlannedPx + pt(18)
            )
          : y;
        y = Math.min(footerTopPx, drawQrBlock(qrPreferredXPx, qy) + pt(10));
      }

      const rowStartY = y;
      let leftBlockEndY = rowStartY;
      if (
        qrInSig &&
        !drawQrAboveSig &&
        (qrGeo.placementZone === 'beside-signature' || !visibility.showSignatureBlock)
      ) {
        const qy = qrGeo.useCustomVisualGeometry
          ? resolveSafeCanvasTargetY(qrGeo.yMm, qrBoxH, bankBelowSigPlannedPx + pt(8))
          : rowStartY;
        leftBlockEndY = drawQrBlock(qrPreferredXPx, qy);
      }

      let rightBlockEndY = rowStartY;
      if (visibility.showSignatureBlock) {
        let sy = rowStartY;

        if (sealImg && visibility.showSeal) {
          drawContainedImage(ctx, sealImg, sigX - pt(56), sy, pt(46), pt(46), 'center');
        }
        if (sigImg && visibility.showSignature) {
          drawContainedImage(ctx, sigImg, sigX, sy, sigBoxW, pt(30), 'center');
          sy += pt(33);
        } else {
          sy += pt(24);
        }

        if (visibility.showSignatoryLabels) {
          ctx.strokeStyle = '#94a3b8';
          ctx.lineWidth = Math.max(1, pt(0.75));
          ctx.beginPath();
          ctx.moveTo(sigX, sy);
          ctx.lineTo(sigX + sigBoxW, sy);
          ctx.stroke();
          sy += pt(4);

          const sigName =
            layout.signatoryName ||
            effectiveProfile?.documentBranding?.signatoryName ||
            layout.signatureLabel ||
            formatLabel('authorizedSignature', layout.language);
          const sigTitle =
            layout.signatoryTitle || effectiveProfile?.documentBranding?.signatureTitle || '';

          ctx.textAlign = 'center';
          ctx.font = `600 ${pt(8.5)}px ${sansFont}`;
          ctx.fillStyle = '#0f172a';
          ctx.fillText(sigName, sigX + sigBoxW / 2, sy);
          sy += pt(11);
          if (sigTitle) {
            ctx.font = `400 ${pt(7.5)}px ${sansFont}`;
            ctx.fillStyle = '#64748b';
            ctx.fillText(sigTitle, sigX + sigBoxW / 2, sy);
            sy += pt(10);
          }
          ctx.textAlign = 'left';
        }
        rightBlockEndY = Math.max(sy, rowStartY + (sealImg && visibility.showSeal ? pt(48) : 0));
      }

      y = Math.max(leftBlockEndY, rightBlockEndY) + pt(8);

      if (qrInSig && qrGeo.placementZone === 'below-signature' && visibility.showSignatureBlock) {
        const qy = qrGeo.useCustomVisualGeometry
          ? resolveSafeCanvasTargetY(qrGeo.yMm, qrBoxH, bankBelowSigPlannedPx + pt(8))
          : y;
        y = Math.min(footerTopPx, drawQrBlock(qrPreferredXPx, qy) + pt(8));
      }
    }

    if (page.includeBankBelowSignature && bankBlockForDraw) {
      const bw = bankGeo.useCustomVisualGeometry ? bankBoxWidthPx : contentW;
      const bx = bankGeo.useCustomVisualGeometry ? bankBoxXPx : left;
      const bankBoxH = measureCanvasBankBox(bankBlockForDraw, bw).bankH;
      const by = bankGeo.useCustomVisualGeometry
        ? resolveSafeCanvasTargetY(bankGeo.yMm, bankBoxH, pt(4))
        : y;
      y = Math.min(footerTopPx, drawCanvasBankBox(bankBlockForDraw, bx, by, bw) + pt(8));
    }

    // Footer & Page Counter (strictly respects visibility.showFooter)
    if (visibility.showFooter) {
      const footerY = bottom - pt(12);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = Math.max(1, pt(0.5));
      ctx.beginPath();
      ctx.moveTo(left, footerY - pt(4));
      ctx.lineTo(right, footerY - pt(4));
      ctx.stroke();

      ctx.font = `400 ${pt(7.5)}px ${sansFont}`;
      ctx.fillStyle = '#64748b';
      ctx.textBaseline = 'top';
      const footerParts = [
        layout.footerText || '',
        layout.showPrintedTimestamp
          ? `${formatLabel('generatedOn', layout.language)}: ${printedAtLabel} (${timezone})`
          : '',
      ].filter(Boolean);
      if (footerParts.length > 0) {
        ctx.fillText(footerParts.join('  |  '), left, footerY);
      }
      ctx.textAlign = 'right';
      ctx.fillText(`Page ${page.pageNumber} of ${page.totalPages}`, right, footerY);
      ctx.textAlign = 'left';
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) =>
          b ? resolve(b) : reject(new Error(`Failed to encode ${options.format.toUpperCase()} image.`)),
        mimeType,
        options.format === 'jpg' ? jpegQuality : undefined
      );
    });
    pageBuffers.push(new Uint8Array(await blob.arrayBuffer()));
  }

  const packaged = packageRenderedImagePages(
    docPayload,
    pageBuffers,
    options.format,
    effectiveDraftPreview
  );
  return {
    blob: new Blob([packaged.bytes.buffer as ArrayBuffer], { type: packaged.mimeType }),
    fileName: packaged.fileName,
    pageCount: packaged.pageCount,
    isZip: packaged.isZip,
  };
}
