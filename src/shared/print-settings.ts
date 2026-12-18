/**
 * Shared Document Print Settings Schema, Defaults & Validation
 * Used by both Backend Persistence (CompanySetting key: DOCUMENT_PRINT_SETTINGS_V1)
 * and Frontend Print Settings UI + Unified Print Renderer.
 */

import { CurrencyDisplayMode } from './currency.js';
import { DocumentLanguage } from './print-translations.js';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  createDefaultVisualElements,
  DocumentVisualElements,
  getEffectivePaperDimensionsMm,
  isImageVisualElement,
  isValidBrandingUrl,
  isVisualElementGeometryConfigured,
  MAX_TEXT_FONT_SIZE_PT,
  MAX_TEXT_LETTER_SPACING,
  MAX_TEXT_LINE_HEIGHT,
  MIN_TEXT_FONT_SIZE_PT,
  MIN_TEXT_LETTER_SPACING,
  MIN_TEXT_LINE_HEIGHT,
  normalizeDocumentVisualElements,
  PAPER_SIZE_DIMENSIONS_MM,
  preserveVisualElementGeometry,
  sanitizeBrandingUrl,
  VisualElementConfig,
  VisualElementKey,
} from './branding.js';

export type DocumentPrintType = 'QUOTATION' | 'INVOICE' | 'RECEIPT';
export type VoucherPrintType = 'PAYMENT_VOUCHER' | 'CONTRA' | 'JOURNAL';
export type AllDocumentPrintType = DocumentPrintType | VoucherPrintType;

export const COMMERCIAL_DOCUMENT_PRINT_TYPES: readonly DocumentPrintType[] = [
  'QUOTATION',
  'INVOICE',
  'RECEIPT',
];

export const VOUCHER_DOCUMENT_PRINT_TYPES: readonly VoucherPrintType[] = [
  'PAYMENT_VOUCHER',
  'CONTRA',
  'JOURNAL',
];

export const ALL_DOCUMENT_PRINT_TYPES: readonly AllDocumentPrintType[] = [
  'QUOTATION',
  'INVOICE',
  'RECEIPT',
  'PAYMENT_VOUCHER',
  'CONTRA',
  'JOURNAL',
];

export function isCommercialPrintType(docType: string): docType is DocumentPrintType {
  return docType === 'QUOTATION' || docType === 'INVOICE' || docType === 'RECEIPT';
}

export function isVoucherPrintType(docType: string): docType is VoucherPrintType {
  return docType === 'PAYMENT_VOUCHER' || docType === 'CONTRA' || docType === 'JOURNAL';
}

export type PaperSize = 'A4' | 'A5' | 'Letter';
export type PageOrientation = 'portrait' | 'landscape';
export type TitlePlacement = 'left' | 'center' | 'right' | 'split';
export type LogoPlacement = 'left' | 'center' | 'right';
export type LogoDisplaySize = 'sm' | 'md' | 'lg';
export type ServiceDescriptionLayout = 'detailed' | 'compact';
export type PaymentQrSize = 'sm' | 'md' | 'lg';
export type PaymentQrPosition = 'bottom-left' | 'bottom-right';
export type BankDetailsPosition = 'bottom-left' | 'bottom-right' | 'above-terms' | 'below-terms';
export type DocumentCopyLabel = 'ORIGINAL' | 'DUPLICATE';

export interface DocumentPrintMargins {
  topMm: number;
  rightMm: number;
  bottomMm: number;
  leftMm: number;
}

export interface DocumentPrintLayoutConfig {
  paperSize: PaperSize;
  orientation: PageOrientation;
  margins: DocumentPrintMargins;
  language: DocumentLanguage;

  // Header & Company Identity
  showLogo: boolean;
  logoSize: LogoDisplaySize;
  logoPosition: LogoPlacement;
  showCompanyName: boolean;
  showCompanyContact: boolean;
  showCompanyTaxId: boolean;
  headerText: string;
  footerText: string;

  // Document Title & Numbering Placement
  customDocumentTitle: string;
  titlePlacement: TitlePlacement;
  numberPlacement: 'header-right' | 'below-title' | 'meta-grid';

  // Customer & Service Layout
  showCustomerAddress: boolean;
  showCustomerContact: boolean;
  showCustomerTaxId: boolean;
  serviceLayout: ServiceDescriptionLayout;

