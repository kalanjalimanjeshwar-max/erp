import {
  AlignmentType,
  BorderStyle,
  Document,
  HeightRule,
  ImageRun,
  OverlapType,
  Packer,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableAnchorType,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import {
  CompanyBankAccountItem,
  CompanyProfile,
  CustomerReceiptItem,
  DocumentLanguage,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  InvoiceItem,
  QuotationItem,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../types.ts';
import {
  getVisualElementTypography,
  normalizeDocumentVisualElements,
} from '../branding.ts';
import { PAPER_DIMENSIONS_MM } from '../print-settings.ts';
import { DocumentPrintLabelKey, getDocumentLabel } from '../print-translations.ts';
import { formatMoney, normalizeCurrencyCode } from '../currency.ts';
import { formatDateTimeInTimezone, getEffectiveTimeZone } from '../timezone.ts';
import {
  type ExportableDocumentPayload,
  type DocumentExportBrandingImages,
  type DocumentExportContext,
  type PrintableBankDetailsData,
  type FormattedBankDetailsBlock,
  type ResolvedPaymentQrGeometry,
  type ResolvedBankDetailsGeometry,
  type PostTableVisualBlockInput,
  resolveDocumentTableColumns,
  resolveDocumentVisualGeometry,
  resolveIndependentColumnRowYMm,
  resolveInvoiceTableColumnValues,
  resolvePostTableVisualPlacement,
  resolveTableColumnDataText,
  resolveEffectivePrintLayout,
  resolveDocumentEffectiveBranding,
  adjustPostTableBlocksForFallbackReceipt,
  buildExportFileName,
  buildVoidReceiptNotice,
  estimateVoidReceiptBannerHeightMm,
  formatCompanyAddressLines,
  formatPaymentMethodLabel,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  formatCopyLabelText,
  isEffectiveDraftPreview,
  shouldDisplayPaymentQr,
  resolvePaymentQrDisplaySizeMm,
  resolvePaymentQrLayoutGeometry,
  resolveBankDetailsPosition,
  resolveBankDetailsLayoutGeometry,
  resolvePrintableBankDetails,
  resolveReceiptDisplayDecimals,
  resolveVisualReceiptBodyGeometry,
  formatBankDetailsBlock,
} from './document-branding.ts';

export {
  type ExportableDocumentPayload,
  type DocumentExportBrandingImages,
  type DocumentExportContext,
  type PrintableBankDetailsData,
  type FormattedBankDetailsBlock,
  type ResolvedPaymentQrGeometry,
  type ResolvedBankDetailsGeometry,
  resolveEffectivePrintLayout,
  resolveDocumentEffectiveBranding,
  buildExportFileName,
  buildVoidReceiptNotice,
  formatCompanyAddressLines,
  formatPaymentMethodLabel,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  formatCopyLabelText,
  shouldDisplayPaymentQr,
  resolvePaymentQrDisplaySizeMm,
  resolvePaymentQrLayoutGeometry,
  resolveBankDetailsPosition,
  resolveBankDetailsLayoutGeometry,
  resolvePrintableBankDetails,
  resolveReceiptDisplayDecimals,
  formatBankDetailsBlock,
};

const MM_TO_TWIPS = 56.6929133858;
const FONT_LATIN = 'Noto Sans';
const FONT_KANNADA = 'Noto Sans Kannada';

function mmToTwips(mm: number): number {
  return Math.round(mm * MM_TO_TWIPS);
}

function hasKannada(text: string): boolean {
  return /[\u0C80-\u0CFF]/.test(text);
}

function formatLabelText(key: DocumentPrintLabelKey, language: DocumentLanguage): string {
  const entry = getDocumentLabel(key, language);
  return entry.secondary ? `${entry.primary} / ${entry.secondary}` : entry.primary;
}

function resolveDocxFontFamily(family?: VisualTextFontFamily): string {
  if (family === 'serif') return 'Georgia';
  if (family === 'mono') return 'Courier New';
  if (family === 'noto-kannada') return FONT_KANNADA;
  return FONT_LATIN;
}

function isBoldWeight(weight?: VisualTextFontWeight): boolean {
  return weight === '600' || weight === '700';
}

function makeTextRuns(
  text: string,
  options?: {
    bold?: boolean;
    size?: number; // half-points (20 = 10pt)
    color?: string;
    italics?: boolean;
    fontFamily?: VisualTextFontFamily;
    letterSpacingPt?: number;
  }
): TextRun[] {
  const segments = text.split(/([\u0C80-\u0CFF\s]+)/).filter(Boolean);
  const latinFont = resolveDocxFontFamily(options?.fontFamily);
  const charSpacing =
    typeof options?.letterSpacingPt === 'number' && options.letterSpacingPt !== 0
      ? Math.round(options.letterSpacingPt * 20)
      : undefined;
  if (segments.length === 0) {
    return [
      new TextRun({
        text: '',
        font: latinFont,
        bold: options?.bold,
        size: options?.size ?? 20,
        color: options?.color ?? '0F172A',
        italics: options?.italics,
        ...(charSpacing !== undefined ? { characterSpacing: charSpacing } : {}),
      }),
    ];
  }
  return segments.map((seg) => {
    const isKn = hasKannada(seg);
    return new TextRun({
      text: seg,
      font: isKn ? FONT_KANNADA : latinFont,
      bold: options?.bold,
      size: options?.size ?? 20,
      color: options?.color ?? '0F172A',
      italics: options?.italics,
      ...(charSpacing !== undefined ? { characterSpacing: charSpacing } : {}),
    });
  });
}

function cellBorders(color = 'CBD5E1') {
  return {
    top: { style: BorderStyle.SINGLE, size: 4, color },
    bottom: { style: BorderStyle.SINGLE, size: 4, color },
    left: { style: BorderStyle.SINGLE, size: 4, color },
    right: { style: BorderStyle.SINGLE, size: 4, color },
  };
}

function noBorders() {
  return {
    top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
  };
}

function toDocxAlignment(align?: 'left' | 'center' | 'right'): (typeof AlignmentType)[keyof typeof AlignmentType] {
  if (align === 'center') return AlignmentType.CENTER;
  if (align === 'right') return AlignmentType.RIGHT;
  return AlignmentType.LEFT;
}

function detectRasterImageType(data?: Uint8Array | Buffer | null): 'png' | 'jpg' | null {
  if (!data || data.length < 8) return null;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return 'png';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'jpg';
  }
  return null;
}

function parseRasterImageDimensions(
  data?: Uint8Array | Buffer | null
): { widthPx: number; heightPx: number } | null {
  if (!data || data.length < 12) return null;
  // PNG: 8-byte signature + 4-byte length + "IHDR" + 4-byte big-endian width + 4-byte height
  if (
    data.length >= 24 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[12] === 0x49 &&
    data[13] === 0x48 &&
    data[14] === 0x44 &&
    data[15] === 0x52
  ) {
    const widthPx =
      ((data[16] << 24) | (data[17] << 16) | (data[18] << 8) | data[19]) >>> 0;
    const heightPx =
      ((data[20] << 24) | (data[21] << 16) | (data[22] << 8) | data[23]) >>> 0;
    return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : null;
  }

  // JPEG: SOI (0xFFD8) followed by segments until SOF0..SOF15 (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    let offset = 2;
    while (offset + 4 < data.length) {
      if (data[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < data.length && data[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= data.length) break;
      const marker = data[offset];
      offset += 1;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        continue;
      }
      if (offset + 2 > data.length) break;
      const segLen = (data[offset] << 8) | data[offset + 1];
      if (segLen < 2 || offset + segLen > data.length) break;
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof && segLen >= 7) {
        const heightPx = (data[offset + 3] << 8) | data[offset + 4];
        const widthPx = (data[offset + 5] << 8) | data[offset + 6];
        return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : null;
      }
      offset += segLen;
    }
  }

  return null;
}

function createRasterImageRun(
  data: Uint8Array | Buffer | null | undefined,
  widthMm: number,
  heightMm: number,
  altName: string,
  options?: { lockAspectRatio?: boolean }
): ImageRun | null {
  const type = detectRasterImageType(data);
  if (!type || !data) return null;
  const boxWidth = Math.max(16, Math.round((Math.max(6, widthMm) * 96) / 25.4));
  const boxHeight = Math.max(12, Math.round((Math.max(6, heightMm) * 96) / 25.4));
  let width = boxWidth;
  let height = boxHeight;

  if (options?.lockAspectRatio !== false) {
    const dims = parseRasterImageDimensions(data);
    if (dims && dims.widthPx > 0 && dims.heightPx > 0) {
      const naturalRatio = dims.widthPx / dims.heightPx;
      const boxRatio = boxWidth / boxHeight;
      if (naturalRatio > boxRatio) {
        width = boxWidth;
        height = Math.max(12, Math.round(boxWidth / naturalRatio));
      } else {
        height = boxHeight;
        width = Math.max(16, Math.round(boxHeight * naturalRatio));
      }
    }
  }

  return new ImageRun({
    type,
    data,
    transformation: { width, height },
    altText: {
      title: altName,
      description: altName,
      name: altName,
    },
  });
}

