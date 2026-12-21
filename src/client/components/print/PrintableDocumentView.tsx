import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ArrowLeft,
  ChevronDown,
  Download,
  FileDown,
  FileSpreadsheet,
  FileText,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Printer,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  AuthUser,
  CompanyBankAccountItem,
  CompanyBankDetailsConfig,
  CompanyProfile,
  ContraEntryItem,
  CustomerReceiptItem,
  DocumentCopyLabel,
  DocumentLanguage,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  InvoiceItem,
  JournalEntryItem,
  PageOrientation,
  PaperSize,
  PaymentVoucherItem,
  QuotationItem,
  VisualElementKey,
  VisualTextFontFamily,
} from '../../../shared/types.ts';
import {
  getEffectivePaperDimensionsMm,
  getVisualElementTypography,
  MAX_BRANDING_FILE_SIZE_BYTES,
  normalizeDocumentVisualElements,
} from '../../../shared/branding.ts';
import {
  DocumentPrintLabelKey,
  getDocumentLabel,
} from '../../../shared/print-translations.ts';
import { PAYMENT_VOUCHER_CATEGORY_LABELS } from '../../../shared/payment-classification.ts';
import { formatMoney, normalizeCurrencyCode } from '../../../shared/currency.ts';
import { formatDateTimeInTimezone, getEffectiveTimeZone } from '../../../shared/timezone.ts';
import {
  adjustPostTableBlocksForFallbackReceipt,
  buildDocumentStatusBanner,
  buildExportFileName,
  buildUnifiedExportFileName,
  buildVoidInvoiceNotice,
  buildVoidReceiptNotice,
  type DocumentExportBrandingImages,
  estimateVoidReceiptBannerHeightMm,
  type PrintableBankDetailsData,
  formatBankDetailsBlock,
  formatCompanyAddressLines,
  formatCopyLabelText,
  formatPaymentMethodLabel,
  hasFrozenHistoricalSnapshot,
  isAuthoritativePaymentQrVisible,
  isEffectiveDraftPreview,
  isFullyPaidInvoice,
  type PostTableVisualBlockInput,
  resolveBankDetailsLayoutGeometry,
  resolveCompanyContactParts,
  resolveCompanyLogoUrl,
  resolveCompanyTaxId,
  resolveDocumentEffectiveBranding,
  resolveDocumentTableColumns,
  resolveDocumentVisualGeometry,
  resolveEffectivePrintLayout,
  resolveIndependentColumnRowYMm,
  resolveInvoiceTableColumnValues,
  resolvePaymentQrLayoutGeometry,
  resolvePostTableVisualPlacement,
  resolvePrintableBankDetails,
  resolveReceiptDisplayDecimals,
  resolveTableColumnDataText,
  resolveVisualReceiptBodyGeometry,
  shouldDisplayPaymentQr,
} from '../../../shared/export/document-branding.ts';
import { api, ApiError } from '../../services/api.ts';
import { previewStore } from '../../services/previewStore.ts';

export type PrintableDocumentPayload =
  | { type: 'QUOTATION'; data: QuotationItem }
  | { type: 'INVOICE'; data: InvoiceItem }
  | { type: 'RECEIPT'; data: CustomerReceiptItem }
  | { type: 'PAYMENT_VOUCHER'; data: PaymentVoucherItem }
  | { type: 'CONTRA'; data: ContraEntryItem }
  | { type: 'JOURNAL'; data: JournalEntryItem };

type PrintableCommercialDocumentPayload =
  | { type: 'QUOTATION'; data: QuotationItem }
  | { type: 'INVOICE'; data: InvoiceItem }
  | { type: 'RECEIPT'; data: CustomerReceiptItem };

type PrintableAccountingVoucherPayload =
  | { type: 'PAYMENT_VOUCHER'; data: PaymentVoucherItem }
  | { type: 'CONTRA'; data: ContraEntryItem }
  | { type: 'JOURNAL'; data: JournalEntryItem };

/**
 * Stable identity key used to reset per-document preview/export overrides
 * whenever the user switches to a different document or document type.
 */
export function getDocumentPreviewResetKey(document: PrintableDocumentPayload): string {
  const id = (document.data as { id?: string | null }).id || '';
  return `${document.type}:${id}`;
}

/**
 * Evaluates effective bank-details print/export authorization on the client (W3):
 * - Inactive or missing users are denied.
 * - SUPER_ADMIN is always authorized.
 * - When `currentUser.effectivePermissions` is present, checks effective module permissions
 *   (matching backend RBAC: COMPANY:EDIT, ACCOUNTING:VIEW, or [docType]:VIEW) instead of relying
 *   solely on `role !== 'EMPLOYEE'`.
 * - Falls back to denying EMPLOYEE when effectivePermissions is not populated (server RBAC remains authoritative).
 */
export function hasEffectiveBankPrintPermission(
  currentUser: AuthUser | null | undefined,
  docType: DocumentPrintType
): boolean {
  if (!currentUser || currentUser.isActive === false) return false;
  if (currentUser.role === 'SUPER_ADMIN') return true;
  if (currentUser.effectivePermissions) {
    const perms = currentUser.effectivePermissions;
    const hasDocView = Boolean(perms[docType]?.VIEW);
    const hasCompanyEdit = Boolean(perms.COMPANY?.EDIT);
    return hasDocView || hasCompanyEdit;
  }
  return currentUser.role !== 'EMPLOYEE';
}

/**
 * Safely decodes a validated raster `data:image/(png|jpeg|jpg);base64,...` URI
 * for Preview Mode DOCX export. Validates strict MIME allowlist, size limit,
 * and actual PNG/JPEG magic bytes so SVG/HTML/arbitrary schemes are rejected.
 */