  // Financial & Tax Presentation
  currencyDisplayMode: CurrencyDisplayMode;
  showDiscountColumn: boolean;
  showTaxColumn: boolean;
  showTaxBreakdown: boolean;
  showTotalsSummary: boolean;
  showBankDetails: boolean;
  bankDetailsLabel?: string;
  bankDetailsPosition?: BankDetailsPosition;

  // Terms & Signature Block
  showTermsAndConditions: boolean;
  defaultTermsText: string;
  showSignatureSection: boolean;
  signatureLabel: string;
  signatoryName: string;
  signatoryTitle: string;
  signatureUrl: string;
  sealUrl: string;
  showPrintedTimestamp: boolean;

  // Optional Uploaded UPI Payment QR Display (disabled by default)
  showPaymentQr?: boolean;
  paymentQrLabel?: string;
  paymentQrSize?: PaymentQrSize;
  paymentQrPosition?: PaymentQrPosition;
  paymentQrUrl?: string;

  // Visual Canvas Designer Elements
  visualLayoutEnabled: boolean;
  elements: DocumentVisualElements;
}

export interface DocumentPrintSettings {
  version: 1;
  layouts: Record<DocumentPrintType, DocumentPrintLayoutConfig> & {
    PAYMENT_VOUCHER?: DocumentPrintLayoutConfig;
    CONTRA?: DocumentPrintLayoutConfig;
    JOURNAL?: DocumentPrintLayoutConfig;
  };
}

export const DOCUMENT_PRINT_SETTING_KEY = 'DOCUMENT_PRINT_SETTINGS_V1';

export const PAPER_DIMENSIONS_MM: Record<PaperSize, { width: number; height: number }> =
  PAPER_SIZE_DIMENSIONS_MM;

const DEFAULT_BASE_LAYOUT: DocumentPrintLayoutConfig = {
  paperSize: 'A4',
  orientation: 'portrait',
  margins: {
    topMm: 14,
    rightMm: 14,
    bottomMm: 16,
    leftMm: 14,
  },
  language: 'EN',
  showLogo: true,
  logoSize: 'md',
  logoPosition: 'left',
  showCompanyName: true,
  showCompanyContact: true,
  showCompanyTaxId: true,
  headerText: '',
  footerText: 'Thank you for your business.',
  customDocumentTitle: '',
  titlePlacement: 'split',
  numberPlacement: 'header-right',
  showCustomerAddress: true,
  showCustomerContact: true,
  showCustomerTaxId: true,
  serviceLayout: 'detailed',
  currencyDisplayMode: 'symbol',
  showDiscountColumn: true,
  showTaxColumn: true,
  showTaxBreakdown: true,
  showTotalsSummary: true,
  showBankDetails: false,
  bankDetailsLabel: '',
  bankDetailsPosition: 'bottom-left',
  showTermsAndConditions: true,
  defaultTermsText: '',
  showSignatureSection: true,
  signatureLabel: 'Authorized Signatory',
  signatoryName: '',
  signatoryTitle: '',
  signatureUrl: '',
  sealUrl: '',
  showPrintedTimestamp: true,
  showPaymentQr: false,
  paymentQrLabel: 'Scan to Pay',
  paymentQrSize: 'md',
  paymentQrPosition: 'bottom-right',
  paymentQrUrl: '',
  visualLayoutEnabled: true,
  elements: createDefaultVisualElements('A4', 'portrait', {
    topMm: 14,
    rightMm: 14,
    bottomMm: 16,
    leftMm: 14,
  }),
};

function normalizeLanguage(lang?: string | null): DocumentLanguage {
  if (lang === 'KN' || lang === 'EN_KN' || lang === 'EN') return lang;
  return 'EN';
}