export function createWordDocument(context: DocumentExportContext): Document {
  const {
    document: docPayload,
    layoutOverride,
    bankAccount,
    isDraftPreview,
    brandingImages,
    copyLabel,
    includePaymentQr,
  } = context;
  const docType = docPayload.type;
  const effectiveDraftPreview = isEffectiveDraftPreview(docPayload, isDraftPreview);
  const { effectiveProfile: companyProfile, layout } = resolveDocumentEffectiveBranding(
    docPayload,
    context.companyProfile,
    layoutOverride,
    effectiveDraftPreview
  );
  const visualElements = normalizeDocumentVisualElements(
    layout.elements,
    layout.paperSize,
    layout.orientation,
    layout.margins
  );
  const useVisual = Boolean(layout.visualLayoutEnabled);
  const typoFor = (key: VisualElementKey) => {
    const typo = getVisualElementTypography(visualElements[key]);
    return {
      ...typo,
      bold: isBoldWeight(typo.fontWeight),
      halfPt: Math.round(typo.fontSizePt * 2),
      lineTwips: Math.round(typo.lineHeight * 240),
      docxAlign: toDocxAlignment(typo.align),
    };
  };

  const paperDims = PAPER_DIMENSIONS_MM[layout.paperSize] || PAPER_DIMENSIONS_MM.A4;
  const isLandscape = layout.orientation === 'landscape';
  const pageWidthMm = isLandscape ? paperDims.height : paperDims.width;
  const pageHeightMm = isLandscape ? paperDims.width : paperDims.height;

  const companyName = companyProfile?.name || 'CoreERP Enterprise';
  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
  const documentCurrency = normalizeCurrencyCode(
    docPayload.data.currency || companyProfile?.currency,
    companyProfile?.currency || 'INR'
  );

  const voidReceiptNotice = buildVoidReceiptNotice(docPayload, timezone);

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

  const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, {
    includeZoneAbbr: true,
  });

  const docGeo = resolveDocumentVisualGeometry(layout);
  const children: Array<Paragraph | Table> = [];

  const resolvedCopyLabel = formatCopyLabelText(copyLabel);

  const logoVisual = visualElements.logo;
  const companyNameVisual = visualElements.companyName;
  const headerVisual = visualElements.companyHeader;
  const titleVisual = visualElements.documentTitle;
  const docNumVisual = visualElements.documentNumber;

  const nameTypo = typoFor('companyName');
  const headerTypo = typoFor('companyHeader');
  const titleTypo = typoFor('documentTitle');
  const docNumTypo = typoFor('documentNumber');
  const customerTypo = typoFor('customerDetails');
  const datesTypo = typoFor('dates');
  const thTypo = typoFor('tableHeadings');
  const totalsTypo = typoFor('financialTotals');
  const bankTypo = typoFor('bankDetails');
  const termsTypo = typoFor('termsAndConditions');
  const sigLabelsTypo = typoFor('signatoryLabels');
  const footerTypo = typoFor('footer');

  const isVisEl = (key: VisualElementKey): boolean =>
    !useVisual || (docGeo.elements[key].configured && docGeo.elements[key].visible);

  const logoVisible = layout.showLogo && isVisEl('logo');
  const companyNameVisible = layout.showCompanyName && isVisEl('companyName');
  const companyHeaderVisible = isVisEl('companyHeader');
  const titleVisible = isVisEl('documentTitle');
  const docNumVisible = isVisEl('documentNumber');
  const customerVisible = isVisEl('customerDetails');
  const datesVisible = isVisEl('dates');
  const tableConfigured = !useVisual || docGeo.elements.tableHeadings.configured;
  const tableHeadingsVisible = isVisEl('tableHeadings');
  const totalsVisible = layout.showTotalsSummary && isVisEl('financialTotals');
  const footerVisible = isVisEl('footer');

  const resolvedTitleAlign =
    useVisual && titleVisual.align
      ? titleTypo.docxAlign
      : layout.titlePlacement === 'left'
      ? AlignmentType.LEFT
      : layout.titlePlacement === 'center'
      ? AlignmentType.CENTER
      : AlignmentType.RIGHT;

  const partyLabelKey: DocumentPrintLabelKey =
    docType === 'QUOTATION'
      ? 'quotedFor'
      : docType === 'INVOICE'
      ? 'billedTo'
      : 'receivedFrom';

  const docDate =
    docPayload.type === 'QUOTATION'
      ? docPayload.data.quotationDate
      : docPayload.type === 'INVOICE'
      ? docPayload.data.invoiceDate
      : docPayload.data.receiptDate;

  const resolvedBankData = resolvePrintableBankDetails({
    document: docPayload,
    layout,
    companyBankDetails: context.companyBankDetails,
    bankAccount,
    isDraftPreview: effectiveDraftPreview,
  });
  const bankBlock = formatBankDetailsBlock(resolvedBankData, layout, layout.language);
  const bankGeo = resolveBankDetailsLayoutGeometry(layout);
  const contentWidthMm = docGeo.contentWidthMm;

  const buildBankParagraphs = (block: FormattedBankDetailsBlock): Paragraph[] => {
    const align = bankGeo.useCustomVisualGeometry
      ? toDocxAlignment(bankGeo.align)
      : AlignmentType.LEFT;
    const bodyHalfPt = bankGeo.useCustomVisualGeometry ? bankTypo.halfPt : 18;
    const headHalfPt = bankGeo.useCustomVisualGeometry
      ? Math.max(13, bankTypo.halfPt - 2)
      : 16;
    const fontFam = bankGeo.useCustomVisualGeometry ? bankTypo.fontFamily : 'sans';
    const lineTwips = bankGeo.useCustomVisualGeometry ? bankTypo.lineTwips : undefined;
    const charSp = bankGeo.useCustomVisualGeometry ? bankTypo.letterSpacing : undefined;

    return [
      new Paragraph({
        alignment: align,
        spacing: { after: 50, ...(lineTwips ? { line: lineTwips } : {}) },
        children: makeTextRuns(block.heading.toUpperCase(), {
          bold: true,
          size: headHalfPt,
          color: '475569',
          fontFamily: fontFam,
          letterSpacingPt: charSp,
        }),
      }),
      ...block.rows.map(
        (row, idx) =>
          new Paragraph({
            alignment: align,
            spacing: {
              after: idx === block.rows.length - 1 ? 0 : 30,
              ...(lineTwips ? { line: lineTwips } : {}),
            },
            children: makeTextRuns(`${row.label}: ${row.value}`, {
              bold: bankGeo.useCustomVisualGeometry ? bankTypo.bold : false,
              size: bodyHalfPt,
              fontFamily: fontFam,
              letterSpacingPt: charSp,
            }),
          })
      ),
    ];
  };

  const totalsAlign = useVisual ? totalsTypo.docxAlign : AlignmentType.RIGHT;
  const totalParagraphs: Paragraph[] = [];
  if (totalsVisible) {
    if (docPayload.type !== 'RECEIPT') {
      totalParagraphs.push(
        new Paragraph({
          alignment: totalsAlign,
          spacing: { after: 40, line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('subtotal', layout.language)}: ${fmt(docPayload.data.subtotal)}`,
            {
              size: totalsTypo.halfPt,
              color: '475569',
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        }),
        new Paragraph({
          alignment: totalsAlign,
          spacing: { after: 40, line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('totalDiscount', layout.language)}: -${fmt(docPayload.data.discountTotal)}`,
            {
              size: totalsTypo.halfPt,
              color: '475569',
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        })
      );
      if (layout.showTaxBreakdown) {
        totalParagraphs.push(
          new Paragraph({
            alignment: totalsAlign,
            spacing: { after: 40, line: totalsTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('totalTax', layout.language)}: ${fmt(docPayload.data.taxTotal)}`,
              {
                size: totalsTypo.halfPt,
                color: '475569',
                fontFamily: totalsTypo.fontFamily,
                letterSpacingPt: totalsTypo.letterSpacing,
              }
            ),
          })
        );
      }
      totalParagraphs.push(
        new Paragraph({
          alignment: totalsAlign,
          spacing: { before: 40, after: 40, line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('grandTotal', layout.language)}: ${fmt(docPayload.data.total)}`,
            {
              bold: true,
              size: totalsTypo.halfPt + 3,
              color: '0F172A',
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        })
      );
      if (docPayload.type === 'INVOICE') {
        totalParagraphs.push(
          new Paragraph({
            alignment: totalsAlign,
            spacing: { after: 30, line: totalsTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('amountPaid', layout.language)}: ${fmt(docPayload.data.amountPaid)}`,
              {
                size: totalsTypo.halfPt,
                color: '475569',
                fontFamily: totalsTypo.fontFamily,
                letterSpacingPt: totalsTypo.letterSpacing,
              }
            ),
          }),
          new Paragraph({
            alignment: totalsAlign,
            spacing: { line: totalsTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('balanceDue', layout.language)}: ${fmt(docPayload.data.balanceDue)}`,
              {
                bold: true,
                size: totalsTypo.halfPt + 2,
                color: '0F172A',
                fontFamily: totalsTypo.fontFamily,
                letterSpacingPt: totalsTypo.letterSpacing,
              }
            ),
          })
        );
      }
    } else {
      totalParagraphs.push(
        new Paragraph({
          alignment: totalsAlign,
          spacing: { after: 40, line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('amountReceived', layout.language)}: ${fmt(docPayload.data.amount)}`,
            {
              bold: true,
              size: totalsTypo.halfPt + 2,
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        }),
        new Paragraph({
          alignment: totalsAlign,
          spacing: { after: 40, line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('allocatedTotal', layout.language)}: ${fmt(docPayload.data.allocatedTotal)}`,
            {
              size: totalsTypo.halfPt,
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        }),
        new Paragraph({
          alignment: totalsAlign,
          spacing: { line: totalsTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('unallocatedCredit', layout.language)}: ${fmt(docPayload.data.unallocatedAmount)}`,
            {
              size: totalsTypo.halfPt,
              fontFamily: totalsTypo.fontFamily,
              letterSpacingPt: totalsTypo.letterSpacing,
            }
          ),
        })
      );
    }
  } else {
    totalParagraphs.push(new Paragraph({ children: [] }));
  }

  const qrGeo = resolvePaymentQrLayoutGeometry(layout);
  const showQr =
    shouldDisplayPaymentQr({
      document: docPayload,
      layout,
      qrSource: brandingImages?.paymentQr,
      includePaymentQrOverride: includePaymentQr,
      isDraftPreview: effectiveDraftPreview,
    }) && isVisEl('paymentQr');
  const qrLabel = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
  const qrDocxAlign = toDocxAlignment(qrGeo.align);
  const makeQrImageRun = () => {
    if (!showQr) return null;
    if (useVisual) {
      const qrBox = docGeo.elements.paymentQr;
      const availW = Math.max(4, qrBox.widthMm - 2);
      const availH = Math.max(4, qrBox.heightMm - (qrBox.heightMm >= 14 ? 5 : 2));
      const fitScale = Math.min(availW / Math.max(1, qrBox.widthMm), availH / Math.max(1, qrBox.heightMm));
      const innerW = qrGeo.lockAspectRatio ? availW : Math.max(4, qrBox.widthMm * fitScale);
      const innerH = qrGeo.lockAspectRatio ? availH : Math.max(4, qrBox.heightMm * fitScale);
      return createRasterImageRun(brandingImages?.paymentQr, innerW, innerH, qrLabel, {
        lockAspectRatio: qrGeo.lockAspectRatio,
      });
    }
    return createRasterImageRun(
      brandingImages?.paymentQr,
      qrGeo.widthMm,
      qrGeo.heightMm,
      qrLabel,
      { lockAspectRatio: qrGeo.lockAspectRatio }
    );
  };

  const buildQrParagraphs = (
    imgRun: ImageRun | null,
    align: (typeof AlignmentType)[keyof typeof AlignmentType]
  ) =>
    imgRun
      ? [
          new Paragraph({
            alignment: align,
            spacing: { before: useVisual ? 10 : 40, after: useVisual ? 10 : 40 },
            children: [imgRun],
          }),
          new Paragraph({
            alignment: align,
            spacing: { after: useVisual ? 0 : 40 },
            children: makeTextRuns(qrLabel, {
              bold: true,
              size: useVisual ? 14 : 16,
              color: '334155',
            }),
          }),
        ]
      : [];

  const notesText = docPayload.data.notes;
  const termsText =
    (docPayload.type !== 'RECEIPT' ? docPayload.data.terms : null) || layout.defaultTermsText;
  const termsElConfiguredAndVisible = isVisEl('termsAndConditions');
  const termsVisible =
    layout.showTermsAndConditions && Boolean(termsText) && termsElConfiguredAndVisible;

  const signatoryName =
    layout.signatoryName ||
    companyProfile?.documentBranding?.signatoryName ||
    layout.signatureLabel ||
    formatLabelText('authorizedSignature', layout.language);
  const signatoryTitle =
    layout.signatoryTitle || companyProfile?.documentBranding?.signatureTitle || '';

  const footerParts = [
    layout.footerText || '',
    layout.showPrintedTimestamp
      ? `${formatLabelText('generatedOn', layout.language)}: ${printedAtLabel} (${timezone})`
      : '',
  ].filter(Boolean);

  const partyParagraphs: Paragraph[] = customerVisible
    ? [
        new Paragraph({
          alignment: customerTypo.docxAlign,
          spacing: { after: 40, line: customerTypo.lineTwips },
          children: makeTextRuns(formatLabelText(partyLabelKey, layout.language).toUpperCase(), {
            bold: true,
            size: Math.max(14, customerTypo.halfPt - 2),
            color: '64748B',
            fontFamily: customerTypo.fontFamily,
          }),
        }),
        new Paragraph({
          alignment: customerTypo.docxAlign,
          spacing: { after: 40, line: customerTypo.lineTwips },
          children: makeTextRuns(docPayload.data.customerName, {
            bold: true,
            size: Math.max(18, customerTypo.halfPt + 3),
            color: '0F172A',
            fontFamily: customerTypo.fontFamily,
            letterSpacingPt: customerTypo.letterSpacing,
          }),
        }),
      ]
    : [new Paragraph({ children: [] })];

  if (customerVisible && docPayload.type !== 'RECEIPT') {
    if (layout.showCustomerAddress && docPayload.data.customerAddress) {
      partyParagraphs.push(
        new Paragraph({
          alignment: customerTypo.docxAlign,
          spacing: { after: 30, line: customerTypo.lineTwips },
          children: makeTextRuns(docPayload.data.customerAddress, {
            bold: customerTypo.bold,
            size: customerTypo.halfPt,
            color: '475569',
            fontFamily: customerTypo.fontFamily,
            letterSpacingPt: customerTypo.letterSpacing,
          }),
        })
      );
    }
    if (
      layout.showCustomerContact &&
      (docPayload.data.customerEmail || docPayload.data.customerPhone)
    ) {
      partyParagraphs.push(
        new Paragraph({
          alignment: customerTypo.docxAlign,
          spacing: { after: 30, line: customerTypo.lineTwips },
          children: makeTextRuns(
            [docPayload.data.customerEmail, docPayload.data.customerPhone]
              .filter(Boolean)
              .join('  •  '),
            {
              bold: customerTypo.bold,
              size: customerTypo.halfPt,
              color: '475569',
              fontFamily: customerTypo.fontFamily,
              letterSpacingPt: customerTypo.letterSpacing,
            }
          ),
        })
      );
    }
    if (layout.showCustomerTaxId && docPayload.data.customerTaxId) {
      partyParagraphs.push(
        new Paragraph({
          alignment: customerTypo.docxAlign,
          spacing: { after: 20, line: customerTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('taxId', layout.language)}: ${docPayload.data.customerTaxId}`,
            {
              bold: customerTypo.bold,
              size: customerTypo.halfPt,
              color: '334155',
              fontFamily: customerTypo.fontFamily,
              letterSpacingPt: customerTypo.letterSpacing,
            }
          ),
        })
      );
    }
  }

  const metaParagraphs: Paragraph[] = [];
  if (datesVisible) {
    if (layout.numberPlacement === 'meta-grid' && docNumVisible) {
      metaParagraphs.push(
        new Paragraph({
          alignment: datesTypo.docxAlign,
          spacing: { after: 40, line: docNumTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText(docNumberLabelKey, layout.language)}: ${docNumber || 'DRAFT PREVIEW'}`,
            {
              bold: true,
              size: docNumTypo.halfPt,
              fontFamily: docNumTypo.fontFamily,
              letterSpacingPt: docNumTypo.letterSpacing,
            }
          ),
        })
      );
    }

    metaParagraphs.push(
      new Paragraph({
        alignment: datesTypo.docxAlign,
        spacing: { after: 40, line: datesTypo.lineTwips },
        children: makeTextRuns(`${formatLabelText('date', layout.language)}: ${docDate}`, {
          bold: datesTypo.bold,
          size: datesTypo.halfPt,
          fontFamily: datesTypo.fontFamily,
          letterSpacingPt: datesTypo.letterSpacing,
        }),
      })
    );

    if (docPayload.type === 'QUOTATION') {
      metaParagraphs.push(
        new Paragraph({
          alignment: datesTypo.docxAlign,
          spacing: { after: 40, line: datesTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('validUntil', layout.language)}: ${docPayload.data.validUntilDate}`,
            {
              bold: datesTypo.bold,
              size: datesTypo.halfPt,
              fontFamily: datesTypo.fontFamily,
              letterSpacingPt: datesTypo.letterSpacing,
            }
          ),
        })
      );
    } else if (docPayload.type === 'INVOICE') {
      metaParagraphs.push(
        new Paragraph({
          alignment: datesTypo.docxAlign,
          spacing: { after: 40, line: datesTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('dueDate', layout.language)}: ${docPayload.data.dueDate}`,
            {
              bold: datesTypo.bold,
              size: datesTypo.halfPt,
              fontFamily: datesTypo.fontFamily,
              letterSpacingPt: datesTypo.letterSpacing,
            }
          ),
        })
      );
    } else {
      metaParagraphs.push(
        new Paragraph({
          alignment: datesTypo.docxAlign,
          spacing: { after: 40, line: datesTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText('paymentMethod', layout.language)}: ${formatPaymentMethodLabel(
              docPayload.data.paymentMethod
            )}`,
            {
              bold: datesTypo.bold,
              size: datesTypo.halfPt,
              fontFamily: datesTypo.fontFamily,
              letterSpacingPt: datesTypo.letterSpacing,
            }
          ),
        })
      );
      if (docPayload.data.referenceNumber) {
        metaParagraphs.push(
          new Paragraph({
            alignment: datesTypo.docxAlign,
            spacing: { after: 40, line: datesTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('referenceNumber', layout.language)}: ${docPayload.data.referenceNumber}`,
              {
                bold: datesTypo.bold,
                size: datesTypo.halfPt,
                fontFamily: datesTypo.fontFamily,
                letterSpacingPt: datesTypo.letterSpacing,
              }
            ),
          })
        );
      }
    }

    metaParagraphs.push(
      new Paragraph({
        alignment: datesTypo.docxAlign,
        spacing: { after: 40, line: datesTypo.lineTwips },
        children: makeTextRuns(`${formatLabelText('currency', layout.language)}: ${documentCurrency}`, {
          bold: datesTypo.bold,
          size: datesTypo.halfPt,
          fontFamily: datesTypo.fontFamily,
          letterSpacingPt: datesTypo.letterSpacing,
        }),
      }),
      new Paragraph({
        alignment: datesTypo.docxAlign,
        spacing: { line: datesTypo.lineTwips },
        children: makeTextRuns(
          `${formatLabelText('status', layout.language)}: ${docPayload.data.status}`,
          {
            bold: true,
            size: datesTypo.halfPt,
            color: voidReceiptNotice ? 'B91C1C' : undefined,
            fontFamily: datesTypo.fontFamily,
            letterSpacingPt: datesTypo.letterSpacing,
          }
        ),
      })
    );
  } else {
    metaParagraphs.push(new Paragraph({ children: [] }));
  }

  const buildVoidNoticeParagraphs = (): Paragraph[] => {
    if (!voidReceiptNotice) return [];
    const paras: Paragraph[] = [
      new Paragraph({
        spacing: { after: 40 },
        children: makeTextRuns(voidReceiptNotice.bannerTitle, {
          bold: true,
          size: 21,
          color: '991B1B',
        }),
      }),
      new Paragraph({
        spacing: { after: voidReceiptNotice.details.length > 0 ? 50 : 0 },
        children: makeTextRuns(voidReceiptNotice.subtitle, {
          size: 16,
          color: '7F1D1D',
        }),
      }),
    ];
    voidReceiptNotice.details.forEach((detail, idx) => {
      paras.push(
        new Paragraph({
          spacing: { after: idx < voidReceiptNotice.details.length - 1 ? 30 : 0 },
          children: makeTextRuns(`${detail.label}: ${detail.value}`, {
            size: 16,
            color: '7F1D1D',
          }),
        })
      );
    });
    return paras;
  };

  const buildReceiptAmountParagraphs = (receiptData: CustomerReceiptItem): Paragraph[] => {
    const ledgerLabel =
      typeof receiptData.receivingLedgerName === 'string' &&
      receiptData.receivingLedgerName.trim()
        ? receiptData.receivingLedgerName.trim()
        : '';
    const amountHeading = voidReceiptNotice
      ? `${formatLabelText('amountReceived', layout.language)} (VOID)`
      : formatLabelText('amountReceived', layout.language);
    const paras: Paragraph[] = [
      new Paragraph({
        spacing: { after: ledgerLabel ? 40 : 0 },
        children: makeTextRuns(`${amountHeading}: ${fmt(receiptData.amount)}`, {
          bold: true,
          size: 24,
          color: voidReceiptNotice ? '991B1B' : '0F172A',
        }),
      }),
    ];
    if (ledgerLabel) {
      paras.push(
        new Paragraph({
          children: makeTextRuns(ledgerLabel, {
            size: 17,
            color: voidReceiptNotice ? '7F1D1D' : '475569',
          }),
        })
      );
    }
    return paras;
  };

  const buildReceiptAllocationsTable = (
    receiptData: CustomerReceiptItem,
    opts?: { widthTwips?: number; indentTwips?: number; showHeader?: boolean }
  ): Table => {
    const allocCols = [
      {
        label: formatLabelText('invoiceNumber', layout.language),
        percent: 46,
        align: AlignmentType.LEFT,
      },
      {
        label: formatLabelText('grandTotal', layout.language),
        percent: 27,
        align: AlignmentType.RIGHT,
      },
      {
        label: formatLabelText('amountPaid', layout.language),
        percent: 27,
        align: AlignmentType.RIGHT,
      },
    ];
    const fixedWidthTwips =
      typeof opts?.widthTwips === 'number' && Number.isFinite(opts.widthTwips) && opts.widthTwips > 0
        ? Math.max(600, opts.widthTwips)
        : null;
    const colWidthsTwips = fixedWidthTwips
      ? [
          Math.round(fixedWidthTwips * 0.46),
          Math.round(fixedWidthTwips * 0.27),
          fixedWidthTwips - Math.round(fixedWidthTwips * 0.46) - Math.round(fixedWidthTwips * 0.27),
        ]
      : null;

    const headerCells = allocCols.map(
      (col, idx) =>
        new TableCell({
          width: colWidthsTwips
            ? { size: colWidthsTwips[idx], type: WidthType.DXA }
            : { size: col.percent, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 80, bottom: 80, left: 95, right: 95 },
          children: [
            new Paragraph({
              alignment: col.align,
              children: makeTextRuns(col.label, {
                bold: true,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
              }),
            }),
          ],
        })
    );

    const dataRows = receiptData.allocations.map((alloc, idx) => {
      const fill = idx % 2 === 1 ? 'F8FAFC' : 'FFFFFF';
      const values = [
        { text: alloc.invoiceNumber, bold: true, color: '0F172A', align: AlignmentType.LEFT },
        { text: fmt(alloc.invoiceTotal), bold: false, color: '334155', align: AlignmentType.RIGHT },
        {
          text: fmt(alloc.allocatedAmount),
          bold: true,
          color: '0F172A',
          align: AlignmentType.RIGHT,
        },
      ];
      return new TableRow({
        cantSplit: true,
        children: values.map(
          (val, colIdx) =>
            new TableCell({
              width: colWidthsTwips
                ? { size: colWidthsTwips[colIdx], type: WidthType.DXA }
                : { size: allocCols[colIdx].percent, type: WidthType.PERCENTAGE },
              shading: { type: ShadingType.CLEAR, fill },
              margins: { top: 75, bottom: 75, left: 95, right: 95 },
              children: [
                new Paragraph({
                  alignment: val.align,
                  children: makeTextRuns(val.text, {
                    bold: val.bold,
                    size: 17,
                    color: val.color,
                  }),
                }),
              ],
            })
        ),
      });
    });

    const safeIndentTwips =
      typeof opts?.indentTwips === 'number' && Number.isFinite(opts.indentTwips)
        ? Math.max(0, opts.indentTwips)
        : 0;
    const shouldRenderHeader = opts?.showHeader ?? tableHeadingsVisible;

    return new Table({
      ...(fixedWidthTwips && colWidthsTwips
        ? {
            layout: TableLayoutType.FIXED,
            width: { size: fixedWidthTwips, type: WidthType.DXA },
            columnWidths: colWidthsTwips,
            indent: { size: safeIndentTwips, type: WidthType.DXA },
          }
        : {
            width: { size: 100, type: WidthType.PERCENTAGE },
          }),
      borders: cellBorders('CBD5E1'),
      rows: [
        ...(shouldRenderHeader
          ? [new TableRow({ tableHeader: true, cantSplit: true, children: headerCells })]
          : []),
        ...dataRows,
      ],
    });
  };

  if (useVisual) {
    // =========================================================================
    // UNIFIED VISUAL LAYOUT MODE — Exact Page-Origin OOXML Coordinates (Twips)
    // =========================================================================
    const buildAnchoredVisualTable = (opts: {
      xMm: number;
      yMm: number;
      widthMm: number;
      heightMm: number;
      paragraphs: Paragraph[];
      bordered?: boolean;
      borderColor?: string;
      fill?: string;
      cellMargins?: { top: number; bottom: number; left: number; right: number };
    }): Table => {
      const widthTwips = Math.max(1, mmToTwips(opts.widthMm));
      const heightTwips = Math.max(1, mmToTwips(opts.heightMm));
      return new Table({
        layout: TableLayoutType.FIXED,
        width: { size: widthTwips, type: WidthType.DXA },
        columnWidths: [widthTwips],
        float: {
          horizontalAnchor: TableAnchorType.PAGE,
          verticalAnchor: TableAnchorType.PAGE,
          absoluteHorizontalPosition: mmToTwips(opts.xMm),
          absoluteVerticalPosition: mmToTwips(opts.yMm),
          overlap: OverlapType.OVERLAP,
        },
        borders: opts.bordered ? cellBorders(opts.borderColor || 'CBD5E1') : noBorders(),
        rows: [
          new TableRow({
            cantSplit: true,
            height: { value: heightTwips, rule: HeightRule.ATLEAST },
            children: [
              new TableCell({
                width: { size: widthTwips, type: WidthType.DXA },
                borders: opts.bordered ? cellBorders(opts.borderColor || 'CBD5E1') : noBorders(),
                shading: opts.fill
                  ? { type: ShadingType.CLEAR, fill: opts.fill }
                  : undefined,
                margins: opts.cellMargins || { top: 40, bottom: 40, left: 60, right: 60 },
                children:
                  opts.paragraphs.length > 0 ? opts.paragraphs : [new Paragraph({ children: [] })],
              }),
            ],
          }),
        ],
      });
    };

    const buildFlowIndentedVisualTable = (opts: {
      offsetXMm: number;
      widthMm: number;
      heightMm: number;
      paragraphs: Paragraph[];
      bordered?: boolean;
      borderColor?: string;
      fill?: string;
      cellMargins?: { top: number; bottom: number; left: number; right: number };
    }): Table => {
      const safeWidthMm =
        Number.isFinite(opts.widthMm) && opts.widthMm > 0 ? opts.widthMm : docGeo.contentWidthMm;
      const safeHeightMm = Number.isFinite(opts.heightMm) && opts.heightMm > 0 ? opts.heightMm : 10;
      const safeOffsetXMm = Number.isFinite(opts.offsetXMm) ? opts.offsetXMm : 0;
      const widthTwips = Math.max(240, mmToTwips(safeWidthMm));
      const heightTwips = Math.max(120, mmToTwips(safeHeightMm));
      const indentTwips = Math.max(0, mmToTwips(safeOffsetXMm));
      return new Table({
        layout: TableLayoutType.FIXED,
        width: { size: widthTwips, type: WidthType.DXA },
        columnWidths: [widthTwips],
        indent: { size: indentTwips, type: WidthType.DXA },
        borders: opts.bordered ? cellBorders(opts.borderColor || 'CBD5E1') : noBorders(),
        rows: [
          new TableRow({
            cantSplit: true,
            height: { value: heightTwips, rule: HeightRule.ATLEAST },
            children: [
              new TableCell({
                width: { size: widthTwips, type: WidthType.DXA },
                borders: opts.bordered ? cellBorders(opts.borderColor || 'CBD5E1') : noBorders(),
                shading: opts.fill
                  ? { type: ShadingType.CLEAR, fill: opts.fill }
                  : undefined,
                margins: opts.cellMargins || { top: 40, bottom: 40, left: 60, right: 60 },
                children:
                  opts.paragraphs.length > 0 ? opts.paragraphs : [new Paragraph({ children: [] })],
              }),
            ],
          }),
        ],
      });
    };

    // Optional top strip in the top margin so Page-1 coordinates are never shifted
    if (layout.headerText || effectiveDraftPreview || voidReceiptNotice || resolvedCopyLabel) {
      const parts = [
        layout.headerText,
        effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
        voidReceiptNotice ? 'VOID RECEIPT' : null,
        resolvedCopyLabel ||
          (layout.headerText || effectiveDraftPreview || voidReceiptNotice
            ? getDocumentLabel('originalForRecipient', layout.language).primary
            : null),
      ].filter(Boolean);
      children.push(
        buildAnchoredVisualTable({
          xMm: docGeo.contentLeftMm,
          yMm: Math.max(3, docGeo.margins.topMm - 5.5),
          widthMm: docGeo.contentWidthMm,
          heightMm: 5,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
          paragraphs: [
            new Paragraph({
              children: makeTextRuns(parts.join('  |  '), {
                size: 15,
                bold: Boolean(voidReceiptNotice),
                color: voidReceiptNotice ? 'B91C1C' : '64748B',
              }),
            }),
          ],
        })
      );
    }

    const logoGeo = docGeo.elements.logo;
    const companyNameGeo = docGeo.elements.companyName;
    const headerGeo = docGeo.elements.companyHeader;
    const titleGeo = docGeo.elements.documentTitle;
    const docNumGeo = docGeo.elements.documentNumber;
    const customerGeo = docGeo.elements.customerDetails;
    const datesGeo = docGeo.elements.dates;
    const tableHeadingsGeo = docGeo.elements.tableHeadings;
    const totalsGeo = docGeo.elements.financialTotals;
    const termsGeo = docGeo.elements.termsAndConditions;
    const sealGeo = docGeo.elements.seal;
    const sigGeo = docGeo.elements.signature;
    const sigLabelGeo = docGeo.elements.signatoryLabels;
    const footerGeo = docGeo.elements.footer;

    // 1. Logo
    const logoImageRun = logoVisible
      ? createRasterImageRun(
          brandingImages?.logo,
          logoGeo.widthMm,
          logoGeo.heightMm,
          `${companyName} Logo`,
          { lockAspectRatio: logoGeo.lockAspectRatio }
        )
      : null;
    if (logoImageRun) {
      children.push(
        buildAnchoredVisualTable({
          xMm: logoGeo.xMm,
          yMm: logoGeo.yMm,
          widthMm: logoGeo.widthMm,
          heightMm: logoGeo.heightMm,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
          paragraphs: [
            new Paragraph({
              alignment: toDocxAlignment(logoGeo.align),
              children: [logoImageRun],
            }),
          ],
        })
      );
    }

    // 2. Company Name
    if (companyNameVisible) {
      const nameParas: Paragraph[] = [
        new Paragraph({
          alignment: nameTypo.docxAlign,
          spacing: { after: 20, line: nameTypo.lineTwips },
          children: makeTextRuns(companyName, {
            bold: nameTypo.bold,
            size: nameTypo.halfPt,
            color: '0F172A',
            fontFamily: nameTypo.fontFamily,
            letterSpacingPt: nameTypo.letterSpacing,
          }),
        }),
      ];
      if (companyProfile?.legalName && companyProfile.legalName !== companyName) {
        nameParas.push(
          new Paragraph({
            alignment: nameTypo.docxAlign,
            spacing: { line: nameTypo.lineTwips },
            children: makeTextRuns(companyProfile.legalName, {
              size: Math.max(14, nameTypo.halfPt - 8),
              color: '475569',
              fontFamily: nameTypo.fontFamily,
            }),
          })
        );
      }
      children.push(
        buildAnchoredVisualTable({
          xMm: companyNameGeo.xMm,
          yMm: companyNameGeo.yMm,
          widthMm: companyNameGeo.widthMm,
          heightMm: companyNameGeo.heightMm,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
          paragraphs: nameParas,
        })
      );
    }

    // 3. Company Header (Address / Contact / Tax ID)
    if (companyHeaderVisible) {
      const headerParas: Paragraph[] = [];
      if (layout.showCompanyContact) {
        const addressLines = formatCompanyAddressLines(companyProfile);
        for (const addrLine of addressLines) {
          headerParas.push(
            new Paragraph({
              alignment: headerTypo.docxAlign,
              spacing: { after: 20, line: headerTypo.lineTwips },
              children: makeTextRuns(addrLine, {
                bold: headerTypo.bold,
                size: headerTypo.halfPt,
                color: '475569',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }),
            })
          );
        }
        const contactParts = resolveCompanyContactParts(companyProfile);
        if (contactParts.length > 0) {
          headerParas.push(
            new Paragraph({
              alignment: headerTypo.docxAlign,
              spacing: { after: 20, line: headerTypo.lineTwips },
              children: makeTextRuns(contactParts.join('  •  '), {
                bold: headerTypo.bold,
                size: headerTypo.halfPt,
                color: '475569',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }),
            })
          );
        }
      }
      const resolvedTaxId = resolveCompanyTaxId(companyProfile);
      if (layout.showCompanyTaxId && resolvedTaxId) {
        headerParas.push(
          new Paragraph({
            alignment: headerTypo.docxAlign,
            spacing: { line: headerTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('taxId', layout.language)}: ${resolvedTaxId}`,
              {
                bold: true,
                size: headerTypo.halfPt,
                color: '334155',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }
            ),
          })
        );
      }
      if (headerParas.length > 0) {
        children.push(
          buildAnchoredVisualTable({
            xMm: headerGeo.xMm,
            yMm: headerGeo.yMm,
            widthMm: headerGeo.widthMm,
            heightMm: headerGeo.heightMm,
            cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
            paragraphs: headerParas,
          })
        );
      }
    }

    // 4. Document Title
    if (titleVisible) {
      children.push(
        buildAnchoredVisualTable({
          xMm: titleGeo.xMm,
          yMm: titleGeo.yMm,
          widthMm: titleGeo.widthMm,
          heightMm: titleGeo.heightMm,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
          paragraphs: [
            new Paragraph({
              alignment: titleTypo.docxAlign,
              spacing: { line: titleTypo.lineTwips },
              children: makeTextRuns(resolvedTitle.toUpperCase(), {
                bold: titleTypo.bold,
                size: titleTypo.halfPt,
                color: '0F172A',
                fontFamily: titleTypo.fontFamily,
                letterSpacingPt: titleTypo.letterSpacing,
              }),
            }),
          ],
        })
      );
    }

    // 5. Document Number
    if (docNumVisible && layout.numberPlacement !== 'meta-grid') {
      children.push(
        buildAnchoredVisualTable({
          xMm: docNumGeo.xMm,
          yMm: docNumGeo.yMm,
          widthMm: docNumGeo.widthMm,
          heightMm: docNumGeo.heightMm,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
          paragraphs: [
            new Paragraph({
              alignment: docNumTypo.docxAlign,
              spacing: { line: docNumTypo.lineTwips },
              children: makeTextRuns(
                `${formatLabelText(docNumberLabelKey, layout.language)}: ${docNumber || 'DRAFT PREVIEW'}`,
                {
                  bold: docNumTypo.bold,
                  size: docNumTypo.halfPt,
                  color: '1E293B',
                  fontFamily: docNumTypo.fontFamily,
                  letterSpacingPt: docNumTypo.letterSpacing,
                }
              ),
            }),
          ],
        })
      );
    }

    // 6. Customer Details
    if (customerVisible) {
      children.push(
        buildAnchoredVisualTable({
          xMm: customerGeo.xMm,
          yMm: customerGeo.yMm,
          widthMm: customerGeo.widthMm,
          heightMm: customerGeo.heightMm,
          bordered: true,
          borderColor: 'E2E8F0',
          fill: 'F8FAFC',
          cellMargins: { top: 100, bottom: 100, left: 120, right: 120 },
          paragraphs: partyParagraphs,
        })
      );
    }

    // 7. Dates & Metadata
    if (datesVisible) {
      children.push(
        buildAnchoredVisualTable({
          xMm: datesGeo.xMm,
          yMm: datesGeo.yMm,
          widthMm: datesGeo.widthMm,
          heightMm: datesGeo.heightMm,
          bordered: true,
          borderColor: 'E2E8F0',
          cellMargins: { top: 100, bottom: 100, left: 120, right: 120 },
          paragraphs: metaParagraphs,
        })
      );
    }

    // 8. Line Items Table (Rendered ONLY when tableHeadings is configured, or for VOID receipts)
    let estTableHeightMm = 0;
    const renderVisualReceiptFallback =
      docPayload.type === 'RECEIPT' && !tableConfigured && Boolean(voidReceiptNotice);
    const receiptVisualBodyGeo =
      docPayload.type === 'RECEIPT' ? resolveVisualReceiptBodyGeometry(docGeo) : null;
    const hasRenderedTableOrReceipt = tableConfigured || renderVisualReceiptFallback;
    const effectiveTableAnchorYMm = tableConfigured
      ? tableHeadingsGeo.yMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.yMm
      : docGeo.margins.topMm;
    const effectiveTableWidthMm = tableConfigured
      ? tableHeadingsGeo.widthMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.widthMm
      : docGeo.contentWidthMm;
    const effectiveTableOffsetXMm = tableConfigured
      ? tableHeadingsGeo.offsetXFromContentLeftMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.offsetXFromContentLeftMm
      : 0;

    if (hasRenderedTableOrReceipt) {
      const tableTopOffsetMm = Math.max(0, effectiveTableAnchorYMm - docGeo.margins.topMm);
      children.push(
        new Paragraph({
          spacing: {
            before: mmToTwips(tableTopOffsetMm),
            after: 0,
            line: 20,
          },
          children: [],
        })
      );

      const tableTotalTwips = Math.max(
        240,
        tableConfigured
          ? tableHeadingsGeo.widthTwips
          : receiptVisualBodyGeo?.widthTwips ?? mmToTwips(docGeo.contentWidthMm)
      );
      const tableIndentTwips = Math.max(
        0,
        tableConfigured
          ? tableHeadingsGeo.offsetXFromContentLeftTwips
          : receiptVisualBodyGeo?.offsetXFromContentLeftTwips ?? 0
      );

      estTableHeightMm = 14;
      if (docPayload.type !== 'RECEIPT') {
        const sharedCols = resolveDocumentTableColumns(layout, tableHeadingsGeo.widthMm);
        const colSpecs = sharedCols.map((c) => ({
          key: c.key,
          label: c.label,
          percent: c.percent,
          align: c.align === 'right' ? AlignmentType.RIGHT : AlignmentType.LEFT,
        }));

        const colWidthsTwips = colSpecs.map((c) =>
          Math.max(300, Math.round((c.percent / 100) * tableTotalTwips))
        );
        const widthDiff = tableTotalTwips - colWidthsTwips.reduce((s, w) => s + w, 0);
        if (colWidthsTwips.length > 1) {
          colWidthsTwips[1] = Math.max(480, colWidthsTwips[1] + widthDiff);
        }

        const headerCells = colSpecs.map(
          (col, idx) =>
            new TableCell({
              width: { size: colWidthsTwips[idx], type: WidthType.DXA },
              shading: { type: ShadingType.CLEAR, fill: '0F172A' },
              margins: { top: 80, bottom: 80, left: 95, right: 95 },
              children: [
                new Paragraph({
                  alignment:
                    thTypo.align === 'center' ? AlignmentType.CENTER : col.align,
                  spacing: { line: thTypo.lineTwips },
                  children: makeTextRuns(col.label, {
                    bold: thTypo.bold,
                    size: thTypo.halfPt,
                    color: 'FFFFFF',
                    fontFamily: thTypo.fontFamily,
                    letterSpacingPt: thTypo.letterSpacing,
                  }),
                }),
              ],
            })
        );

        const tableColValues = resolveInvoiceTableColumnValues(layout, docGeo);
        const documentDateForColumn =
          docPayload.type === 'INVOICE'
            ? docPayload.data.invoiceDate
            : docPayload.data.quotationDate;
        const headerHeightMm = tableHeadingsVisible ? Math.max(7, tableHeadingsGeo.heightMm) : 0;
        let estRowsMm = headerHeightMm;
        const descColWidthMm = (colWidthsTwips[1] || 2000) / MM_TO_TWIPS;
        const rowHeightsMm: number[] = [];

        const dataRows = docPayload.data.lines.map((line, idx) => {
          const fill = idx % 2 === 1 ? 'F8FAFC' : 'FFFFFF';
          const descLines = Math.max(
            1,
            Math.ceil((line.itemDescription?.length || 1) / Math.max(12, Math.floor(descColWidthMm / 1.9)))
          );
          const taxExtraLines = layout.showTaxColumn && layout.serviceLayout === 'detailed' ? 2 : 1;
          const baseRowMm = Math.max(
            layout.serviceLayout === 'compact' ? 6.5 : 7.5,
            Math.max(descLines, taxExtraLines) * 4.2 + 3
          );
          const rowHeightMm = Math.max(baseRowMm, tableColValues.minRowHeightMm);
          rowHeightsMm.push(rowHeightMm);
          estRowsMm += rowHeightMm;

          const valMap: Record<string, string> = {
            sn: String(line.lineNumber || idx + 1),
            desc: line.itemDescription,
            qty: Number(line.quantity).toFixed(2),
            rate: fmt(line.unitPrice),
            disc: tableColValues.disc.hasIndependentGeometry ? '' : fmt(line.discountAmount),
            tax: tableColValues.tax.hasIndependentGeometry ? '' : fmt(line.taxAmount),
            amt: tableColValues.amt.hasIndependentGeometry ? '' : fmt(line.lineTotal),
          };

          return new TableRow({
            cantSplit: true,
            ...(tableColValues.activeChannels.length > 0
              ? { height: { value: mmToTwips(rowHeightMm), rule: HeightRule.ATLEAST } }
              : {}),
            children: colSpecs.map((col, cIdx) => {
              const inlineText = valMap[col.key] || '';
              const cellParas: Paragraph[] = inlineText
                ? [
                    new Paragraph({
                      alignment: col.align,
                      children: makeTextRuns(inlineText, {
                        size: 18,
                        bold: col.key === 'amt',
                        color: col.key === 'sn' ? '64748B' : '0F172A',
                      }),
                    }),
                  ]
                : [new Paragraph({ children: [] })];
              if (
                col.key === 'tax' &&
                !tableColValues.tax.hasIndependentGeometry &&
                layout.serviceLayout === 'detailed'
              ) {
                cellParas.push(
                  new Paragraph({
                    alignment: col.align,
                    children: makeTextRuns(`(${Number(line.taxRate).toFixed(1)}%)`, {
                      size: 15,
                      color: '64748B',
                    }),
                  })
                );
              }
              return new TableCell({
                width: { size: colWidthsTwips[cIdx], type: WidthType.DXA },
                shading: { type: ShadingType.CLEAR, fill },
                margins: { top: 75, bottom: 75, left: 95, right: 95 },
                children: cellParas,
              });
            }),
          });
        });

        estTableHeightMm = estRowsMm;

        // Emit page-anchored floating frames BEFORE the flow table so Word anchors Page-1 rows cleanly on Page 1.
        if (tableColValues.activeChannels.length > 0 && docPayload.data.lines.length > 0) {
          const page1FirstRowBaseYMm = tableHeadingsGeo.yMm + headerHeightMm;
          let rowCursorMm = page1FirstRowBaseYMm;
          docPayload.data.lines.forEach((line, idx) => {
            const currentRowTopMm = rowCursorMm;
            for (const channel of tableColValues.activeChannels) {
              const el = channel.geometry;
              const colTypo = typoFor(channel.key);
              const rowYMm = resolveIndependentColumnRowYMm({
                channelYMm: el.yMm,
                isFirstPage: true,
                rowTopMm: currentRowTopMm,
                pageFirstRowBaseYMm: page1FirstRowBaseYMm,
                page1FirstRowBaseYMm,
              });
              const colVal = resolveTableColumnDataText({
                columnKey: channel.columnKey,
                line,
                documentDateText: documentDateForColumn,
                formatAmount: fmt,
                serviceLayout: layout.serviceLayout,
              });
              const paras: Paragraph[] = [
                new Paragraph({
                  alignment: colTypo.docxAlign,
                  spacing: { line: colTypo.lineTwips },
                  children: makeTextRuns(colVal.primary, {
                    size: colTypo.halfPt,
                    bold: colTypo.bold,
                    color: '0F172A',
                    fontFamily: colTypo.fontFamily,
                    letterSpacingPt: colTypo.letterSpacing,
                  }),
                }),
              ];
              if (colVal.secondary) {
                paras.push(
                  new Paragraph({
                    alignment: colTypo.docxAlign,
                    children: makeTextRuns(colVal.secondary, {
                      size: Math.max(12, Math.round(colTypo.halfPt * 0.85)),
                      color: '64748B',
                      fontFamily: colTypo.fontFamily,
                    }),
                  })
                );
              }
              children.push(
                buildAnchoredVisualTable({
                  xMm: el.xMm,
                  yMm: rowYMm,
                  widthMm: el.widthMm,
                  heightMm: el.heightMm,
                  bordered: false,
                  cellMargins: { top: 20, bottom: 20, left: 20, right: 20 },
                  paragraphs: paras,
                })
              );
            }
            rowCursorMm += rowHeightsMm[idx] ?? 7.5;
          });
        }

        children.push(
          new Table({
            layout: TableLayoutType.FIXED,
            width: { size: tableTotalTwips, type: WidthType.DXA },
            columnWidths: colWidthsTwips,
            indent: { size: tableIndentTwips, type: WidthType.DXA },
            borders: cellBorders('CBD5E1'),
            rows: [
              ...(tableHeadingsVisible
                ? [
                    new TableRow({
                      tableHeader: true,
                      cantSplit: true,
                      height: { value: tableHeadingsGeo.heightTwips, rule: HeightRule.ATLEAST },
                      children: headerCells,
                    }),
                  ]
                : []),
              ...dataRows,
            ],
          })
        );
      } else {
        estTableHeightMm = 0;

        if (voidReceiptNotice) {
          const voidBannerHeightMm = estimateVoidReceiptBannerHeightMm(
            voidReceiptNotice,
            effectiveTableWidthMm
          );
          estTableHeightMm += voidBannerHeightMm + 3;
          children.push(
            buildFlowIndentedVisualTable({
              offsetXMm: effectiveTableOffsetXMm,
              widthMm: effectiveTableWidthMm,
              heightMm: voidBannerHeightMm,
              bordered: true,
              borderColor: 'DC2626',
              fill: 'FEF2F2',
              cellMargins: { top: 90, bottom: 90, left: 120, right: 120 },
              paragraphs: buildVoidNoticeParagraphs(),
            }),
            new Paragraph({ spacing: { after: 80 }, children: [] })
          );
        }

        const hasLedger =
          typeof docPayload.data.receivingLedgerName === 'string' &&
          docPayload.data.receivingLedgerName.trim().length > 0;
        const amountBoxHeightMm = hasLedger ? 16 : 12;
        estTableHeightMm += amountBoxHeightMm + 3;
        children.push(
          buildFlowIndentedVisualTable({
            offsetXMm: effectiveTableOffsetXMm,
            widthMm: effectiveTableWidthMm,
            heightMm: amountBoxHeightMm,
            bordered: true,
            borderColor: voidReceiptNotice ? 'FCA5A5' : 'CBD5E1',
            fill: voidReceiptNotice ? 'FFF1F2' : 'F8FAFC',
            cellMargins: { top: 100, bottom: 100, left: 120, right: 120 },
            paragraphs: buildReceiptAmountParagraphs(docPayload.data),
          })
        );

        if (Array.isArray(docPayload.data.allocations) && docPayload.data.allocations.length > 0) {
          estTableHeightMm += 8 + 7 + docPayload.data.allocations.length * 7.5;
          children.push(
            new Paragraph({
              indent: { left: tableIndentTwips },
              spacing: { before: 120, after: 60 },
              children: makeTextRuns(
                formatLabelText('invoiceAllocations', layout.language).toUpperCase(),
                { bold: true, size: 17, color: '475569' }
              ),
            }),
            buildReceiptAllocationsTable(docPayload.data, {
              widthTwips: tableTotalTwips,
              indentTwips: tableIndentTwips,
              showHeader: tableHeadingsVisible || renderVisualReceiptFallback,
            })
          );
        }
      }
    }

    // 9. Post-Table 7 Elements + Footer (ZERO defaults, ZERO clamping, ZERO automatic repositioning on Page 1)
    const sealImgRun =
      layout.showSignatureSection && sealGeo.configured && sealGeo.visible
        ? createRasterImageRun(
            brandingImages?.seal,
            sealGeo.widthMm,
            sealGeo.heightMm,
            'Company Seal',
            { lockAspectRatio: sealGeo.lockAspectRatio }
          )
        : null;
    const sigImgRun =
      layout.showSignatureSection && sigGeo.configured && sigGeo.visible
        ? createRasterImageRun(
            brandingImages?.signature,
            sigGeo.widthMm,
            sigGeo.heightMm,
            'Authorized Signature',
            { lockAspectRatio: sigGeo.lockAspectRatio }
          )
        : null;
    const qrImgRun = makeQrImageRun();

    const bankVisualGeo = docGeo.elements.bankDetails;
    const qrVisualGeo = docGeo.elements.paymentQr;
    const postBlocks: PostTableVisualBlockInput[] = [];
    if (totalsVisible && totalParagraphs.length > 0) {
      postBlocks.push({
        key: 'financialTotals',
        xMm: totalsGeo.xMm,
        yMm: totalsGeo.yMm,
        widthMm: totalsGeo.widthMm,
        heightMm: totalsGeo.heightMm,
      });
    }
    if (bankBlock && bankVisualGeo.configured && bankVisualGeo.visible) {
      postBlocks.push({
        key: 'bankDetails',
        xMm: bankVisualGeo.xMm,
        yMm: bankVisualGeo.yMm,
        widthMm: bankVisualGeo.widthMm,
        heightMm: bankVisualGeo.heightMm,
      });
    }
    const hasNotesOrTerms = Boolean(
      termsElConfiguredAndVisible && (notesText || (termsVisible && termsText))
    );
    if (hasNotesOrTerms) {
      postBlocks.push({
        key: 'termsAndConditions',
        xMm: termsGeo.xMm,
        yMm: termsGeo.yMm,
        widthMm: termsGeo.widthMm,
        heightMm: termsGeo.heightMm,
      });
    }
    if (qrImgRun && qrVisualGeo.configured && qrVisualGeo.visible) {
      postBlocks.push({
        key: 'paymentQr',
        xMm: qrVisualGeo.xMm,
        yMm: qrVisualGeo.yMm,
        widthMm: qrVisualGeo.widthMm,
        heightMm: qrVisualGeo.heightMm,
      });
    }
    if (sealImgRun) {
      postBlocks.push({
        key: 'seal',
        xMm: sealGeo.xMm,
        yMm: sealGeo.yMm,
        widthMm: sealGeo.widthMm,
        heightMm: sealGeo.heightMm,
      });
    }
    if (sigImgRun) {
      postBlocks.push({
        key: 'signature',
        xMm: sigGeo.xMm,
        yMm: sigGeo.yMm,
        widthMm: sigGeo.widthMm,
        heightMm: sigGeo.heightMm,
      });
    }
    if (layout.showSignatureSection && sigLabelGeo.configured && sigLabelGeo.visible) {
      postBlocks.push({
        key: 'signatoryLabels',
        xMm: sigLabelGeo.xMm,
        yMm: sigLabelGeo.yMm,
        widthMm: sigLabelGeo.widthMm,
        heightMm: sigLabelGeo.heightMm,
      });
    }

    const footerIsBelowTable =
      footerVisible && footerParts.length > 0 && footerGeo.yMm > effectiveTableAnchorYMm + 15;
    const footerTopLimitMm = footerIsBelowTable
      ? Math.min(docGeo.contentBottomMm - 6, footerGeo.yMm - 2)
      : docGeo.contentBottomMm;

    const tableBottomMm = hasRenderedTableOrReceipt
      ? effectiveTableAnchorYMm + estTableHeightMm
      : docGeo.margins.topMm;
    const fallbackAdjusted = renderVisualReceiptFallback
      ? adjustPostTableBlocksForFallbackReceipt(postBlocks, tableBottomMm, footerTopLimitMm)
      : { blocks: postBlocks, overflowedPage1: false };
    const tableSpilledToContinuationPage =
      (hasRenderedTableOrReceipt && tableBottomMm > footerTopLimitMm + 0.5) ||
      fallbackAdjusted.overflowedPage1;

    const placement = resolvePostTableVisualPlacement({
      blocks: fallbackAdjusted.blocks,
      tableBottomMm,
      footerTopLimitMm,
      continuationStartYMm: docGeo.margins.topMm + 8,
      tableSpilledToContinuationPage,
    });

    const buildPostBlockContent = (key: VisualElementKey) => {
      if (key === 'financialTotals') {
        return {
          paragraphs: totalParagraphs,
          bordered: true,
          borderColor: 'CBD5E1',
          cellMargins: { top: 80, bottom: 80, left: 100, right: 100 },
        };
      }
      if (key === 'bankDetails' && bankBlock) {
        return {
          paragraphs: buildBankParagraphs(bankBlock),
          bordered: true,
          borderColor: 'E2E8F0',
          fill: 'F8FAFC',
          cellMargins: { top: 80, bottom: 80, left: 100, right: 100 },
        };
      }
      if (key === 'paymentQr' && qrImgRun) {
        return {
          paragraphs: buildQrParagraphs(qrImgRun, qrDocxAlign),
          bordered: true,
          borderColor: 'CBD5E1',
          cellMargins: { top: 40, bottom: 40, left: 40, right: 40 },
        };
      }
      if (key === 'termsAndConditions') {
        const paras: Paragraph[] = [];
        if (notesText) {
          paras.push(
            new Paragraph({
              alignment: termsTypo.docxAlign,
              spacing: { after: 30, line: termsTypo.lineTwips },
              children: makeTextRuns(formatLabelText('notes', layout.language).toUpperCase(), {
                bold: true,
                size: Math.max(14, termsTypo.halfPt - 1),
                color: '64748B',
                fontFamily: termsTypo.fontFamily,
              }),
            })
          );
          const noteParas = notesText
            .split(/\r?\n/)
            .map((p) => p.trim())
            .filter(Boolean);
          noteParas.forEach((np, idx) => {
            paras.push(
              new Paragraph({
                alignment: termsTypo.docxAlign,
                spacing: { after: idx === noteParas.length - 1 ? 60 : 30, line: termsTypo.lineTwips },
                children: makeTextRuns(np, {
                  bold: termsTypo.bold,
                  size: termsTypo.halfPt,
                  color: '334155',
                  fontFamily: termsTypo.fontFamily,
                  letterSpacingPt: termsTypo.letterSpacing,
                }),
              })
            );
          });
        }
        if (termsVisible && termsText) {
          paras.push(
            new Paragraph({
              alignment: termsTypo.docxAlign,
              spacing: { after: 30, line: termsTypo.lineTwips },
              children: makeTextRuns(
                formatLabelText('termsAndConditions', layout.language).toUpperCase(),
                {
                  bold: true,
                  size: Math.max(14, termsTypo.halfPt - 1),
                  color: '64748B',
                  fontFamily: termsTypo.fontFamily,
                }
              ),
            })
          );
          const termParas = termsText
            .split(/\r?\n/)
            .map((p) => p.trim())
            .filter(Boolean);
          termParas.forEach((tp, idx) => {
            paras.push(
              new Paragraph({
                alignment: termsTypo.docxAlign,
                spacing: { after: idx === termParas.length - 1 ? 0 : 30, line: termsTypo.lineTwips },
                children: makeTextRuns(tp, {
                  bold: termsTypo.bold,
                  size: termsTypo.halfPt,
                  color: '334155',
                  fontFamily: termsTypo.fontFamily,
                  letterSpacingPt: termsTypo.letterSpacing,
                }),
              })
            );
          });
        }
        return {
          paragraphs: paras,
          bordered: false,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
        };
      }
      if (key === 'seal' && sealImgRun) {
        return {
          paragraphs: [
            new Paragraph({
              alignment: toDocxAlignment(sealGeo.align),
              children: [sealImgRun],
            }),
          ],
          bordered: false,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
        };
      }
      if (key === 'signature' && sigImgRun) {
        return {
          paragraphs: [
            new Paragraph({
              alignment: toDocxAlignment(sigGeo.align),
              children: [sigImgRun],
            }),
          ],
          bordered: false,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
        };
      }
      if (key === 'signatoryLabels') {
        const paras: Paragraph[] = [
          new Paragraph({
            alignment: sigLabelsTypo.docxAlign,
            spacing: { after: 20, line: sigLabelsTypo.lineTwips },
            children: makeTextRuns('__________________________', {
              size: sigLabelsTypo.halfPt,
              color: '64748B',
              fontFamily: sigLabelsTypo.fontFamily,
            }),
          }),
          new Paragraph({
            alignment: sigLabelsTypo.docxAlign,
            spacing: { after: 20, line: sigLabelsTypo.lineTwips },
            children: makeTextRuns(signatoryName, {
              bold: sigLabelsTypo.bold,
              size: sigLabelsTypo.halfPt,
              color: '0F172A',
              fontFamily: sigLabelsTypo.fontFamily,
              letterSpacingPt: sigLabelsTypo.letterSpacing,
            }),
          }),
        ];
        if (signatoryTitle) {
          paras.push(
            new Paragraph({
              alignment: sigLabelsTypo.docxAlign,
              spacing: { line: sigLabelsTypo.lineTwips },
              children: makeTextRuns(signatoryTitle, {
                size: Math.max(13, sigLabelsTypo.halfPt - 2),
                color: '64748B',
                fontFamily: sigLabelsTypo.fontFamily,
              }),
            })
          );
        }
        return {
          paragraphs: paras,
          bordered: false,
          cellMargins: { top: 0, bottom: 0, left: 0, right: 0 },
        };
      }
      return null;
    };

    if (placement.fitsOnCurrentPage) {
      for (const b of placement.blocks) {
        const content = buildPostBlockContent(b.key);
        if (!content) continue;
        children.push(
          buildAnchoredVisualTable({
            xMm: b.placedXMm,
            yMm: b.placedYMm,
            widthMm: b.placedWidthMm,
            heightMm: b.heightMm,
            paragraphs: content.paragraphs,
            bordered: content.bordered,
            borderColor: content.borderColor,
            fill: content.fill,
            cellMargins: content.cellMargins,
          })
        );
      }
      if (footerVisible && footerParts.length > 0) {
        children.push(
          buildAnchoredVisualTable({
            xMm: footerGeo.xMm,
            yMm: footerGeo.yMm,
            widthMm: footerGeo.widthMm,
            heightMm: footerGeo.heightMm,
            cellMargins: { top: 20, bottom: 0, left: 0, right: 0 },
            paragraphs: [
              new Paragraph({
                alignment: footerTypo.docxAlign,
                spacing: { line: footerTypo.lineTwips },
                children: makeTextRuns(footerParts.join('  |  '), {
                  bold: footerTypo.bold,
                  size: footerTypo.halfPt,
                  color: '64748B',
                  fontFamily: footerTypo.fontFamily,
                  letterSpacingPt: footerTypo.letterSpacing,
                }),
              }),
            ],
          })
        );
      }
    } else {
      // Multi-page overflow: never apply Page-1 absolute Y; render continuationBlocks cleanly in document flow with exact placedXMm/placedWidthMm
      for (const b of placement.continuationBlocks) {
        const content = buildPostBlockContent(b.key);
        if (!content) continue;
        children.push(new Paragraph({ spacing: { before: 80, after: 40 }, children: [] }));
        children.push(
          buildFlowIndentedVisualTable({
            offsetXMm: Math.max(0, b.placedXMm - docGeo.contentLeftMm),
            widthMm: b.placedWidthMm,
            heightMm: b.heightMm,
            paragraphs: content.paragraphs,
            bordered: content.bordered,
            borderColor: content.borderColor,
            fill: content.fill,
            cellMargins: content.cellMargins,
          })
        );
      }
      if (footerVisible && footerParts.length > 0) {
        children.push(new Paragraph({ spacing: { before: 120, after: 40 }, children: [] }));
        children.push(
          buildFlowIndentedVisualTable({
            offsetXMm: footerGeo.offsetXFromContentLeftMm,
            widthMm: footerGeo.widthMm,
            heightMm: footerGeo.heightMm,
            cellMargins: { top: 20, bottom: 0, left: 0, right: 0 },
            paragraphs: [
              new Paragraph({
                alignment: footerTypo.docxAlign,
                spacing: { line: footerTypo.lineTwips },
                children: makeTextRuns(footerParts.join('  |  '), {
                  bold: footerTypo.bold,
                  size: footerTypo.halfPt,
                  color: '64748B',
                  fontFamily: footerTypo.fontFamily,
                  letterSpacingPt: footerTypo.letterSpacing,
                }),
              }),
            ],
          })
        );
      }
    }
  } else {
    // =========================================================================
    // LEGACY FLOW MODE (visualLayoutEnabled === false): 100% preserved
    // =========================================================================
    if (layout.headerText || effectiveDraftPreview || voidReceiptNotice || resolvedCopyLabel) {
      const parts = [
        layout.headerText,
        effectiveDraftPreview ? 'DRAFT PREVIEW' : null,
        voidReceiptNotice ? 'VOID RECEIPT' : null,
        resolvedCopyLabel ||
          (layout.headerText || effectiveDraftPreview || voidReceiptNotice
            ? getDocumentLabel('originalForRecipient', layout.language).primary
            : null),
      ].filter(Boolean);
      children.push(
        new Paragraph({
          spacing: { after: 120 },
          children: makeTextRuns(parts.join('  |  '), {
            size: 16,
            bold: Boolean(voidReceiptNotice),
            color: voidReceiptNotice ? 'B91C1C' : '64748B',
          }),
        })
      );
    }

    const companyLines: Paragraph[] = [];
    const logoImageRun = logoVisible
      ? createRasterImageRun(
          brandingImages?.logo,
          logoVisual.widthMm,
          logoVisual.heightMm,
          `${companyName} Logo`
        )
      : null;
    if (logoImageRun) {
      companyLines.push(
        new Paragraph({
          alignment: toDocxAlignment(logoVisual.align || layout.logoPosition),
          spacing: { after: Math.max(40, Math.round((logoVisual.spacingMm || 3) * 20)) },
          children: [logoImageRun],
        })
      );
    }

    if (companyNameVisible) {
      companyLines.push(
        new Paragraph({
          alignment: nameTypo.docxAlign,
          spacing: {
            after: Math.max(30, Math.round((companyNameVisual.spacingMm || 1.5) * 20)),
            line: nameTypo.lineTwips,
          },
          children: makeTextRuns(companyName, {
            bold: nameTypo.bold,
            size: nameTypo.halfPt,
            color: '0F172A',
            fontFamily: nameTypo.fontFamily,
            letterSpacingPt: nameTypo.letterSpacing,
          }),
        })
      );
      if (companyProfile?.legalName && companyProfile.legalName !== companyName) {
        companyLines.push(
          new Paragraph({
            alignment: nameTypo.docxAlign,
            spacing: { after: 30, line: nameTypo.lineTwips },
            children: makeTextRuns(companyProfile.legalName, {
              size: Math.max(14, nameTypo.halfPt - 8),
              color: '475569',
              fontFamily: nameTypo.fontFamily,
            }),
          })
        );
      }
    }

    const headerAlign = headerTypo.docxAlign;
    if (companyHeaderVisible) {
      if (layout.showCompanyContact) {
        const addressLines = formatCompanyAddressLines(companyProfile);
        for (const addrLine of addressLines) {
          companyLines.push(
            new Paragraph({
              alignment: headerAlign,
              spacing: { after: 20, line: headerTypo.lineTwips },
              children: makeTextRuns(addrLine, {
                bold: headerTypo.bold,
                size: headerTypo.halfPt,
                color: '475569',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }),
            })
          );
        }
        const contactParts = resolveCompanyContactParts(companyProfile);
        if (contactParts.length > 0) {
          companyLines.push(
            new Paragraph({
              alignment: headerAlign,
              spacing: { after: 20, line: headerTypo.lineTwips },
              children: makeTextRuns(contactParts.join('  •  '), {
                bold: headerTypo.bold,
                size: headerTypo.halfPt,
                color: '475569',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }),
            })
          );
        }
      }
      const resolvedTaxId = resolveCompanyTaxId(companyProfile);
      if (layout.showCompanyTaxId && resolvedTaxId) {
        companyLines.push(
          new Paragraph({
            alignment: headerAlign,
            spacing: { after: 20, line: headerTypo.lineTwips },
            children: makeTextRuns(
              `${formatLabelText('taxId', layout.language)}: ${resolvedTaxId}`,
              {
                bold: true,
                size: headerTypo.halfPt,
                color: '334155',
                fontFamily: headerTypo.fontFamily,
                letterSpacingPt: headerTypo.letterSpacing,
              }
            ),
          })
        );
      }
    }
    if (companyLines.length === 0) {
      companyLines.push(new Paragraph({ children: [] }));
    }

    const titleCellParagraphs: Paragraph[] = [];
    if (titleVisible) {
      titleCellParagraphs.push(
        new Paragraph({
          alignment: resolvedTitleAlign,
          spacing: {
            after: Math.max(40, Math.round((titleVisual.spacingMm || 2) * 20)),
            line: titleTypo.lineTwips,
          },
          children: makeTextRuns(resolvedTitle.toUpperCase(), {
            bold: titleTypo.bold,
            size: titleTypo.halfPt,
            color: '0F172A',
            fontFamily: titleTypo.fontFamily,
            letterSpacingPt: titleTypo.letterSpacing,
          }),
        })
      );
    }
    if (docNumVisible && layout.numberPlacement !== 'meta-grid') {
      titleCellParagraphs.push(
        new Paragraph({
          alignment: resolvedTitleAlign,
          spacing: { line: docNumTypo.lineTwips },
          children: makeTextRuns(
            `${formatLabelText(docNumberLabelKey, layout.language)}: ${docNumber || 'DRAFT PREVIEW'}`,
            {
              bold: docNumTypo.bold,
              size: docNumTypo.halfPt,
              color: '1E293B',
              fontFamily: docNumTypo.fontFamily,
              letterSpacingPt: docNumTypo.letterSpacing,
            }
          ),
        })
      );
    }
    if (titleCellParagraphs.length === 0) {
      titleCellParagraphs.push(new Paragraph({ children: [] }));
    }

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: noBorders(),
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: 58, type: WidthType.PERCENTAGE },
                borders: {
                  ...noBorders(),
                  bottom: { style: BorderStyle.SINGLE, size: 12, color: '0F172A' },
                },
                margins: { bottom: 140 },
                children: companyLines,
              }),
              new TableCell({
                width: { size: 42, type: WidthType.PERCENTAGE },
                borders: {
                  ...noBorders(),
                  bottom: { style: BorderStyle.SINGLE, size: 12, color: '0F172A' },
                },
                margins: { bottom: 140 },
                children: titleCellParagraphs,
              }),
            ],
          }),
        ],
      })
    );

    children.push(new Paragraph({ spacing: { after: 160 }, children: [] }));

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: cellBorders('E2E8F0'),
        rows: [
          new TableRow({
            children: [
              new TableCell({
                width: { size: 52, type: WidthType.PERCENTAGE },
                shading: { type: ShadingType.CLEAR, fill: 'F8FAFC' },
                margins: { top: 120, bottom: 120, left: 140, right: 140 },
                children: partyParagraphs,
              }),
              new TableCell({
                width: { size: 48, type: WidthType.PERCENTAGE },
                margins: { top: 120, bottom: 120, left: 140, right: 140 },
                children: metaParagraphs,
              }),
            ],
          }),
        ],
      })
    );

    children.push(new Paragraph({ spacing: { after: 180 }, children: [] }));

    if (docPayload.type !== 'RECEIPT') {
      const headerCells: TableCell[] = [
        new TableCell({
          width: { size: 7, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 90, bottom: 90, left: 80, right: 80 },
          children: [
            new Paragraph({
              spacing: { line: thTypo.lineTwips },
              children: makeTextRuns(formatLabelText('serialNo', layout.language), {
                bold: thTypo.bold,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
                letterSpacingPt: thTypo.letterSpacing,
              }),
            }),
          ],
        }),
        new TableCell({
          width: {
            size: layout.showDiscountColumn && layout.showTaxColumn ? 35 : 49,
            type: WidthType.PERCENTAGE,
          },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 90, bottom: 90, left: 80, right: 80 },
          children: [
            new Paragraph({
              spacing: { line: thTypo.lineTwips },
              children: makeTextRuns(formatLabelText('serviceDescription', layout.language), {
                bold: thTypo.bold,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
                letterSpacingPt: thTypo.letterSpacing,
              }),
            }),
          ],
        }),
        new TableCell({
          width: { size: 11, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 90, bottom: 90, left: 80, right: 80 },
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              spacing: { line: thTypo.lineTwips },
              children: makeTextRuns(formatLabelText('qtyHours', layout.language), {
                bold: thTypo.bold,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
                letterSpacingPt: thTypo.letterSpacing,
              }),
            }),
          ],
        }),
        new TableCell({
          width: { size: 14, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 90, bottom: 90, left: 80, right: 80 },
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              spacing: { line: thTypo.lineTwips },
              children: makeTextRuns(formatLabelText('rate', layout.language), {
                bold: thTypo.bold,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
                letterSpacingPt: thTypo.letterSpacing,
              }),
            }),
          ],
        }),
      ];

      if (layout.showDiscountColumn) {
        headerCells.push(
          new TableCell({
            width: { size: 11, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: '0F172A' },
            margins: { top: 90, bottom: 90, left: 80, right: 80 },
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                spacing: { line: thTypo.lineTwips },
                children: makeTextRuns(formatLabelText('discount', layout.language), {
                  bold: thTypo.bold,
                  size: thTypo.halfPt,
                  color: 'FFFFFF',
                  fontFamily: thTypo.fontFamily,
                  letterSpacingPt: thTypo.letterSpacing,
                }),
              }),
            ],
          })
        );
      }

      if (layout.showTaxColumn) {
        headerCells.push(
          new TableCell({
            width: { size: 11, type: WidthType.PERCENTAGE },
            shading: { type: ShadingType.CLEAR, fill: '0F172A' },
            margins: { top: 90, bottom: 90, left: 80, right: 80 },
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                spacing: { line: thTypo.lineTwips },
                children: makeTextRuns(formatLabelText('tax', layout.language), {
                  bold: thTypo.bold,
                  size: thTypo.halfPt,
                  color: 'FFFFFF',
                  fontFamily: thTypo.fontFamily,
                  letterSpacingPt: thTypo.letterSpacing,
                }),
              }),
            ],
          })
        );
      }

      headerCells.push(
        new TableCell({
          width: { size: 15, type: WidthType.PERCENTAGE },
          shading: { type: ShadingType.CLEAR, fill: '0F172A' },
          margins: { top: 90, bottom: 90, left: 80, right: 80 },
          children: [
            new Paragraph({
              alignment: AlignmentType.RIGHT,
              spacing: { line: thTypo.lineTwips },
              children: makeTextRuns(formatLabelText('amount', layout.language), {
                bold: thTypo.bold,
                size: thTypo.halfPt,
                color: 'FFFFFF',
                fontFamily: thTypo.fontFamily,
                letterSpacingPt: thTypo.letterSpacing,
              }),
            }),
          ],
        })
      );

      const dataRows = docPayload.data.lines.map((line, idx) => {
        const fill = idx % 2 === 1 ? 'F8FAFC' : 'FFFFFF';
        const rowCells: TableCell[] = [
          new TableCell({
            shading: { type: ShadingType.CLEAR, fill },
            margins: { top: 80, bottom: 80, left: 80, right: 80 },
            children: [
              new Paragraph({
                children: makeTextRuns(String(line.lineNumber || idx + 1), {
                  size: 18,
                  color: '64748B',
                }),
              }),
            ],
          }),
          new TableCell({
            shading: { type: ShadingType.CLEAR, fill },
            margins: { top: 80, bottom: 80, left: 80, right: 80 },
            children: [
              new Paragraph({
                children: makeTextRuns(line.itemDescription, { size: 18, color: '0F172A' }),
              }),
            ],
          }),
          new TableCell({
            shading: { type: ShadingType.CLEAR, fill },
            margins: { top: 80, bottom: 80, left: 80, right: 80 },
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: makeTextRuns(Number(line.quantity).toFixed(2), { size: 18 }),
              }),
            ],
          }),
          new TableCell({
            shading: { type: ShadingType.CLEAR, fill },
            margins: { top: 80, bottom: 80, left: 80, right: 80 },
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: makeTextRuns(fmt(line.unitPrice), { size: 18 }),
              }),
            ],
          }),
        ];

        if (layout.showDiscountColumn) {
          rowCells.push(
            new TableCell({
              shading: { type: ShadingType.CLEAR, fill },
              margins: { top: 80, bottom: 80, left: 80, right: 80 },
              children: [
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  children: makeTextRuns(fmt(line.discountAmount), { size: 18 }),
                }),
              ],
            })
          );
        }

        if (layout.showTaxColumn) {
          const taxLabel =
            layout.serviceLayout === 'detailed'
              ? `${fmt(line.taxAmount)} (${Number(line.taxRate).toFixed(1)}%)`
              : fmt(line.taxAmount);
          rowCells.push(
            new TableCell({
              shading: { type: ShadingType.CLEAR, fill },
              margins: { top: 80, bottom: 80, left: 80, right: 80 },
              children: [
                new Paragraph({
                  alignment: AlignmentType.RIGHT,
                  children: makeTextRuns(taxLabel, { size: 18 }),
                }),
              ],
            })
          );
        }

        rowCells.push(
          new TableCell({
            shading: { type: ShadingType.CLEAR, fill },
            margins: { top: 80, bottom: 80, left: 80, right: 80 },
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: makeTextRuns(fmt(line.lineTotal), { bold: true, size: 18 }),
              }),
            ],
          })
        );

        return new TableRow({ cantSplit: true, children: rowCells });
      });

      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: cellBorders('CBD5E1'),
          rows: [
            ...(tableHeadingsVisible
              ? [new TableRow({ tableHeader: true, cantSplit: true, children: headerCells })]
              : []),
            ...dataRows,
          ],
        })
      );
    } else {
      if (voidReceiptNotice) {
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: cellBorders('DC2626'),
            rows: [
              new TableRow({
                cantSplit: true,
                children: [
                  new TableCell({
                    width: { size: 100, type: WidthType.PERCENTAGE },
                    borders: cellBorders('DC2626'),
                    shading: { type: ShadingType.CLEAR, fill: 'FEF2F2' },
                    margins: { top: 90, bottom: 90, left: 120, right: 120 },
                    children: buildVoidNoticeParagraphs(),
                  }),
                ],
              }),
            ],
          }),
          new Paragraph({ spacing: { after: 100 }, children: [] })
        );
      }

      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: cellBorders(voidReceiptNotice ? 'FCA5A5' : 'CBD5E1'),
          rows: [
            new TableRow({
              cantSplit: true,
              children: [
                new TableCell({
                  width: { size: 100, type: WidthType.PERCENTAGE },
                  borders: cellBorders(voidReceiptNotice ? 'FCA5A5' : 'CBD5E1'),
                  shading: {
                    type: ShadingType.CLEAR,
                    fill: voidReceiptNotice ? 'FFF1F2' : 'F8FAFC',
                  },
                  margins: { top: 100, bottom: 100, left: 120, right: 120 },
                  children: buildReceiptAmountParagraphs(docPayload.data),
                }),
              ],
            }),
          ],
        })
      );

      if (Array.isArray(docPayload.data.allocations) && docPayload.data.allocations.length > 0) {
        children.push(
          new Paragraph({
            spacing: { before: 140, after: 60 },
            children: makeTextRuns(
              formatLabelText('invoiceAllocations', layout.language).toUpperCase(),
              { bold: true, size: 17, color: '475569' }
            ),
          }),
          buildReceiptAllocationsTable(docPayload.data)
        );
      }
    }

    children.push(new Paragraph({ spacing: { after: 180 }, children: [] }));

    const buildStandaloneBankTable = (
      block: FormattedBankDetailsBlock,
      alignRight = false
    ): Table =>
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: noBorders(),
        rows: [
          new TableRow({
            cantSplit: true,
            children: alignRight
              ? [
                  new TableCell({
                    width: { size: 46, type: WidthType.PERCENTAGE },
                    borders: noBorders(),
                    children: [new Paragraph({ children: [] })],
                  }),
                  new TableCell({
                    width: { size: 54, type: WidthType.PERCENTAGE },
                    borders: cellBorders('E2E8F0'),
                    shading: { type: ShadingType.CLEAR, fill: 'F8FAFC' },
                    margins: { top: 100, bottom: 100, left: 120, right: 120 },
                    children: buildBankParagraphs(block),
                  }),
                ]
              : [
                  new TableCell({
                    width: { size: 100, type: WidthType.PERCENTAGE },
                    borders: cellBorders('E2E8F0'),
                    shading: { type: ShadingType.CLEAR, fill: 'F8FAFC' },
                    margins: { top: 100, bottom: 100, left: 120, right: 120 },
                    children: buildBankParagraphs(block),
                  }),
                ],
          }),
        ],
      });

    const showBankBesideTotals = Boolean(bankBlock && bankGeo.placementZone === 'beside-totals');
    if (showBankBesideTotals || totalsVisible) {
      const totalsPct = totalsVisible ? 42 : 0;
      const bankPct = 100 - totalsPct;
      const rowCells: TableCell[] = [
        new TableCell({
          width: { size: bankPct, type: WidthType.PERCENTAGE },
          borders: showBankBesideTotals ? cellBorders('E2E8F0') : noBorders(),
          shading: showBankBesideTotals
            ? { type: ShadingType.CLEAR, fill: 'F8FAFC' }
            : undefined,
          margins: showBankBesideTotals
            ? { top: 100, bottom: 100, left: 120, right: 120 }
            : { top: 0, bottom: 0, left: 0, right: 0 },
          children:
            showBankBesideTotals && bankBlock
              ? buildBankParagraphs(bankBlock)
              : [new Paragraph({ children: [] })],
        }),
      ];
      if (totalsVisible) {
        rowCells.push(
          new TableCell({
            width: { size: totalsPct, type: WidthType.PERCENTAGE },
            borders: cellBorders('CBD5E1'),
            margins: { top: 100, bottom: 100, left: 120, right: 120 },
            children: totalParagraphs,
          })
        );
      }

      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: noBorders(),
          rows: [new TableRow({ cantSplit: true, children: rowCells })],
        })
      );
    }

    if (bankBlock && bankGeo.placementZone === 'below-totals') {
      children.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
      children.push(buildStandaloneBankTable(bankBlock, true));
    }

    if (bankBlock && bankGeo.placementZone === 'above-terms') {
      children.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
      children.push(buildStandaloneBankTable(bankBlock, false));
    }

    const buildPositionedQrTable = (imgRun: ImageRun): Table => {
      const boxPct = Math.max(
        24,
        Math.min(100, Math.round(((qrGeo.widthMm + 8) / contentWidthMm) * 100))
      );
      const leftPct = qrGeo.derivedHorizontalPosition === 'left' ? 0 : 100 - boxPct;
      const rightPct = Math.max(0, 100 - leftPct - boxPct);
      const cells: TableCell[] = [];
      if (leftPct > 0) {
        cells.push(
          new TableCell({
            width: { size: leftPct, type: WidthType.PERCENTAGE },
            borders: noBorders(),
            children: [new Paragraph({ children: [] })],
          })
        );
      }
      cells.push(
        new TableCell({
          width: { size: boxPct, type: WidthType.PERCENTAGE },
          borders: cellBorders('CBD5E1'),
          margins: { top: 80, bottom: 80, left: 100, right: 100 },
          children: buildQrParagraphs(imgRun, qrDocxAlign),
        })
      );
      if (rightPct > 0) {
        cells.push(
          new TableCell({
            width: { size: rightPct, type: WidthType.PERCENTAGE },
            borders: noBorders(),
            children: [new Paragraph({ children: [] })],
          })
        );
      }
      return new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: noBorders(),
        rows: [new TableRow({ cantSplit: true, children: cells })],
      });
    };

    let qrRenderedInDocx = false;
    if (showQr && qrGeo.placementZone === 'above-terms') {
      const qrRunAbove = makeQrImageRun();
      if (qrRunAbove) {
        children.push(new Paragraph({ spacing: { before: 60, after: 40 }, children: [] }));
        children.push(buildPositionedQrTable(qrRunAbove));
        qrRenderedInDocx = true;
      }
    }

    if (notesText) {
      children.push(
        new Paragraph({
          alignment: termsTypo.docxAlign,
          spacing: { before: 160, after: 40, line: termsTypo.lineTwips },
          children: makeTextRuns(formatLabelText('notes', layout.language).toUpperCase(), {
            bold: true,
            size: Math.max(14, termsTypo.halfPt - 1),
            color: '64748B',
            fontFamily: termsTypo.fontFamily,
          }),
        }),
        new Paragraph({
          alignment: termsTypo.docxAlign,
          spacing: { after: 80, line: termsTypo.lineTwips },
          children: makeTextRuns(notesText, {
            bold: termsTypo.bold,
            size: termsTypo.halfPt,
            color: '334155',
            fontFamily: termsTypo.fontFamily,
            letterSpacingPt: termsTypo.letterSpacing,
          }),
        })
      );
    }

    if (termsVisible && termsText) {
      children.push(
        new Paragraph({
          alignment: termsTypo.docxAlign,
          spacing: { before: 100, after: 40, line: termsTypo.lineTwips },
          children: makeTextRuns(
            formatLabelText('termsAndConditions', layout.language).toUpperCase(),
            {
              bold: true,
              size: Math.max(14, termsTypo.halfPt - 1),
              color: '64748B',
              fontFamily: termsTypo.fontFamily,
            }
          ),
        }),
        new Paragraph({
          alignment: termsTypo.docxAlign,
          spacing: { after: 120, line: termsTypo.lineTwips },
          children: makeTextRuns(termsText, {
            bold: termsTypo.bold,
            size: termsTypo.halfPt,
            color: '334155',
            fontFamily: termsTypo.fontFamily,
            letterSpacingPt: termsTypo.letterSpacing,
          }),
        })
      );
    }

    if (bankBlock && bankGeo.placementZone === 'below-terms') {
      children.push(new Paragraph({ spacing: { before: 80, after: 40 }, children: [] }));
      children.push(buildStandaloneBankTable(bankBlock, false));
      children.push(new Paragraph({ spacing: { after: 80 }, children: [] }));
    }

    if (layout.showSignatureSection) {
      const sealVisual = visualElements.seal;
      const sigVisual = visualElements.signature;
      const sealImgRun = createRasterImageRun(
        brandingImages?.seal,
        sealVisual.widthMm,
        sealVisual.heightMm,
        'Company Seal'
      );
      const sigImgRun = createRasterImageRun(
        brandingImages?.signature,
        sigVisual.widthMm,
        sigVisual.heightMm,
        'Authorized Signature'
      );

      const sigAlign = toDocxAlignment(sigVisual.align || 'right');
      const sealAlign = toDocxAlignment(sealVisual.align || 'center');
      const qrImgRun = !qrRenderedInDocx ? makeQrImageRun() : null;

      if (qrImgRun && qrGeo.placementZone === 'above-signature') {
        children.push(buildPositionedQrTable(qrImgRun));
        qrRenderedInDocx = true;
      }

      const embedQrOnLeft = Boolean(
        !qrRenderedInDocx && qrImgRun && qrGeo.placementZone === 'beside-signature'
      );
      if (embedQrOnLeft) {
        qrRenderedInDocx = true;
      }

      if (sealImgRun || sigImgRun || embedQrOnLeft) {
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: noBorders(),
            rows: [
              new TableRow({
                cantSplit: true,
                children: [
                  new TableCell({
                    width: { size: 50, type: WidthType.PERCENTAGE },
                    borders: noBorders(),
                    margins: embedQrOnLeft ? { top: 80, bottom: 40, right: 120 } : undefined,
                    children: embedQrOnLeft
                      ? buildQrParagraphs(qrImgRun, qrDocxAlign)
                      : [new Paragraph({ children: [] })],
                  }),
                  new TableCell({
                    width: { size: 22, type: WidthType.PERCENTAGE },
                    borders: noBorders(),
                    margins: { top: 100, bottom: 40, right: 80 },
                    children: sealImgRun
                      ? [new Paragraph({ alignment: sealAlign, children: [sealImgRun] })]
                      : [new Paragraph({ children: [] })],
                  }),
                  new TableCell({
                    width: { size: 28, type: WidthType.PERCENTAGE },
                    borders: noBorders(),
                    margins: { top: 100, bottom: 40 },
                    children: [
                      ...(sigImgRun
                        ? [
                            new Paragraph({
                              alignment: sigAlign,
                              spacing: { after: 30 },
                              children: [sigImgRun],
                            }),
                          ]
                        : [
                            new Paragraph({
                              alignment: sigAlign,
                              spacing: { before: 120, after: 30 },
                              children: [],
                            }),
                          ]),
                      new Paragraph({
                        alignment: sigAlign,
                        spacing: { after: 30, line: sigLabelsTypo.lineTwips },
                        children: makeTextRuns('__________________________', {
                          size: sigLabelsTypo.halfPt,
                          color: '64748B',
                          fontFamily: sigLabelsTypo.fontFamily,
                        }),
                      }),
                      new Paragraph({
                        alignment: sigAlign,
                        spacing: { after: 20, line: sigLabelsTypo.lineTwips },
                        children: makeTextRuns(signatoryName, {
                          bold: sigLabelsTypo.bold,
                          size: sigLabelsTypo.halfPt,
                          color: '0F172A',
                          fontFamily: sigLabelsTypo.fontFamily,
                          letterSpacingPt: sigLabelsTypo.letterSpacing,
                        }),
                      }),
                      ...(signatoryTitle
                        ? [
                            new Paragraph({
                              alignment: sigAlign,
                              spacing: { line: sigLabelsTypo.lineTwips },
                              children: makeTextRuns(signatoryTitle, {
                                size: Math.max(13, sigLabelsTypo.halfPt - 2),
                                color: '64748B',
                                fontFamily: sigLabelsTypo.fontFamily,
                              }),
                            }),
                          ]
                        : []),
                    ],
                  }),
                ],
              }),
            ],
          })
        );
      } else {
        children.push(
          new Paragraph({
            alignment: sigAlign,
            spacing: { before: 240, after: 40, line: sigLabelsTypo.lineTwips },
            children: makeTextRuns(`__________________________`, {
              size: sigLabelsTypo.halfPt,
              color: '64748B',
              fontFamily: sigLabelsTypo.fontFamily,
            }),
          }),
          new Paragraph({
            alignment: sigAlign,
            spacing: { after: 20, line: sigLabelsTypo.lineTwips },
            children: makeTextRuns(signatoryName, {
              bold: sigLabelsTypo.bold,
              size: sigLabelsTypo.halfPt,
              color: '0F172A',
              fontFamily: sigLabelsTypo.fontFamily,
              letterSpacingPt: sigLabelsTypo.letterSpacing,
            }),
          })
        );
        if (signatoryTitle) {
          children.push(
            new Paragraph({
              alignment: sigAlign,
              spacing: { after: 80, line: sigLabelsTypo.lineTwips },
              children: makeTextRuns(signatoryTitle, {
                size: Math.max(13, sigLabelsTypo.halfPt - 2),
                color: '64748B',
                fontFamily: sigLabelsTypo.fontFamily,
              }),
            })
          );
        }
      }
    }

    if (showQr && !qrRenderedInDocx) {
      const qrRunAfter = makeQrImageRun();
      if (qrRunAfter) {
        children.push(new Paragraph({ spacing: { before: 80, after: 40 }, children: [] }));
        children.push(buildPositionedQrTable(qrRunAfter));
      }
    }

    if (bankBlock && bankGeo.placementZone === 'below-signature') {
      children.push(new Paragraph({ spacing: { before: 80, after: 40 }, children: [] }));
      children.push(buildStandaloneBankTable(bankBlock, false));
    }

    if (footerVisible && footerParts.length > 0) {
      children.push(
        new Paragraph({
          alignment: footerTypo.docxAlign,
          spacing: { before: 180, line: footerTypo.lineTwips },
          children: makeTextRuns(footerParts.join('  |  '), {
            bold: footerTypo.bold,
            size: footerTypo.halfPt,
            color: '64748B',
            fontFamily: footerTypo.fontFamily,
            letterSpacingPt: footerTypo.letterSpacing,
          }),
        })
      );
    }
  }

  return new Document({
    creator: companyName,
    title: `${resolvedTitle} - ${docNumber || 'Draft Preview'}`,
    sections: [
      {
        properties: {
          page: {
            size: {
              width: mmToTwips(pageWidthMm),
              height: mmToTwips(pageHeightMm),
              orientation: isLandscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
            },
            margin: {
              top: mmToTwips(layout.margins.topMm),
              right: mmToTwips(layout.margins.rightMm),
              bottom: mmToTwips(layout.margins.bottomMm),
              left: mmToTwips(layout.margins.leftMm),
            },
          },
        },
        children,
      },
    ],
  });
}

export async function generateDocxBuffer(context: DocumentExportContext): Promise<Buffer> {
  const doc = createWordDocument(context);
  return Packer.toBuffer(doc);
}

export async function generateDocxBlob(context: DocumentExportContext): Promise<Blob> {
  const doc = createWordDocument(context);
  return Packer.toBlob(doc);
}