export function decodePreviewRasterDataUri(url: string): Uint8Array | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  const match = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) return null;

  const declaredKind = match[1].toLowerCase();
  const base64Payload = match[2].replace(/\s+/g, '');
  if (!base64Payload) return null;

  // Quick pre-decode upper-bound guard against oversized payloads
  const estimatedBytes = Math.ceil((base64Payload.length * 3) / 4);
  if (estimatedBytes > MAX_BRANDING_FILE_SIZE_BYTES + 4) return null;

  let bytes: Uint8Array;
  try {
    if (typeof atob === 'function') {
      const binary = atob(base64Payload);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(base64Payload, 'base64');
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  if (bytes.length < 8 || bytes.length > MAX_BRANDING_FILE_SIZE_BYTES) return null;

  const isPng =
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

  if (declaredKind === 'png' && !isPng) return null;
  if ((declaredKind === 'jpeg' || declaredKind === 'jpg') && !isJpeg) return null;
  if (!isPng && !isJpeg) return null;

  return bytes;
}

interface PrintableDocumentViewProps {
  document: PrintableDocumentPayload;
  companyProfile?: CompanyProfile | null;
  layoutOverride?: DocumentPrintLayoutConfig;
  bankAccount?: CompanyBankAccountItem | null;
  companyBankDetails?: CompanyBankDetailsConfig | PrintableBankDetailsData | null;
  currentUser?: AuthUser | null;
  isDraftPreview?: boolean;
  isDesignerSample?: boolean;
  allowUncommittedBankPreview?: boolean;
  embedded?: boolean;
  onBackToEdit?: () => void;
  onClose?: () => void;
}

function resolveCssFontFamily(family: VisualTextFontFamily): string {
  if (family === 'serif') {
    return `'Georgia', 'Times New Roman', 'Noto Sans Kannada', serif`;
  }
  if (family === 'mono') {
    return `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Noto Sans Kannada', monospace`;
  }
  if (family === 'noto-kannada') {
    return `'Noto Sans Kannada', 'Plus Jakarta Sans', ui-sans-serif, system-ui, sans-serif`;
  }
  return `'Plus Jakarta Sans', 'Noto Sans Kannada', ui-sans-serif, system-ui, sans-serif`;
}

const BilingualText: React.FC<{
  labelKey: DocumentPrintLabelKey;
  language: DocumentLanguage;
  className?: string;
  secondaryClassName?: string;
  inline?: boolean;
}> = ({ labelKey, language, className = '', secondaryClassName = '', inline = false }) => {
  const { primary, secondary } = getDocumentLabel(labelKey, language);
  if (!secondary) {
    return <span className={className}>{primary}</span>;
  }
  if (inline) {
    return (
      <span className={className}>
        {primary}{' '}
        <span className={`font-kannada font-normal opacity-80 ${secondaryClassName}`}>
          / {secondary}
        </span>
      </span>
    );
  }
  return (
    <span className={`inline-flex flex-col ${className}`}>
      <span>{primary}</span>
      <span className={`font-kannada text-[0.85em] font-normal opacity-80 ${secondaryClassName}`}>
        {secondary}
      </span>
    </span>
  );
};

const PrintableAccountingVoucherView: React.FC<{
  document: PrintableAccountingVoucherPayload;
  companyProfile?: CompanyProfile | null;
  layoutOverride?: DocumentPrintLayoutConfig;
  currentUser?: AuthUser | null;
  isDraftPreview?: boolean;
  isDesignerSample?: boolean;
  embedded?: boolean;
  onClose?: () => void;
}> = ({
  document,
  companyProfile,
  layoutOverride,
  currentUser,
  isDraftPreview = false,
  isDesignerSample = false,
  embedded = false,
  onClose,
}) => {
  const isPaymentVoucher = document.type === 'PAYMENT_VOUCHER';
  const isContra = document.type === 'CONTRA';
  const [exportingFormat, setExportingFormat] = useState<'pdf' | 'docx' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [previewLanguage, setPreviewLanguage] = useState<DocumentLanguage | null>(null);
  const [previewPaperSize, setPreviewPaperSize] = useState<PaperSize | null>(null);
  const [previewOrientation, setPreviewOrientation] = useState<PageOrientation | null>(null);

  const documentResetKey = getDocumentPreviewResetKey(document);
  useEffect(() => {
    setPreviewLanguage(null);
    setPreviewPaperSize(null);
    setPreviewOrientation(null);
    setExportError(null);
  }, [documentResetKey]);

  const resolvedSavedLayout = useMemo(
    () => resolveEffectivePrintLayout(document.type, companyProfile, layoutOverride),
    [document.type, companyProfile, layoutOverride]
  );

  const layout: DocumentPrintLayoutConfig = useMemo(
    () => ({
      ...resolvedSavedLayout,
      language: previewLanguage || resolvedSavedLayout.language,
      paperSize: previewPaperSize || resolvedSavedLayout.paperSize,
      orientation: previewOrientation || resolvedSavedLayout.orientation,
    }),
    [resolvedSavedLayout, previewLanguage, previewPaperSize, previewOrientation]
  );

  const { widthMm: sheetWidthMm, heightMm: sheetMinHeightMm } = getEffectivePaperDimensionsMm(
    layout.paperSize,
    layout.orientation
  );

  const currencyCode = normalizeCurrencyCode(
    document.type === 'PAYMENT_VOUCHER'
      ? document.data.currency || companyProfile?.currency
      : companyProfile?.currency,
    companyProfile?.currency || 'INR'
  );
  const roundingPrecision = companyProfile?.roundingPrecision ?? 2;
  const timezone = getEffectiveTimeZone(companyProfile?.timezone);
  const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, {
    includeSeconds: false,
    includeZoneAbbr: true,
  });

  const fmt = (amount: string | number | null | undefined) =>
    formatMoney(amount, currencyCode, {
      decimals: roundingPrecision,
      displayMode: layout.currencyDisplayMode,
    });

  const companyName = companyProfile?.name || 'CoreERP';
  const companyLegalName =
    companyProfile?.legalName && companyProfile.legalName !== companyName
      ? companyProfile.legalName
      : null;
  const addressLines = companyProfile ? formatCompanyAddressLines(companyProfile) : [];
  const contactParts = companyProfile ? resolveCompanyContactParts(companyProfile) : [];
  const taxId = companyProfile ? resolveCompanyTaxId(companyProfile) : null;
  const logoUrl = resolveCompanyLogoUrl(companyProfile);
  const sealUrl =
    layout.sealUrl ||
    companyProfile?.documentBranding?.sealUrl ||
    companyProfile?.sealUrl ||
    companyProfile?.brandingAssets?.seal?.url ||
    '';
  const signatureUrl =
    layout.signatureUrl ||
    companyProfile?.documentBranding?.signatureUrl ||
    companyProfile?.signatureUrl ||
    companyProfile?.brandingAssets?.signature?.url ||
    '';
  const signatoryName =
    layout.signatoryName || companyProfile?.documentBranding?.signatoryName || '';
  const signatoryTitle =
    layout.signatoryTitle || companyProfile?.documentBranding?.signatureTitle || '';

  const defaultTitleKey: DocumentPrintLabelKey = isPaymentVoucher
    ? 'paymentVoucher'
    : isContra
    ? 'contraVoucher'
    : 'journalVoucher';
  const defaultEnTitle = isPaymentVoucher
    ? 'PAYMENT VOUCHER'
    : isContra
    ? 'CONTRA VOUCHER'
    : 'JOURNAL VOUCHER';
  const defaultTitleEntry = getDocumentLabel(defaultTitleKey, layout.language);
  const effectiveCustomTitle =
    layout.customDocumentTitle &&
    layout.customDocumentTitle.trim() &&
    layout.customDocumentTitle.trim().toUpperCase() !== defaultEnTitle
      ? layout.customDocumentTitle.trim()
      : null;
  const voucherTitle = effectiveCustomTitle || defaultTitleEntry.primary;
  const voucherSecondaryTitle =
    !effectiveCustomTitle && defaultTitleEntry.secondary ? defaultTitleEntry.secondary : null;

  const voucherNumber = document.data.voucherNumber || 'DRAFT PREVIEW';
  const voucherStatus = document.data.status;
  const statusBanner = useMemo(
    () => buildDocumentStatusBanner(document, timezone, isDraftPreview),
    [document, timezone, isDraftPreview]
  );

  const rawDocId = (document.data as { id?: unknown }).id;
  const hasPersistedDocId = typeof rawDocId === 'string' && rawDocId.trim().length > 0;
  const effectiveIsDesignerSample = isDesignerSample === true && !hasPersistedDocId;
  const effectiveIsDraftPreview =
    effectiveIsDesignerSample || (isDraftPreview && voucherStatus === 'DRAFT');

  useEffect(() => {
    if (typeof window === 'undefined' || !window.document?.body) return;
    const body = window.document.body;
    body.classList.add('coreerp-has-print-portal');
    if (!embedded) {
      body.classList.add('coreerp-has-print-modal');
    }
    return () => {
      window.setTimeout(() => {
        if (!window.document?.body) return;
        const anyPortals = window.document.body.querySelectorAll('.coreerp-print-portal').length > 0;
        const anyModals =
          window.document.body.querySelectorAll('.coreerp-print-portal--modal').length > 0;
        if (!anyPortals) body.classList.remove('coreerp-has-print-portal');
        if (!anyModals) body.classList.remove('coreerp-has-print-modal');
      }, 0);
    };
  }, [embedded]);

  const triggerBlobDownload = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = fileName;
    window.document.body.appendChild(link);
    link.click();
    window.document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const fetchPreviewRasterBytes = async (url?: string | null): Promise<Uint8Array | null> => {
    if (!url) return null;
    if (url.startsWith('data:')) {
      return decodePreviewRasterDataUri(url);
    }
    if (!url.startsWith('/')) return null;
    try {
      const resp = await fetch(url, { credentials: 'include' });
      if (!resp.ok) return null;
      return new Uint8Array(await resp.arrayBuffer());
    } catch {
      return null;
    }
  };

  const handleExportPdf = async () => {
    setExportError(null);
    if (currentUser?.isPreview) {
      window.print();
      return;
    }
    try {
      setExportingFormat('pdf');
      const { blob, fileName } = await api.exportDocumentPdf({
        document,
        layoutOverride: layout,
        isDraftPreview: effectiveIsDraftPreview,
        ...(effectiveIsDesignerSample ? { isDesignerSample: true } : {}),
      });
      triggerBlobDownload(
        blob,
        fileName || buildUnifiedExportFileName(document, 'pdf', effectiveIsDraftPreview)
      );
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setExportError(err.message);
      } else {
        setExportError('Failed to export PDF document.');
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const handleExportDocx = async () => {
    setExportError(null);
    try {
      setExportingFormat('docx');
      if (currentUser?.isPreview) {
        const [logoBytes, sealBytes, signatureBytes] = await Promise.all([
          fetchPreviewRasterBytes(logoUrl),
          fetchPreviewRasterBytes(sealUrl),
          fetchPreviewRasterBytes(signatureUrl),
        ]);
        const { generateVoucherDocxBlob } = await import('../../../shared/export/docx-builder.ts');
        const blob = await generateVoucherDocxBlob({
          document,
          companyProfile,
          layoutOverride: layout,
          isDraftPreview: effectiveIsDraftPreview,
          brandingImages: {
            logo: logoBytes,
            seal: sealBytes,
            signature: signatureBytes,
            paymentQr: null,
          },
        });
        triggerBlobDownload(
          blob,
          buildUnifiedExportFileName(document, 'docx', effectiveIsDraftPreview)
        );
        return;
      }

      const { blob, fileName } = await api.exportDocumentDocx({
        document,
        layoutOverride: layout,
        isDraftPreview: effectiveIsDraftPreview,
        ...(effectiveIsDesignerSample ? { isDesignerSample: true } : {}),
      });
      triggerBlobDownload(
        blob,
        fileName || buildUnifiedExportFileName(document, 'docx', effectiveIsDraftPreview)
      );
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setExportError(err.message);
      } else {
        setExportError('Failed to export Word document.');
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const logoSizeClass =
    layout.logoSize === 'sm' ? 'h-9' : layout.logoSize === 'lg' ? 'h-16' : 'h-12';
  const pageSizeCss = `${layout.paperSize} ${layout.orientation}`;
  const marginCss = `${layout.margins.topMm}mm ${layout.margins.rightMm}mm ${layout.margins.bottomMm}mm ${layout.margins.leftMm}mm`;

  const bannerToneClass =
    statusBanner?.tone === 'danger'
      ? 'bg-rose-50 border-rose-300 text-rose-800'
      : statusBanner?.tone === 'warning'
      ? 'bg-amber-50 border-amber-300 text-amber-800'
      : statusBanner?.tone === 'info'
      ? 'bg-blue-50 border-blue-300 text-blue-800'
      : 'bg-slate-100 border-slate-300 text-slate-800';

  const renderVoucherSheet = (forPrint: boolean) => {
    const pv = document.type === 'PAYMENT_VOUCHER' ? document.data : null;
    const accountingEntry = document.type !== 'PAYMENT_VOUCHER' ? document.data : null;
    const totalDebit =
      document.type === 'CONTRA'
        ? document.data.totalDebit || document.data.amount
        : document.type === 'JOURNAL'
        ? document.data.totalDebit
        : '0';
    const totalCredit =
      document.type === 'CONTRA'
        ? document.data.totalCredit || document.data.amount
        : document.type === 'JOURNAL'
        ? document.data.totalCredit
        : '0';

    return (
      <div
        data-testid={
          forPrint
            ? `printable-${document.type.toLowerCase()}-sheet-print`
            : `printable-${document.type.toLowerCase()}-sheet`
        }
        className={`print-document-sheet font-print-document bg-white text-slate-900 mx-auto ${
          forPrint ? 'w-full' : 'shadow-xl border border-slate-200 rounded-lg'
        }`}
        style={
          forPrint
            ? { width: '100%', padding: 0 }
            : {
                width: embedded ? '100%' : `${sheetWidthMm}mm`,
                maxWidth: `${sheetWidthMm}mm`,
                minHeight: embedded ? undefined : `${sheetMinHeightMm}mm`,
                padding: embedded
                  ? `${Math.max(12, layout.margins.topMm * 1.3)}px ${Math.max(14, layout.margins.rightMm * 1.3)}px`
                  : `${layout.margins.topMm}mm ${layout.margins.rightMm}mm ${layout.margins.bottomMm}mm ${layout.margins.leftMm}mm`,
                boxSizing: 'border-box',
              }
        }
      >
        {/* Optional Header Text Strip */}
        {layout.headerText && (
          <div className="print-avoid-break text-[9.5px] text-slate-500 border-b border-slate-200 pb-1 mb-2.5 flex items-center justify-between">
            <span>{layout.headerText}</span>
            <span className="font-mono uppercase">{voucherNumber}</span>
          </div>
        )}

        {/* Status Banner (DRAFT / APPROVED / REVERSED / REVERSAL / CANCELLED) */}
        {statusBanner && (
          <div
            data-testid="voucher-status-banner"
            className={`print-avoid-break mb-4 px-3.5 py-2 rounded border text-xs ${bannerToneClass}`}
          >
            <div className="font-bold tracking-wider uppercase text-center">
              {statusBanner.title}
            </div>
            <div className="text-[11px] text-center opacity-90 mt-0.5">{statusBanner.subtitle}</div>
            {statusBanner.details.length > 0 && (
              <div className="mt-1.5 pt-1 border-t border-current/15 flex flex-wrap justify-center gap-x-4 gap-y-0.5 text-[11px]">
                {statusBanner.details.map((d) => (
                  <span key={d.label}>
                    <span className="font-semibold">{d.label}:</span> {d.value}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Company Header & Voucher Title */}
        <div className="print-avoid-break flex items-start justify-between gap-6 border-b-2 border-slate-900 pb-4">
          <div className="flex items-start gap-3.5">
            {layout.showLogo && logoUrl && (
              <img
                src={logoUrl}
                alt={`${companyName} logo`}
                className={`${logoSizeClass} w-auto max-w-[140px] object-contain`}
              />
            )}
            <div className="space-y-0.5">
              {layout.showCompanyName && (
                <h1 className="text-lg font-bold tracking-tight text-slate-900">{companyName}</h1>
              )}
              {layout.showCompanyName && companyLegalName && (
                <div className="text-xs text-slate-600 font-medium">{companyLegalName}</div>
              )}
              {layout.showCompanyContact && addressLines.length > 0 && (
                <div className="text-[11px] text-slate-600 leading-snug">
                  {addressLines.join(', ')}
                </div>
              )}
              {((layout.showCompanyContact && contactParts.length > 0) ||
                (layout.showCompanyTaxId && taxId)) && (
                <div className="text-[11px] text-slate-600 flex flex-wrap gap-x-3 gap-y-0.5">
                  {layout.showCompanyContact &&
                    contactParts.map((part, i) => <span key={i}>{part}</span>)}
                  {layout.showCompanyTaxId && taxId && (
                    <span className="font-medium">
                      <BilingualText labelKey="taxId" language={layout.language} inline />: {taxId}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="text-right shrink-0">
            <div className="text-base font-extrabold tracking-widest text-slate-900 uppercase">
              {voucherTitle}
            </div>
            {voucherSecondaryTitle && (
              <div className="font-kannada text-xs font-semibold text-slate-700">
                {voucherSecondaryTitle}
              </div>
            )}
            <div className="font-mono text-sm font-bold text-indigo-700 mt-1">{voucherNumber}</div>
            <div
              className={`mt-1 inline-block px-2 py-0.5 rounded border text-[10px] font-bold uppercase tracking-wider ${
                statusBanner?.tone === 'danger'
                  ? 'border-rose-300 text-rose-700 bg-rose-50'
                  : statusBanner?.tone === 'warning'
                  ? 'border-amber-300 text-amber-800 bg-amber-50'
                  : 'border-slate-300 text-slate-700 bg-slate-50'
              }`}
            >
              <BilingualText labelKey="status" language={layout.language} inline />: {voucherStatus}
            </div>
          </div>
        </div>

        {/* PAYMENT VOUCHER BODY */}
        {pv && (
          <>
            <div className="print-avoid-break grid grid-cols-2 sm:grid-cols-4 gap-3 my-4 p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="voucherDate" language={layout.language} inline />
                </div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {pv.voucherDate}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="category" language={layout.language} inline />
                </div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {PAYMENT_VOUCHER_CATEGORY_LABELS[pv.category] || pv.category}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="paymentMethod" language={layout.language} inline />
                </div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {formatPaymentMethodLabel(pv.paymentMethod)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="referenceNumber" language={layout.language} inline />
                </div>
                <div className="font-mono text-slate-800 mt-0.5">{pv.referenceNumber || '—'}</div>
              </div>
            </div>

            <div className="print-avoid-break grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4 text-xs">
              <div className="p-3 rounded-lg border border-slate-200 bg-white">
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="paidTo" language={layout.language} inline />
                </div>
                {pv.payeeName && (
                  <div className="font-bold text-slate-900 mt-0.5">{pv.payeeName}</div>
                )}
                <div className="font-semibold text-slate-900 mt-0.5">
                  {pv.paidToLedgerCode ? (
                    <span className="font-mono text-slate-600 mr-1.5">[{pv.paidToLedgerCode}]</span>
                  ) : null}
                  {pv.paidToLedgerName}
                </div>
              </div>

              <div className="p-3 rounded-lg border border-slate-200 bg-white">
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="paymentFrom" language={layout.language} inline />
                </div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {pv.paymentFromLedgerCode ? (
                    <span className="font-mono text-slate-600 mr-1.5">
                      [{pv.paymentFromLedgerCode}]
                    </span>
                  ) : null}
                  {pv.paymentFromLedgerName}
                </div>
                {pv.bankAccountName && (
                  <div className="text-[11px] text-slate-600 mt-0.5">
                    {pv.bankAccountName}
                    {pv.bankAccountMaskedNumber ? (
                      <span className="font-mono ml-1.5">({pv.bankAccountMaskedNumber})</span>
                    ) : null}
                  </div>
                )}
              </div>
            </div>

            {/* Multi-Ledger Payment Voucher Allocations Table */}
            {Array.isArray(pv.lines) && pv.lines.length > 1 && (
              <div
                data-testid="printable-pv-ledger-lines"
                className="print-table-wrapper border border-slate-300 rounded-lg mb-4"
              >
                <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-200 text-[10px] uppercase tracking-wider font-bold text-slate-600">
                  <BilingualText labelKey="ledgerAllocations" language={layout.language} inline />
                </div>
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="bg-slate-900 text-white text-[10px] uppercase tracking-wider font-bold">
                    <tr>
                      <th className="py-2 px-3">
                        <BilingualText labelKey="ledgerAccount" language={layout.language} inline />
                      </th>
                      <th className="py-2 px-3">
                        <BilingualText labelKey="referenceNumber" language={layout.language} inline />
                      </th>
                      <th className="py-2 px-3">
                        <BilingualText labelKey="narration" language={layout.language} inline />
                      </th>
                      <th className="py-2 px-3 text-right">
                        <BilingualText labelKey="amount" language={layout.language} inline /> (
                        {currencyCode})
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {pv.lines.map((line) => (
                      <tr key={line.id || line.lineNumber}>
                        <td className="py-2 px-3 font-medium text-slate-900">
                          {line.ledgerCode ? (
                            <span className="font-mono text-slate-600 mr-1.5">
                              [{line.ledgerCode}]
                            </span>
                          ) : null}
                          {line.ledgerName}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-600">
                          {line.referenceNumber || '—'}
                        </td>
                        <td className="py-2 px-3 text-slate-700">{line.description || '—'}</td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {fmt(line.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-100 border-t-2 border-slate-400 font-mono font-bold text-xs tabular-nums">
                    <tr>
                      <td
                        colSpan={3}
                        className="py-2 px-3 text-right font-sans uppercase text-slate-700"
                      >
                        <BilingualText labelKey="total" language={layout.language} inline />
                      </td>
                      <td className="py-2 px-3 text-right text-slate-900">{fmt(pv.amount)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}

            {/* Payment Amount Banner */}
            <div className="print-avoid-break mb-4 p-4 rounded-lg bg-slate-900 text-white flex items-center justify-between gap-4">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-300 font-semibold">
                  <BilingualText labelKey="amount" language={layout.language} inline /> (
                  {currencyCode})
                </div>
                {(pv.journalVoucherNumber || pv.reversalJournalVoucherNumber) && (
                  <div className="text-[11px] text-slate-300 mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
                    {pv.journalVoucherNumber && (
                      <span>
                        <BilingualText labelKey="linkedJournal" language={layout.language} inline />
                        : <span className="font-mono text-white">{pv.journalVoucherNumber}</span>
                      </span>
                    )}
                    {pv.reversalJournalVoucherNumber && (
                      <span>
                        <BilingualText
                          labelKey="reversalReference"
                          language={layout.language}
                          inline
                        />
                        :{' '}
                        <span className="font-mono text-rose-300">
                          {pv.reversalJournalVoucherNumber}
                        </span>
                      </span>
                    )}
                  </div>
                )}
              </div>
              <div className="text-xl font-extrabold font-mono tabular-nums tracking-tight">
                {fmt(pv.amount)}
              </div>
            </div>

            {/* Batch 5B Continuous Employee Main Ledger vs Settlement/Advance Split */}
            {pv.isContinuousEmployeeLedger ? (
              <div
                data-testid="pv-continuous-employee-ledger-note"
                className="print-avoid-break mb-4 p-3 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-900"
              >
                <div className="text-[10px] uppercase tracking-wider font-bold text-blue-700 mb-0.5">
                  <BilingualText
                    labelKey="continuousEmployeeLedger"
                    language={layout.language}
                    inline
                  />
                </div>
                <div>
                  Full payment posted directly as a debit to the individual employee payable ledger
                  (no separate Employee Advance split).
                </div>
              </div>
            ) : (
              (pv.settlementAmount ||
                (pv.excessAdvanceAmount && Number(pv.excessAdvanceAmount) > 0)) && (
                <div
                  data-testid="pv-settlement-advance-split"
                  className="print-avoid-break grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4 text-xs"
                >
                  {pv.settlementAmount && (
                    <div className="p-3 rounded-lg border border-slate-200 bg-slate-50">
                      <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                        <BilingualText
                          labelKey="settlementAmount"
                          language={layout.language}
                          inline
                        />
                      </div>
                      <div className="font-mono font-bold text-slate-900 mt-0.5">
                        {fmt(pv.settlementAmount)}
                      </div>
                    </div>
                  )}
                  {pv.excessAdvanceAmount && Number(pv.excessAdvanceAmount) > 0 && (
                    <div className="p-3 rounded-lg border border-amber-200 bg-amber-50">
                      <div className="text-[10px] uppercase tracking-wider text-amber-700 font-semibold">
                        <BilingualText
                          labelKey="excessAdvance"
                          language={layout.language}
                          inline
                        />
                        {pv.advanceLedgerName ? ` (${pv.advanceLedgerName})` : ''}
                      </div>
                      <div className="font-mono font-bold text-amber-900 mt-0.5">
                        {fmt(pv.excessAdvanceAmount)}
                      </div>
                    </div>
                  )}
                </div>
              )
            )}

            {/* Narration */}
            <div className="print-avoid-break mb-6 p-3.5 rounded-lg border border-slate-200 bg-slate-50 text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1">
                <BilingualText labelKey="narration" language={layout.language} inline />
              </div>
              <div className="text-slate-800 whitespace-pre-wrap">{pv.narration || '—'}</div>
            </div>

            {/* Workflow Audit Trail */}
            <div className="print-avoid-break grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 border-t border-slate-200 text-[11px] text-slate-600">
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  <BilingualText labelKey="preparedBy" language={layout.language} inline />
                </div>
                <div className="mt-0.5">{pv.createdByUserName || 'System'}</div>
              </div>
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  <BilingualText labelKey="approvedBy" language={layout.language} inline />
                </div>
                <div className="mt-0.5">
                  {pv.approvedByUserName
                    ? `${pv.approvedByUserName}${
                        pv.approvedAt
                          ? ` (${formatDateTimeInTimezone(pv.approvedAt, timezone, {
                              includeSeconds: false,
                              includeZoneAbbr: true,
                            })})`
                          : ''
                      }`
                    : 'Pending Approval'}
                </div>
              </div>
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  <BilingualText labelKey="postedBy" language={layout.language} inline />
                </div>
                <div className="mt-0.5">
                  {pv.postedByUserName
                    ? `${pv.postedByUserName}${
                        pv.postedAt
                          ? ` (${formatDateTimeInTimezone(pv.postedAt, timezone, {
                              includeSeconds: false,
                              includeZoneAbbr: true,
                            })})`
                          : ''
                      }`
                    : 'Pending Posting'}
                </div>
              </div>
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  {pv.reversedByUserName ? (
                    <BilingualText labelKey="reversedBy" language={layout.language} inline />
                  ) : (
                    <BilingualText
                      labelKey="authorizedSignature"
                      language={layout.language}
                      inline
                    />
                  )}
                </div>
                <div className="mt-0.5">
                  {pv.reversedByUserName
                    ? `${pv.reversedByUserName}${
                        pv.reversedAt
                          ? ` (${formatDateTimeInTimezone(pv.reversedAt, timezone, {
                              includeSeconds: false,
                              includeZoneAbbr: true,
                            })})`
                          : ''
                      }`
                    : signatoryName || '_______________________'}
                </div>
              </div>
            </div>
          </>
        )}

        {/* CONTRA / JOURNAL VOUCHER BODY */}
        {accountingEntry && (
          <>
            {/* Voucher Metadata Grid */}
            <div className="print-avoid-break grid grid-cols-2 sm:grid-cols-4 gap-3 my-4 p-3.5 rounded-lg bg-slate-50 border border-slate-200 text-xs">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="voucherDate" language={layout.language} inline />
                </div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">
                  {accountingEntry.entryDate}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="currency" language={layout.language} inline />
                </div>
                <div className="font-mono font-semibold text-slate-900 mt-0.5">{currencyCode}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  <BilingualText labelKey="referenceNumber" language={layout.language} inline />
                </div>
                <div className="font-mono text-slate-800 mt-0.5">
                  {accountingEntry.reference || '—'}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  {isContra ? (
                    <BilingualText
                      labelKey="transferDirection"
                      language={layout.language}
                      inline
                    />
                  ) : (
                    <BilingualText labelKey="sourceModule" language={layout.language} inline />
                  )}
                </div>
                <div className="font-semibold text-slate-900 mt-0.5">
                  {isContra
                    ? (accountingEntry as ContraEntryItem).contraType.replace(/_/g, ' ')
                    : ((accountingEntry as JournalEntryItem).sourceModule || 'MANUAL').replace(
                        /_/g,
                        ' '
                      )}
                </div>
              </div>
            </div>

            {/* Contra Transfer Flow Summary */}
            {isContra && (() => {
              const cv = accountingEntry as ContraEntryItem;
              const sourceCount =
                cv.sourceLineCount ??
                (cv.lines || []).filter((l) => parseFloat(l.credit) > 0).length;
              const destCount =
                cv.destinationLineCount ??
                (cv.lines || []).filter((l) => parseFloat(l.debit) > 0).length;
              return (
                <div className="print-avoid-break grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4 text-xs">
                  <div className="p-3 rounded-lg border border-slate-200 bg-white">
                    <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                      <BilingualText labelKey="sourceLedger" language={layout.language} inline />
                    </div>
                    <div className="font-semibold text-slate-900 mt-0.5">
                      {cv.sourceLedgerCode ? `[${cv.sourceLedgerCode}] ` : ''}
                      {cv.sourceLedgerName}
                      {sourceCount > 1 && (
                        <span className="ml-1.5 text-[11px] font-medium text-indigo-700">
                          (+{sourceCount - 1} more)
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="p-3 rounded-lg border border-slate-200 bg-white">
                    <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                      <BilingualText
                        labelKey="destinationLedger"
                        language={layout.language}
                        inline
                      />
                    </div>
                    <div className="font-semibold text-slate-900 mt-0.5">
                      {cv.destinationLedgerCode ? `[${cv.destinationLedgerCode}] ` : ''}
                      {cv.destinationLedgerName}
                      {destCount > 1 && (
                        <span className="ml-1.5 text-[11px] font-medium text-indigo-700">
                          (+{destCount - 1} more)
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Reversal Lineage Summary */}
            {(accountingEntry.reversalOfVoucherNumber ||
              accountingEntry.reversedByVoucherNumber) && (
              <div className="print-avoid-break mb-4 px-3.5 py-2 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-700 flex flex-wrap gap-x-6 gap-y-1">
                {accountingEntry.reversalOfVoucherNumber && (
                  <div>
                    <span className="font-semibold text-slate-900">Reversal Of:</span>{' '}
                    <span className="font-mono">{accountingEntry.reversalOfVoucherNumber}</span>
                  </div>
                )}
                {accountingEntry.reversedByVoucherNumber && (
                  <div>
                    <span className="font-semibold text-slate-900">Reversed By:</span>{' '}
                    <span className="font-mono">{accountingEntry.reversedByVoucherNumber}</span>
                  </div>
                )}
              </div>
            )}

            {/* Double-Entry Lines Table — uses .print-table-wrapper (NO overflow-hidden) for clean multi-page pagination */}
            <div className="print-table-wrapper border border-slate-300 rounded-lg mb-4">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-100 border-b border-slate-300 text-[10px] uppercase tracking-wider text-slate-700 font-bold">
                  <tr>
                    <th className="py-2.5 px-3 w-10">#</th>
                    <th className="py-2.5 px-3">
                      <BilingualText labelKey="ledgerAccount" language={layout.language} inline />
                    </th>
                    <th className="py-2.5 px-3">
                      <BilingualText
                        labelKey="lineDescription"
                        language={layout.language}
                        inline
                      />
                    </th>
                    <th className="py-2.5 px-3 text-right">
                      <BilingualText labelKey="debit" language={layout.language} inline /> (
                      {currencyCode})
                    </th>
                    <th className="py-2.5 px-3 text-right">
                      <BilingualText labelKey="credit" language={layout.language} inline /> (
                      {currencyCode})
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {accountingEntry.lines.map((line) => (
                    <tr key={line.id || line.lineNumber}>
                      <td className="py-2.5 px-3 font-mono text-slate-500">{line.lineNumber}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        {line.ledgerCode ? (
                          <span className="font-mono text-slate-600 mr-1.5">
                            [{line.ledgerCode}]
                          </span>
                        ) : null}
                        {line.ledgerName}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{line.description || '—'}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-900">
                        {parseFloat(line.debit) > 0 ? fmt(line.debit) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-900">
                        {parseFloat(line.credit) > 0 ? fmt(line.credit) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-slate-100 border-t-2 border-slate-400 font-mono font-bold text-xs tabular-nums">
                  <tr>
                    <td
                      colSpan={3}
                      className="py-2.5 px-3 text-right font-sans uppercase text-slate-700"
                    >
                      <BilingualText labelKey="total" language={layout.language} inline />
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-900">{fmt(totalDebit)}</td>
                    <td className="py-2.5 px-3 text-right text-slate-900">{fmt(totalCredit)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Narration */}
            <div className="print-avoid-break mb-6 p-3.5 rounded-lg border border-slate-200 bg-slate-50 text-xs">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold mb-1">
                <BilingualText labelKey="narration" language={layout.language} inline />
              </div>
              <div className="text-slate-800 whitespace-pre-wrap">{accountingEntry.narration}</div>
            </div>

            {/* Audit Trail */}
            <div className="print-avoid-break grid grid-cols-3 gap-6 pt-6 border-t border-slate-200 text-[11px] text-slate-600">
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  <BilingualText labelKey="preparedBy" language={layout.language} inline />
                </div>
                <div className="mt-0.5">{accountingEntry.createdByUserName || 'System'}</div>
              </div>
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  <BilingualText labelKey="postedBy" language={layout.language} inline />
                </div>
                <div className="mt-0.5">
                  {accountingEntry.postedByUserName
                    ? `${accountingEntry.postedByUserName}${
                        accountingEntry.postedAt
                          ? ` (${formatDateTimeInTimezone(accountingEntry.postedAt, timezone, {
                              includeSeconds: false,
                              includeZoneAbbr: true,
                            })})`
                          : ''
                      }`
                    : 'Pending Posting'}
                </div>
              </div>
              <div>
                <div className="border-t border-slate-400 pt-1.5 font-semibold text-slate-800">
                  {accountingEntry.reversedByUserName ? (
                    <BilingualText labelKey="reversedBy" language={layout.language} inline />
                  ) : (
                    <BilingualText
                      labelKey="authorizedSignature"
                      language={layout.language}
                      inline
                    />
                  )}
                </div>
                <div className="mt-0.5">
                  {accountingEntry.reversedByUserName
                    ? `${accountingEntry.reversedByUserName}${
                        accountingEntry.reversedAt
                          ? ` (${formatDateTimeInTimezone(accountingEntry.reversedAt, timezone, {
                              includeSeconds: false,
                              includeZoneAbbr: true,
                            })})`
                          : ''
                      }`
                    : signatoryName || '_______________________'}
                </div>
              </div>
            </div>
          </>
        )}

        {/* Optional Signatory / Seal / Signature Block */}
        {layout.showSignatureSection && (sealUrl || signatureUrl || signatoryName || signatoryTitle) && (
          <div className="print-avoid-break mt-6 pt-4 flex items-end justify-end gap-6">
            {sealUrl && (
              <img
                src={sealUrl}
                alt="Company Seal"
                className="h-14 w-auto max-w-[90px] object-contain opacity-90"
              />
            )}
            <div className="text-center min-w-[160px]">
              {signatureUrl && (
                <img
                  src={signatureUrl}
                  alt="Authorized Signature"
                  className="h-10 w-auto max-w-[140px] object-contain mx-auto mb-1"
                />
              )}
              <div className="border-t border-slate-400 pt-1 text-[11px] font-semibold text-slate-900">
                {signatoryName || layout.signatureLabel || 'Authorized Signatory'}
              </div>
              {signatoryTitle && (
                <div className="text-[10px] text-slate-500">{signatoryTitle}</div>
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="print-avoid-break mt-6 pt-2 border-t border-slate-200 flex items-center justify-between text-[10px] text-slate-500 gap-4">
          <span>{layout.footerText || `${companyName} — Double-Entry Accounting Record`}</span>
          {layout.showPrintedTimestamp && (
            <span className="font-mono shrink-0">
              <BilingualText labelKey="generatedOn" language={layout.language} inline />:{' '}
              {printedAtLabel} ({timezone})
            </span>
          )}
        </div>
      </div>
    );
  };

  const printPortal =
    typeof window !== 'undefined' && window.document?.body
      ? createPortal(
          <div
            className={`coreerp-print-portal ${
              embedded ? 'coreerp-print-portal--embedded' : 'coreerp-print-portal--modal'
            }`}
            data-testid={embedded ? 'print-portal-embedded' : 'print-portal-modal'}
          >
            <style>{`
              @media print {
                @page {
                  size: ${pageSizeCss};
                  margin: ${marginCss};
                }
              }
            `}</style>
            {renderVoucherSheet(true)}
          </div>,
          window.document.body
        )
      : null;

  if (embedded) {
    return (
      <>
        <div className="w-full overflow-x-auto">{renderVoucherSheet(false)}</div>
        {printPortal}
      </>
    );
  }

  return (
    <>
      <div className="print-modal-backdrop fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
        <div className="print-modal-frame bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
          <div className="no-print px-4 sm:px-5 py-3.5 bg-slate-950 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <FileText className="w-4 h-4 text-indigo-400 shrink-0" />
              <div className="min-w-0">
                <h3 className="text-xs font-bold text-slate-100 truncate">
                  {voucherTitle} — <span className="font-mono">{voucherNumber}</span>
                </h3>
                <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
                  <span>
                    {layout.paperSize} {layout.orientation === 'landscape' ? 'Landscape' : 'Portrait'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>Currency: {currencyCode}</span>
                  <span aria-hidden="true">·</span>
                  <span>Status: {voucherStatus}</span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Preview Language"
                value={layout.language}
                onChange={(e) => setPreviewLanguage(e.target.value as DocumentLanguage)}
                className="px-2 py-1.5 bg-slate-900 border border-slate-700 text-slate-200 rounded-lg text-xs"
              >
                <option value="EN">EN</option>
                <option value="KN">KN</option>
                <option value="EN_KN">EN + KN</option>
              </select>

              <button
                type="button"
                onClick={handleExportPdf}
                disabled={exportingFormat !== null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <FileDown className="w-3.5 h-3.5 text-rose-400" />
                <span>{exportingFormat === 'pdf' ? 'Exporting PDF...' : 'Export PDF'}</span>
              </button>

              <button
                type="button"
                onClick={handleExportDocx}
                disabled={exportingFormat !== null}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5 text-sky-400" />
                <span>
                  {exportingFormat === 'docx' ? 'Exporting Word...' : 'Export Word (.docx)'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print / Save as PDF</span>
              </button>

              {onClose && (
                <button
                  type="button"
                  onClick={onClose}
                  className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition shrink-0 cursor-pointer"
                  aria-label="Close Print Preview"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {exportError && (
            <div className="no-print px-5 py-2 bg-rose-950/60 border-b border-rose-800 text-rose-200 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{exportError}</span>
            </div>
          )}

          <div className="no-print p-4 sm:p-6 overflow-auto bg-slate-800/40">
            {renderVoucherSheet(false)}
          </div>
        </div>
      </div>
      {printPortal}
    </>
  );
};

export const PrintableDocumentView: React.FC<PrintableDocumentViewProps> = (props) => {
  if (
    props.document.type === 'PAYMENT_VOUCHER' ||
    props.document.type === 'CONTRA' ||
    props.document.type === 'JOURNAL'
  ) {
    return (
      <PrintableAccountingVoucherView
        document={props.document}
        companyProfile={props.companyProfile}
        layoutOverride={props.layoutOverride}
        currentUser={props.currentUser}
        isDraftPreview={props.isDraftPreview}
        isDesignerSample={props.isDesignerSample}
        embedded={props.embedded}
        onClose={props.onClose}
      />
    );
  }
  return <PrintableCommercialDocumentView {...props} document={props.document} />;
};

const PrintableCommercialDocumentView: React.FC<
  Omit<PrintableDocumentViewProps, 'document'> & {
    document: PrintableCommercialDocumentPayload;
  }
> = ({
  document,
  companyProfile,
  layoutOverride,
  bankAccount,
  companyBankDetails,
  currentUser,
  isDraftPreview = false,
  isDesignerSample = false,
  allowUncommittedBankPreview = false,
  embedded = false,
  onBackToEdit,
  onClose,
}) => {
  const docType: DocumentPrintType = document.type;
  const [exportingFormat, setExportingFormat] = useState<
    'pdf' | 'docx' | 'xlsx' | 'jpg' | 'png' | null
  >(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [showDownloadMenu, setShowDownloadMenu] = useState(false);
  const [showExportOptions, setShowExportOptions] = useState(false);
  const downloadMenuRef = useRef<HTMLDivElement | null>(null);
  const exportOptionsRef = useRef<HTMLDivElement | null>(null);

  const rawDocId = (document.data as { id?: unknown }).id;
  const hasPersistedDocId = typeof rawDocId === 'string' && rawDocId.trim().length > 0;
  // Never strip a real persisted document ID or grant designer-sample mode to persisted documents.
  const effectiveIsDesignerSample = isDesignerSample === true && !hasPersistedDocId;
  const effectiveIsDraftPreview = useMemo(
    () =>
      effectiveIsDesignerSample
        ? true
        : isEffectiveDraftPreview(document, isDraftPreview),
    [document, effectiveIsDesignerSample, isDraftPreview]
  );

  const resolvedBranding = useMemo(
    () =>
      resolveDocumentEffectiveBranding(
        document,
        companyProfile,
        layoutOverride,
        effectiveIsDraftPreview
      ),
    [document, companyProfile, layoutOverride, effectiveIsDraftPreview]
  );

  const effectiveProfile = resolvedBranding.effectiveProfile;
  const resolvedSavedLayout = resolvedBranding.layout;

  // Temporary interactive preview & export overrides (never mutate saved DB config)
  const [previewLanguage, setPreviewLanguage] = useState<DocumentLanguage | null>(null);
  const [previewPaperSize, setPreviewPaperSize] = useState<PaperSize | null>(null);
  const [previewOrientation, setPreviewOrientation] = useState<PageOrientation | null>(null);
  const [imageQuality, setImageQuality] = useState<'standard' | 'high'>('standard');
  const [copyLabel, setCopyLabel] = useState<DocumentCopyLabel | ''>('');
  const [includePaymentQrOverride, setIncludePaymentQrOverride] = useState<boolean | undefined>(
    undefined
  );

  // Reset per-document temporary preview/export overrides whenever the active document changes
  const documentResetKey = getDocumentPreviewResetKey(document);
  useEffect(() => {
    setPreviewLanguage(null);
    setPreviewPaperSize(null);
    setPreviewOrientation(null);
    setImageQuality('standard');
    setCopyLabel('');
    setIncludePaymentQrOverride(undefined);
    setExportError(null);
  }, [documentResetKey]);

  const layout: DocumentPrintLayoutConfig = useMemo(
    () => ({
      ...resolvedSavedLayout,
      language: previewLanguage || resolvedSavedLayout.language,
      paperSize: previewPaperSize || resolvedSavedLayout.paperSize,
      orientation: previewOrientation || resolvedSavedLayout.orientation,
    }),
    [resolvedSavedLayout, previewLanguage, previewPaperSize, previewOrientation]
  );

  // Close dropdown menus when clicking outside
  useEffect(() => {
    if (!showDownloadMenu && !showExportOptions) return;
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        showDownloadMenu &&
        downloadMenuRef.current &&
        target &&
        !downloadMenuRef.current.contains(target)
      ) {
        setShowDownloadMenu(false);
      }
      if (
        showExportOptions &&
        exportOptionsRef.current &&
        target &&
        !exportOptionsRef.current.contains(target)
      ) {
        setShowExportOptions(false);
      }
    };
    window.document.addEventListener('mousedown', handleOutside);
    return () => window.document.removeEventListener('mousedown', handleOutside);
  }, [showDownloadMenu, showExportOptions]);

  const docVisualGeo = useMemo(
    () => resolveDocumentVisualGeometry(layout),
    [layout]
  );
  const visualElements = useMemo(
    () =>
      normalizeDocumentVisualElements(
        layout.elements,
        layout.paperSize,
        layout.orientation,
        layout.margins
      ),
    [layout]
  );
  const useVisual = Boolean(layout.visualLayoutEnabled);

  const elStyle = (key: VisualElementKey): React.CSSProperties => {
    const el = visualElements[key];
    const typo = getVisualElementTypography(el);
    return {
      fontSize: `${typo.fontSizePt}pt`,
      fontWeight: typo.fontWeight,
      fontFamily: resolveCssFontFamily(typo.fontFamily),
      lineHeight: typo.lineHeight,
      letterSpacing: `${typo.letterSpacing}pt`,
      textAlign: typo.align,
      overflowWrap: 'break-word',
      wordBreak: 'break-word',
    };
  };

  // Coordinate body print portal flags cleanly on mount/unmount
  useEffect(() => {
    if (typeof window === 'undefined' || !window.document?.body) return;
    const body = window.document.body;
    body.classList.add('coreerp-has-print-portal');
    if (!embedded) {
      body.classList.add('coreerp-has-print-modal');
    }

    return () => {
      // Check remaining portals on next microtask after unmount
      window.setTimeout(() => {
        if (!window.document?.body) return;
        const anyPortals = window.document.body.querySelectorAll('.coreerp-print-portal').length > 0;
        const anyModals =
          window.document.body.querySelectorAll('.coreerp-print-portal--modal').length > 0;
        if (!anyPortals) {
          window.document.body.classList.remove('coreerp-has-print-portal');
        }
        if (!anyModals) {
          window.document.body.classList.remove('coreerp-has-print-modal');
        }
      }, 0);
    };
  }, [embedded]);

  const isAuthorizedBankViewer = hasEffectiveBankPrintPermission(currentUser, docType);
  const [onDemandBankDetails, setOnDemandBankDetails] =
    useState<CompanyBankDetailsConfig | null>(null);
  const [serverBankDenied, setServerBankDenied] = useState(false);

  // B2: Fetch print bank details strictly on demand when Print Preview is open,
  // showBankDetails is ON, and the current user has effective print permissions.
  // Clears immediately when toggled OFF, unauthorized, or unmounted to avoid lingering plaintext.
  useEffect(() => {
    if (companyBankDetails !== undefined) {
      setOnDemandBankDetails(null);
      setServerBankDenied(false);
      return;
    }

    const isBankVisibleOnLayout =
      Boolean(layout.showBankDetails) && (!useVisual || visualElements.bankDetails.visible);
    if (!isBankVisibleOnLayout || !isAuthorizedBankViewer) {
      setOnDemandBankDetails(null);
      setServerBankDenied(false);
      return;
    }

    if (currentUser?.isPreview) {
      setServerBankDenied(false);
      setOnDemandBankDetails(previewStore.getCompanyBankDetails('print'));
      return () => {
        setOnDemandBankDetails(null);
      };
    }

    let cancelled = false;
    const docId = hasPersistedDocId ? (rawDocId as string).trim() : undefined;
    api
      .getCompanyBankDetails('print', {
        docType,
        docId,
        isDraftPreview: effectiveIsDraftPreview,
        previewEnabled: !docId && Boolean(allowUncommittedBankPreview || effectiveIsDesignerSample),
      })
      .then((res) => {
        if (cancelled) return;
        setServerBankDenied(false);
        setOnDemandBankDetails(res.bankDetails || null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.statusCode === 403) {
          setServerBankDenied(true);
        }
        setOnDemandBankDetails(null);
      });

    return () => {
      cancelled = true;
      setOnDemandBankDetails(null);
    };
  }, [
    companyBankDetails,
    layout.showBankDetails,
    useVisual,
    visualElements.bankDetails.visible,
    isAuthorizedBankViewer,
    currentUser?.isPreview,
    docType,
    documentResetKey,
    hasPersistedDocId,
    effectiveIsDraftPreview,
    effectiveIsDesignerSample,
    allowUncommittedBankPreview,
  ]);

  const effectiveCompanyBankDetails =
    companyBankDetails !== undefined ? companyBankDetails : onDemandBankDetails;
  const effectiveLegacyBankAccount =
    isAuthorizedBankViewer && !serverBankDenied ? bankAccount : null;

  const resolvedBankData = useMemo(
    () =>
      isAuthorizedBankViewer && !serverBankDenied
        ? resolvePrintableBankDetails({
            document,
            layout,
            companyBankDetails: effectiveCompanyBankDetails,
            bankAccount: effectiveLegacyBankAccount,
            isDraftPreview: effectiveIsDraftPreview,
          })
        : null,
    [
      isAuthorizedBankViewer,
      serverBankDenied,
      document,
      layout,
      effectiveCompanyBankDetails,
      effectiveLegacyBankAccount,
      effectiveIsDraftPreview,
    ]
  );
  const bankDetailsBlock = useMemo(
    () => formatBankDetailsBlock(resolvedBankData, layout, layout.language),
    [resolvedBankData, layout]
  );
  const canDisplayBankDetails = Boolean(bankDetailsBlock);

  const { widthMm: sheetWidthMm, heightMm: sheetMinHeightMm } = getEffectivePaperDimensionsMm(
    layout.paperSize,
    layout.orientation
  );

  const companyName = effectiveProfile?.name || 'CoreERP Enterprise';
  const timezone = getEffectiveTimeZone(effectiveProfile?.timezone);
  const roundingPrecision = effectiveProfile?.roundingPrecision ?? 2;

  const documentCurrency = normalizeCurrencyCode(
    document.data.currency || effectiveProfile?.currency,
    effectiveProfile?.currency || 'INR'
  );

  const voidReceiptNotice = buildVoidReceiptNotice(document, timezone);
  const voidInvoiceNotice = buildVoidInvoiceNotice(document, timezone);
  const activeVoidNotice = voidReceiptNotice || voidInvoiceNotice;

  const fmt = (amount: string | number | null | undefined) =>
    formatMoney(amount, documentCurrency, {
      decimals:
        docType === 'RECEIPT'
          ? resolveReceiptDisplayDecimals(amount, roundingPrecision)
          : roundingPrecision,
      displayMode: layout.currencyDisplayMode,
    });

  const printedAtLabel = formatDateTimeInTimezone(new Date(), timezone, {
    includeZoneAbbr: true,
  });

  const defaultTitleKey: DocumentPrintLabelKey =
    docType === 'QUOTATION' ? 'quotation' : docType === 'INVOICE' ? 'invoice' : 'receipt';
  const defaultTitleEntry = getDocumentLabel(defaultTitleKey, layout.language);
  const effectiveCustomTitle =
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
    document.type !== 'RECEIPT' && document.data.documentTitle?.trim()
      ? document.data.documentTitle.trim()
      : null;
  const documentSpecificTitle =
    rawDocTitle && !(layout.language !== 'EN' && defaultTitleStrings.has(rawDocTitle.toUpperCase()))
      ? rawDocTitle
      : null;

  const docNumber =
    document.type === 'QUOTATION'
      ? document.data.quotationNumber
      : document.type === 'INVOICE'
      ? document.data.invoiceNumber
      : document.data.receiptNumber;

  const docNumberLabelKey: DocumentPrintLabelKey =
    docType === 'QUOTATION'
      ? 'quotationNumber'
      : docType === 'INVOICE'
      ? 'invoiceNumber'
      : 'receiptNumber';

  const logoSizeClass =
    layout.logoSize === 'sm' ? 'h-9' : layout.logoSize === 'lg' ? 'h-16' : 'h-12';

  const resolvedLogoUrl =
    effectiveProfile?.brandingAssets?.logo?.url || effectiveProfile?.logoUrl || '';
  const resolvedSignatureUrl =
    layout.signatureUrl ||
    effectiveProfile?.documentBranding?.signatureUrl ||
    effectiveProfile?.signatureUrl ||
    effectiveProfile?.brandingAssets?.signature?.url ||
    '';
  const resolvedSealUrl =
    layout.sealUrl ||
    effectiveProfile?.documentBranding?.sealUrl ||
    effectiveProfile?.sealUrl ||
    effectiveProfile?.brandingAssets?.seal?.url ||
    '';
  const resolvedPaymentQrUrl =
    layout.paymentQrUrl ||
    effectiveProfile?.documentBranding?.paymentQrUrl ||
    effectiveProfile?.paymentQrUrl ||
    effectiveProfile?.brandingAssets?.paymentQr?.url ||
    '';
  const resolvedSignatoryName =
    layout.signatoryName || effectiveProfile?.documentBranding?.signatoryName || '';
  const resolvedSignatoryTitle =
    layout.signatoryTitle || effectiveProfile?.documentBranding?.signatureTitle || '';

  const companyAddressLines = useMemo(
    () => formatCompanyAddressLines(effectiveProfile),
    [effectiveProfile]
  );
  const companyContactParts = useMemo(
    () => resolveCompanyContactParts(effectiveProfile),
    [effectiveProfile]
  );
  const resolvedCompanyTaxId = useMemo(
    () => resolveCompanyTaxId(effectiveProfile),
    [effectiveProfile]
  );
  const copyLabelBadgeText = formatCopyLabelText(copyLabel || undefined);
  const qrGeo = useMemo(() => resolvePaymentQrLayoutGeometry(layout), [layout]);
  const bankGeo = useMemo(() => resolveBankDetailsLayoutGeometry(layout), [layout]);
  const isFrozenSnapshotDocument = useMemo(
    () => hasFrozenHistoricalSnapshot(document, effectiveIsDraftPreview),
    [document, effectiveIsDraftPreview]
  );
  const isPaidInvoiceDocument = useMemo(
    () => isFullyPaidInvoice(document),
    [document]
  );
  const effectiveIncludePaymentQrOverride =
    isFrozenSnapshotDocument || isPaidInvoiceDocument ? undefined : includePaymentQrOverride;
  const showPaymentQrOnSheet = shouldDisplayPaymentQr({
    layout,
    document,
    qrSource: resolvedPaymentQrUrl,
    includePaymentQrOverride: effectiveIncludePaymentQrOverride,
    isDraftPreview: effectiveIsDraftPreview,
  });
  const paymentQrLabel = (layout.paymentQrLabel || 'Scan to Pay').trim();

  const termsText =
    (document.type !== 'RECEIPT' ? document.data.terms : null) || layout.defaultTermsText;
  const notesText = document.data.notes;

  const pageSizeCss = `${layout.paperSize} ${layout.orientation}`;
  const marginCss = `${layout.margins.topMm}mm ${layout.margins.rightMm}mm ${layout.margins.bottomMm}mm ${layout.margins.leftMm}mm`;

  const triggerBlobDownload = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = fileName;
    window.document.body.appendChild(link);
    link.click();
    window.document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const fetchPreviewRasterBytes = async (url?: string | null): Promise<Uint8Array | null> => {
    if (!url) return null;
    if (url.startsWith('data:')) {
      return decodePreviewRasterDataUri(url);
    }
    if (!url.startsWith('/')) return null;
    try {
      const resp = await fetch(url, { credentials: 'include' });
      if (!resp.ok) return null;
      const buf = new Uint8Array(await resp.arrayBuffer());
      return buf;
    } catch {
      return null;
    }
  };

  const handleExportPdf = async () => {
    setExportError(null);
    setShowDownloadMenu(false);
    if (currentUser?.isPreview) {
      window.print();
      return;
    }
    try {
      setExportingFormat('pdf');
      const { blob, fileName } = await api.exportDocumentPdf({
        document,
        layoutOverride: layout,
        isDraftPreview: effectiveIsDraftPreview,
        ...(effectiveIsDesignerSample ? { isDesignerSample: true } : {}),
        copyLabel: copyLabel || undefined,
        includePaymentQr: effectiveIncludePaymentQrOverride,
      });
      triggerBlobDownload(
        blob,
        fileName || buildExportFileName(document, 'pdf', effectiveIsDraftPreview)
      );
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setExportError(err.message);
      } else {
        setExportError('Failed to export PDF document.');
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const handleExportDocx = async () => {
    setExportError(null);
    setShowDownloadMenu(false);
    try {
      setExportingFormat('docx');
      if (currentUser?.isPreview) {
        const [logoBytes, sealBytes, signatureBytes, paymentQrBytes] = await Promise.all([
          fetchPreviewRasterBytes(resolvedLogoUrl),
          fetchPreviewRasterBytes(resolvedSealUrl),
          fetchPreviewRasterBytes(resolvedSignatureUrl),
          showPaymentQrOnSheet ? fetchPreviewRasterBytes(resolvedPaymentQrUrl) : Promise.resolve(null),
        ]);
        const brandingImages: DocumentExportBrandingImages = {
          logo: logoBytes,
          seal: sealBytes,
          signature: signatureBytes,
          paymentQr: paymentQrBytes,
        };
        const { generateDocxBlob } = await import('../../../shared/export/docx-builder.ts');
        const blob = await generateDocxBlob({
          document,
          companyProfile: effectiveProfile,
          layoutOverride: layout,
          bankAccount: effectiveLegacyBankAccount,
          companyBankDetails:
            isAuthorizedBankViewer && !serverBankDenied ? effectiveCompanyBankDetails : null,
          isDraftPreview: effectiveIsDraftPreview,
          brandingImages,
          copyLabel: copyLabel || undefined,
          includePaymentQr: effectiveIncludePaymentQrOverride,
        });
        triggerBlobDownload(
          blob,
          buildExportFileName(document, 'docx', effectiveIsDraftPreview)
        );
        return;
      }

      const { blob, fileName } = await api.exportDocumentDocx({
        document,
        layoutOverride: layout,
        isDraftPreview: effectiveIsDraftPreview,
        ...(effectiveIsDesignerSample ? { isDesignerSample: true } : {}),
        copyLabel: copyLabel || undefined,
        includePaymentQr: effectiveIncludePaymentQrOverride,
      });
      triggerBlobDownload(
        blob,
        fileName || buildExportFileName(document, 'docx', effectiveIsDraftPreview)
      );
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        setExportError(err.message);
      } else {
        setExportError('Failed to export Word document.');
      }
    } finally {
      setExportingFormat(null);
    }
  };

  const handleExportXlsx = async () => {
    setExportError(null);
    setShowDownloadMenu(false);
    try {
      setExportingFormat('xlsx');
      const { generateXlsxBlob } = await import('../../../shared/export/xlsx-builder.ts');
      const blob = generateXlsxBlob({
        document,
        companyProfile: effectiveProfile,
        layoutOverride: layout,
        bankAccount: effectiveLegacyBankAccount,
        companyBankDetails:
          isAuthorizedBankViewer && !serverBankDenied ? effectiveCompanyBankDetails : null,
        isDraftPreview: effectiveIsDraftPreview,
        copyLabel: copyLabel || undefined,
        includePaymentQr: effectiveIncludePaymentQrOverride,
      });
      triggerBlobDownload(
        blob,
        buildExportFileName(document, 'xlsx', effectiveIsDraftPreview)
      );
    } catch (err: unknown) {
      setExportError(
        err instanceof Error ? err.message : 'Failed to export Excel spreadsheet.'
      );
    } finally {
      setExportingFormat(null);
    }
  };

  const handleExportImage = async (format: 'jpg' | 'png') => {
    setExportError(null);
    setShowDownloadMenu(false);
    try {
      setExportingFormat(format);
      const { generateDocumentImageExport } = await import('../../utils/invoice-image-export.ts');
      const result = await generateDocumentImageExport(
        {
          document,
          companyProfile: effectiveProfile,
          layoutOverride: layout,
          bankAccount: effectiveLegacyBankAccount,
          companyBankDetails:
            isAuthorizedBankViewer && !serverBankDenied ? effectiveCompanyBankDetails : null,
          isDraftPreview: effectiveIsDraftPreview,
          copyLabel: copyLabel || undefined,
          includePaymentQr: effectiveIncludePaymentQrOverride,
        },
        { format, quality: imageQuality }
      );
      triggerBlobDownload(result.blob, result.fileName);
    } catch (err: unknown) {
      setExportError(
        err instanceof Error
          ? err.message
          : `Failed to export ${format.toUpperCase()} image.`
      );
    } finally {
      setExportingFormat(null);
    }
  };

  const renderVisualSheetBody = () => {
    const roundMm = (v: number) => Math.round(v * 10) / 10;
    const els = docVisualGeo.elements;
    const contentWidthMm = docVisualGeo.contentWidthMm;
    const contentHeightMm = docVisualGeo.contentHeightMm;
    const contentLeftMm = docVisualGeo.contentLeftMm;
    const contentTopMm = docVisualGeo.contentTopMm;
    const contentRightMm = docVisualGeo.contentRightMm;
    const contentBottomMm = docVisualGeo.contentBottomMm;

    const showTotalsBox =
      layout.showTotalsSummary && els.financialTotals.configured && els.financialTotals.visible;
    const showBankBox = Boolean(
      canDisplayBankDetails &&
        bankDetailsBlock &&
        els.bankDetails.configured &&
        els.bankDetails.visible
    );
    const showNotesBlock = Boolean(
      notesText && els.termsAndConditions.configured && els.termsAndConditions.visible
    );
    const showTermsBlock = Boolean(
      layout.showTermsAndConditions &&
        termsText &&
        els.termsAndConditions.configured &&
        els.termsAndConditions.visible
    );
    const showTermsOrNotes = showNotesBlock || showTermsBlock;
    const showSealBox = Boolean(
      layout.showSignatureSection && els.seal.configured && els.seal.visible && resolvedSealUrl
    );
    const showSignatureBox = Boolean(
      layout.showSignatureSection &&
        els.signature.configured &&
        els.signature.visible &&
        resolvedSignatureUrl
    );
    const showSignatoryLabelsBox = Boolean(
      layout.showSignatureSection && els.signatoryLabels.configured && els.signatoryLabels.visible
    );
    const showFooterBox = Boolean(
      els.footer.configured &&
        els.footer.visible &&
        (layout.footerText || layout.showPrintedTimestamp)
    );

    const tableGeo = els.tableHeadings;
    const tableConfigured = tableGeo.configured;
    const renderVisualReceiptFallback =
      document.type === 'RECEIPT' && !tableConfigured && Boolean(voidReceiptNotice);
    const shouldRenderVisualTableOrReceipt = tableConfigured || renderVisualReceiptFallback;
    const receiptVisualBodyGeo =
      document.type === 'RECEIPT' ? resolveVisualReceiptBodyGeometry(docVisualGeo) : null;
    const effectiveTableXMm = tableConfigured
      ? tableGeo.xMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.xMm
      : contentLeftMm;
    const effectiveTableYMm = tableConfigured
      ? tableGeo.yMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.yMm
      : contentTopMm;
    const effectiveTableWidthMm = tableConfigured
      ? tableGeo.widthMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.widthMm
      : contentWidthMm;
    const effectiveTableHeightMm = tableConfigured ? tableGeo.heightMm : 8;
    const effectiveTableOffsetXMm = tableConfigured
      ? tableGeo.offsetXFromContentLeftMm
      : renderVisualReceiptFallback && receiptVisualBodyGeo
      ? receiptVisualBodyGeo.offsetXFromContentLeftMm
      : 0;
    const tableStartYMm = effectiveTableYMm;
    const tableStartOffsetYMm = roundMm(tableStartYMm - contentTopMm);
    const tableColValues = resolveInvoiceTableColumnValues(layout, docVisualGeo);

    // Compute per-line heights in mm so both single-page fit checks and multi-page slicing use the exact same metrics
    const tableHeaderHeightMm = tableConfigured && tableGeo.visible ? 8 : 0;
    const tableDescCharsPerLine = Math.max(20, Math.floor((effectiveTableWidthMm * 0.34) / 1.7));
    const tableRowPadMm = layout.serviceLayout === 'compact' ? 2.6 : 4.4;
    const lineHeightsMm: number[] =
      tableConfigured && document.type !== 'RECEIPT'
        ? document.data.lines.map((line) => {
            const desc = String(line.itemDescription || '');
            const descLines = Math.max(
              1,
              desc
                .split('\n')
                .reduce(
                  (acc, part) =>
                    acc + Math.max(1, Math.ceil(Math.max(1, part.length) / tableDescCharsPerLine)),
                  0
                )
            );
            const baseRowH = roundMm(tableRowPadMm + descLines * 4.2);
            return tableColValues.minRowHeightMm > 0
              ? roundMm(Math.max(baseRowH, tableColValues.minRowHeightMm))
              : baseRowH;
          })
        : [];

    const voidBannerHeightMm =
      document.type === 'RECEIPT'
        ? estimateVoidReceiptBannerHeightMm(voidReceiptNotice, effectiveTableWidthMm)
        : 0;
    const receiptAmountBoxHeightMm =
      document.type === 'RECEIPT' &&
      typeof document.data.receivingLedgerName === 'string' &&
      document.data.receivingLedgerName.trim().length > 0
        ? 16
        : 12;
    const receiptVisualLines =
      document.type === 'RECEIPT' && Array.isArray(document.data.lines)
        ? document.data.lines
        : [];
    const showVisualReceiptLedgerLines =
      receiptVisualLines.length > 1 ||
      receiptVisualLines.some((l) => l.lineType !== 'CUSTOMER_RECEIVABLE');
    const estTableHeightMm = !shouldRenderVisualTableOrReceipt
      ? 0
      : document.type === 'RECEIPT'
      ? roundMm(
          (voidBannerHeightMm > 0 ? voidBannerHeightMm + 3 : 0) +
            receiptAmountBoxHeightMm +
            3 +
            (showVisualReceiptLedgerLines
              ? 8 + 7 + receiptVisualLines.length * 7.5
              : 0) +
            ((document.data.allocations?.length ?? 0) > 0
              ? 8 + 7 + (document.data.allocations?.length ?? 0) * 7.5
              : 0)
        )
      : Math.max(
          12,
          roundMm(tableHeaderHeightMm + lineHeightsMm.reduce((sum, h) => sum + h, 0))
        );
    const estTableEndYMm = roundMm(tableStartYMm + estTableHeightMm);

    // ZERO DEFAULT POSITION / ZERO AUTOMATIC REPOSITIONING:
    // Footer always stays at exact saved Y coordinate (never clamped).
    // Only tighten Page-1 table pagination limit using footer.yMm when footer is actually placed below the table start.
    const footerHeightMm = showFooterBox ? Math.max(els.footer.heightMm, 9) : 0;
    const footerPlacedYMm = showFooterBox ? els.footer.yMm : contentBottomMm;
    const footerIsBelowTable = showFooterBox && els.footer.yMm > tableStartYMm + 15;
    const page1BottomLimitMm = footerIsBelowTable
      ? roundMm(Math.min(contentBottomMm - footerHeightMm - 3, footerPlacedYMm - 2))
      : contentBottomMm;
    const continuationTopYMm = roundMm(contentTopMm + 10);

    const totalsGeo = els.financialTotals;
    const estTotalsHeightMm =
      document.type === 'RECEIPT'
        ? Math.max(totalsGeo.heightMm, 22)
        : document.type === 'INVOICE'
        ? Math.max(totalsGeo.heightMm, 36)
        : Math.max(totalsGeo.heightMm, 28);
    const estBankHeightMm = bankDetailsBlock
      ? Math.max(els.bankDetails.heightMm, 10 + bankDetailsBlock.rows.length * 4.6)
      : els.bankDetails.heightMm;

    const termsCharsPerLine = Math.max(24, Math.floor(els.termsAndConditions.widthMm / 1.7));
    const estTermsHeightMm = (() => {
      const combined = [notesText || '', showTermsBlock ? termsText || '' : ''].filter(Boolean).join('\n');
      const linesCount = Math.max(
        1,
        combined
          .split('\n')
          .reduce(
            (acc, part) => acc + Math.max(1, Math.ceil(Math.max(1, part.length) / termsCharsPerLine)),
            0
          )
      );
      return Math.max(els.termsAndConditions.heightMm, 7 + linesCount * 4.2);
    })();

    // Exact saved dimensions for all configured post-table blocks (no inflation, no clamping, no collision overrides)
    const postTableInputs: PostTableVisualBlockInput[] = [];
    if (showTotalsBox) {
      postTableInputs.push({
        key: 'financialTotals',
        xMm: totalsGeo.xMm,
        yMm: totalsGeo.yMm,
        widthMm: totalsGeo.widthMm,
        heightMm: estTotalsHeightMm,
      });
    }
    if (showBankBox) {
      postTableInputs.push({
        key: 'bankDetails',
        xMm: els.bankDetails.xMm,
        yMm: els.bankDetails.yMm,
        widthMm: els.bankDetails.widthMm,
        heightMm: estBankHeightMm,
      });
    }
    if (showTermsOrNotes) {
      postTableInputs.push({
        key: 'termsAndConditions',
        xMm: els.termsAndConditions.xMm,
        yMm: els.termsAndConditions.yMm,
        widthMm: els.termsAndConditions.widthMm,
        heightMm: estTermsHeightMm,
      });
    }
    if (showPaymentQrOnSheet) {
      postTableInputs.push({
        key: 'paymentQr',
        xMm: qrGeo.xMm,
        yMm: qrGeo.yMm,
        widthMm: qrGeo.widthMm,
        heightMm: qrGeo.heightMm,
      });
    }
    if (showSealBox) {
      postTableInputs.push({
        key: 'seal',
        xMm: els.seal.xMm,
        yMm: els.seal.yMm,
        widthMm: els.seal.widthMm,
        heightMm: els.seal.heightMm,
      });
    }
    if (showSignatureBox) {
      postTableInputs.push({
        key: 'signature',
        xMm: els.signature.xMm,
        yMm: els.signature.yMm,
        widthMm: els.signature.widthMm,
        heightMm: els.signature.heightMm,
      });
    }
    if (showSignatoryLabelsBox) {
      postTableInputs.push({
        key: 'signatoryLabels',
        xMm: els.signatoryLabels.xMm,
        yMm: els.signatoryLabels.yMm,
        widthMm: els.signatoryLabels.widthMm,
        heightMm: Math.max(els.signatoryLabels.heightMm, 12),
      });
    }

    const savedYByKey = new Map(postTableInputs.map((b) => [b.key, b.yMm]));
    const fallbackAdjustedPost = renderVisualReceiptFallback
      ? adjustPostTableBlocksForFallbackReceipt(postTableInputs, estTableEndYMm, page1BottomLimitMm)
      : { blocks: postTableInputs, overflowedPage1: false };

    // Only enter multi-page continuation when the line-items/receipt table or fallback-shifted blocks overflow Page 1
    const hasTablePaginationOverflow = Boolean(
      (shouldRenderVisualTableOrReceipt && estTableEndYMm > page1BottomLimitMm + 0.05) ||
        fallbackAdjustedPost.overflowedPage1
    );

    const postPlacement = resolvePostTableVisualPlacement({
      blocks: fallbackAdjustedPost.blocks,
      tableBottomMm: estTableEndYMm,
      footerTopLimitMm: page1BottomLimitMm,
      continuationStartYMm: continuationTopYMm,
      tableSpilledToContinuationPage: hasTablePaginationOverflow,
    });

    const isMultiPage = hasTablePaginationOverflow;

    const reconciledPostBlocks = postPlacement.blocks.map((b) => {
      const origSavedY = savedYByKey.get(b.key) ?? b.savedYMm;
      const shiftedByFallback =
        renderVisualReceiptFallback && Math.abs(b.placedYMm - origSavedY) > 0.05;
      return {
        ...b,
        savedYMm: origSavedY,
        placementStatus: shiftedByFallback ? ('shifted-table-overlap' as const) : b.placementStatus,
      };
    });
    const anyFallbackShifted = reconciledPostBlocks.some(
      (b) => b.placementStatus === 'shifted-table-overlap'
    );
    const placedByKey = new Map(reconciledPostBlocks.map((b) => [b.key, b]));

    const flexJustifyForAlign = (align: 'left' | 'center' | 'right') =>
      align === 'center' ? 'justify-center' : align === 'right' ? 'justify-end' : 'justify-start';

    const buildAbsPosStyle = (
      xMm: number,
      yMm: number,
      widthMm: number,
      heightMm: number
    ): React.CSSProperties => ({
      position: 'absolute',
      left: `${roundMm(xMm - contentLeftMm)}mm`,
      top: `${roundMm(yMm - contentTopMm)}mm`,
      width: `${roundMm(widthMm)}mm`,
      minHeight: `${roundMm(heightMm)}mm`,
      boxSizing: 'border-box',
    });

    // Shared header/metadata elements (always positioned at exact Page-1 Designer mm coordinates)
    const renderHeaderElements = () => (
      <>
        {(layout.headerText || activeVoidNotice) && (
          <div
            data-testid={
              voidReceiptNotice
                ? 'void-receipt-top-strip'
                : voidInvoiceNotice
                ? 'void-invoice-top-strip'
                : undefined
            }
            className={`text-[9px] border-b pb-0.5 flex items-center justify-between ${
              activeVoidNotice
                ? 'text-rose-700 font-bold border-rose-300'
                : 'text-slate-500 border-slate-200'
            }`}
            style={{
              position: 'absolute',
              left: 0,
              top: `${-Math.min(5.5, Math.max(0, layout.margins.topMm - 3))}mm`,
              width: `${contentWidthMm}mm`,
              boxSizing: 'border-box',
            }}
          >
            <span>
              {[
                layout.headerText || null,
                voidReceiptNotice ? 'VOID RECEIPT' : voidInvoiceNotice ? 'VOID INVOICE' : null,
              ]
                .filter(Boolean)
                .join('  |  ')}
            </span>
            {!copyLabelBadgeText && (
              <span className="uppercase tracking-wider font-medium">
                {getDocumentLabel('originalForRecipient', layout.language).primary}
              </span>
            )}
          </div>
        )}

        {copyLabelBadgeText && (
          <div
            className="flex justify-end"
            style={{
              position: 'absolute',
              right: 0,
              top: `${-Math.min(5.5, Math.max(0, layout.margins.topMm - 3))}mm`,
              zIndex: 5,
            }}
          >
            <span className="inline-block px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider border border-slate-400 text-slate-700 rounded bg-slate-50">
              {copyLabelBadgeText}
            </span>
          </div>
        )}

        {/* 1. Logo */}
        {layout.showLogo && els.logo.visible && resolvedLogoUrl && (
          <div
            data-print-block="logo"
            data-x-mm={String(els.logo.xMm)}
            data-y-mm={String(els.logo.yMm)}
            data-width-mm={String(els.logo.widthMm)}
            data-height-mm={String(els.logo.heightMm)}
            data-saved-x-mm={String(els.logo.xMm)}
            data-saved-y-mm={String(els.logo.yMm)}
            data-saved-width-mm={String(els.logo.widthMm)}
            data-offset-x-mm={String(els.logo.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.logo.offsetYFromContentTopMm)}
            data-align={els.logo.align}
            data-lock-aspect-ratio={String(els.logo.lockAspectRatio)}
            data-placement-status="exact"
            className={`flex items-start ${flexJustifyForAlign(els.logo.align)}`}
            style={buildAbsPosStyle(els.logo.xMm, els.logo.yMm, els.logo.widthMm, els.logo.heightMm)}
          >
            <img
              src={resolvedLogoUrl}
              alt={companyName}
              className={els.logo.lockAspectRatio ? 'object-contain' : 'object-fill'}
              style={{
                width: `${els.logo.widthMm}mm`,
                height: `${els.logo.heightMm}mm`,
              }}
            />
          </div>
        )}

        {/* 2. Company Name */}
        {els.companyName.visible && layout.showCompanyName && (
          <div
            data-print-block="companyName"
            data-x-mm={String(els.companyName.xMm)}
            data-y-mm={String(els.companyName.yMm)}
            data-width-mm={String(els.companyName.widthMm)}
            data-height-mm={String(els.companyName.heightMm)}
            data-saved-x-mm={String(els.companyName.xMm)}
            data-saved-y-mm={String(els.companyName.yMm)}
            data-saved-width-mm={String(els.companyName.widthMm)}
            data-offset-x-mm={String(els.companyName.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.companyName.offsetYFromContentTopMm)}
            data-align={els.companyName.align}
            data-placement-status="exact"
            style={{
              ...buildAbsPosStyle(
                els.companyName.xMm,
                els.companyName.yMm,
                els.companyName.widthMm,
                els.companyName.heightMm
              ),
              ...elStyle('companyName'),
            }}
          >
            <div className="text-slate-900">{companyName}</div>
            {effectiveProfile?.legalName && effectiveProfile.legalName !== companyName && (
              <div className="text-[10px] font-normal text-slate-600">
                {effectiveProfile.legalName}
              </div>
            )}
          </div>
        )}

        {/* 3. Company Header */}
        {els.companyHeader.visible && (
          <div
            data-print-block="companyHeader"
            data-x-mm={String(els.companyHeader.xMm)}
            data-y-mm={String(els.companyHeader.yMm)}
            data-width-mm={String(els.companyHeader.widthMm)}
            data-height-mm={String(els.companyHeader.heightMm)}
            data-saved-x-mm={String(els.companyHeader.xMm)}
            data-saved-y-mm={String(els.companyHeader.yMm)}
            data-saved-width-mm={String(els.companyHeader.widthMm)}
            data-offset-x-mm={String(els.companyHeader.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.companyHeader.offsetYFromContentTopMm)}
            data-align={els.companyHeader.align}
            data-placement-status="exact"
            className="text-slate-600"
            style={{
              ...buildAbsPosStyle(
                els.companyHeader.xMm,
                els.companyHeader.yMm,
                els.companyHeader.widthMm,
                els.companyHeader.heightMm
              ),
              ...elStyle('companyHeader'),
            }}
          >
            {layout.showCompanyContact && (
              <div className="space-y-0.5">
                {companyAddressLines.map((line, index) => (
                  <div key={`${line}-${index}`}>{line}</div>
                ))}
                {companyContactParts.length > 0 && (
                  <div
                    className={`flex flex-wrap gap-x-2.5 gap-y-0.5 ${flexJustifyForAlign(
                      els.companyHeader.align
                    )}`}
                  >
                    {companyContactParts.map((part, idx) => (
                      <span key={`${part}-${idx}`}>{part}</span>
                    ))}
                  </div>
                )}
              </div>
            )}
            {layout.showCompanyTaxId && resolvedCompanyTaxId && (
              <div className="text-slate-700 font-medium mt-0.5">
                <BilingualText labelKey="taxId" language={layout.language} inline />:{' '}
                <span className="font-mono">{resolvedCompanyTaxId}</span>
              </div>
            )}
          </div>
        )}

        {/* 4. Document Title */}
        {els.documentTitle.visible && (
          <div
            data-print-block="documentTitle"
            data-x-mm={String(els.documentTitle.xMm)}
            data-y-mm={String(els.documentTitle.yMm)}
            data-width-mm={String(els.documentTitle.widthMm)}
            data-height-mm={String(els.documentTitle.heightMm)}
            data-saved-x-mm={String(els.documentTitle.xMm)}
            data-saved-y-mm={String(els.documentTitle.yMm)}
            data-saved-width-mm={String(els.documentTitle.widthMm)}
            data-offset-x-mm={String(els.documentTitle.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.documentTitle.offsetYFromContentTopMm)}
            data-align={els.documentTitle.align}
            data-placement-status="exact"
            style={{
              ...buildAbsPosStyle(
                els.documentTitle.xMm,
                els.documentTitle.yMm,
                els.documentTitle.widthMm,
                els.documentTitle.heightMm
              ),
              ...elStyle('documentTitle'),
            }}
          >
            <h1 className="uppercase text-slate-900" style={elStyle('documentTitle')}>
              {documentSpecificTitle || effectiveCustomTitle || defaultTitleEntry.primary}
            </h1>
            {defaultTitleEntry.secondary && !documentSpecificTitle && !effectiveCustomTitle && (
              <div className="font-kannada text-xs font-semibold text-slate-700">
                {defaultTitleEntry.secondary}
              </div>
            )}
          </div>
        )}

        {/* 5. Document Number */}
        {els.documentNumber.visible && (
          <div
            data-print-block="documentNumber"
            data-x-mm={String(els.documentNumber.xMm)}
            data-y-mm={String(els.documentNumber.yMm)}
            data-width-mm={String(els.documentNumber.widthMm)}
            data-height-mm={String(els.documentNumber.heightMm)}
            data-saved-x-mm={String(els.documentNumber.xMm)}
            data-saved-y-mm={String(els.documentNumber.yMm)}
            data-saved-width-mm={String(els.documentNumber.widthMm)}
            data-offset-x-mm={String(els.documentNumber.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.documentNumber.offsetYFromContentTopMm)}
            data-align={els.documentNumber.align}
            data-placement-status="exact"
            className="bg-slate-100 border border-slate-300 rounded px-2 py-1"
            style={{
              ...buildAbsPosStyle(
                els.documentNumber.xMm,
                els.documentNumber.yMm,
                els.documentNumber.widthMm,
                els.documentNumber.heightMm
              ),
              ...elStyle('documentNumber'),
            }}
          >
            <div className="text-[9px] uppercase tracking-wider text-slate-500 font-normal">
              <BilingualText labelKey={docNumberLabelKey} language={layout.language} inline />
            </div>
            <div className="font-mono font-bold text-slate-900">{docNumber}</div>
          </div>
        )}

        {/* 6. Customer Details */}
        {els.customerDetails.visible && (
          <div
            data-print-block="customerDetails"
            data-x-mm={String(els.customerDetails.xMm)}
            data-y-mm={String(els.customerDetails.yMm)}
            data-width-mm={String(els.customerDetails.widthMm)}
            data-height-mm={String(els.customerDetails.heightMm)}
            data-saved-x-mm={String(els.customerDetails.xMm)}
            data-saved-y-mm={String(els.customerDetails.yMm)}
            data-saved-width-mm={String(els.customerDetails.widthMm)}
            data-offset-x-mm={String(els.customerDetails.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.customerDetails.offsetYFromContentTopMm)}
            data-align={els.customerDetails.align}
            data-placement-status="exact"
            className="border border-slate-200 rounded-md p-2 bg-slate-50/50"
            style={{
              ...buildAbsPosStyle(
                els.customerDetails.xMm,
                els.customerDetails.yMm,
                els.customerDetails.widthMm,
                els.customerDetails.heightMm
              ),
              ...elStyle('customerDetails'),
            }}
          >
            <div className="text-[9px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">
              <BilingualText
                labelKey={
                  docType === 'QUOTATION'
                    ? 'quotedFor'
                    : docType === 'INVOICE'
                    ? 'billedTo'
                    : 'receivedFrom'
                }
                language={layout.language}
                inline
              />
            </div>
            <div className="font-bold text-slate-900">{document.data.customerName}</div>
            {document.type !== 'RECEIPT' && (
              <div className="text-slate-600 mt-0.5 space-y-0.5">
                {layout.showCustomerAddress && document.data.customerAddress && (
                  <div>{document.data.customerAddress}</div>
                )}
                {layout.showCustomerContact &&
                  (document.data.customerEmail || document.data.customerPhone) && (
                    <div>
                      {[document.data.customerEmail, document.data.customerPhone]
                        .filter(Boolean)
                        .join(' • ')}
                    </div>
                  )}
                {layout.showCustomerTaxId && document.data.customerTaxId && (
                  <div className="font-mono text-slate-700">
                    <BilingualText labelKey="taxId" language={layout.language} inline />:{' '}
                    {document.data.customerTaxId}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 7. Dates & Metadata */}
        {els.dates.visible && (
          <div
            data-print-block="dates"
            data-x-mm={String(els.dates.xMm)}
            data-y-mm={String(els.dates.yMm)}
            data-width-mm={String(els.dates.widthMm)}
            data-height-mm={String(els.dates.heightMm)}
            data-saved-x-mm={String(els.dates.xMm)}
            data-saved-y-mm={String(els.dates.yMm)}
            data-saved-width-mm={String(els.dates.widthMm)}
            data-offset-x-mm={String(els.dates.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(els.dates.offsetYFromContentTopMm)}
            data-align={els.dates.align}
            data-placement-status="exact"
            className="border border-slate-200 rounded-md p-2 space-y-0.5"
            style={{
              ...buildAbsPosStyle(
                els.dates.xMm,
                els.dates.yMm,
                els.dates.widthMm,
                els.dates.heightMm
              ),
              ...elStyle('dates'),
            }}
          >
            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="date" language={layout.language} inline />:
              </span>
              <span className="font-mono font-medium text-slate-900">
                {document.type === 'QUOTATION'
                  ? document.data.quotationDate
                  : document.type === 'INVOICE'
                  ? document.data.invoiceDate
                  : document.data.receiptDate}
              </span>
            </div>
            {document.type === 'QUOTATION' && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">
                  <BilingualText labelKey="validUntil" language={layout.language} inline />:
                </span>
                <span className="font-mono font-medium text-slate-900">
                  {document.data.validUntilDate}
                </span>
              </div>
            )}
            {document.type === 'INVOICE' && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">
                  <BilingualText labelKey="dueDate" language={layout.language} inline />:
                </span>
                <span className="font-mono font-medium text-slate-900">
                  {document.data.dueDate}
                </span>
              </div>
            )}
            {document.type === 'RECEIPT' && (
              <>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">
                    <BilingualText labelKey="paymentMethod" language={layout.language} inline />:
                  </span>
                  <span className="font-medium text-slate-900">
                    {formatPaymentMethodLabel(document.data.paymentMethod)}
                  </span>
                </div>
                {document.data.referenceNumber && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">
                      <BilingualText labelKey="referenceNumber" language={layout.language} inline />:
                    </span>
                    <span className="font-mono text-slate-900">
                      {document.data.referenceNumber}
                    </span>
                  </div>
                )}
              </>
            )}
            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="currency" language={layout.language} inline />:
              </span>
              <span className="font-mono font-semibold text-slate-900">{documentCurrency}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="status" language={layout.language} inline />:
              </span>
              <span
                className={
                  activeVoidNotice
                    ? 'font-bold uppercase text-rose-700'
                    : 'font-semibold uppercase text-slate-900'
                }
              >
                {document.data.status}
              </span>
            </div>
          </div>
        )}
      </>
    );

    const tableColumns = resolveDocumentTableColumns(layout, tableGeo.widthMm);
    const tableColByKey = new Map(tableColumns.map((col) => [col.key, col]));

    const renderItemsTableContent = (lineStartIdx = 0, lineEndIdx?: number) => (
      <>
        {document.type !== 'RECEIPT' ? (
          <>
            {lineStartIdx === 0 && voidInvoiceNotice && (
              <div
                data-testid="void-invoice-banner"
                className="print-avoid-break mb-2.5 border-2 border-rose-600 rounded-md p-2.5 bg-rose-50 text-rose-900 space-y-1"
              >
                <div className="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                  {voidInvoiceNotice.bannerTitle}
                </div>
                <div className="text-[11px] text-rose-800">{voidInvoiceNotice.subtitle}</div>
                {voidInvoiceNotice.details.length > 0 && (
                  <div className="pt-1 border-t border-rose-200 space-y-0.5 text-[11px]">
                    {voidInvoiceNotice.details.map((detail) => (
                      <div key={detail.label}>
                        <span className="font-semibold">{detail.label}:</span> {detail.value}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          <table
            data-table-layout="shared-columns"
            className="w-full table-fixed border-collapse text-left"
          >
            <colgroup>
              {tableColumns.map((col) => (
                <col key={col.key} style={{ width: `${col.percent}%` }} />
              ))}
            </colgroup>
            {tableGeo.visible && (
              <thead>
                <tr
                  className="bg-slate-900 text-white uppercase tracking-wider"
                  style={elStyle('tableHeadings')}
                >
                  <th
                    data-table-col="sn"
                    data-col-percent={String(tableColByKey.get('sn')?.percent ?? 5)}
                    className="py-1.5 px-2 text-left overflow-hidden"
                  >
                    <BilingualText labelKey="serialNo" language={layout.language} />
                  </th>
                  <th
                    data-table-col="desc"
                    data-col-percent={String(tableColByKey.get('desc')?.percent ?? 28)}
                    className="py-1.5 px-2 text-left overflow-hidden"
                  >
                    <BilingualText labelKey="serviceDescription" language={layout.language} />
                  </th>
                  <th
                    data-table-col="qty"
                    data-col-percent={String(tableColByKey.get('qty')?.percent ?? 8.5)}
                    className="py-1.5 px-2 text-right overflow-hidden"
                  >
                    <BilingualText labelKey="qtyHours" language={layout.language} />
                  </th>
                  <th
                    data-table-col="rate"
                    data-col-percent={String(tableColByKey.get('rate')?.percent ?? 13.5)}
                    className="py-1.5 px-2 text-right overflow-hidden"
                  >
                    <BilingualText labelKey="rate" language={layout.language} />
                  </th>
                  {layout.showDiscountColumn && (
                    <th
                      data-table-col="disc"
                      data-col-percent={String(tableColByKey.get('disc')?.percent ?? 13)}
                      className="py-1.5 px-2 text-right overflow-hidden"
                    >
                      <BilingualText labelKey="discount" language={layout.language} />
                    </th>
                  )}
                  {layout.showTaxColumn && (
                    <th
                      data-table-col="tax"
                      data-col-percent={String(tableColByKey.get('tax')?.percent ?? 16.5)}
                      className="py-1.5 px-2 text-right overflow-hidden"
                    >
                      <BilingualText labelKey="tax" language={layout.language} />
                    </th>
                  )}
                  <th
                    data-table-col="amt"
                    data-col-percent={String(tableColByKey.get('amt')?.percent ?? 16)}
                    className="py-1.5 px-2 text-right overflow-hidden"
                  >
                    <BilingualText labelKey="amount" language={layout.language} />
                  </th>
                </tr>
              </thead>
            )}
            <tbody className="divide-y divide-slate-200 text-[10.5px]">
              {document.data.lines
                .slice(lineStartIdx, lineEndIdx)
                .map((line, sliceIdx) => {
                  const idx = lineStartIdx + sliceIdx;
                  const rowStyle =
                    tableColValues.activeChannels.length > 0 && lineHeightsMm[idx]
                      ? { height: `${lineHeightsMm[idx]}mm` }
                      : undefined;
                  return (
                    <tr
                      key={line.id || idx}
                      className={idx % 2 === 1 ? 'bg-slate-50/60' : 'bg-white'}
                      style={rowStyle}
                    >
                      <td
                        className={`${
                          layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                        } px-2 font-mono text-slate-500 align-top`}
                      >
                        {line.lineNumber || idx + 1}
                      </td>
                      <td
                        className={`${
                          layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                        } px-2 text-slate-900 align-top break-words`}
                      >
                        <div className="font-medium whitespace-pre-line break-words">
                          {line.itemDescription}
                        </div>
                      </td>
                      <td
                        className={`${
                          layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                        } px-2 text-right font-mono tabular-nums text-slate-800 align-top break-words`}
                      >
                        {Number(line.quantity).toFixed(2)}
                      </td>
                      <td
                        className={`${
                          layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                        } px-2 text-right font-mono tabular-nums text-slate-800 align-top break-words`}
                      >
                        {fmt(line.unitPrice)}
                      </td>
                      {layout.showDiscountColumn && (
                        <td
                          data-cell-col="disc"
                          className={`${
                            layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                          } px-2 text-right font-mono tabular-nums text-slate-700 align-top break-words`}
                        >
                          {tableColValues.disc.hasIndependentGeometry ? null : fmt(line.discountAmount)}
                        </td>
                      )}
                      {layout.showTaxColumn && (
                        <td
                          data-cell-col="tax"
                          className={`${
                            layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                          } px-2 text-right font-mono tabular-nums text-slate-700 align-top break-words`}
                        >
                          {tableColValues.tax.hasIndependentGeometry ? null : (
                            <>
                              <div>{fmt(line.taxAmount)}</div>
                              {layout.serviceLayout === 'detailed' && (
                                <div className="text-[9.5px] text-slate-500 leading-tight">
                                  ({Number(line.taxRate).toFixed(1)}%)
                                </div>
                              )}
                            </>
                          )}
                        </td>
                      )}
                      <td
                        data-cell-col="amt"
                        className={`${
                          layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                        } px-2 text-right font-mono tabular-nums font-semibold text-slate-900 align-top break-words`}
                      >
                        {tableColValues.amt.hasIndependentGeometry ? null : fmt(line.lineTotal)}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
          </>
        ) : (
          <div className="space-y-2.5">
            {voidReceiptNotice && (
              <div
                data-testid="void-receipt-banner"
                className="print-avoid-break border-2 border-rose-600 rounded-md p-2.5 bg-rose-50 text-rose-900 space-y-1"
              >
                <div className="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                  {voidReceiptNotice.bannerTitle}
                </div>
                <div className="text-[11px] text-rose-800">{voidReceiptNotice.subtitle}</div>
                {voidReceiptNotice.details.length > 0 && (
                  <div className="pt-1 border-t border-rose-200 space-y-0.5 text-[11px]">
                    {voidReceiptNotice.details.map((detail) => (
                      <div key={detail.label}>
                        <span className="font-semibold">{detail.label}:</span> {detail.value}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div
              className={`print-avoid-break rounded-md p-2.5 flex items-center justify-between border ${
                voidReceiptNotice
                  ? 'border-rose-300 bg-rose-50/70'
                  : 'border-slate-300 bg-slate-50'
              }`}
            >
              <div>
                <div
                  className={`text-[11px] uppercase tracking-wider font-semibold ${
                    voidReceiptNotice ? 'text-rose-800' : 'text-slate-500'
                  }`}
                >
                  <BilingualText labelKey="amountReceived" language={layout.language} inline />
                  {voidReceiptNotice ? ' (VOID)' : ''}
                </div>
                <div
                  className={`text-xs mt-0.5 ${
                    voidReceiptNotice ? 'text-rose-700' : 'text-slate-600'
                  }`}
                >
                  {document.data.receivingLedgerName || 'Cash / Bank Account'}
                </div>
              </div>
              <div
                className={`text-lg font-mono font-bold tabular-nums ${
                  voidReceiptNotice ? 'text-rose-800 line-through' : 'text-slate-900'
                }`}
              >
                {fmt(document.data.amount)}
              </div>
            </div>
            {showVisualReceiptLedgerLines && (
              <div data-testid="printable-receipt-ledger-lines">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  <BilingualText labelKey="ledgerAllocations" language={layout.language} inline />
                </div>
                <table className="w-full border-collapse text-left text-xs">
                  {(tableGeo.visible || renderVisualReceiptFallback) && (
                    <thead>
                      <tr
                        className="bg-slate-900 text-white uppercase tracking-wider"
                        style={elStyle('tableHeadings')}
                      >
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="ledgerAccount" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="referenceNumber" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="narration" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5 text-right">
                          <BilingualText labelKey="amount" language={layout.language} />
                        </th>
                      </tr>
                    </thead>
                  )}
                  <tbody className="divide-y divide-slate-200">
                    {receiptVisualLines.map((line) => (
                      <tr key={line.id || line.lineNumber}>
                        <td className="py-1.5 px-2.5 font-semibold text-slate-900">
                          {line.ledgerCode ? `[${line.ledgerCode}] ` : ''}
                          {line.ledgerName}
                        </td>
                        <td className="py-1.5 px-2.5 font-mono text-slate-600">
                          {line.referenceNumber || '—'}
                        </td>
                        <td className="py-1.5 px-2.5 text-slate-700">
                          {line.description || '—'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {fmt(line.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {document.data.allocations && document.data.allocations.length > 0 && (
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1">
                  <BilingualText labelKey="invoiceAllocations" language={layout.language} inline />
                </div>
                <table className="w-full border-collapse text-left text-xs">
                  {(tableGeo.visible || renderVisualReceiptFallback) && (
                    <thead>
                      <tr
                        className="bg-slate-900 text-white uppercase tracking-wider"
                        style={elStyle('tableHeadings')}
                      >
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="invoiceNumber" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5 text-right">
                          <BilingualText labelKey="grandTotal" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5 text-right">
                          <BilingualText labelKey="amountPaid" language={layout.language} />
                        </th>
                      </tr>
                    </thead>
                  )}
                  <tbody className="divide-y divide-slate-200">
                    {document.data.allocations.map((alloc) => (
                      <tr key={alloc.id}>
                        <td className="py-1.5 px-2.5 font-mono font-semibold text-slate-900">
                          {alloc.invoiceNumber}
                        </td>
                        <td className="py-1.5 px-2.5 text-right font-mono tabular-nums text-slate-700">
                          {fmt(alloc.invoiceTotal)}
                        </td>
                        <td className="py-1.5 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {fmt(alloc.allocatedAmount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </>
    );

    const documentDateForColumn =
      document.type === 'INVOICE'
        ? document.data.invoiceDate
        : document.type === 'QUOTATION'
        ? document.data.quotationDate
        : document.data.receiptDate;

    const renderIndependentTableColumnValues = (
      lineStartIdx = 0,
      lineEndIdx?: number,
      pageTableTopYMm = tableStartYMm,
      isFirstPage = true
    ) => {
      if (
        !tableConfigured ||
        document.type === 'RECEIPT' ||
        tableColValues.activeChannels.length === 0
      ) {
        return null;
      }
      const sliceLines = document.data.lines.slice(lineStartIdx, lineEndIdx);
      if (sliceLines.length === 0) return null;

      const pageFirstRowBaseYMm = roundMm(pageTableTopYMm + tableHeaderHeightMm);
      const page1FirstRowBaseYMm = roundMm(tableStartYMm + tableHeaderHeightMm);
      const rowTopsMm: number[] = [];
      let cursorRowYMm = pageFirstRowBaseYMm;
      for (let s = 0; s < sliceLines.length; s++) {
        rowTopsMm.push(roundMm(cursorRowYMm));
        cursorRowYMm += lineHeightsMm[lineStartIdx + s] ?? 7;
      }

      return tableColValues.activeChannels.map((channel) => {
        const el = channel.geometry;
        const firstRowYMm = resolveIndependentColumnRowYMm({
          channelYMm: el.yMm,
          isFirstPage,
          rowTopMm: pageFirstRowBaseYMm,
          pageFirstRowBaseYMm,
          page1FirstRowBaseYMm,
        });
        const totalStackHeightMm = roundMm(
          Math.max(
            el.heightMm,
            (rowTopsMm[rowTopsMm.length - 1] - pageFirstRowBaseYMm) + el.heightMm
          )
        );
        return (
          <div
            key={`${channel.key}-p${isFirstPage ? 1 : pageTableTopYMm}`}
            data-print-block={channel.key}
            data-table-column-values={channel.columnKey}
            data-x-mm={String(el.xMm)}
            data-y-mm={String(firstRowYMm)}
            data-width-mm={String(el.widthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(el.xMm)}
            data-saved-y-mm={String(el.yMm)}
            data-saved-width-mm={String(el.widthMm)}
            data-saved-height-mm={String(el.heightMm)}
            data-offset-x-mm={String(el.offsetXFromContentLeftMm)}
            data-offset-y-mm={String(roundMm(firstRowYMm - contentTopMm))}
            data-align={el.align}
            data-placement-status={isFirstPage ? 'exact' : 'overflow-continuation'}
            className="pointer-events-none"
            style={{
              ...buildAbsPosStyle(el.xMm, firstRowYMm, el.widthMm, totalStackHeightMm),
              ...elStyle(channel.key),
              zIndex: 15,
            }}
          >
            {sliceLines.map((line, sliceIdx) => {
              const globalIdx = lineStartIdx + sliceIdx;
              const deltaMm = roundMm(rowTopsMm[sliceIdx] - pageFirstRowBaseYMm);
              const val = resolveTableColumnDataText({
                columnKey: channel.columnKey,
                line,
                documentDateText: documentDateForColumn,
                formatAmount: fmt,
                serviceLayout: layout.serviceLayout,
              });
              return (
                <div
                  key={line.id || globalIdx}
                  data-column-value-key={channel.key}
                  data-row-index={String(globalIdx)}
                  data-row-y-mm={String(roundMm(firstRowYMm + deltaMm))}
                  className="tabular-nums text-slate-900 overflow-hidden"
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: `${deltaMm}mm`,
                    width: '100%',
                    minHeight: `${el.heightMm}mm`,
                    boxSizing: 'border-box',
                    textAlign: el.typography.align,
                  }}
                >
                  <div>{val.primary}</div>
                  {val.secondary && (
                    <div className="text-[0.85em] text-slate-500 leading-tight">
                      {val.secondary}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        );
      });
    };

    const renderTotalsInner = () =>
      document.type !== 'RECEIPT' ? (
        <>
          <div className="flex justify-between gap-2 text-slate-600 font-normal">
            <BilingualText labelKey="subtotal" language={layout.language} inline />
            <span className="font-mono tabular-nums">{fmt(document.data.subtotal)}</span>
          </div>
          <div className="flex justify-between gap-2 text-slate-600 font-normal">
            <BilingualText labelKey="totalDiscount" language={layout.language} inline />
            <span className="font-mono tabular-nums">-{fmt(document.data.discountTotal)}</span>
          </div>
          {layout.showTaxBreakdown && (
            <div className="flex justify-between gap-2 text-slate-600 font-normal">
              <BilingualText labelKey="totalTax" language={layout.language} inline />
              <span className="font-mono tabular-nums">{fmt(document.data.taxTotal)}</span>
            </div>
          )}
          <div className="flex justify-between gap-2 font-bold text-[1.12em] text-slate-900 border-t border-slate-300 pt-1.5">
            <BilingualText labelKey="grandTotal" language={layout.language} inline />
            <span className="font-mono tabular-nums">{fmt(document.data.total)}</span>
          </div>
          {document.type === 'INVOICE' && (
            <>
              <div className="flex justify-between gap-2 text-slate-600 font-normal pt-0.5">
                <BilingualText labelKey="amountPaid" language={layout.language} inline />
                <span className="font-mono tabular-nums">{fmt(document.data.amountPaid)}</span>
              </div>
              <div className="flex justify-between gap-2 font-bold text-slate-900 border-t border-slate-200 pt-1">
                <BilingualText labelKey="balanceDue" language={layout.language} inline />
                <span className="font-mono tabular-nums">{fmt(document.data.balanceDue)}</span>
              </div>
            </>
          )}
        </>
      ) : (
        <>
          <div className="flex justify-between gap-2 text-slate-600 font-normal">
            <BilingualText labelKey="amountReceived" language={layout.language} inline />
            <span className="font-mono tabular-nums">{fmt(document.data.amount)}</span>
          </div>
          <div className="flex justify-between gap-2 text-slate-600 font-normal">
            <BilingualText labelKey="allocatedTotal" language={layout.language} inline />
            <span className="font-mono tabular-nums">{fmt(document.data.allocatedTotal)}</span>
          </div>
          <div className="flex justify-between gap-2 font-bold text-slate-900 border-t border-slate-300 pt-1.5">
            <BilingualText labelKey="unallocatedCredit" language={layout.language} inline />
            <span className="font-mono tabular-nums">{fmt(document.data.unallocatedAmount)}</span>
          </div>
        </>
      );

    const renderBankInner = () =>
      bankDetailsBlock ? (
        <>
          <div className="font-bold uppercase tracking-wider text-[0.9em] text-slate-600 mb-1">
            {bankDetailsBlock.heading}
          </div>
          {bankDetailsBlock.rows.map((row) => (
            <div key={row.key}>
              <span className="text-slate-500">{row.label}:</span>{' '}
              <span
                className={`${row.mono ? 'font-mono' : ''} ${
                  row.key === 'bankName' ? 'font-semibold' : ''
                } text-slate-900 break-all`}
              >
                {row.value}
              </span>
            </div>
          ))}
        </>
      ) : null;

    const renderPostTableBlock = (
      key: VisualElementKey,
      overridePlacement?: {
        xMm: number;
        yMm: number;
        widthMm: number;
        heightMm: number;
        placementStatus: string;
        savedXMm: number;
        savedYMm: number;
        savedWidthMm: number;
        savedHeightMm: number;
        termsOverrideText?: string | null;
        notesOverrideText?: string | null;
      }
    ) => {
      const placed = placedByKey.get(key);
      if (!placed && !overridePlacement) return null;
      const el = els[key];
      const activeXMm = overridePlacement ? overridePlacement.xMm : placed!.placedXMm;
      const activeYMm = overridePlacement ? overridePlacement.yMm : placed!.placedYMm;
      const activeWidthMm = overridePlacement ? overridePlacement.widthMm : placed!.placedWidthMm;
      const activeStatus = overridePlacement
        ? overridePlacement.placementStatus
        : placed!.placementStatus;
      const savedXMm = overridePlacement ? overridePlacement.savedXMm : placed!.savedXMm;
      const savedYMm = overridePlacement ? overridePlacement.savedYMm : placed!.savedYMm;
      const savedWidthMm = overridePlacement ? overridePlacement.savedWidthMm : placed!.savedWidthMm;
      const savedHeightMm = overridePlacement ? overridePlacement.savedHeightMm : el.heightMm;
      const placedOffsetXMm = roundMm(activeXMm - contentLeftMm);
      const placedOffsetYMm = roundMm(activeYMm - contentTopMm);

      if (key === 'financialTotals') {
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, activeWidthMm, el.heightMm);
        return (
          <div
            key={`financialTotals-${activeYMm}`}
            data-print-block="financialTotals"
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(activeWidthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(savedWidthMm)}
            data-saved-height-mm={String(savedHeightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={el.align}
            data-placement-status={activeStatus}
            className="print-avoid-break border border-slate-200 rounded-md p-2.5 space-y-1 box-border"
            style={{
              ...posStyle,
              ...elStyle('financialTotals'),
            }}
          >
            {renderTotalsInner()}
          </div>
        );
      }

      if (key === 'bankDetails' && bankDetailsBlock) {
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, activeWidthMm, bankGeo.heightMm);
        return (
          <div
            key={`bankDetails-${activeYMm}`}
            data-print-block="bankDetails"
            data-placement-zone={bankGeo.placementZone}
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(activeWidthMm)}
            data-height-mm={String(bankGeo.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(savedWidthMm)}
            data-saved-height-mm={String(bankGeo.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={bankGeo.align}
            data-placement-status={activeStatus}
            className="print-avoid-break border border-slate-200 rounded-md p-2.5 text-[10.5px] space-y-0.5 bg-slate-50/40 break-words"
            style={{
              ...posStyle,
              ...elStyle('bankDetails'),
            }}
          >
            {renderBankInner()}
          </div>
        );
      }

      if (key === 'termsAndConditions' && showTermsOrNotes) {
        const activeNotes =
          overridePlacement && overridePlacement.notesOverrideText !== undefined
            ? overridePlacement.notesOverrideText
            : notesText;
        const activeTerms =
          overridePlacement && overridePlacement.termsOverrideText !== undefined
            ? overridePlacement.termsOverrideText
            : showTermsBlock
            ? termsText
            : null;
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, activeWidthMm, el.heightMm);
        return (
          <div
            key={`termsAndConditions-${activeYMm}`}
            data-print-block="termsAndConditions"
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(activeWidthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(savedWidthMm)}
            data-saved-height-mm={String(el.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={el.align}
            data-placement-status={activeStatus}
            className="print-avoid-break border-t border-slate-200 pt-2 space-y-1.5 text-slate-700"
            style={{
              ...posStyle,
              ...elStyle('termsAndConditions'),
            }}
          >
            {activeNotes && (
              <div>
                <div className="font-bold uppercase text-[0.88em] tracking-wider text-slate-500">
                  <BilingualText labelKey="notes" language={layout.language} inline />
                </div>
                <div className="whitespace-pre-line mt-0.5">{activeNotes}</div>
              </div>
            )}
            {activeTerms && (
              <div>
                <div className="font-bold uppercase text-[0.88em] tracking-wider text-slate-500">
                  <BilingualText labelKey="termsAndConditions" language={layout.language} inline />
                </div>
                <div className="whitespace-pre-line mt-0.5">{activeTerms}</div>
              </div>
            )}
          </div>
        );
      }

      if (key === 'paymentQr' && showPaymentQrOnSheet) {
        const imgAlignClass =
          qrGeo.align === 'left'
            ? 'mr-auto'
            : qrGeo.align === 'right'
            ? 'ml-auto'
            : 'mx-auto';
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, qrGeo.widthMm, qrGeo.heightMm);
        return (
          <div
            key={`paymentQr-${activeYMm}`}
            data-print-block="paymentQr"
            data-placement-zone={qrGeo.placementZone}
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-qr-width-mm={String(qrGeo.widthMm)}
            data-qr-height-mm={String(qrGeo.heightMm)}
            data-width-mm={String(qrGeo.widthMm)}
            data-height-mm={String(qrGeo.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(qrGeo.widthMm)}
            data-saved-height-mm={String(qrGeo.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={qrGeo.align}
            data-lock-aspect-ratio={String(qrGeo.lockAspectRatio)}
            data-placement-status={activeStatus}
            className="print-avoid-break border border-slate-200 rounded-md p-1 bg-white shrink-0 flex flex-col overflow-hidden"
            style={{
              ...posStyle,
              height: `${roundMm(qrGeo.heightMm)}mm`,
              textAlign: qrGeo.align,
            }}
          >
            <img
              src={resolvedPaymentQrUrl}
              alt={paymentQrLabel || 'UPI Payment QR Code'}
              className={`${qrGeo.lockAspectRatio ? 'object-contain' : 'object-fill'} ${imgAlignClass} flex-1 min-h-0 max-w-full w-full`}
            />
            {paymentQrLabel && (
              <div className="text-[9px] font-semibold text-slate-700 mt-0.5 leading-tight truncate shrink-0">
                {paymentQrLabel}
              </div>
            )}
          </div>
        );
      }

      if (key === 'seal' && showSealBox) {
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, el.widthMm, el.heightMm);
        return (
          <div
            key={`seal-${activeYMm}`}
            data-print-block="seal"
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(el.widthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(el.widthMm)}
            data-saved-height-mm={String(el.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={el.align}
            data-lock-aspect-ratio={String(el.lockAspectRatio)}
            data-placement-status={activeStatus}
            className={`print-avoid-break flex items-center ${flexJustifyForAlign(el.align)}`}
            style={posStyle}
          >
            <img
              src={resolvedSealUrl}
              alt="Company Seal"
              className={`${el.lockAspectRatio ? 'object-contain' : 'object-fill'} opacity-90`}
              style={{
                width: `${el.widthMm}mm`,
                height: `${el.heightMm}mm`,
              }}
            />
          </div>
        );
      }

      if (key === 'signature' && showSignatureBox) {
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, el.widthMm, el.heightMm);
        return (
          <div
            key={`signature-${activeYMm}`}
            data-print-block="signature"
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(el.widthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(el.widthMm)}
            data-saved-height-mm={String(el.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={el.align}
            data-lock-aspect-ratio={String(el.lockAspectRatio)}
            data-placement-status={activeStatus}
            className={`print-avoid-break flex items-end ${flexJustifyForAlign(el.align)}`}
            style={posStyle}
          >
            <img
              src={resolvedSignatureUrl}
              alt="Authorized Signature"
              className={el.lockAspectRatio ? 'object-contain' : 'object-fill'}
              style={{
                width: `${el.widthMm}mm`,
                height: `${el.heightMm}mm`,
              }}
            />
          </div>
        );
      }

      if (key === 'signatoryLabels' && showSignatoryLabelsBox) {
        const posStyle = buildAbsPosStyle(activeXMm, activeYMm, activeWidthMm, el.heightMm);
        return (
          <div
            key={`signatoryLabels-${activeYMm}`}
            data-print-block="signatoryLabels"
            data-x-mm={String(activeXMm)}
            data-y-mm={String(activeYMm)}
            data-width-mm={String(activeWidthMm)}
            data-height-mm={String(el.heightMm)}
            data-saved-x-mm={String(savedXMm)}
            data-saved-y-mm={String(savedYMm)}
            data-saved-width-mm={String(savedWidthMm)}
            data-saved-height-mm={String(el.heightMm)}
            data-offset-x-mm={String(placedOffsetXMm)}
            data-offset-y-mm={String(placedOffsetYMm)}
            data-align={el.align}
            data-placement-status={activeStatus}
            className="print-avoid-break"
            style={{
              ...posStyle,
              ...elStyle('signatoryLabels'),
            }}
          >
            <div className="border-t border-slate-400 pt-1 text-slate-800">
              {resolvedSignatoryName || (
                <span>
                  {layout.signatureLabel ||
                    getDocumentLabel('authorizedSignature', layout.language).primary}
                </span>
              )}
            </div>
            {layout.language !== 'EN' && (
              <div className="font-kannada text-[0.88em] font-normal text-slate-500">
                {getDocumentLabel('authorizedSignature', layout.language).secondary ||
                  getDocumentLabel('authorizedSignature', layout.language).primary}
              </div>
            )}
            {resolvedSignatoryTitle && (
              <div className="text-[0.88em] font-normal text-slate-500">
                {resolvedSignatoryTitle}
              </div>
            )}
          </div>
        );
      }

      return null;
    };

    const unconfiguredElementsAttr = docVisualGeo.validation.unconfiguredElements.join(',');
    const outOfPageElementsAttr = docVisualGeo.validation.outOfPageElements
      .map((entry) => entry.key)
      .join(',');
    const overlappingPairsAttr = docVisualGeo.validation.overlappingPairs
      .map((pair) => `${pair.a}:${pair.b}`)
      .join(',');

    const renderFooterAtAbsolutePos = (pageNumber?: number, totalPages?: number) => {
      if (!showFooterBox) return null;
      return (
        <div
          key={`footer-p-${pageNumber ?? 1}`}
          data-print-block="footer"
          data-x-mm={String(els.footer.xMm)}
          data-y-mm={String(els.footer.yMm)}
          data-width-mm={String(els.footer.widthMm)}
          data-height-mm={String(els.footer.heightMm)}
          data-saved-x-mm={String(els.footer.xMm)}
          data-saved-y-mm={String(els.footer.yMm)}
          data-saved-width-mm={String(els.footer.widthMm)}
          data-saved-height-mm={String(els.footer.heightMm)}
          data-offset-x-mm={String(els.footer.offsetXFromContentLeftMm)}
          data-offset-y-mm={String(els.footer.offsetYFromContentTopMm)}
          data-align={els.footer.align}
          data-placement-status="exact"
          className={`print-avoid-break border-t border-slate-200 pt-1.5 flex flex-wrap items-center gap-2 text-slate-500 ${
            els.footer.align === 'center'
              ? 'justify-center text-center'
              : els.footer.align === 'right'
              ? 'justify-end text-right'
              : 'justify-between text-left'
          }`}
          style={{
            ...buildAbsPosStyle(
              els.footer.xMm,
              els.footer.yMm,
              els.footer.widthMm,
              els.footer.heightMm
            ),
            ...elStyle('footer'),
          }}
        >
          <span>{layout.footerText}</span>
          <span className="flex items-center gap-2 font-mono">
            {layout.showPrintedTimestamp && (
              <span>
                <BilingualText labelKey="generatedOn" language={layout.language} inline />:{' '}
                {printedAtLabel} ({timezone})
              </span>
            )}
            {totalPages && totalPages > 1 && (
              <span>
                Page {pageNumber} of {totalPages}
              </span>
            )}
          </span>
        </div>
      );
    };

    if (!isMultiPage) {
      // Order post-table items strictly by ascending placed Y so DOM order mirrors visual top-to-bottom order
      const orderedPostEntries: Array<{ yMm: number; node: React.ReactNode }> = [];
      const sortedPostBlocks = [...reconciledPostBlocks].sort((a, b) =>
        a.placedYMm !== b.placedYMm ? a.placedYMm - b.placedYMm : a.placedXMm - b.placedXMm
      );
      for (const block of sortedPostBlocks) {
        const rendered = renderPostTableBlock(block.key);
        if (rendered) {
          orderedPostEntries.push({ yMm: block.placedYMm, node: rendered });
        }
      }
      orderedPostEntries.sort((a, b) => a.yMm - b.yMm);

      return (
        <div
          data-visual-layout-mode="single-page"
          data-page-count="1"
          data-placement-mode={anyFallbackShifted ? 'adjusted-page-1' : postPlacement.placementMode}
          data-exact-saved-layout={String(postPlacement.isExactSavedLayout && !anyFallbackShifted)}
          data-page1-overflow="false"
          data-overflow-reason={postPlacement.diagnostics.overflowReason}
          data-unconfigured-elements={unconfiguredElementsAttr}
          data-out-of-page-elements={outOfPageElementsAttr}
          data-overlapping-pairs={overlappingPairsAttr}
          data-paper-width-mm={String(docVisualGeo.paperWidthMm)}
          data-paper-height-mm={String(docVisualGeo.paperHeightMm)}
          data-content-width-mm={String(contentWidthMm)}
          data-content-height-mm={String(contentHeightMm)}
          data-visual-page="1"
          className="relative"
          style={{
            width: `${contentWidthMm}mm`,
            minHeight: `${contentHeightMm}mm`,
            boxSizing: 'border-box',
          }}
        >
          {renderHeaderElements()}

          {/* 8. Service / Line Items Table or Receipt Table */}
          {shouldRenderVisualTableOrReceipt && (
            <div
              data-print-block="tableHeadings"
              data-x-mm={String(effectiveTableXMm)}
              data-y-mm={String(effectiveTableYMm)}
              data-width-mm={String(effectiveTableWidthMm)}
              data-height-mm={String(effectiveTableHeightMm)}
              data-saved-x-mm={String(effectiveTableXMm)}
              data-saved-y-mm={String(effectiveTableYMm)}
              data-saved-width-mm={String(effectiveTableWidthMm)}
              data-offset-x-mm={String(effectiveTableOffsetXMm)}
              data-offset-y-mm={String(tableStartOffsetYMm)}
              data-align={tableGeo.align}
              data-placement-status={tableConfigured ? 'exact' : 'fallback'}
              style={{
                position: 'absolute',
                left: `${effectiveTableOffsetXMm}mm`,
                top: `${tableStartOffsetYMm}mm`,
                width: `${effectiveTableWidthMm}mm`,
                boxSizing: 'border-box',
              }}
            >
              {renderItemsTableContent()}
            </div>
          )}

          {renderIndependentTableColumnValues(0, undefined, tableStartYMm, true)}

          {/* 9-15. Post-table Visual Elements */}
          {orderedPostEntries.map((entry) => entry.node)}

          {/* 16. Footer */}
          {renderFooterAtAbsolutePos(1, 1)}
        </div>
      );
    }

    // =========================================================================
    // MULTI-PAGE VISUAL PAGINATION:
    // - Page 1 preserves exact page-origin absolute Designer coordinates for ALL
    //   visible header elements, tableHeadings start, and Footer.
    // - Page 2+ uses discrete page-origin visual sheets with safe continuation
    //   coordinates (never reuses raw Page-1 yMm, never uses flowWrapperStyle,
    //   never overlaps the Footer).
    // =========================================================================
    interface VisualPrintPage {
      pageNumber: number;
      lineSlice?: { start: number; end: number; tableTopYMm: number };
      includeReceiptTable?: boolean;
      cursorYMm: number;
      postNodes: React.ReactNode[];
    }

    const pages: VisualPrintPage[] = [
      {
        pageNumber: 1,
        cursorYMm: tableStartYMm,
        postNodes: [],
      },
    ];
    let currentPage = pages[0];

    const startNextVisualPage = (): VisualPrintPage => {
      const next: VisualPrintPage = {
        pageNumber: pages.length + 1,
        cursorYMm: continuationTopYMm,
        postNodes: [],
      };
      pages.push(next);
      currentPage = next;
      return next;
    };

    // 1. Paginate line items cleanly above page1BottomLimitMm
    if (document.type !== 'RECEIPT') {
      const totalLines = document.data.lines.length;
      if (totalLines > 0) {
        let idx = 0;
        while (idx < totalLines) {
          const tableStartForPage = currentPage.cursorYMm;
          const availForTable = page1BottomLimitMm - tableStartForPage;
          if (availForTable < tableHeaderHeightMm + lineHeightsMm[idx] && currentPage.pageNumber === 1 && tableStartForPage > contentTopMm + 16) {
            startNextVisualPage();
            continue;
          }
          let usedMm = tableHeaderHeightMm;
          const sliceStart = idx;
          while (idx < totalLines) {
            const nextH = lineHeightsMm[idx];
            if (idx > sliceStart && tableStartForPage + usedMm + nextH > page1BottomLimitMm) {
              break;
            }
            usedMm += nextH;
            idx += 1;
          }
          currentPage.lineSlice = {
            start: sliceStart,
            end: idx,
            tableTopYMm: tableStartForPage,
          };
          currentPage.cursorYMm = roundMm(Math.min(page1BottomLimitMm, tableStartForPage + usedMm + 3));
          if (idx < totalLines) {
            startNextVisualPage();
          }
        }
      } else {
        currentPage.lineSlice = { start: 0, end: 0, tableTopYMm: tableStartYMm };
        currentPage.cursorYMm = roundMm(tableStartYMm + Math.max(12, tableHeaderHeightMm));
      }
    } else {
      currentPage.includeReceiptTable = true;
      currentPage.cursorYMm = roundMm(Math.min(page1BottomLimitMm, tableStartYMm + estTableHeightMm + 3));
    }

    // 2. Place post-table blocks on continuation pages using clean continuation coordinates
    //    (NEVER reuses raw Page-1 yMm on Page 2+, NEVER overflows Footer)
    const contBlocks = postPlacement.continuationBlocks;
    const maxContUsableHeightMm = Math.max(24, roundMm(page1BottomLimitMm - continuationTopYMm));

    // Group horizontal bands that share overlapping Y ranges in the Designer so side-by-side
    // elements (e.g. bankDetails + financialTotals, or seal + signature) stay aligned on Page 2+
    const handledKeys = new Set<VisualElementKey>();
    const contGroups: Array<{
      minSavedYMm: number;
      blocks: typeof contBlocks;
    }> = [];

    for (const block of contBlocks) {
      if (handledKeys.has(block.key)) continue;
      if (block.key === 'termsAndConditions' && block.savedHeightMm > maxContUsableHeightMm) {
        contGroups.push({ minSavedYMm: block.savedYMm, blocks: [block] });
        handledKeys.add(block.key);
        continue;
      }
      const group = [block];
      handledKeys.add(block.key);
      for (const other of contBlocks) {
        if (handledKeys.has(other.key)) continue;
        if (other.key === 'termsAndConditions' && other.savedHeightMm > maxContUsableHeightMm) {
          continue;
        }
        const overlapsBandY =
          other.savedYMm < block.savedYMm + block.savedHeightMm &&
          other.savedYMm + other.savedHeightMm > block.savedYMm;
        const distinctX =
          other.placedXMm + other.placedWidthMm <= block.placedXMm + 0.5 ||
          block.placedXMm + block.placedWidthMm <= other.placedXMm + 0.5;
        if (overlapsBandY && distinctX) {
          group.push(other);
          handledKeys.add(other.key);
        }
      }
      contGroups.push({
        minSavedYMm: Math.min(...group.map((g) => g.savedYMm)),
        blocks: group,
      });
    }
    contGroups.sort((a, b) => a.minSavedYMm - b.minSavedYMm);

    for (const group of contGroups) {
      // Special safe pagination for very long Terms & Conditions exceeding one page height
      if (
        group.blocks.length === 1 &&
        group.blocks[0].key === 'termsAndConditions' &&
        group.blocks[0].savedHeightMm > maxContUsableHeightMm
      ) {
        const tb = group.blocks[0];
        const rawParagraphs = (showTermsBlock && termsText ? termsText : '').split('\n');
        let pendingNotes: string | null = notesText || null;
        let paraIdx = 0;

        while (pendingNotes !== null || paraIdx < rawParagraphs.length) {
          const availH = page1BottomLimitMm - currentPage.cursorYMm;
          if (availH < 18 && currentPage.cursorYMm > continuationTopYMm) {
            startNextVisualPage();
          }
          const startY = currentPage.cursorYMm;
          let usedH = 0;
          let sliceNotes: string | null = null;
          if (pendingNotes) {
            const notesLinesCount = Math.max(
              1,
              pendingNotes
                .split('\n')
                .reduce(
                  (acc, p) => acc + Math.max(1, Math.ceil(Math.max(1, p.length) / termsCharsPerLine)),
                  0
                )
            );
            const notesH = 6 + notesLinesCount * 4.2;
            sliceNotes = pendingNotes;
            pendingNotes = null;
            usedH += notesH;
          }
          const pageParas: string[] = [];
          while (paraIdx < rawParagraphs.length) {
            const p = rawParagraphs[paraIdx];
            const pLines = Math.max(1, Math.ceil(Math.max(1, p.length) / termsCharsPerLine));
            const pH = (pageParas.length === 0 ? 6 : 0) + pLines * 4.2;
            if (pageParas.length > 0 && startY + usedH + pH > page1BottomLimitMm) {
              break;
            }
            pageParas.push(p);
            usedH += pH;
            paraIdx += 1;
          }
          const sliceTerms = pageParas.length > 0 ? pageParas.join('\n') : null;
          const origTermsSavedY = savedYByKey.get('termsAndConditions') ?? tb.savedYMm;
          const termsPlacementStatus =
            currentPage.pageNumber > 1
              ? 'overflow-continuation'
              : Math.abs(startY - origTermsSavedY) > 0.05
              ? 'shifted-table-overlap'
              : 'exact';
          const node = renderPostTableBlock('termsAndConditions', {
            xMm: tb.placedXMm,
            yMm: startY,
            widthMm: tb.placedWidthMm,
            heightMm: Math.min(page1BottomLimitMm - startY, Math.max(els.termsAndConditions.heightMm, usedH)),
            placementStatus: termsPlacementStatus,
            savedXMm: tb.savedXMm,
            savedYMm: origTermsSavedY,
            savedWidthMm: tb.savedWidthMm,
            savedHeightMm: tb.savedHeightMm,
            notesOverrideText: sliceNotes,
            termsOverrideText: sliceTerms,
          });
          if (node) currentPage.postNodes.push(node);
          currentPage.cursorYMm = roundMm(Math.min(page1BottomLimitMm, startY + usedH + 3));
          if (paraIdx < rawParagraphs.length) {
            startNextVisualPage();
          }
        }
        continue;
      }

      const groupMinY = Math.min(...group.blocks.map((b) => b.savedYMm));
      const groupSpanH = Math.max(
        ...group.blocks.map((b) => b.savedYMm - groupMinY + b.savedHeightMm)
      );
      if (
        currentPage.cursorYMm + groupSpanH > page1BottomLimitMm &&
        (currentPage.pageNumber === 1 || currentPage.cursorYMm > continuationTopYMm)
      ) {
        startNextVisualPage();
      }
      const baseContY = currentPage.cursorYMm;

      for (const b of group.blocks) {
        const relY = Math.max(0, roundMm(b.savedYMm - groupMinY));
        const placedContY = roundMm(
          Math.min(page1BottomLimitMm - b.savedHeightMm, baseContY + relY)
        );
        const safeContY = Math.max(continuationTopYMm, placedContY);
        const origSavedY = savedYByKey.get(b.key) ?? b.savedYMm;
        const blockPlacementStatus =
          currentPage.pageNumber > 1
            ? 'overflow-continuation'
            : Math.abs(safeContY - origSavedY) > 0.05
            ? 'shifted-table-overlap'
            : 'exact';
        const node = renderPostTableBlock(b.key, {
          xMm: b.placedXMm,
          yMm: safeContY,
          widthMm: b.placedWidthMm,
          heightMm: b.savedHeightMm,
          placementStatus: blockPlacementStatus,
          savedXMm: b.savedXMm,
          savedYMm: origSavedY,
          savedWidthMm: b.savedWidthMm,
          savedHeightMm: b.savedHeightMm,
        });
        if (node) currentPage.postNodes.push(node);
      }
      currentPage.cursorYMm = roundMm(Math.min(page1BottomLimitMm, baseContY + groupSpanH + 3));
    }

    const totalPages = pages.length;
    const hasContinuationPages = totalPages > 1;

    return (
      <div
        data-visual-layout-mode={hasContinuationPages ? 'multi-page' : 'single-page'}
        data-page-count={String(totalPages)}
        data-placement-mode={
          hasContinuationPages
            ? postPlacement.placementMode
            : anyFallbackShifted
            ? 'adjusted-page-1'
            : 'exact'
        }
        data-exact-saved-layout={String(
          !hasContinuationPages && !anyFallbackShifted && postPlacement.isExactSavedLayout
        )}
        data-page1-overflow={String(hasContinuationPages)}
        data-overflow-reason={
          hasContinuationPages ? postPlacement.diagnostics.overflowReason : 'none'
        }
        data-unconfigured-elements={unconfiguredElementsAttr}
        data-out-of-page-elements={outOfPageElementsAttr}
        data-overlapping-pairs={overlappingPairsAttr}
        data-paper-width-mm={String(docVisualGeo.paperWidthMm)}
        data-paper-height-mm={String(docVisualGeo.paperHeightMm)}
        data-content-width-mm={String(contentWidthMm)}
        data-content-height-mm={String(contentHeightMm)}
        style={{
          width: `${contentWidthMm}mm`,
          boxSizing: 'border-box',
        }}
      >
        {pages.map((pg) => {
          const isPage1 = pg.pageNumber === 1;
          return (
            <div
              key={`visual-page-${pg.pageNumber}`}
              data-visual-page={String(pg.pageNumber)}
              className="relative"
              style={{
                width: `${contentWidthMm}mm`,
                minHeight: `${contentHeightMm}mm`,
                boxSizing: 'border-box',
                ...(isPage1
                  ? {}
                  : {
                      breakBefore: 'page',
                      pageBreakBefore: 'always',
                      marginTop: '6mm',
                    }),
              }}
            >
              {isPage1 ? (
                renderHeaderElements()
              ) : (
                <div
                  data-continuation-header={String(pg.pageNumber)}
                  className="flex items-center justify-between text-[9px] text-slate-500 border-b border-slate-200 pb-0.5"
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    width: `${contentWidthMm}mm`,
                    boxSizing: 'border-box',
                  }}
                >
                  <span className="font-semibold text-slate-700">
                    {companyName} — {docNumber || 'DRAFT PREVIEW'}
                  </span>
                  <span className="font-mono">
                    Page {pg.pageNumber} of {totalPages}
                  </span>
                </div>
              )}

              {pg.lineSlice && (
                <div
                  data-print-block="tableHeadings"
                  data-x-mm={String(tableGeo.xMm)}
                  data-y-mm={String(pg.lineSlice.tableTopYMm)}
                  data-width-mm={String(tableGeo.widthMm)}
                  data-height-mm={String(tableGeo.heightMm)}
                  data-saved-x-mm={String(tableGeo.xMm)}
                  data-saved-y-mm={String(tableGeo.yMm)}
                  data-saved-width-mm={String(tableGeo.widthMm)}
                  data-offset-x-mm={String(tableGeo.offsetXFromContentLeftMm)}
                  data-offset-y-mm={String(roundMm(pg.lineSlice.tableTopYMm - contentTopMm))}
                  data-align={tableGeo.align}
                  data-placement-status={isPage1 ? 'exact' : 'overflow-continuation'}
                  style={{
                    position: 'absolute',
                    left: `${tableGeo.offsetXFromContentLeftMm}mm`,
                    top: `${roundMm(pg.lineSlice.tableTopYMm - contentTopMm)}mm`,
                    width: `${tableGeo.widthMm}mm`,
                    boxSizing: 'border-box',
                  }}
                >
                  {renderItemsTableContent(pg.lineSlice.start, pg.lineSlice.end)}
                </div>
              )}

              {pg.lineSlice &&
                renderIndependentTableColumnValues(
                  pg.lineSlice.start,
                  pg.lineSlice.end,
                  pg.lineSlice.tableTopYMm,
                  isPage1
                )}

              {pg.includeReceiptTable && (
                <div
                  data-print-block="tableHeadings"
                  data-x-mm={String(effectiveTableXMm)}
                  data-y-mm={String(effectiveTableYMm)}
                  data-width-mm={String(effectiveTableWidthMm)}
                  data-height-mm={String(effectiveTableHeightMm)}
                  data-saved-x-mm={String(effectiveTableXMm)}
                  data-saved-y-mm={String(effectiveTableYMm)}
                  data-saved-width-mm={String(effectiveTableWidthMm)}
                  data-offset-x-mm={String(effectiveTableOffsetXMm)}
                  data-offset-y-mm={String(tableStartOffsetYMm)}
                  data-align={tableGeo.align}
                  data-placement-status={tableConfigured ? 'exact' : 'fallback'}
                  style={{
                    position: 'absolute',
                    left: `${effectiveTableOffsetXMm}mm`,
                    top: `${tableStartOffsetYMm}mm`,
                    width: `${effectiveTableWidthMm}mm`,
                    boxSizing: 'border-box',
                  }}
                >
                  {renderItemsTableContent()}
                </div>
              )}

              {pg.postNodes}

              {renderFooterAtAbsolutePos(pg.pageNumber, totalPages)}
            </div>
          );
        })}
      </div>
    );
  };

  const renderSheet = (forPrintPortal = false) => (
    <div
      className="print-document-sheet font-print-document bg-white text-slate-900 shadow-xl border border-slate-200 mx-auto"
      style={
        forPrintPortal
          ? {
              width: '100%',
              padding: 0,
            }
          : {
              width: useVisual ? `${sheetWidthMm}mm` : embedded ? '100%' : `${sheetWidthMm}mm`,
              maxWidth: `${sheetWidthMm}mm`,
              minHeight: embedded && !useVisual ? undefined : `${sheetMinHeightMm}mm`,
              padding:
                embedded && !useVisual
                  ? `${Math.max(12, layout.margins.topMm * 1.3)}px ${Math.max(14, layout.margins.rightMm * 1.3)}px`
                  : `${layout.margins.topMm}mm ${layout.margins.rightMm}mm ${layout.margins.bottomMm}mm ${layout.margins.leftMm}mm`,
              boxSizing: 'border-box',
            }
      }
    >
      {useVisual ? (
        renderVisualSheetBody()
      ) : (
        <>
      {/* Optional Custom Header Text / VOID Top Strip */}
      {(layout.headerText || activeVoidNotice) && (
        <div
          data-testid={
            voidReceiptNotice
              ? 'void-receipt-top-strip'
              : voidInvoiceNotice
              ? 'void-invoice-top-strip'
              : undefined
          }
          className={`text-[9.5px] border-b pb-1 mb-2.5 flex items-center justify-between ${
            activeVoidNotice
              ? 'text-rose-700 font-bold border-rose-300'
              : 'text-slate-500 border-slate-200'
          }`}
        >
          <span>
            {[
              layout.headerText || null,
              voidReceiptNotice ? 'VOID RECEIPT' : voidInvoiceNotice ? 'VOID INVOICE' : null,
            ]
              .filter(Boolean)
              .join('  |  ')}
          </span>
          {!copyLabelBadgeText && (
            <span className="uppercase tracking-wider font-medium">
              {getDocumentLabel('originalForRecipient', layout.language).primary}
            </span>
          )}
        </div>
      )}

      {/* Header: Company Branding + Document Title */}
      <div
        className={`print-avoid-break flex flex-wrap gap-3 border-b-2 border-slate-900 pb-3 mb-4 ${
          layout.titlePlacement === 'center'
            ? 'flex-col items-center text-center'
            : layout.titlePlacement === 'right'
            ? 'flex-row-reverse justify-between items-start'
            : 'justify-between items-start'
        }`}
      >
        {/* Company Info Block */}
        <div
          className="space-y-0.5"
          style={{
            maxWidth: useVisual ? `${Math.max(visualElements.companyHeader.widthMm, visualElements.companyName.widthMm)}mm` : '24rem',
          }}
        >
          {layout.showLogo && (!useVisual || visualElements.logo.visible) && resolvedLogoUrl && (
            <div
              className={`flex ${
                (useVisual ? visualElements.logo.align : layout.logoPosition) === 'center'
                  ? 'justify-center'
                  : (useVisual ? visualElements.logo.align : layout.logoPosition) === 'right'
                  ? 'justify-end'
                  : 'justify-start'
              }`}
              style={{
                marginBottom: `${visualElements.logo.spacingMm || 2.5}mm`,
              }}
            >
              <img
                src={resolvedLogoUrl}
                alt={companyName}
                className={useVisual ? 'object-contain' : `${logoSizeClass} w-auto object-contain`}
                style={
                  useVisual
                    ? {
                        width: `${visualElements.logo.widthMm}mm`,
                        height: `${visualElements.logo.heightMm}mm`,
                      }
                    : undefined
                }
              />
            </div>
          )}

          {(!useVisual || visualElements.companyName.visible) && layout.showCompanyName && (
            <div style={{ marginBottom: `${visualElements.companyName.spacingMm || 1}mm` }}>
              <div className="text-slate-900" style={elStyle('companyName')}>
                {companyName}
              </div>
              {effectiveProfile?.legalName && effectiveProfile.legalName !== companyName && (
                <div className="text-[10.5px] text-slate-600">{effectiveProfile.legalName}</div>
              )}
            </div>
          )}

          {(!useVisual || visualElements.companyHeader.visible) && (
            <div
              style={{
                ...elStyle('companyHeader'),
                marginBottom: `${visualElements.companyHeader.spacingMm || 2}mm`,
              }}
              className="text-slate-600"
            >
              {layout.showCompanyContact && (
                <div className="space-y-0.5">
                  {companyAddressLines.map((line, index) => (
                    <div key={`${line}-${index}`}>{line}</div>
                  ))}
                  {companyContactParts.length > 0 && (
                    <div
                      className={`flex flex-wrap gap-x-2.5 gap-y-0.5 ${
                        visualElements.companyHeader.align === 'center'
                          ? 'justify-center'
                          : visualElements.companyHeader.align === 'right'
                          ? 'justify-end'
                          : 'justify-start'
                      }`}
                    >
                      {companyContactParts.map((part, idx) => (
                        <span key={`${part}-${idx}`}>{part}</span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {layout.showCompanyTaxId && resolvedCompanyTaxId && (
                <div className="text-slate-700 font-medium mt-0.5">
                  <BilingualText labelKey="taxId" language={layout.language} inline />:{' '}
                  <span className="font-mono">{resolvedCompanyTaxId}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Document Title & Document Number */}
        <div
          style={{
            maxWidth: useVisual ? `${visualElements.documentTitle.widthMm}mm` : undefined,
          }}
        >
          {copyLabelBadgeText && (
            <div className="mb-1 flex justify-end">
              <span className="inline-block px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider border border-slate-400 text-slate-700 rounded bg-slate-50">
                {copyLabelBadgeText}
              </span>
            </div>
          )}

          {(!useVisual || visualElements.documentTitle.visible) && (
            <div
              style={{
                ...elStyle('documentTitle'),
                marginBottom: `${visualElements.documentTitle.spacingMm || 1.5}mm`,
              }}
            >
              <h1 className="uppercase text-slate-900" style={elStyle('documentTitle')}>
                {documentSpecificTitle || effectiveCustomTitle || defaultTitleEntry.primary}
              </h1>
              {defaultTitleEntry.secondary && !documentSpecificTitle && !effectiveCustomTitle && (
                <div className="font-kannada text-xs font-semibold text-slate-700">
                  {defaultTitleEntry.secondary}
                </div>
              )}
            </div>
          )}

          {(!useVisual || visualElements.documentNumber.visible) && (
            <>
              {layout.numberPlacement === 'header-right' && (
                <div
                  className="mt-1.5 inline-block bg-slate-100 border border-slate-300 rounded px-2.5 py-1"
                  style={elStyle('documentNumber')}
                >
                  <div className="text-[9px] uppercase tracking-wider text-slate-500">
                    <BilingualText labelKey={docNumberLabelKey} language={layout.language} inline />
                  </div>
                  <div className="font-mono font-bold text-slate-900">{docNumber}</div>
                </div>
              )}

              {layout.numberPlacement === 'below-title' && (
                <div className="mt-1 font-bold text-slate-800" style={elStyle('documentNumber')}>
                  <BilingualText labelKey={docNumberLabelKey} language={layout.language} inline />:{' '}
                  {docNumber}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Party Details & Document Metadata Grid */}
      <div className="print-avoid-break grid grid-cols-2 gap-4 mb-4">
        {/* Customer / Recipient Box */}
        {(!useVisual || visualElements.customerDetails.visible) ? (
          <div
            className="border border-slate-200 rounded-md p-2.5 bg-slate-50/50"
            style={elStyle('customerDetails')}
          >
            <div className="text-[9.5px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">
              <BilingualText
                labelKey={
                  docType === 'QUOTATION'
                    ? 'quotedFor'
                    : docType === 'INVOICE'
                    ? 'billedTo'
                    : 'receivedFrom'
                }
                language={layout.language}
                inline
              />
            </div>
            <div className="font-bold text-slate-900">{document.data.customerName}</div>

            {document.type !== 'RECEIPT' && (
              <div className="text-slate-600 mt-0.5 space-y-0.5">
                {layout.showCustomerAddress && document.data.customerAddress && (
                  <div>{document.data.customerAddress}</div>
                )}
                {layout.showCustomerContact &&
                  (document.data.customerEmail || document.data.customerPhone) && (
                    <div>
                      {[document.data.customerEmail, document.data.customerPhone]
                        .filter(Boolean)
                        .join(' • ')}
                    </div>
                  )}
                {layout.showCustomerTaxId && document.data.customerTaxId && (
                  <div className="font-mono text-slate-700">
                    <BilingualText labelKey="taxId" language={layout.language} inline />:{' '}
                    {document.data.customerTaxId}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div />
        )}

        {/* Document Metadata / Dates Box */}
        {(!useVisual || visualElements.dates.visible) ? (
          <div
            className="border border-slate-200 rounded-md p-2.5 space-y-1"
            style={elStyle('dates')}
          >
            {layout.numberPlacement === 'meta-grid' &&
              (!useVisual || visualElements.documentNumber.visible) && (
                <div className="flex justify-between gap-2" style={elStyle('documentNumber')}>
                  <span className="text-slate-500">
                    <BilingualText labelKey={docNumberLabelKey} language={layout.language} inline />:
                  </span>
                  <span className="font-mono font-bold text-slate-900">{docNumber}</span>
                </div>
              )}

            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="date" language={layout.language} inline />:
              </span>
              <span className="font-mono font-medium text-slate-900">
                {document.type === 'QUOTATION'
                  ? document.data.quotationDate
                  : document.type === 'INVOICE'
                  ? document.data.invoiceDate
                  : document.data.receiptDate}
              </span>
            </div>

            {document.type === 'QUOTATION' && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">
                  <BilingualText labelKey="validUntil" language={layout.language} inline />:
                </span>
                <span className="font-mono font-medium text-slate-900">
                  {document.data.validUntilDate}
                </span>
              </div>
            )}

            {document.type === 'INVOICE' && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">
                  <BilingualText labelKey="dueDate" language={layout.language} inline />:
                </span>
                <span className="font-mono font-medium text-slate-900">{document.data.dueDate}</span>
              </div>
            )}

            {document.type === 'RECEIPT' && (
              <>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">
                    <BilingualText labelKey="paymentMethod" language={layout.language} inline />:
                  </span>
                  <span className="font-medium text-slate-900">
                    {formatPaymentMethodLabel(document.data.paymentMethod)}
                  </span>
                </div>
                {document.data.referenceNumber && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-500">
                      <BilingualText labelKey="referenceNumber" language={layout.language} inline />:
                    </span>
                    <span className="font-mono text-slate-900">{document.data.referenceNumber}</span>
                  </div>
                )}
              </>
            )}

            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="currency" language={layout.language} inline />:
              </span>
              <span className="font-mono font-semibold text-slate-900">{documentCurrency}</span>
            </div>

            <div className="flex justify-between gap-2">
              <span className="text-slate-500">
                <BilingualText labelKey="status" language={layout.language} inline />:
              </span>
              <span
                className={
                  activeVoidNotice
                    ? 'font-bold uppercase text-rose-700'
                    : 'font-semibold uppercase text-slate-900'
                }
              >
                {document.data.status}
              </span>
            </div>
          </div>
        ) : (
          <div />
        )}
      </div>

      {/* Service / Line Items Table (Quotation & Invoice) */}
      {document.type !== 'RECEIPT' && (
        <div className="mb-4 space-y-3">
          {voidInvoiceNotice && (
            <div
              data-testid="void-invoice-banner"
              className="print-avoid-break border-2 border-rose-600 rounded-md p-3 bg-rose-50 text-rose-900 space-y-1"
            >
              <div className="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                {voidInvoiceNotice.bannerTitle}
              </div>
              <div className="text-[11px] text-rose-800">{voidInvoiceNotice.subtitle}</div>
              {voidInvoiceNotice.details.length > 0 && (
                <div className="pt-1 border-t border-rose-200 space-y-0.5 text-[11px]">
                  {voidInvoiceNotice.details.map((detail) => (
                    <div key={detail.label}>
                      <span className="font-semibold">{detail.label}:</span> {detail.value}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <table className="w-full border-collapse text-left">
            {(!useVisual || visualElements.tableHeadings.visible) && (
              <thead>
                <tr
                  className="bg-slate-900 text-white uppercase tracking-wider"
                  style={elStyle('tableHeadings')}
                >
                  <th className="py-1.5 px-2 w-9 text-left">
                    <BilingualText labelKey="serialNo" language={layout.language} />
                  </th>
                  <th className="py-1.5 px-2 text-left">
                    <BilingualText labelKey="serviceDescription" language={layout.language} />
                  </th>
                  <th className="py-1.5 px-2 text-right w-18">
                    <BilingualText labelKey="qtyHours" language={layout.language} />
                  </th>
                  <th className="py-1.5 px-2 text-right w-22">
                    <BilingualText labelKey="rate" language={layout.language} />
                  </th>
                  {layout.showDiscountColumn && (
                    <th className="py-1.5 px-2 text-right w-22">
                      <BilingualText labelKey="discount" language={layout.language} />
                    </th>
                  )}
                  {layout.showTaxColumn && (
                    <th className="py-1.5 px-2 text-right w-24">
                      <BilingualText labelKey="tax" language={layout.language} />
                    </th>
                  )}
                  <th className="py-1.5 px-2 text-right w-24">
                    <BilingualText labelKey="amount" language={layout.language} />
                  </th>
                </tr>
              </thead>
            )}
            <tbody className="divide-y divide-slate-200 text-[11px]">
              {document.data.lines.map((line, idx) => (
                <tr
                  key={line.id || idx}
                  className={idx % 2 === 1 ? 'bg-slate-50/60' : 'bg-white'}
                >
                  <td
                    className={`${
                      layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                    } px-2 font-mono text-slate-500 align-top`}
                  >
                    {line.lineNumber || idx + 1}
                  </td>
                  <td
                    className={`${
                      layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                    } px-2 text-slate-900 align-top`}
                  >
                    <div className="font-medium whitespace-pre-line">{line.itemDescription}</div>
                  </td>
                  <td
                    className={`${
                      layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                    } px-2 text-right font-mono tabular-nums text-slate-800 align-top`}
                  >
                    {Number(line.quantity).toFixed(2)}
                  </td>
                  <td
                    className={`${
                      layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                    } px-2 text-right font-mono tabular-nums text-slate-800 align-top`}
                  >
                    {fmt(line.unitPrice)}
                  </td>
                  {layout.showDiscountColumn && (
                    <td
                      className={`${
                        layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                      } px-2 text-right font-mono tabular-nums text-slate-700 align-top`}
                    >
                      {fmt(line.discountAmount)}
                    </td>
                  )}
                  {layout.showTaxColumn && (
                    <td
                      className={`${
                        layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                      } px-2 text-right font-mono tabular-nums text-slate-700 align-top`}
                    >
                      {layout.serviceLayout === 'detailed'
                        ? `${fmt(line.taxAmount)} (${Number(line.taxRate).toFixed(1)}%)`
                        : fmt(line.taxAmount)}
                    </td>
                  )}
                  <td
                    className={`${
                      layout.serviceLayout === 'compact' ? 'py-1' : 'py-2'
                    } px-2 text-right font-mono tabular-nums font-semibold text-slate-900 align-top`}
                  >
                    {fmt(line.lineTotal)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Receipt Allocations Table */}
      {document.type === 'RECEIPT' && (
        <div className="mb-4 space-y-3">
          {voidReceiptNotice && (
            <div
              data-testid="void-receipt-banner"
              className="print-avoid-break border-2 border-rose-600 rounded-md p-3 bg-rose-50 text-rose-900 space-y-1"
            >
              <div className="text-xs font-extrabold uppercase tracking-wider text-rose-800">
                {voidReceiptNotice.bannerTitle}
              </div>
              <div className="text-[11px] text-rose-800">{voidReceiptNotice.subtitle}</div>
              {voidReceiptNotice.details.length > 0 && (
                <div className="pt-1 border-t border-rose-200 space-y-0.5 text-[11px]">
                  {voidReceiptNotice.details.map((detail) => (
                    <div key={detail.label}>
                      <span className="font-semibold">{detail.label}:</span> {detail.value}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div
            className={`print-avoid-break rounded-md p-3 flex items-center justify-between border ${
              voidReceiptNotice
                ? 'border-rose-300 bg-rose-50/70'
                : 'border-slate-300 bg-slate-50'
            }`}
          >
            <div>
              <div
                className={`text-[11px] uppercase tracking-wider font-semibold ${
                  voidReceiptNotice ? 'text-rose-800' : 'text-slate-500'
                }`}
              >
                <BilingualText labelKey="amountReceived" language={layout.language} inline />
                {voidReceiptNotice ? ' (VOID)' : ''}
              </div>
              <div
                className={`text-xs mt-0.5 ${
                  voidReceiptNotice ? 'text-rose-700' : 'text-slate-600'
                }`}
              >
                {document.data.receivingLedgerName || 'Cash / Bank Account'}
              </div>
            </div>
            <div
              className={`text-lg font-mono font-bold tabular-nums ${
                voidReceiptNotice ? 'text-rose-800 line-through' : 'text-slate-900'
              }`}
            >
              {fmt(document.data.amount)}
            </div>
          </div>

          {Array.isArray(document.data.lines) &&
            (document.data.lines.length > 1 ||
              document.data.lines.some((l) => l.lineType !== 'CUSTOMER_RECEIVABLE')) && (
              <div data-testid="printable-receipt-ledger-lines">
                <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                  <BilingualText labelKey="ledgerAllocations" language={layout.language} inline />
                </div>
                <table className="w-full border-collapse text-left text-xs">
                  {(!useVisual || visualElements.tableHeadings.visible) && (
                    <thead>
                      <tr
                        className="bg-slate-900 text-white uppercase tracking-wider"
                        style={elStyle('tableHeadings')}
                      >
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="ledgerAccount" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="referenceNumber" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5">
                          <BilingualText labelKey="narration" language={layout.language} />
                        </th>
                        <th className="py-1.5 px-2.5 text-right">
                          <BilingualText labelKey="amount" language={layout.language} />
                        </th>
                      </tr>
                    </thead>
                  )}
                  <tbody className="divide-y divide-slate-200">
                    {document.data.lines.map((line) => (
                      <tr key={line.id || line.lineNumber}>
                        <td className="py-1.5 px-2.5 font-semibold text-slate-900">
                          {line.ledgerCode ? `[${line.ledgerCode}] ` : ''}
                          {line.ledgerName}
                        </td>
                        <td className="py-1.5 px-2.5 font-mono text-slate-600">
                          {line.referenceNumber || '—'}
                        </td>
                        <td className="py-1.5 px-2.5 text-slate-700">
                          {line.description || '—'}
                        </td>
                        <td className="py-1.5 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                          {fmt(line.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

          {document.data.allocations && document.data.allocations.length > 0 && (
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                <BilingualText labelKey="invoiceAllocations" language={layout.language} inline />
              </div>
              <table className="w-full border-collapse text-left text-xs">
                {(!useVisual || visualElements.tableHeadings.visible) && (
                  <thead>
                    <tr
                      className="bg-slate-900 text-white uppercase tracking-wider"
                      style={elStyle('tableHeadings')}
                    >
                      <th className="py-1.5 px-2.5">
                        <BilingualText labelKey="invoiceNumber" language={layout.language} />
                      </th>
                      <th className="py-1.5 px-2.5 text-right">
                        <BilingualText labelKey="grandTotal" language={layout.language} />
                      </th>
                      <th className="py-1.5 px-2.5 text-right">
                        <BilingualText labelKey="amountPaid" language={layout.language} />
                      </th>
                    </tr>
                  </thead>
                )}
                <tbody className="divide-y divide-slate-200">
                  {document.data.allocations.map((alloc) => (
                    <tr key={alloc.id}>
                      <td className="py-1.5 px-2.5 font-mono font-semibold text-slate-900">
                        {alloc.invoiceNumber}
                      </td>
                      <td className="py-1.5 px-2.5 text-right font-mono tabular-nums text-slate-700">
                        {fmt(alloc.invoiceTotal)}
                      </td>
                      <td className="py-1.5 px-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {fmt(alloc.allocatedAmount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Totals Summary + Bank Details + Payment QR + Signature (consistent with Designer mm geometry) */}
      {(() => {
        const paperDimsMm = getEffectivePaperDimensionsMm(layout.paperSize, layout.orientation);
        const contentWidthMm = Math.max(
          40,
          paperDimsMm.widthMm - layout.margins.leftMm - layout.margins.rightMm
        );
        const showTotalsBox =
          layout.showTotalsSummary && (!useVisual || visualElements.financialTotals.visible);
        const showBankBesideTotals = Boolean(
          canDisplayBankDetails && bankDetailsBlock && bankGeo.placementZone === 'beside-totals'
        );

        // Constrain side-by-side row budgets strictly inside printable width across A4, A5 & Letter
        const totalsRowGapMm = 4;
        const totalsReserveMm = showTotalsBox
          ? Math.round(Math.min(84, contentWidthMm * 0.44) * 10) / 10
          : 0;
        const maxBankBesideRowMm = showTotalsBox
          ? Math.max(24, Math.round((contentWidthMm - totalsReserveMm - totalsRowGapMm) * 10) / 10)
          : contentWidthMm;
        const bankBesideOffsetMm = Math.min(
          bankGeo.offsetXFromContentLeftMm,
          Math.max(0, Math.round((maxBankBesideRowMm - 24) * 10) / 10)
        );
        const bankBesideWidthMm = Math.min(
          bankGeo.widthMm,
          Math.max(24, Math.round((maxBankBesideRowMm - bankBesideOffsetMm) * 10) / 10)
        );

        const hasVisibleSeal = Boolean(
          layout.showSignatureSection && (!useVisual || visualElements.seal.visible) && resolvedSealUrl
        );
        const sigReserveMm = layout.showSignatureSection
          ? Math.round(
              Math.max(46, visualElements.signature.widthMm + 6) +
                (hasVisibleSeal ? Math.max(20, visualElements.seal.widthMm + 5) : 0)
            )
          : 0;
        const qrOuterPadMm = 4; // 1.5mm padding + border on each side
        const qrOuterWidthMm = Math.min(contentWidthMm, Math.round((qrGeo.widthMm + qrOuterPadMm) * 10) / 10);
        const qrBesideMaxRowMm = layout.showSignatureSection
          ? Math.max(16, contentWidthMm - sigReserveMm - 4)
          : contentWidthMm;
        const qrCollidesWithSigInPrint =
          showPaymentQrOnSheet &&
          layout.showSignatureSection &&
          qrGeo.placementZone === 'beside-signature' &&
          qrGeo.offsetXFromContentLeftMm + qrOuterWidthMm > qrBesideMaxRowMm;
        const qrBesideOffsetMm = Math.min(
          qrGeo.offsetXFromContentLeftMm,
          Math.max(0, qrBesideMaxRowMm - qrOuterWidthMm)
        );

        // Bounded vertical spacing derived from yMm delta within the element's placement zone
        const computeBoundedTopOffsetMm = (
          yMm: number,
          zoneBaselineYMm: number,
          useCustom: boolean
        ): number => {
          if (!useCustom) return 0;
          const delta = Math.round((yMm - zoneBaselineYMm) * 10) / 10;
          if (delta <= 1) return 0;
          return Math.min(24, delta);
        };

        const bankZoneBaselineYMm =
          bankGeo.placementZone === 'beside-totals'
            ? visualElements.financialTotals.yMm
            : bankGeo.placementZone === 'below-totals' || bankGeo.placementZone === 'above-terms'
            ? visualElements.financialTotals.yMm + visualElements.financialTotals.heightMm
            : bankGeo.placementZone === 'below-terms'
            ? visualElements.termsAndConditions.yMm + visualElements.termsAndConditions.heightMm
            : visualElements.signature.yMm + visualElements.signature.heightMm;

        const qrZoneBaselineYMm =
          qrGeo.placementZone === 'above-terms'
            ? visualElements.financialTotals.yMm + visualElements.financialTotals.heightMm
            : qrGeo.placementZone === 'below-signature'
            ? visualElements.signature.yMm + visualElements.signature.heightMm
            : visualElements.termsAndConditions.yMm + visualElements.termsAndConditions.heightMm;

        const bankTopOffsetMm = computeBoundedTopOffsetMm(
          bankGeo.yMm,
          bankZoneBaselineYMm,
          bankGeo.useCustomVisualGeometry
        );
        const qrTopOffsetMm = computeBoundedTopOffsetMm(
          qrGeo.yMm,
          qrZoneBaselineYMm,
          qrGeo.useCustomVisualGeometry
        );

        const renderBankCard = (
          extraClass = '',
          applyCustomOffset = false,
          isBesideTotals = false
        ) => {
          if (!bankDetailsBlock) return null;
          const effectiveWidthMm = isBesideTotals ? bankBesideWidthMm : bankGeo.widthMm;
          const effectiveOffsetMm = isBesideTotals
            ? bankBesideOffsetMm
            : bankGeo.offsetXFromContentLeftMm;
          const cardStyle: React.CSSProperties = bankGeo.useCustomVisualGeometry
            ? {
                ...elStyle('bankDetails'),
                width: `${effectiveWidthMm}mm`,
                maxWidth: '100%',
                minHeight: `${bankGeo.heightMm}mm`,
                boxSizing: 'border-box',
                ...(applyCustomOffset && effectiveOffsetMm > 0
                  ? { marginLeft: `${effectiveOffsetMm}mm` }
                  : {}),
                ...(applyCustomOffset && !isBesideTotals && bankTopOffsetMm > 0
                  ? { marginTop: `${bankTopOffsetMm}mm` }
                  : {}),
              }
            : {};
          return (
            <div
              data-print-block="bankDetails"
              data-placement-zone={bankGeo.placementZone}
              data-width-mm={String(effectiveWidthMm)}
              data-height-mm={String(bankGeo.heightMm)}
              data-offset-x-mm={String(effectiveOffsetMm)}
              data-y-mm={String(bankGeo.yMm)}
              data-align={bankGeo.align}
              className={`print-avoid-break border border-slate-200 rounded-md p-2.5 text-[10.5px] space-y-0.5 bg-slate-50/40 break-words ${extraClass}`}
              style={cardStyle}
            >
              <div className="font-bold uppercase tracking-wider text-[0.9em] text-slate-600 mb-1">
                {bankDetailsBlock.heading}
              </div>
              {bankDetailsBlock.rows.map((row) => (
                <div key={row.key}>
                  <span className="text-slate-500">{row.label}:</span>{' '}
                  <span
                    className={`${row.mono ? 'font-mono' : ''} ${
                      row.key === 'bankName' ? 'font-semibold' : ''
                    } text-slate-900 break-all`}
                  >
                    {row.value}
                  </span>
                </div>
              ))}
            </div>
          );
        };

        const renderPaymentQrCard = (applyCustomOffset = false, isBesideSignature = false) => {
          if (!showPaymentQrOnSheet) return null;
          const imgAlignClass =
            qrGeo.align === 'left'
              ? 'mr-auto'
              : qrGeo.align === 'right'
              ? 'ml-auto'
              : 'mx-auto';
          const effectiveOffsetMm = isBesideSignature
            ? qrBesideOffsetMm
            : qrGeo.offsetXFromContentLeftMm;
          const boxStyle: React.CSSProperties = {
            textAlign: qrGeo.align,
            width: `${qrOuterWidthMm}mm`,
            boxSizing: 'border-box',
            ...(applyCustomOffset && qrGeo.useCustomVisualGeometry && effectiveOffsetMm > 0
              ? { marginLeft: `${effectiveOffsetMm}mm` }
              : {}),
            ...(applyCustomOffset && qrGeo.useCustomVisualGeometry && !isBesideSignature && qrTopOffsetMm > 0
              ? { marginTop: `${qrTopOffsetMm}mm` }
              : {}),
          };
          return (
            <div
              data-print-block="paymentQr"
              data-placement-zone={qrGeo.placementZone}
              data-qr-width-mm={String(qrGeo.widthMm)}
              data-qr-height-mm={String(qrGeo.heightMm)}
              data-offset-x-mm={String(effectiveOffsetMm)}
              data-y-mm={String(qrGeo.yMm)}
              data-align={qrGeo.align}
              data-lock-aspect-ratio={String(qrGeo.lockAspectRatio)}
              className="print-avoid-break border border-slate-200 rounded-md p-1.5 bg-white shrink-0 inline-block"
              style={boxStyle}
            >
              <img
                src={resolvedPaymentQrUrl}
                alt={paymentQrLabel || 'UPI Payment QR Code'}
                className={`${qrGeo.lockAspectRatio ? 'object-contain' : 'object-fill'} ${imgAlignClass}`}
                style={{
                  width: `${qrGeo.widthMm}mm`,
                  height: `${qrGeo.heightMm}mm`,
                }}
              />
              {paymentQrLabel && (
                <div className="text-[9.5px] font-semibold text-slate-700 mt-1">
                  {paymentQrLabel}
                </div>
              )}
            </div>
          );
        };

        const qrBesideSignature =
          showPaymentQrOnSheet &&
          qrGeo.placementZone === 'beside-signature' &&
          !qrCollidesWithSigInPrint;
        const qrAboveSignature =
          showPaymentQrOnSheet &&
          (qrGeo.placementZone === 'above-signature' || qrCollidesWithSigInPrint);
        const qrBelowSignature =
          showPaymentQrOnSheet && qrGeo.placementZone === 'below-signature';

        return (
          <>
            {(showBankBesideTotals || showTotalsBox) && (
              <div
                data-print-row="totals-row"
                data-content-width-mm={String(Math.round(contentWidthMm * 10) / 10)}
                data-row-gap-mm={showBankBesideTotals ? String(totalsRowGapMm) : '0'}
                className={`print-avoid-break mb-4 items-start ${
                  showBankBesideTotals
                    ? 'flex flex-nowrap justify-between'
                    : 'flex justify-end'
                }`}
                style={showBankBesideTotals ? { columnGap: `${totalsRowGapMm}mm` } : undefined}
              >
                {showBankBesideTotals && (
                  <div className={bankGeo.useCustomVisualGeometry ? 'shrink-0 min-w-0 max-w-full' : 'flex-1 min-w-0'}>
                    {renderBankCard('', true, true)}
                  </div>
                )}

                {/* Totals Box */}
                {showTotalsBox && (
                  <div
                    data-print-block="financialTotals"
                    data-width-mm={String(totalsReserveMm)}
                    className="ml-auto border border-slate-200 rounded-md p-2.5 space-y-1 shrink-0 box-border"
                    style={{
                      ...elStyle('financialTotals'),
                      width: `${totalsReserveMm}mm`,
                      maxWidth: '100%',
                      boxSizing: 'border-box',
                    }}
                  >
                    {document.type !== 'RECEIPT' ? (
                      <>
                        <div className="flex justify-between gap-2 text-slate-600 font-normal">
                          <BilingualText labelKey="subtotal" language={layout.language} inline />
                          <span className="font-mono tabular-nums">{fmt(document.data.subtotal)}</span>
                        </div>
                        <div className="flex justify-between gap-2 text-slate-600 font-normal">
                          <BilingualText labelKey="totalDiscount" language={layout.language} inline />
                          <span className="font-mono tabular-nums">
                            -{fmt(document.data.discountTotal)}
                          </span>
                        </div>
                        {layout.showTaxBreakdown && (
                          <div className="flex justify-between gap-2 text-slate-600 font-normal">
                            <BilingualText labelKey="totalTax" language={layout.language} inline />
                            <span className="font-mono tabular-nums">{fmt(document.data.taxTotal)}</span>
                          </div>
                        )}
                        <div className="flex justify-between gap-2 font-bold text-[1.12em] text-slate-900 border-t border-slate-300 pt-1.5">
                          <BilingualText labelKey="grandTotal" language={layout.language} inline />
                          <span className="font-mono tabular-nums">{fmt(document.data.total)}</span>
                        </div>
                        {document.type === 'INVOICE' && (
                          <>
                            <div className="flex justify-between gap-2 text-slate-600 font-normal pt-0.5">
                              <BilingualText labelKey="amountPaid" language={layout.language} inline />
                              <span className="font-mono tabular-nums">
                                {fmt(document.data.amountPaid)}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2 font-bold text-slate-900 border-t border-slate-200 pt-1">
                              <BilingualText labelKey="balanceDue" language={layout.language} inline />
                              <span className="font-mono tabular-nums">
                                {fmt(document.data.balanceDue)}
                              </span>
                            </div>
                          </>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="flex justify-between gap-2 text-slate-600 font-normal">
                          <BilingualText labelKey="amountReceived" language={layout.language} inline />
                          <span className="font-mono tabular-nums">{fmt(document.data.amount)}</span>
                        </div>
                        <div className="flex justify-between gap-2 text-slate-600 font-normal">
                          <BilingualText labelKey="allocatedTotal" language={layout.language} inline />
                          <span className="font-mono tabular-nums">
                            {fmt(document.data.allocatedTotal)}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2 font-bold text-slate-900 border-t border-slate-300 pt-1.5">
                          <BilingualText labelKey="unallocatedCredit" language={layout.language} inline />
                          <span className="font-mono tabular-nums">
                            {fmt(document.data.unallocatedAmount)}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {canDisplayBankDetails &&
              bankDetailsBlock &&
              bankGeo.placementZone === 'below-totals' && (
                <div className={`mb-4 ${bankGeo.useCustomVisualGeometry ? '' : 'flex justify-end'}`}>
                  {renderBankCard(bankGeo.useCustomVisualGeometry ? '' : 'w-full max-w-sm', true)}
                </div>
              )}

            {canDisplayBankDetails &&
              bankDetailsBlock &&
              bankGeo.placementZone === 'above-terms' && (
                <div className="mb-4">
                  {renderBankCard(bankGeo.useCustomVisualGeometry ? '' : 'w-full', true)}
                </div>
              )}

            {showPaymentQrOnSheet && qrGeo.placementZone === 'above-terms' && (
              <div
                className={`mb-4 ${
                  !qrGeo.useCustomVisualGeometry
                    ? qrGeo.derivedHorizontalPosition === 'left'
                      ? 'flex justify-start'
                      : 'flex justify-end'
                    : ''
                }`}
              >
                {renderPaymentQrCard(true)}
              </div>
            )}

            {/* Notes & Terms */}
            {(notesText ||
              (layout.showTermsAndConditions &&
                termsText &&
                (!useVisual || visualElements.termsAndConditions.visible))) && (
              <div
                className="print-avoid-break border-t border-slate-200 pt-3 mb-4 space-y-2 text-slate-700"
                style={elStyle('termsAndConditions')}
              >
                {notesText && (
                  <div>
                    <div className="font-bold uppercase text-[0.88em] tracking-wider text-slate-500">
                      <BilingualText labelKey="notes" language={layout.language} inline />
                    </div>
                    <div className="whitespace-pre-line mt-0.5">{notesText}</div>
                  </div>
                )}
                {layout.showTermsAndConditions &&
                  termsText &&
                  (!useVisual || visualElements.termsAndConditions.visible) && (
                    <div>
                      <div className="font-bold uppercase text-[0.88em] tracking-wider text-slate-500">
                        <BilingualText labelKey="termsAndConditions" language={layout.language} inline />
                      </div>
                      <div className="whitespace-pre-line mt-0.5">{termsText}</div>
                    </div>
                  )}
              </div>
            )}

            {canDisplayBankDetails &&
              bankDetailsBlock &&
              bankGeo.placementZone === 'below-terms' && (
                <div className="mb-4">
                  {renderBankCard(bankGeo.useCustomVisualGeometry ? '' : 'w-full', true)}
                </div>
              )}

            {qrAboveSignature && (
              <div
                className={`mb-3 ${
                  !qrGeo.useCustomVisualGeometry ? 'flex justify-end' : ''
                }`}
              >
                {renderPaymentQrCard(true)}
              </div>
            )}

            {/* Authorized Signature & Seal (+ optional beside-signature Payment QR) */}
            {(layout.showSignatureSection || qrBesideSignature) && (
              <div
                className={`print-avoid-break flex items-end gap-4 pt-2 pb-2 ${
                  qrBesideSignature && layout.showSignatureSection
                    ? 'flex-nowrap justify-between'
                    : qrBesideSignature
                    ? qrGeo.useCustomVisualGeometry
                      ? 'flex-wrap justify-start'
                      : qrGeo.derivedHorizontalPosition === 'left'
                      ? 'flex-wrap justify-start'
                      : 'flex-wrap justify-end'
                    : visualElements.signature.align === 'left'
                    ? 'flex-wrap justify-start'
                    : visualElements.signature.align === 'center'
                    ? 'flex-wrap justify-center'
                    : 'flex-wrap justify-end'
                }`}
              >
                {qrBesideSignature && renderPaymentQrCard(true, true)}

                {layout.showSignatureSection && (
                  <div className="flex items-end gap-5">
                    {(!useVisual || visualElements.seal.visible) && resolvedSealUrl && (
                      <img
                        src={resolvedSealUrl}
                        alt="Company Seal"
                        className={useVisual ? 'object-contain opacity-90' : 'h-14 w-14 object-contain opacity-85'}
                        style={
                          useVisual
                            ? {
                                width: `${visualElements.seal.widthMm}mm`,
                                height: `${visualElements.seal.heightMm}mm`,
                              }
                            : undefined
                        }
                      />
                    )}
                    {(!useVisual || visualElements.signature.visible || visualElements.signatoryLabels.visible) && (
                      <div className="text-center min-w-[165px]">
                        {(!useVisual || visualElements.signature.visible) &&
                          (resolvedSignatureUrl ? (
                            <img
                              src={resolvedSignatureUrl}
                              alt="Authorized Signature"
                              className={useVisual ? 'mx-auto object-contain mb-1' : 'h-11 mx-auto object-contain mb-1'}
                              style={
                                useVisual
                                  ? {
                                      width: `${visualElements.signature.widthMm}mm`,
                                      height: `${visualElements.signature.heightMm}mm`,
                                    }
                                  : undefined
                              }
                            />
                          ) : (
                            <div className="h-8" />
                          ))}
                        {(!useVisual || visualElements.signatoryLabels.visible) && (
                          <div style={elStyle('signatoryLabels')}>
                            <div className="border-t border-slate-400 pt-1 text-slate-800">
                              {resolvedSignatoryName || (
                                <span>
                                  {layout.signatureLabel ||
                                    getDocumentLabel('authorizedSignature', layout.language).primary}
                                </span>
                              )}
                            </div>
                            {layout.language !== 'EN' && (
                              <div className="font-kannada text-[0.88em] font-normal text-slate-500">
                                {getDocumentLabel('authorizedSignature', layout.language).secondary ||
                                  getDocumentLabel('authorizedSignature', layout.language).primary}
                              </div>
                            )}
                            {resolvedSignatoryTitle && (
                              <div className="text-[0.88em] font-normal text-slate-500">
                                {resolvedSignatoryTitle}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {qrBelowSignature && (
              <div
                className={`mt-2 mb-2 ${
                  !qrGeo.useCustomVisualGeometry
                    ? qrGeo.derivedHorizontalPosition === 'left'
                      ? 'flex justify-start'
                      : 'flex justify-end'
                    : ''
                }`}
              >
                {renderPaymentQrCard(true)}
              </div>
            )}

            {canDisplayBankDetails &&
              bankDetailsBlock &&
              bankGeo.placementZone === 'below-signature' && (
                <div className="mt-2 mb-3">
                  {renderBankCard(bankGeo.useCustomVisualGeometry ? '' : 'w-full', true)}
                </div>
              )}
          </>
        );
      })()}

      {/* Footer */}
      {(!useVisual || visualElements.footer.visible) &&
        (layout.footerText || layout.showPrintedTimestamp) && (
          <div
            className={`print-avoid-break border-t border-slate-200 pt-2 mt-3 flex flex-wrap items-center gap-2 text-slate-500 ${
              visualElements.footer.align === 'center'
                ? 'justify-center text-center'
                : visualElements.footer.align === 'right'
                ? 'justify-end text-right'
                : 'justify-between text-left'
            }`}
            style={elStyle('footer')}
          >
            <span>{layout.footerText}</span>
            {layout.showPrintedTimestamp && (
              <span className="font-mono">
                <BilingualText labelKey="generatedOn" language={layout.language} inline />:{' '}
                {printedAtLabel} ({timezone})
              </span>
            )}
          </div>
        )}
        </>
      )}
    </div>
  );

  const printPortal =
    typeof window !== 'undefined' && window.document?.body
      ? createPortal(
          <div
            className={`coreerp-print-portal ${
              embedded ? 'coreerp-print-portal--embedded' : 'coreerp-print-portal--modal'
            }`}
            data-testid={embedded ? 'print-portal-embedded' : 'print-portal-modal'}
          >
            <style>{`
              @media print {
                @page {
                  size: ${pageSizeCss};
                  margin: ${marginCss};
                }
              }
            `}</style>
            {renderSheet(true)}
          </div>,
          window.document.body
        )
      : null;

  if (embedded) {
    return (
      <>
        <div className="w-full overflow-auto">{renderSheet(false)}</div>
        {printPortal}
      </>
    );
  }

  return (
    <>
      <div className="print-modal-backdrop fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
        <div className="print-modal-frame bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
          {/* Interactive Modal Toolbar (hidden during print) */}
          <div className="no-print px-5 py-3.5 bg-slate-950 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <FileText className="w-4 h-4 text-indigo-400 shrink-0" />
              <div>
                <h3 className="text-xs font-bold text-slate-100">
                  Print Preview — <span className="font-mono">{docNumber}</span>
                </h3>
                <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1">
                    <Maximize2 className="w-3 h-3" /> {layout.paperSize} {layout.orientation}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>Currency: {documentCurrency}</span>
                  {effectiveIsDraftPreview && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-amber-300 font-medium">Unsaved Draft Preview</span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Language Switcher for Preview */}
              <div className="inline-flex items-center gap-1 bg-slate-900 border border-slate-800 rounded-lg p-0.5 text-[11px]">
                <Globe className="w-3.5 h-3.5 text-slate-400 ml-1.5 shrink-0" />
                {(['EN', 'KN', 'EN_KN'] as DocumentLanguage[]).map((lang) => (
                  <button
                    key={lang}
                    type="button"
                    onClick={() => setPreviewLanguage(lang)}
                    className={`px-2 py-1 rounded-md font-semibold transition whitespace-nowrap shrink-0 cursor-pointer ${
                      layout.language === lang
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {lang === 'EN' ? 'EN' : lang === 'KN' ? 'KN (ಕನ್ನಡ)' : 'EN + KN'}
                  </button>
                ))}
              </div>

              {onBackToEdit && (
                <button
                  type="button"
                  onClick={onBackToEdit}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Back to Edit</span>
                </button>
              )}

              {/* Export Options Popover */}
              <div className="relative" ref={exportOptionsRef}>
                <button
                  type="button"
                  onClick={() => {
                    setShowExportOptions((prev) => !prev);
                    setShowDownloadMenu(false);
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer border ${
                    showExportOptions
                      ? 'bg-slate-800 border-indigo-500 text-white'
                      : 'bg-slate-900 hover:bg-slate-800 border-slate-700 text-slate-200'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>Options</span>
                </button>

                {showExportOptions && (
                  <div className="absolute right-0 mt-2 w-72 bg-slate-950 border border-slate-700 rounded-xl shadow-2xl p-3.5 z-50 space-y-3 text-xs">
                    <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                      <span className="font-bold text-slate-200 uppercase tracking-wider text-[11px]">
                        Export &amp; Print Options
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setPreviewPaperSize(null);
                          setPreviewOrientation(null);
                          setImageQuality('standard');
                          setCopyLabel('');
                          setIncludePaymentQrOverride(undefined);
                        }}
                        className="text-[11px] text-indigo-400 hover:text-indigo-300 cursor-pointer"
                      >
                        Reset
                      </button>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Paper Size</label>
                        <select
                          value={layout.paperSize}
                          onChange={(e) => setPreviewPaperSize(e.target.value as PaperSize)}
                          className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                        >
                          <option value="A4">A4</option>
                          <option value="A5">A5</option>
                          <option value="Letter">Letter</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Orientation</label>
                        <select
                          value={layout.orientation}
                          onChange={(e) =>
                            setPreviewOrientation(e.target.value as PageOrientation)
                          }
                          className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                        >
                          <option value="portrait">Portrait</option>
                          <option value="landscape">Landscape</option>
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Image Quality</label>
                        <select
                          value={imageQuality}
                          onChange={(e) =>
                            setImageQuality(e.target.value as 'standard' | 'high')
                          }
                          className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                        >
                          <option value="standard">Standard (150 DPI)</option>
                          <option value="high">High (300 DPI)</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Copy Label</label>
                        <select
                          value={copyLabel}
                          onChange={(e) =>
                            setCopyLabel(e.target.value as DocumentCopyLabel | '')
                          }
                          className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                        >
                          <option value="">None (Default)</option>
                          <option value="ORIGINAL">Original</option>
                          <option value="DUPLICATE">Duplicate</option>
                        </select>
                      </div>
                    </div>

                    {!isFrozenSnapshotDocument &&
                      !isPaidInvoiceDocument &&
                      resolvedPaymentQrUrl &&
                      isAuthoritativePaymentQrVisible(layout) && (
                        <label className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800 cursor-pointer">
                          <span className="text-[11px] text-slate-300">Include Payment QR</span>
                          <input
                            type="checkbox"
                            checked={showPaymentQrOnSheet}
                            onChange={(e) => setIncludePaymentQrOverride(e.target.checked)}
                            className="rounded border-slate-700 bg-slate-900 text-indigo-600"
                          />
                        </label>
                      )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-100 rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print</span>
              </button>

              <button
                type="button"
                onClick={handleExportPdf}
                disabled={exportingFormat !== null}
                title={
                  currentUser?.isPreview
                    ? 'Opens clean print-to-PDF dialog in Preview Mode'
                    : 'Download formatted PDF document'
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>{exportingFormat === 'pdf' ? 'Exporting PDF...' : 'Save as PDF'}</span>
              </button>

              {/* Unified Download Menu (DOCX, JPG, PNG, XLSX, PDF, Browser Print) */}
              <div className="relative" ref={downloadMenuRef}>
                <button
                  type="button"
                  onClick={() => {
                    setShowDownloadMenu((prev) => !prev);
                    setShowExportOptions(false);
                  }}
                  disabled={exportingFormat !== null}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold transition whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {exportingFormat && exportingFormat !== 'pdf'
                      ? `Exporting ${exportingFormat.toUpperCase()}...`
                      : 'Download'}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5" />
                </button>

                {showDownloadMenu && (
                  <div className="absolute right-0 mt-2 w-56 bg-slate-950 border border-slate-700 rounded-xl shadow-2xl py-1.5 z-50 text-xs">
                    <button
                      type="button"
                      onClick={handleExportPdf}
                      className="w-full px-3.5 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <FileDown className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                      <span>PDF Document (.pdf)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportImage('jpg')}
                      className="w-full px-3.5 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span>JPG Image (.jpg)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportImage('png')}
                      className="w-full px-3.5 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                      <span>PNG Image (.png)</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleExportDocx}
                      className="w-full px-3.5 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <FileText className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      <span>Word Document (.docx)</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleExportXlsx}
                      className="w-full px-3.5 py-2 text-left text-slate-200 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5 text-teal-400 shrink-0" />
                      <span>Excel Workbook (.xlsx)</span>
                    </button>
                    <div className="my-1 border-t border-slate-800" />
                    <button
                      type="button"
                      onClick={() => {
                        setShowDownloadMenu(false);
                        window.print();
                      }}
                      className="w-full px-3.5 py-2 text-left text-slate-300 hover:bg-slate-800 flex items-center gap-2.5 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span>Browser Print</span>
                    </button>
                  </div>
                )}
              </div>

              {onClose && !onBackToEdit && (
                <button
                  type="button"
                  onClick={onClose}
                  className="p-1.5 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded-lg transition shrink-0 cursor-pointer"
                  aria-label="Close Print Preview"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {exportError && (
            <div className="no-print px-5 py-2.5 bg-rose-950/60 border-b border-rose-800 text-xs text-rose-200 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>{exportError}</span>
              </div>
              <button
                type="button"
                onClick={() => setExportError(null)}
                className="text-rose-400 hover:text-white cursor-pointer"
                aria-label="Dismiss Export Error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Scrollable Paper Sheet Area */}
          <div className="no-print p-6 overflow-y-auto bg-slate-800/40">
            {renderSheet(false)}
          </div>
        </div>
      </div>
      {printPortal}
    </>
  );
};