export function createDefaultPrintSettings(company?: {
  defaultDocumentLanguage?: string | null;
  documentBranding?: {
    logoSize?: LogoDisplaySize;
    logoAlignment?: LogoPlacement;
    signatureUrl?: string | null;
    signatureTitle?: string | null;
    signatoryName?: string | null;
    sealUrl?: string | null;
    paymentQrUrl?: string | null;
  } | null;
}): DocumentPrintSettings {
  const defaultLanguage = normalizeLanguage(company?.defaultDocumentLanguage);
  const branding = company?.documentBranding;

  const sharedOverrides: Partial<DocumentPrintLayoutConfig> = {
    language: defaultLanguage,
    logoSize: branding?.logoSize || 'md',
    logoPosition: branding?.logoAlignment || 'left',
    signatoryName: branding?.signatoryName || '',
    signatoryTitle: branding?.signatureTitle || '',
    signatureUrl: branding?.signatureUrl || '',
    sealUrl: branding?.sealUrl || '',
    paymentQrUrl: branding?.paymentQrUrl || '',
  };

  const makeElements = () =>
    createDefaultVisualElements('A4', 'portrait', { ...DEFAULT_BASE_LAYOUT.margins });

  const voucherMargins: DocumentPrintMargins = {
    topMm: 12,
    rightMm: 12,
    bottomMm: 14,
    leftMm: 12,
  };
  const makeVoucherElements = () =>
    createDefaultVisualElements('A4', 'portrait', { ...voucherMargins });

  return {
    version: 1,
    layouts: {
      QUOTATION: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...DEFAULT_BASE_LAYOUT.margins },
        elements: makeElements(),
        ...sharedOverrides,
        customDocumentTitle: 'QUOTATION',
        showBankDetails: false,
        defaultTermsText: 'Quotation valid until the stated expiry date. Prices inclusive/exclusive as specified.',
      },
      INVOICE: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...DEFAULT_BASE_LAYOUT.margins },
        elements: makeElements(),
        ...sharedOverrides,
        customDocumentTitle: 'TAX INVOICE',
        showBankDetails: false,
        defaultTermsText: 'Please remit payment by the due date referencing the invoice number.',
      },
      RECEIPT: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...DEFAULT_BASE_LAYOUT.margins },
        elements: makeElements(),
        ...sharedOverrides,
        customDocumentTitle: 'PAYMENT RECEIPT',
        showDiscountColumn: false,
        showTaxColumn: false,
        showTaxBreakdown: false,
        showBankDetails: false,
        defaultTermsText: 'This receipt acknowledges payment received against the listed invoice(s).',
      },
      PAYMENT_VOUCHER: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...voucherMargins },
        elements: makeVoucherElements(),
        ...sharedOverrides,
        customDocumentTitle: 'PAYMENT VOUCHER',
        footerText: 'Computer-generated Payment Voucher.',
        showDiscountColumn: false,
        showTaxColumn: false,
        showTaxBreakdown: false,
        showBankDetails: false,
        showPaymentQr: false,
        showTermsAndConditions: false,
        defaultTermsText: '',
        visualLayoutEnabled: false,
      },
      CONTRA: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...voucherMargins },
        elements: makeVoucherElements(),
        ...sharedOverrides,
        customDocumentTitle: 'CONTRA VOUCHER',
        footerText: 'Computer-generated Contra Voucher.',
        showDiscountColumn: false,
        showTaxColumn: false,
        showTaxBreakdown: false,
        showBankDetails: false,
        showPaymentQr: false,
        showTermsAndConditions: false,
        defaultTermsText: '',
        visualLayoutEnabled: false,
      },
      JOURNAL: {
        ...DEFAULT_BASE_LAYOUT,
        margins: { ...voucherMargins },
        elements: makeVoucherElements(),
        ...sharedOverrides,
        customDocumentTitle: 'JOURNAL VOUCHER',
        footerText: 'Computer-generated Journal Voucher.',
        showDiscountColumn: false,
        showTaxColumn: false,
        showTaxBreakdown: false,
        showBankDetails: false,
        showPaymentQr: false,
        showTermsAndConditions: false,
        defaultTermsText: '',
        visualLayoutEnabled: false,
      },
    },
  };
}

export function getDocumentLayoutFromSettings(
  settings: DocumentPrintSettings | null | undefined,
  docType: AllDocumentPrintType,
  company?: Parameters<typeof createDefaultPrintSettings>[0]
): DocumentPrintLayoutConfig {
  const existing = settings?.layouts?.[docType];
  if (existing) return existing;
  const defaults = createDefaultPrintSettings(company);
  return defaults.layouts[docType] || defaults.layouts.INVOICE;
}

function clampMargin(val: unknown, fallback: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(50, Math.max(4, Math.round(num)));
}

function mergeVisualElements(
  base: DocumentVisualElements,
  incoming: Partial<DocumentVisualElements> | undefined | null,
  paperSize: PaperSize,
  orientation: PageOrientation,
  margins = DEFAULT_BASE_LAYOUT.margins,
  strictVisualMode = false
): DocumentVisualElements {
  const normalizedBase = normalizeDocumentVisualElements(base, paperSize, orientation, margins);
  if (!incoming || typeof incoming !== 'object') {
    return normalizedBase;
  }
  const merged = {} as DocumentVisualElements;
  for (const key of ALL_VISUAL_ELEMENT_KEYS) {
    const baseEl = normalizedBase[key];
    const incEl = incoming[key] as Partial<VisualElementConfig> | undefined;
    if (!incEl || typeof incEl !== 'object') {
      // ZERO DEFAULT POSITION: in visual mode, never invent default coordinates for omitted elements
      if (!strictVisualMode) {
        merged[key] = baseEl;
      }
      continue;
    }
    const hasExactGeometry = isVisualElementGeometryConfigured(incEl);
    if (strictVisualMode && !hasExactGeometry) {
      // ZERO DEFAULT POSITION: never substitute missing/invalid geometry with default coordinates
      continue;
    }
    const combined: VisualElementConfig = {
      ...baseEl,
      ...incEl,
      visible: incEl.visible ?? baseEl.visible,
      xMm: typeof incEl.xMm === 'number' && Number.isFinite(incEl.xMm) ? incEl.xMm : baseEl.xMm,
      yMm: typeof incEl.yMm === 'number' && Number.isFinite(incEl.yMm) ? incEl.yMm : baseEl.yMm,
      widthMm:
        typeof incEl.widthMm === 'number' && Number.isFinite(incEl.widthMm) && incEl.widthMm > 0
          ? incEl.widthMm
          : baseEl.widthMm,
      heightMm:
        typeof incEl.heightMm === 'number' && Number.isFinite(incEl.heightMm) && incEl.heightMm > 0
          ? incEl.heightMm
          : baseEl.heightMm,
      align:
        incEl.align === 'left' || incEl.align === 'center' || incEl.align === 'right'
          ? incEl.align
          : baseEl.align,
      lockAspectRatio: incEl.lockAspectRatio ?? baseEl.lockAspectRatio,
      ...(isImageVisualElement(key)
        ? {}
        : {
            fontSizePt: incEl.fontSizePt ?? baseEl.fontSizePt,
            fontWeight: incEl.fontWeight ?? baseEl.fontWeight,
            fontFamily: incEl.fontFamily ?? baseEl.fontFamily,
            lineHeight: incEl.lineHeight ?? baseEl.lineHeight,
            letterSpacing: incEl.letterSpacing ?? baseEl.letterSpacing,
          }),
    };
    // Preserve exact saved user coordinates without silent page/margin clamping
    merged[key] = isVisualElementGeometryConfigured(combined)
      ? preserveVisualElementGeometry(combined)
      : baseEl;
  }
  return merged;
}

function mergeSingleLayout(
  base: DocumentPrintLayoutConfig,
  incoming?: Partial<DocumentPrintLayoutConfig> | null
): DocumentPrintLayoutConfig {
  if (!incoming || typeof incoming !== 'object') {
    return {
      ...base,
      margins: { ...base.margins },
      elements: mergeVisualElements(
        base.elements,
        undefined,
        base.paperSize,
        base.orientation,
        base.margins
      ),
    };
  }

  const paperSize: PaperSize =
    incoming.paperSize === 'A4' || incoming.paperSize === 'A5' || incoming.paperSize === 'Letter'
      ? incoming.paperSize
      : base.paperSize;

  const orientation: PageOrientation =
    incoming.orientation === 'portrait' || incoming.orientation === 'landscape'
      ? incoming.orientation
      : base.orientation;

  const language: DocumentLanguage =
    incoming.language === 'EN' || incoming.language === 'KN' || incoming.language === 'EN_KN'
      ? incoming.language
      : base.language;

  const logoSize: LogoDisplaySize =
    incoming.logoSize === 'sm' || incoming.logoSize === 'md' || incoming.logoSize === 'lg'
      ? incoming.logoSize
      : base.logoSize;

  const logoPosition: LogoPlacement =
    incoming.logoPosition === 'left' || incoming.logoPosition === 'center' || incoming.logoPosition === 'right'
      ? incoming.logoPosition
      : base.logoPosition;

  const titlePlacement: TitlePlacement =
    incoming.titlePlacement === 'left' ||
    incoming.titlePlacement === 'center' ||
    incoming.titlePlacement === 'right' ||
    incoming.titlePlacement === 'split'
      ? incoming.titlePlacement
      : base.titlePlacement;

  const numberPlacement =
    incoming.numberPlacement === 'header-right' ||
    incoming.numberPlacement === 'below-title' ||
    incoming.numberPlacement === 'meta-grid'
      ? incoming.numberPlacement
      : base.numberPlacement;

  const serviceLayout: ServiceDescriptionLayout =
    incoming.serviceLayout === 'detailed' || incoming.serviceLayout === 'compact'
      ? incoming.serviceLayout
      : base.serviceLayout;

  const currencyDisplayMode: CurrencyDisplayMode =
    incoming.currencyDisplayMode === 'symbol' ||
    incoming.currencyDisplayMode === 'code' ||
    incoming.currencyDisplayMode === 'both'
      ? incoming.currencyDisplayMode
      : base.currencyDisplayMode;

  const margins: DocumentPrintMargins = {
    topMm: clampMargin(incoming.margins?.topMm, base.margins.topMm),
    rightMm: clampMargin(incoming.margins?.rightMm, base.margins.rightMm),
    bottomMm: clampMargin(incoming.margins?.bottomMm, base.margins.bottomMm),
    leftMm: clampMargin(incoming.margins?.leftMm, base.margins.leftMm),
  };

  const resolvedShowBankDetails =
    typeof incoming.showBankDetails === 'boolean'
      ? incoming.showBankDetails
      : base.showBankDetails;
  const resolvedBankDetailsPosition: BankDetailsPosition =
    incoming.bankDetailsPosition === 'bottom-left' ||
    incoming.bankDetailsPosition === 'bottom-right' ||
    incoming.bankDetailsPosition === 'above-terms' ||
    incoming.bankDetailsPosition === 'below-terms'
      ? incoming.bankDetailsPosition
      : base.bankDetailsPosition ?? 'bottom-left';

  const resolvedShowPaymentQr = incoming.showPaymentQr ?? base.showPaymentQr ?? false;
  const resolvedPaymentQrSize: PaymentQrSize =
    incoming.paymentQrSize === 'sm' ||
    incoming.paymentQrSize === 'md' ||
    incoming.paymentQrSize === 'lg'
      ? incoming.paymentQrSize
      : base.paymentQrSize ?? 'md';
  const resolvedPaymentQrPosition: PaymentQrPosition =
    incoming.paymentQrPosition === 'bottom-left' ||
    incoming.paymentQrPosition === 'bottom-right'
      ? incoming.paymentQrPosition
      : base.paymentQrPosition ?? 'bottom-right';

  const defaultElementsForPaper = createDefaultVisualElements(paperSize, orientation, margins);
  const { widthMm: paperW } = getEffectivePaperDimensionsMm(paperSize, orientation);
  const contentW = Math.max(80, paperW - margins.leftMm - margins.rightMm);

  const hasExplicitIncomingQr = Boolean(
    incoming.elements &&
      typeof incoming.elements === 'object' &&
      incoming.elements.paymentQr &&
      typeof incoming.elements.paymentQr === 'object'
  );
  const hasExplicitIncomingBank = Boolean(
    incoming.elements &&
      typeof incoming.elements === 'object' &&
      incoming.elements.bankDetails &&
      typeof incoming.elements.bankDetails === 'object'
  );

  // Derive legacy-compatible starting geometry for saved templates that pre-date
  // independent paymentQr / bankDetails visual element controls.
  const qrLegacySizeMm =
    resolvedPaymentQrSize === 'sm' ? 22 : resolvedPaymentQrSize === 'lg' ? 36 : 28;
  const legacyQrElement = {
    ...defaultElementsForPaper.paymentQr,
    visible: Boolean(resolvedShowPaymentQr),
    widthMm: qrLegacySizeMm,
    heightMm: qrLegacySizeMm,
    aspectRatio: 1,
    lockAspectRatio: true,
    xMm:
      resolvedPaymentQrPosition === 'bottom-left'
        ? margins.leftMm
        : Math.max(margins.leftMm, paperW - margins.rightMm - qrLegacySizeMm),
    align:
      resolvedPaymentQrPosition === 'bottom-left' ? ('left' as const) : ('center' as const),
  };

  const legacyBankElement = (() => {
    const def = defaultElementsForPaper.bankDetails;
    if (resolvedBankDetailsPosition === 'bottom-right') {
      const bw = Math.round(contentW * 0.5 * 10) / 10;
      return {
        ...def,
        visible: Boolean(resolvedShowBankDetails),
        xMm: Math.max(margins.leftMm, paperW - margins.rightMm - bw),
        yMm: Math.min(
          defaultElementsForPaper.termsAndConditions.yMm - 2,
          defaultElementsForPaper.financialTotals.yMm + defaultElementsForPaper.financialTotals.heightMm + 2
        ),
        widthMm: bw,
      };
    }
    if (resolvedBankDetailsPosition === 'above-terms') {
      return {
        ...def,
        visible: Boolean(resolvedShowBankDetails),
        xMm: margins.leftMm,
        yMm: Math.max(
          defaultElementsForPaper.financialTotals.yMm + 4,
          defaultElementsForPaper.termsAndConditions.yMm - def.heightMm - 2
        ),
        widthMm: contentW,
      };
    }
    if (resolvedBankDetailsPosition === 'below-terms') {
      return {
        ...def,
        visible: Boolean(resolvedShowBankDetails),
        xMm: margins.leftMm,
        yMm: defaultElementsForPaper.termsAndConditions.yMm + defaultElementsForPaper.termsAndConditions.heightMm + 3,
        widthMm: contentW,
      };
    }
    return {
      ...def,
      visible: Boolean(resolvedShowBankDetails),
    };
  })();

  const effectiveVisualLayoutEnabled = incoming.visualLayoutEnabled ?? base.visualLayoutEnabled;
  const effectiveShowBankDetails =
    resolvedShowBankDetails &&
    !(
      effectiveVisualLayoutEnabled &&
      hasExplicitIncomingBank &&
      incoming.elements?.bankDetails?.visible === false
    );

  const hasIncomingElementsObject = Boolean(
    incoming.elements && typeof incoming.elements === 'object'
  );
  const incomingElementsPatched: Partial<DocumentVisualElements> | undefined =
    hasIncomingElementsObject
      ? {
          ...incoming.elements,
          ...(hasExplicitIncomingQr
            ? {
                paymentQr: {
                  ...incoming.elements!.paymentQr,
                  visible:
                    incoming.showPaymentQr === false
                      ? false
                      : incoming.elements!.paymentQr?.visible ?? Boolean(resolvedShowPaymentQr),
                },
              }
            : !effectiveVisualLayoutEnabled
            ? { paymentQr: legacyQrElement }
            : {}),
          ...(hasExplicitIncomingBank
            ? {
                bankDetails: {
                  ...incoming.elements!.bankDetails,
                  visible:
                    !effectiveShowBankDetails
                      ? false
                      : incoming.elements!.bankDetails?.visible ?? true,
                },
              }
            : !effectiveVisualLayoutEnabled
            ? { bankDetails: legacyBankElement }
            : {}),
        }
      : {
          paymentQr: legacyQrElement,
          bankDetails: legacyBankElement,
        };

  const elements = mergeVisualElements(
    hasIncomingElementsObject ? base.elements : defaultElementsForPaper,
    incomingElementsPatched,
    paperSize,
    orientation,
    margins,
    Boolean(effectiveVisualLayoutEnabled && hasIncomingElementsObject)
  );

  return {
    paperSize,
    orientation,
    margins,
    language,
    showLogo: incoming.showLogo ?? base.showLogo,
    logoSize,
    logoPosition,
    showCompanyName: incoming.showCompanyName ?? base.showCompanyName,
    showCompanyContact: incoming.showCompanyContact ?? base.showCompanyContact,
    showCompanyTaxId: incoming.showCompanyTaxId ?? base.showCompanyTaxId,
    headerText: typeof incoming.headerText === 'string' ? incoming.headerText.slice(0, 300) : base.headerText,
    footerText: typeof incoming.footerText === 'string' ? incoming.footerText.slice(0, 300) : base.footerText,
    customDocumentTitle:
      typeof incoming.customDocumentTitle === 'string'
        ? incoming.customDocumentTitle.slice(0, 120)
        : base.customDocumentTitle,
    titlePlacement,
    numberPlacement,
    showCustomerAddress: incoming.showCustomerAddress ?? base.showCustomerAddress,
    showCustomerContact: incoming.showCustomerContact ?? base.showCustomerContact,
    showCustomerTaxId: incoming.showCustomerTaxId ?? base.showCustomerTaxId,
    serviceLayout,
    currencyDisplayMode,
    showDiscountColumn: incoming.showDiscountColumn ?? base.showDiscountColumn,
    showTaxColumn: incoming.showTaxColumn ?? base.showTaxColumn,
    showTaxBreakdown: incoming.showTaxBreakdown ?? base.showTaxBreakdown,
    showTotalsSummary: incoming.showTotalsSummary ?? base.showTotalsSummary,
    showBankDetails: effectiveShowBankDetails,
    bankDetailsLabel:
      typeof incoming.bankDetailsLabel === 'string'
        ? incoming.bankDetailsLabel.replace(/[\r\n\t]+/g, ' ').slice(0, 80)
        : base.bankDetailsLabel ?? '',
    bankDetailsPosition: resolvedBankDetailsPosition,
    showTermsAndConditions: incoming.showTermsAndConditions ?? base.showTermsAndConditions,
    defaultTermsText:
      typeof incoming.defaultTermsText === 'string'
        ? incoming.defaultTermsText.slice(0, 1500)
        : base.defaultTermsText,
    showSignatureSection: incoming.showSignatureSection ?? base.showSignatureSection,
    signatureLabel:
      typeof incoming.signatureLabel === 'string'
        ? incoming.signatureLabel.slice(0, 120)
        : base.signatureLabel,
    signatoryName:
      typeof incoming.signatoryName === 'string'
        ? incoming.signatoryName.slice(0, 120)
        : base.signatoryName,
    signatoryTitle:
      typeof incoming.signatoryTitle === 'string'
        ? incoming.signatoryTitle.slice(0, 120)
        : base.signatoryTitle,
    signatureUrl:
      incoming.signatureUrl !== undefined ? sanitizeBrandingUrl(incoming.signatureUrl) : base.signatureUrl,
    sealUrl: incoming.sealUrl !== undefined ? sanitizeBrandingUrl(incoming.sealUrl) : base.sealUrl,
    showPrintedTimestamp: incoming.showPrintedTimestamp ?? base.showPrintedTimestamp,
    showPaymentQr: resolvedShowPaymentQr,
    paymentQrLabel:
      typeof incoming.paymentQrLabel === 'string'
        ? incoming.paymentQrLabel.slice(0, 80)
        : base.paymentQrLabel ?? 'Scan to Pay',
    paymentQrSize: resolvedPaymentQrSize,
    paymentQrPosition: resolvedPaymentQrPosition,
    paymentQrUrl:
      incoming.paymentQrUrl !== undefined
        ? sanitizeBrandingUrl(incoming.paymentQrUrl)
        : base.paymentQrUrl ?? '',
    visualLayoutEnabled: incoming.visualLayoutEnabled ?? base.visualLayoutEnabled,
    elements,
  };
}

export function mergeDocumentPrintSettings(
  raw?: unknown,
  company?: Parameters<typeof createDefaultPrintSettings>[0]
): DocumentPrintSettings {
  const defaults = createDefaultPrintSettings(company);
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'string')) {
    return defaults;
  }

  let parsed: Partial<DocumentPrintSettings> | null = null;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as Partial<DocumentPrintSettings>;
    } catch {
      return defaults;
    }
  } else {
    parsed = raw as Partial<DocumentPrintSettings>;
  }

  return {
    version: 1,
    layouts: {
      QUOTATION: mergeSingleLayout(defaults.layouts.QUOTATION, parsed?.layouts?.QUOTATION),
      INVOICE: mergeSingleLayout(defaults.layouts.INVOICE, parsed?.layouts?.INVOICE),
      RECEIPT: mergeSingleLayout(defaults.layouts.RECEIPT, parsed?.layouts?.RECEIPT),
      PAYMENT_VOUCHER: mergeSingleLayout(
        defaults.layouts.PAYMENT_VOUCHER!,
        parsed?.layouts?.PAYMENT_VOUCHER
      ),
      CONTRA: mergeSingleLayout(defaults.layouts.CONTRA!, parsed?.layouts?.CONTRA),
      JOURNAL: mergeSingleLayout(defaults.layouts.JOURNAL!, parsed?.layouts?.JOURNAL),
    },
  };
}

export function validatePrintSettingsPayload(payload: unknown): {
  valid: boolean;
  error?: string;
} {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, error: 'Print settings payload must be an object.' };
  }
  const obj = payload as Partial<DocumentPrintSettings>;
  if (!obj.layouts || typeof obj.layouts !== 'object') {
    return { valid: false, error: 'Print settings payload must include layouts object.' };
  }

  const docTypes: AllDocumentPrintType[] = [...ALL_DOCUMENT_PRINT_TYPES];
  for (const docType of docTypes) {
    const layout = obj.layouts[docType];
    if (!layout) continue;
    if (layout.paperSize && !['A4', 'A5', 'Letter'].includes(layout.paperSize)) {
      return { valid: false, error: `Invalid paperSize for ${docType}. Allowed: A4, A5, Letter.` };
    }
    if (layout.orientation && !['portrait', 'landscape'].includes(layout.orientation)) {
      return { valid: false, error: `Invalid orientation for ${docType}.` };
    }
    if (layout.language && !['EN', 'KN', 'EN_KN'].includes(layout.language)) {
      return { valid: false, error: `Invalid language for ${docType}. Allowed: EN, KN, EN_KN.` };
    }
    for (const urlField of [layout.signatureUrl, layout.sealUrl, layout.paymentQrUrl]) {
      if (urlField && !isValidBrandingUrl(urlField)) {
        return { valid: false, error: `Unsafe URL scheme detected in ${docType} branding.` };
      }
    }
    if (layout.paymentQrSize && !['sm', 'md', 'lg'].includes(layout.paymentQrSize)) {
      return { valid: false, error: `Invalid paymentQrSize for ${docType}. Allowed: sm, md, lg.` };
    }
    if (
      layout.paymentQrPosition &&
      !['bottom-left', 'bottom-right'].includes(layout.paymentQrPosition)
    ) {
      return {
        valid: false,
        error: `Invalid paymentQrPosition for ${docType}. Allowed: bottom-left, bottom-right.`,
      };
    }
    if (
      layout.bankDetailsPosition &&
      !['bottom-left', 'bottom-right', 'above-terms', 'below-terms'].includes(
        layout.bankDetailsPosition
      )
    ) {
      return {
        valid: false,
        error: `Invalid bankDetailsPosition for ${docType}. Allowed: bottom-left, bottom-right, above-terms, below-terms.`,
      };
    }
    if (
      layout.bankDetailsLabel !== undefined &&
      (typeof layout.bankDetailsLabel !== 'string' || layout.bankDetailsLabel.length > 80)
    ) {
      return {
        valid: false,
        error: `Invalid bankDetailsLabel for ${docType}. Must be a string of at most 80 characters.`,
      };
    }
    if (layout.margins) {
      for (const m of [
        layout.margins.topMm,
        layout.margins.rightMm,
        layout.margins.bottomMm,
        layout.margins.leftMm,
      ]) {
        if (m !== undefined && (!Number.isFinite(Number(m)) || Number(m) < 4 || Number(m) > 50)) {
          return {
            valid: false,
            error: `Margins for ${docType} must be between 4 mm and 50 mm.`,
          };
        }
      }
    }
    if (layout.elements && typeof layout.elements === 'object') {
      for (const k of ALL_VISUAL_ELEMENT_KEYS) {
        const el = layout.elements[k];
        if (!el) continue;
        for (const coordField of [el.xMm, el.yMm]) {
          if (
            coordField !== undefined &&
            (!Number.isFinite(Number(coordField)) || Number(coordField) < -500 || Number(coordField) > 1000)
          ) {
            return {
              valid: false,
              error: `Invalid visual coordinate on ${k} in ${docType}.`,
            };
          }
        }
        for (const dimField of [el.widthMm, el.heightMm]) {
          if (
            dimField !== undefined &&
            (!Number.isFinite(Number(dimField)) || Number(dimField) <= 0 || Number(dimField) > 1000)
          ) {
            return {
              valid: false,
              error: `Invalid visual dimension on ${k} in ${docType}.`,
            };
          }
        }
        if (
          el.fontSizePt !== undefined &&
          (!Number.isFinite(Number(el.fontSizePt)) ||
            Number(el.fontSizePt) < MIN_TEXT_FONT_SIZE_PT ||
            Number(el.fontSizePt) > MAX_TEXT_FONT_SIZE_PT)
        ) {
          return {
            valid: false,
            error: `Font size for ${k} in ${docType} must be between ${MIN_TEXT_FONT_SIZE_PT} pt and ${MAX_TEXT_FONT_SIZE_PT} pt.`,
          };
        }
        if (
          el.lineHeight !== undefined &&
          (!Number.isFinite(Number(el.lineHeight)) ||
            Number(el.lineHeight) < MIN_TEXT_LINE_HEIGHT ||
            Number(el.lineHeight) > MAX_TEXT_LINE_HEIGHT)
        ) {
          return {
            valid: false,
            error: `Line height for ${k} in ${docType} must be between ${MIN_TEXT_LINE_HEIGHT} and ${MAX_TEXT_LINE_HEIGHT}.`,
          };
        }
        if (
          el.letterSpacing !== undefined &&
          (!Number.isFinite(Number(el.letterSpacing)) ||
            Number(el.letterSpacing) < MIN_TEXT_LETTER_SPACING ||
            Number(el.letterSpacing) > MAX_TEXT_LETTER_SPACING)
        ) {
          return {
            valid: false,
            error: `Letter spacing for ${k} in ${docType} must be between ${MIN_TEXT_LETTER_SPACING} pt and ${MAX_TEXT_LETTER_SPACING} pt.`,
          };
        }
      }
    }
  }

  return { valid: true };
}

