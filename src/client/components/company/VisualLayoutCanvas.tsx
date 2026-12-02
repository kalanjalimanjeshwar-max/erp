import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Eye, EyeOff, Lock, Unlock, Move, PlusCircle } from 'lucide-react';
import {
  CompanyBankDetailsConfig,
  CompanyProfile,
  DocumentPrintLayoutConfig,
  DocumentPrintType,
  ResizeCornerHandle,
  VisualElementConfig,
  VisualElementKey,
  VisualTextFontFamily,
  VisualTextFontWeight,
} from '../../../shared/types.ts';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  clampFontSizePt,
  clampLetterSpacing,
  clampLineHeight,
  createDefaultVisualElements,
  getEffectivePaperDimensionsMm,
  getVisualElementTypography,
  isImageVisualElement,
  isTableColumnValueElement,
  isVisualElementGeometryConfigured,
  MAX_TEXT_FONT_SIZE_PT,
  MAX_TEXT_LETTER_SPACING,
  MAX_TEXT_LINE_HEIGHT,
  MIN_TEXT_FONT_SIZE_PT,
  MIN_TEXT_LETTER_SPACING,
  MIN_TEXT_LINE_HEIGHT,
  moveVisualElementExact,
  preserveVisualElementGeometry,
  resizeVisualElementFromHandleExact,
} from '../../../shared/branding.ts';
import { getDocumentLabel } from '../../../shared/print-translations.ts';
import {
  formatCompanyAddressLines,
  resolveCompanyContactParts,
  resolveCompanyTaxId,
  resolveDocumentVisualGeometry,
} from '../../../shared/export/document-branding.ts';

interface VisualLayoutCanvasProps {
  docType: DocumentPrintType;
  layout: DocumentPrintLayoutConfig;
  companyProfile: CompanyProfile | null;
  companyBankDetails?: CompanyBankDetailsConfig | null;
  selectedKey: VisualElementKey;
  disabled?: boolean;
  onSelectElement: (key: VisualElementKey) => void;
  onUpdateElement: (key: VisualElementKey, next: VisualElementConfig, commitHistory?: boolean) => void;
}

const ELEMENT_META: Record<
  VisualElementKey,
  { label: string; accentBorder: string; accentBg: string }
> = {
  logo: {
    label: 'Company Logo',
    accentBorder: 'border-indigo-500',
    accentBg: 'bg-indigo-50/80',
  },
  companyName: {
    label: 'Company Name',
    accentBorder: 'border-blue-500',
    accentBg: 'bg-blue-50/75',
  },
  companyHeader: {
    label: 'Header & Address',
    accentBorder: 'border-sky-500',
    accentBg: 'bg-sky-50/70',
  },
  documentTitle: {
    label: 'Document Title',
    accentBorder: 'border-violet-500',
    accentBg: 'bg-violet-50/70',
  },
  documentNumber: {
    label: 'Document Number',
    accentBorder: 'border-purple-500',
    accentBg: 'bg-purple-50/70',
  },
  customerDetails: {
    label: 'Customer Details',
    accentBorder: 'border-teal-500',
    accentBg: 'bg-teal-50/70',
  },
  dates: {
    label: 'Dates & Metadata',
    accentBorder: 'border-cyan-500',
    accentBg: 'bg-cyan-50/70',
  },
  tableHeadings: {
    label: 'Table Headings',
    accentBorder: 'border-slate-700',
    accentBg: 'bg-slate-200/80',
  },
  tableDateValues: {
    label: 'Date Values',
    accentBorder: 'border-cyan-600',
    accentBg: 'bg-cyan-50/85',
  },
  tableDiscountValues: {
    label: 'Discount Values',
    accentBorder: 'border-amber-600',
    accentBg: 'bg-amber-50/85',
  },
  tableTaxValues: {
    label: 'Tax Values',
    accentBorder: 'border-violet-600',
    accentBg: 'bg-violet-50/85',
  },
  tableAmountValues: {
    label: 'Amount Values',
    accentBorder: 'border-emerald-600',
    accentBg: 'bg-emerald-50/85',
  },
  financialTotals: {
    label: 'Financial Totals',
    accentBorder: 'border-emerald-600',
    accentBg: 'bg-emerald-50/70',
  },
  bankDetails: {
    label: 'Bank Details',
    accentBorder: 'border-sky-600',
    accentBg: 'bg-sky-50/80',
  },
  termsAndConditions: {
    label: 'Terms & Conditions',
    accentBorder: 'border-orange-500',
    accentBg: 'bg-orange-50/70',
  },
  paymentQr: {
    label: 'UPI Payment QR',
    accentBorder: 'border-fuchsia-500',
    accentBg: 'bg-fuchsia-50/80',
  },
  seal: {
    label: 'Company Seal',
    accentBorder: 'border-amber-500',
    accentBg: 'bg-amber-50/70',
  },
  signature: {
    label: 'Authorized Signature',
    accentBorder: 'border-emerald-500',
    accentBg: 'bg-emerald-50/70',
  },
  signatoryLabels: {
    label: 'Signatory Labels',
    accentBorder: 'border-lime-600',
    accentBg: 'bg-lime-50/70',
  },
  footer: {
    label: 'Footer',
    accentBorder: 'border-slate-500',
    accentBg: 'bg-slate-100/80',
  },
};

const CORNER_HANDLES: Array<{ id: ResizeCornerHandle; className: string; cursor: string }> = [
  { id: 'nw', className: '-top-1.5 -left-1.5', cursor: 'nwse-resize' },
  { id: 'ne', className: '-top-1.5 -right-1.5', cursor: 'nesw-resize' },
  { id: 'sw', className: '-bottom-1.5 -left-1.5', cursor: 'nesw-resize' },
  { id: 'se', className: '-bottom-1.5 -right-1.5', cursor: 'nwse-resize' },
];

type DragSession = {
  mode: 'move' | ResizeCornerHandle;
  key: VisualElementKey;
  startClientX: number;
  startClientY: number;
  initialEl: VisualElementConfig;
};

function resolveCanvasCssFontFamily(family: VisualTextFontFamily): string {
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

export const VisualLayoutCanvas: React.FC<VisualLayoutCanvasProps> = ({
  docType,
  layout,
  companyProfile,
  companyBankDetails,
  selectedKey,
  disabled = false,
  onSelectElement,
  onUpdateElement,
}) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [sheetWidthPx, setSheetWidthPx] = useState<number>(500);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const latestElRef = useRef<VisualElementConfig | null>(null);

  const { widthMm: paperW, heightMm: paperH } = getEffectivePaperDimensionsMm(
    layout.paperSize,
    layout.orientation
  );

  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) setSheetWidthPx(rect.width);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(measure);
      obs.observe(el);
      return () => obs.disconnect();
    }
    return undefined;
  }, [layout.paperSize, layout.orientation]);

  const ptToCanvasPx = (pt: number) => {
    const ptInMm = (pt * 25.4) / 72;
    return Math.max(5.5, (ptInMm / paperW) * sheetWidthPx);
  };

  const docGeo = resolveDocumentVisualGeometry(layout);
  const validation = docGeo.validation;
  const rawElements = (layout.elements || {}) as Partial<
    Record<VisualElementKey, VisualElementConfig | undefined>
  >;

  const getSavedElement = (key: VisualElementKey): VisualElementConfig | null => {
    const raw = rawElements[key];
    return isVisualElementGeometryConfigured(raw) ? preserveVisualElementGeometry(raw) : null;
  };

  const getStarterElementForPlacement = (key: VisualElementKey): VisualElementConfig => {
    const starter = createDefaultVisualElements(
      layout.paperSize,
      layout.orientation,
      layout.margins
    );
    const el = starter[key];
    return isTableColumnValueElement(key) ? { ...el, visible: true } : el;
  };

  const resolvedLogoUrl =
    companyProfile?.brandingAssets?.logo?.url || companyProfile?.logoUrl || '';
  const resolvedSealUrl =
    layout.sealUrl ||
    companyProfile?.documentBranding?.sealUrl ||
    companyProfile?.sealUrl ||
    companyProfile?.brandingAssets?.seal?.url ||
    '';
  const resolvedSignatureUrl =
    layout.signatureUrl ||
    companyProfile?.documentBranding?.signatureUrl ||
    companyProfile?.signatureUrl ||
    companyProfile?.brandingAssets?.signature?.url ||
    '';
  const resolvedPaymentQrUrl =
    layout.paymentQrUrl ||
    companyProfile?.brandingAssets?.paymentQr?.url ||
    companyProfile?.paymentQrUrl ||
    companyProfile?.documentBranding?.paymentQrUrl ||
    '';

  const isElementVisibleOnOutput = (key: VisualElementKey): boolean => {
    const el = getSavedElement(key);
    if (!el) return false;
    if (key === 'paymentQr') {
      return Boolean(layout.showPaymentQr) && el.visible;
    }
    if (key === 'bankDetails') {
      return Boolean(layout.showBankDetails) && el.visible;
    }
    if (key === 'tableDiscountValues') {
      return Boolean(layout.showDiscountColumn) && el.visible;
    }
    if (key === 'tableTaxValues') {
      return Boolean(layout.showTaxColumn) && el.visible;
    }
    return el.visible;
  };

  useEffect(() => {
    if (!dragSession) return;

    const handlePointerMove = (ev: PointerEvent) => {
      const sheetEl = sheetRef.current;
      if (!sheetEl) return;
      const rect = sheetEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const deltaXMm = ((ev.clientX - dragSession.startClientX) / rect.width) * paperW;
      const deltaYMm = ((ev.clientY - dragSession.startClientY) / rect.height) * paperH;
      const isText = !isImageVisualElement(dragSession.key);
      const isColValue = isTableColumnValueElement(dragSession.key);
      const scaleFontWithResize = isText && dragSession.key !== 'bankDetails' && !isColValue;

      const next =
        dragSession.mode === 'move'
          ? moveVisualElementExact(dragSession.initialEl, deltaXMm, deltaYMm)
          : resizeVisualElementFromHandleExact(
              dragSession.initialEl,
              dragSession.mode,
              deltaXMm,
              deltaYMm,
              isColValue ? 8 : isText ? 12 : 10,
              isColValue ? 4 : 6,
              scaleFontWithResize
            );

      latestElRef.current = next;
      onUpdateElement(dragSession.key, next, false);
    };

    const handlePointerUp = () => {
      if (latestElRef.current) {
        onUpdateElement(dragSession.key, latestElRef.current, true);
      }
      latestElRef.current = null;
      setDragSession(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [dragSession, paperW, paperH, onUpdateElement]);

  const startDrag = (
    e: React.PointerEvent,
    key: VisualElementKey,
    mode: 'move' | ResizeCornerHandle
  ) => {
    if (disabled) return;
    const saved = getSavedElement(key);
    if (!saved) return;
    e.preventDefault();
    e.stopPropagation();
    onSelectElement(key);
    latestElRef.current = saved;
    setDragSession({
      mode,
      key,
      startClientX: e.clientX,
      startClientY: e.clientY,
      initialEl: { ...saved },
    });
  };

  const selectedEl = getSavedElement(selectedKey);
  const selectedElGeo = docGeo.elements[selectedKey];
  const selectedIsText = !isImageVisualElement(selectedKey);
  const selectedTypo = selectedEl ? getVisualElementTypography(selectedEl) : null;

  const marginTopPct = (layout.margins.topMm / paperH) * 100;
  const marginLeftPct = (layout.margins.leftMm / paperW) * 100;
  const marginRightPct = (layout.margins.rightMm / paperW) * 100;
  const marginBottomPct = (layout.margins.bottomMm / paperH) * 100;

  const docTitleLabel = getDocumentLabel(
    docType === 'QUOTATION' ? 'quotation' : docType === 'INVOICE' ? 'invoice' : 'receipt',
    layout.language
  );
  const docNumLabel = getDocumentLabel(
    docType === 'QUOTATION'
      ? 'quotationNumber'
      : docType === 'INVOICE'
      ? 'invoiceNumber'
      : 'receiptNumber',
    layout.language
  );
  const billedLabel = getDocumentLabel(
    docType === 'QUOTATION' ? 'quotedFor' : docType === 'INVOICE' ? 'billedTo' : 'receivedFrom',
    layout.language
  );
  const sampleNumber =
    docType === 'QUOTATION' ? 'QTN-2026-0014' : docType === 'INVOICE' ? 'INV-2026-0021' : 'RCT-2026-0008';

  const renderElementContent = (key: VisualElementKey, el: VisualElementConfig) => {
    const typo = getVisualElementTypography(el);
    const fontSizePx = ptToCanvasPx(typo.fontSizePt);
    const letterSpacingPx = ptToCanvasPx(Math.max(0, typo.letterSpacing)) - ptToCanvasPx(0);
    const textStyle: React.CSSProperties = {
      fontSize: `${fontSizePx.toFixed(2)}px`,
      fontWeight: typo.fontWeight,
      fontFamily: resolveCanvasCssFontFamily(typo.fontFamily),
      lineHeight: typo.lineHeight,
      letterSpacing: `${(typo.letterSpacing * (sheetWidthPx / (paperW * (72 / 25.4)))).toFixed(2)}px`,
      textAlign: typo.align,
      overflowWrap: 'break-word',
      wordBreak: 'break-word',
    };

    if (key === 'logo') {
      return resolvedLogoUrl ? (
        <img
          src={resolvedLogoUrl}
          alt="Logo"
          draggable={false}
          className="w-full h-full object-contain pointer-events-none"
        />
      ) : (
        <span className="text-[8px] font-bold uppercase tracking-wider text-indigo-700">LOGO</span>
      );
    }

    if (key === 'seal') {
      return resolvedSealUrl ? (
        <img
          src={resolvedSealUrl}
          alt="Seal"
          draggable={false}
          className="w-full h-full object-contain pointer-events-none"
        />
      ) : (
        <span className="text-[8px] font-bold uppercase tracking-wider text-amber-700">SEAL</span>
      );
    }

    if (key === 'signature') {
      return resolvedSignatureUrl ? (
        <img
          src={resolvedSignatureUrl}
          alt="Signature"
          draggable={false}
          className="w-full h-full object-contain pointer-events-none"
        />
      ) : (
        <span className="text-[7px] font-semibold text-emerald-700 uppercase">Signature</span>
      );
    }

    if (key === 'companyName') {
      return (
        <div className="pointer-events-none w-full text-slate-900" style={textStyle}>
          {companyProfile?.name || 'Company Name'}
        </div>
      );
    }

    if (key === 'companyHeader') {
      const addressLines = formatCompanyAddressLines(companyProfile);
      const contactLine = resolveCompanyContactParts(companyProfile).join(' • ');
      const resolvedTaxId = resolveCompanyTaxId(companyProfile);
      const hasAnyHeaderDetail =
        addressLines.length > 0 || Boolean(contactLine) || Boolean(resolvedTaxId);

      return (
        <div className="pointer-events-none w-full text-slate-600" style={textStyle}>
          {layout.showCompanyContact &&
            addressLines.map((line, idx) => <div key={idx}>{line}</div>)}
          {layout.showCompanyContact && contactLine && <div>{contactLine}</div>}
          {layout.showCompanyTaxId && resolvedTaxId && (
            <div className="font-mono text-slate-700">TAX: {resolvedTaxId}</div>
          )}
          {!hasAnyHeaderDetail && (
            <div className="italic opacity-60">Company address not configured</div>
          )}
        </div>
      );
    }

    if (key === 'documentTitle') {
      return (
        <div className="pointer-events-none w-full uppercase text-slate-900" style={textStyle}>
          {layout.customDocumentTitle || docTitleLabel.primary}
          {docTitleLabel.secondary ? ` / ${docTitleLabel.secondary}` : ''}
        </div>
      );
    }

    if (key === 'documentNumber') {
      return (
        <div className="pointer-events-none w-full text-slate-800" style={textStyle}>
          {docNumLabel.primary}: {sampleNumber}
        </div>
      );
    }

    if (key === 'customerDetails') {
      return (
        <div className="pointer-events-none w-full text-slate-800" style={textStyle}>
          <div className="text-[0.85em] uppercase opacity-70">{billedLabel.primary}</div>
          <div className="font-semibold">Deccan Digital Productions Pvt Ltd</div>
          <div className="text-[0.9em] opacity-80">42 Indiranagar 100ft Rd, Bengaluru</div>
        </div>
      );
    }

    if (key === 'dates') {
      return (
        <div className="pointer-events-none w-full text-slate-800" style={textStyle}>
          <div>Date: 2026-11-14</div>
          <div>Due: 2026-12-14</div>
          <div>Currency: {companyProfile?.currency || 'INR'}</div>
        </div>
      );
    }

    if (key === 'tableHeadings') {
      const sn = getDocumentLabel('serialNo', layout.language).primary;
      const desc = getDocumentLabel('serviceDescription', layout.language).primary;
      const disc = getDocumentLabel('discount', layout.language).primary;
      const tax = getDocumentLabel('tax', layout.language).primary;
      const amt = getDocumentLabel('amount', layout.language).primary;
      return (
        <div
          className="pointer-events-none w-full h-full bg-slate-900 text-white px-1.5 py-0.5 rounded-sm flex items-center justify-between gap-2"
          style={textStyle}
        >
          <span className="truncate">
            {sn} · {desc}
          </span>
          <span className="flex items-center gap-1.5 shrink-0">
            {layout.showDiscountColumn && <span className="opacity-85">{disc}</span>}
            {layout.showTaxColumn && <span className="opacity-85">{tax}</span>}
            <span>{amt}</span>
            <span className="text-[6px] uppercase tracking-wider px-1 rounded bg-slate-700 text-slate-200 font-sans font-semibold">
              HDR
            </span>
          </span>
        </div>
      );
    }

    if (key === 'tableDateValues') {
      return (
        <div className="pointer-events-none w-full text-cyan-950" style={textStyle}>
          <div className="text-[6px] uppercase tracking-wider font-sans font-bold text-cyan-700 leading-none mb-0.5">
            DATA · DATE
          </div>
          <div className="truncate">2026-11-14</div>
        </div>
      );
    }

    if (key === 'tableDiscountValues') {
      return (
        <div className="pointer-events-none w-full text-amber-950" style={textStyle}>
          <div className="text-[6px] uppercase tracking-wider font-sans font-bold text-amber-700 leading-none mb-0.5">
            DATA · DISCOUNT
          </div>
          <div className="truncate">₹500.00</div>
        </div>
      );
    }

    if (key === 'tableTaxValues') {
      return (
        <div className="pointer-events-none w-full text-violet-950" style={textStyle}>
          <div className="text-[6px] uppercase tracking-wider font-sans font-bold text-violet-700 leading-none mb-0.5">
            DATA · TAX
          </div>
          <div className="truncate">
            {layout.serviceLayout === 'detailed' ? '₹4,410.00 (18.0%)' : '₹4,410.00'}
          </div>
        </div>
      );
    }

    if (key === 'tableAmountValues') {
      return (
        <div className="pointer-events-none w-full text-emerald-950" style={textStyle}>
          <div className="text-[6px] uppercase tracking-wider font-sans font-bold text-emerald-700 leading-none mb-0.5">
            DATA · AMOUNT
          </div>
          <div className="truncate">₹28,910.00</div>
        </div>
      );
    }

    if (key === 'financialTotals') {
      return (
        <div className="pointer-events-none w-full text-slate-900" style={textStyle}>
          <div>Subtotal: ₹75,000.00</div>
          <div>Tax: ₹12,600.00</div>
          <div className="border-t border-slate-300 mt-0.5 pt-0.5">Grand Total: ₹82,600.00</div>
        </div>
      );
    }

    if (key === 'bankDetails') {
      const heading = (layout.bankDetailsLabel || '').trim() || 'BANK DETAILS';
      return (
        <div className="pointer-events-none w-full text-slate-800 space-y-0.5" style={textStyle}>
          <div className="font-bold uppercase tracking-wider text-slate-600 text-[0.88em]">
            {heading}
          </div>
          {companyBankDetails ? (
            <>
              <div className="font-semibold truncate">{companyBankDetails.bankName}</div>
              <div className="truncate">{companyBankDetails.accountHolderName}</div>
              <div className="font-mono truncate">
                A/C: {companyBankDetails.accountNumberMasked}
                {companyBankDetails.ifscCode ? ` · ${companyBankDetails.ifscCode}` : ''}
              </div>
              {companyBankDetails.upiIdMasked && (
                <div className="font-mono truncate">UPI: {companyBankDetails.upiIdMasked}</div>
              )}
            </>
          ) : (
            <div className="text-slate-500">
              Bank Name · Account Holder · A/C &amp; IFSC (Configure in Bank Details)
            </div>
          )}
        </div>
      );
    }

    if (key === 'termsAndConditions') {
      return (
        <div className="pointer-events-none w-full text-slate-700" style={textStyle}>
          {layout.defaultTermsText || 'Please remit payment by the due date referencing invoice number.'}
        </div>
      );
    }

    if (key === 'paymentQr') {
      const qrLabel = (layout.paymentQrLabel || 'Scan to Pay').trim() || 'Scan to Pay';
      return resolvedPaymentQrUrl ? (
        <div
          className={`pointer-events-none w-full h-full flex flex-col justify-center ${
            el.align === 'left'
              ? 'items-start text-left'
              : el.align === 'right'
              ? 'items-end text-right'
              : 'items-center text-center'
          }`}
        >
          <img
            src={resolvedPaymentQrUrl}
            alt={qrLabel}
            className={`max-w-full flex-1 min-h-0 ${
              el.lockAspectRatio ? 'object-contain' : 'w-full h-full object-fill'
            }`}
          />
          <span className="text-[7px] font-semibold text-slate-700 leading-tight truncate max-w-full mt-0.5">
            {qrLabel}
          </span>
        </div>
      ) : (
        <span className="text-[8px] font-bold tracking-wider uppercase text-fuchsia-700 pointer-events-none text-center leading-tight">
          UPI QR
        </span>
      );
    }

    if (key === 'signatoryLabels') {
      return (
        <div className="pointer-events-none w-full border-t border-slate-500 pt-0.5 text-slate-800" style={textStyle}>
          {layout.signatoryName || layout.signatureLabel || 'Authorized Signatory'}
        </div>
      );
    }

    if (key === 'footer') {
      return (
        <div className="pointer-events-none w-full text-slate-600" style={textStyle}>
          {layout.footerText || 'Thank you for your business.'}
          {layout.showPrintedTimestamp ? ' · Generated IST · Page 1 of 1' : ''}
        </div>
      );
    }

    void letterSpacingPx;
    return null;
  };

  return (
    <div className="space-y-4">
      {/* Interactive Scaled Paper Sheet */}
      <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-4 flex flex-col items-center">
        <div className="w-full flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 mb-3">
          <span>Drag blocks to position · Use 4 corners on images or text to resize proportionally</span>
          <span className="font-mono tabular-nums text-slate-300">
            {layout.paperSize} ({paperW}×{paperH} mm) · Margins {layout.margins.topMm}/{layout.margins.rightMm}/{layout.margins.bottomMm}/{layout.margins.leftMm} mm
          </span>
        </div>

        <div
          ref={sheetRef}
          className="relative bg-white text-slate-900 shadow-2xl border border-slate-300 select-none overflow-hidden w-full"
          style={{
            maxWidth: layout.orientation === 'landscape' ? '700px' : '520px',
            aspectRatio: `${paperW} / ${paperH}`,
            touchAction: 'none',
          }}
        >
          {/* Subtle Paper Margin Guide */}
          <div
            className="absolute border border-dashed border-slate-300/90 pointer-events-none"
            style={{
              top: `${marginTopPct}%`,
              left: `${marginLeftPct}%`,
              right: `${marginRightPct}%`,
              bottom: `${marginBottomPct}%`,
            }}
          />

          {/* Interactive Draggable / 4-Corner Resizable Elements (strictly configured elements only — zero defaults) */}
          {ALL_VISUAL_ELEMENT_KEYS.map((key) => {
            const el = getSavedElement(key);
            if (!el) return null;
            const elGeo = docGeo.elements[key];
            const isSelected = selectedKey === key;
            const meta = ELEMENT_META[key];
            const isText = !isImageVisualElement(key);
            const visiblyActive = isElementVisibleOnOutput(key);
            const hasBoundaryWarning = elGeo.exceedsPageBoundary;
            const hasOverlapWarning = elGeo.overlappingWith.length > 0;

            const leftPct = (el.xMm / paperW) * 100;
            const topPct = (el.yMm / paperH) * 100;
            const widthPct = (el.widthMm / paperW) * 100;
            const heightPct = (el.heightMm / paperH) * 100;

            return (
              <div
                key={key}
                role="button"
                tabIndex={0}
                data-element-key={key}
                data-element-role={
                  key === 'tableHeadings'
                    ? 'table-header'
                    : isTableColumnValueElement(key)
                    ? 'table-column-value'
                    : 'document-block'
                }
                data-configured="true"
                data-out-of-page={hasBoundaryWarning ? 'true' : undefined}
                data-overlapping={hasOverlapWarning ? 'true' : undefined}
                aria-label={`Select ${meta.label}`}
                onPointerDown={(e) => startDrag(e, key, 'move')}
                onClick={() => onSelectElement(key)}
                className={`absolute rounded transition-shadow ${
                  disabled ? 'cursor-default' : 'cursor-move'
                } ${
                  isSelected
                    ? `border-2 ${meta.accentBorder} ${meta.accentBg} ring-2 ring-indigo-500/30 z-20`
                    : hasBoundaryWarning
                    ? 'border-2 border-dashed border-rose-500 bg-rose-50/70 z-10'
                    : hasOverlapWarning
                    ? 'border border-dashed border-amber-500 bg-amber-50/65 z-10'
                    : visiblyActive
                    ? 'border border-dashed border-slate-400/75 bg-white/75 hover:border-indigo-400 z-10'
                    : 'border border-dashed border-slate-300 bg-slate-100/55 opacity-45 z-10'
                }`}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  width: `${widthPct}%`,
                  minHeight: `${heightPct}%`,
                  height: isText ? 'auto' : `${heightPct}%`,
                }}
              >
                <div
                  className={`w-full h-full px-1 py-0.5 flex flex-col justify-center ${
                    el.align === 'center'
                      ? 'items-center text-center'
                      : el.align === 'right'
                      ? 'items-end text-right'
                      : 'items-start text-left'
                  }`}
                >
                  {renderElementContent(key, el)}
                </div>

                {/* Selected 4-Corner Resize Handles (enabled for BOTH images and ALL text elements) */}
                {isSelected &&
                  !disabled &&
                  CORNER_HANDLES.map((corner) => (
                    <span
                      key={corner.id}
                      role="slider"
                      data-resize-handle={corner.id}
                      aria-label={`Resize ${meta.label} (${corner.id})`}
                      aria-valuenow={Math.round(isText && selectedTypo ? selectedTypo.fontSizePt : el.widthMm)}
                      onPointerDown={(e) => startDrag(e, key, corner.id)}
                      style={{ cursor: corner.cursor }}
                      className={`absolute w-3 h-3 rounded-sm bg-indigo-600 border border-white shadow ${corner.className}`}
                    />
                  ))}
              </div>
            );
          })}
        </div>
      </div>

      {/* Explicit Non-Mutating Layout Validation Warnings */}
      {validation.hasWarnings && (
        <div
          role="status"
          data-visual-layout-warnings="true"
          className="bg-amber-950/40 border border-amber-700/60 rounded-xl p-3 space-y-2 text-[11px] text-amber-200"
        >
          <div className="flex items-center gap-1.5 font-semibold text-amber-300">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>Exact Position Warnings (no elements were moved or clamped automatically)</span>
          </div>

          {validation.unconfiguredElements.length > 0 && (
            <div className="space-y-1">
              <div className="text-amber-200/90">
                <strong>Unconfigured elements</strong> (skipped in preview &amp; export until placed):{' '}
                {validation.unconfiguredElements.map((k) => ELEMENT_META[k].label).join(', ')}
              </div>
            </div>
          )}

          {validation.outOfPageElements.length > 0 && (
            <div className="text-rose-200">
              <strong>Page boundary overflow:</strong>{' '}
              {validation.outOfPageElements
                .map(
                  (item) =>
                    `${ELEMENT_META[item.key].label} (${item.exceededEdges.join(', ')})`
                )
                .join(' · ')}
            </div>
          )}

          {validation.overlappingPairs.length > 0 && (
            <div className="text-amber-200/90">
              <strong>Overlapping elements</strong> (both kept at exact saved coordinates):{' '}
              {validation.overlappingPairs
                .map((pair) => `${ELEMENT_META[pair.a].label} ↔ ${ELEMENT_META[pair.b].label}`)
                .join(' · ')}
            </div>
          )}
        </div>
      )}

      {/* Selected Element Coordinate & Typography Inspector */}
      <div className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800 pb-2.5">
          {ALL_VISUAL_ELEMENT_KEYS.map((key) => {
            const active = selectedKey === key;
            const elGeo = docGeo.elements[key];
            const unconfigured = !elGeo.configured;
            const hidden = !isElementVisibleOnOutput(key);
            const hasWarning = elGeo.exceedsPageBoundary || elGeo.overlappingWith.length > 0;
            const isColValBtn = isTableColumnValueElement(key);
            return (
              <button
                key={key}
                type="button"
                data-element-selector={key}
                onClick={() => onSelectElement(key)}
                className={`px-2 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap shrink-0 inline-flex items-center gap-1 ${
                  active
                    ? 'bg-indigo-600 text-white'
                    : unconfigured
                    ? 'bg-slate-900/70 text-amber-300 border border-dashed border-amber-600/70 hover:text-amber-200'
                    : hasWarning
                    ? 'bg-slate-900 text-rose-300 border border-rose-700/70 hover:text-rose-200'
                    : isColValBtn
                    ? 'bg-slate-900 text-emerald-300 border border-emerald-800/70 hover:text-emerald-200'
                    : 'bg-slate-900 text-slate-400 hover:text-slate-200 border border-slate-800'
                } ${!unconfigured && hidden ? 'opacity-60 line-through' : ''}`}
              >
                <span>{ELEMENT_META[key].label}</span>
                {key === 'tableHeadings' && (
                  <span className="text-[9px] uppercase opacity-75">HDR</span>
                )}
                {isColValBtn && (
                  <span className="text-[9px] uppercase opacity-80">DATA</span>
                )}
                {unconfigured ? ' (Unconfigured)' : ''}
              </button>
            );
          })}
        </div>

        {!selectedEl ? (
          <div className="rounded-lg border border-dashed border-amber-700/70 bg-amber-950/30 p-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-200">
            <div>
              <div className="font-semibold text-amber-300">
                {ELEMENT_META[selectedKey].label} has no saved coordinates
              </div>
              <div className="text-[11px] text-amber-200/80 mt-0.5">
                Elements without saved Visual Layout geometry are never placed at default coordinates.
                Place this element explicitly to include it in previews and exports.
              </div>
            </div>
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                onUpdateElement(selectedKey, getStarterElementForPlacement(selectedKey), true)
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold transition cursor-pointer shrink-0"
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>Place Element on Sheet</span>
            </button>
          </div>
        ) : (
          <>
            {/* Geometry & Box Controls (Exact Coordinates — Zero Clamping) */}
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 items-end">
              <div>
                <label className="block text-[10px] text-slate-400 mb-1">X (mm)</label>
                <input
                  type="number"
                  step="0.5"
                  aria-label="Element X position (mm)"
                  disabled={disabled}
                  value={selectedEl.xMm}
                  onChange={(e) => {
                    const rawX = Number(e.target.value);
                    if (!Number.isFinite(rawX)) return;
                    const next = preserveVisualElementGeometry({ ...selectedEl, xMm: rawX });
                    onUpdateElement(selectedKey, next, true);
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Y (mm)</label>
                <input
                  type="number"
                  step="0.5"
                  aria-label="Element Y position (mm)"
                  disabled={disabled}
                  value={selectedEl.yMm}
                  onChange={(e) => {
                    const rawY = Number(e.target.value);
                    if (!Number.isFinite(rawY)) return;
                    const next = preserveVisualElementGeometry({ ...selectedEl, yMm: rawY });
                    onUpdateElement(selectedKey, next, true);
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Width (mm)</label>
                <input
                  type="number"
                  step="0.5"
                  min={1}
                  aria-label="Element Width (mm)"
                  disabled={disabled}
                  value={selectedEl.widthMm}
                  onChange={(e) => {
                    const parsedW = Number(e.target.value);
                    if (!Number.isFinite(parsedW) || parsedW <= 0) return;
                    const rawW = Math.max(1, parsedW);
                    const nextHeight = selectedEl.lockAspectRatio
                      ? Math.max(1, Math.round((rawW / Math.max(0.1, selectedEl.aspectRatio || 1)) * 100) / 100)
                      : selectedEl.heightMm;
                    const nextAspect = selectedEl.lockAspectRatio
                      ? selectedEl.aspectRatio || 1
                      : Math.max(0.1, Math.round((rawW / Math.max(1, nextHeight)) * 10000) / 10000);
                    const next = preserveVisualElementGeometry({
                      ...selectedEl,
                      widthMm: rawW,
                      heightMm: nextHeight,
                      aspectRatio: nextAspect,
                    });
                    onUpdateElement(selectedKey, next, true);
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Height (mm)</label>
                <input
                  type="number"
                  step="0.5"
                  min={1}
                  aria-label="Element Height (mm)"
                  disabled={disabled}
                  value={selectedEl.heightMm}
                  onChange={(e) => {
                    const parsedH = Number(e.target.value);
                    if (!Number.isFinite(parsedH) || parsedH <= 0) return;
                    const rawH = Math.max(1, parsedH);
                    const nextWidth = selectedEl.lockAspectRatio
                      ? Math.max(1, Math.round(rawH * Math.max(0.1, selectedEl.aspectRatio || 1) * 100) / 100)
                      : selectedEl.widthMm;
                    const nextAspect = selectedEl.lockAspectRatio
                      ? selectedEl.aspectRatio || 1
                      : Math.max(0.1, Math.round((nextWidth / Math.max(1, rawH)) * 10000) / 10000);
                    const next = preserveVisualElementGeometry({
                      ...selectedEl,
                      widthMm: nextWidth,
                      heightMm: rawH,
                      aspectRatio: nextAspect,
                    });
                    onUpdateElement(selectedKey, next, true);
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Spacing (mm)</label>
                <input
                  type="number"
                  step="0.5"
                  min={0}
                  max={30}
                  aria-label="Element Spacing (mm)"
                  disabled={disabled}
                  value={selectedEl.spacingMm}
                  onChange={(e) => {
                    const rawSpacing = Number(e.target.value);
                    if (!Number.isFinite(rawSpacing)) return;
                    const next = preserveVisualElementGeometry({
                      ...selectedEl,
                      spacingMm: rawSpacing,
                    });
                    onUpdateElement(selectedKey, next, true);
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[10px] text-slate-400 mb-1">Alignment</label>
                <select
                  aria-label="Element Text Alignment"
                  disabled={disabled}
                  value={selectedEl.align}
                  onChange={(e) => {
                    onUpdateElement(
                      selectedKey,
                      { ...selectedEl, align: e.target.value as 'left' | 'center' | 'right' },
                      true
                    );
                  }}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-100"
                >
                  <option value="left">Left</option>
                  <option value="center">Center</option>
                  <option value="right">Right</option>
                </select>
              </div>
            </div>

            {/* Typography Controls (shown for all text elements) */}
            {selectedIsText && selectedTypo && (
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-2 border-t border-slate-800/80 items-end">
                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Font Size (pt)</label>
                  <input
                    type="number"
                    step="0.5"
                    min={MIN_TEXT_FONT_SIZE_PT}
                    max={MAX_TEXT_FONT_SIZE_PT}
                    aria-label="Font Size (pt)"
                    disabled={disabled}
                    value={selectedTypo.fontSizePt}
                    onChange={(e) => {
                      const next = {
                        ...selectedEl,
                        fontSizePt: clampFontSizePt(e.target.value, selectedTypo.fontSizePt),
                      };
                      onUpdateElement(selectedKey, next, true);
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Font Weight</label>
                  <select
                    aria-label="Font Weight"
                    disabled={disabled}
                    value={selectedTypo.fontWeight}
                    onChange={(e) => {
                      onUpdateElement(
                        selectedKey,
                        { ...selectedEl, fontWeight: e.target.value as VisualTextFontWeight },
                        true
                      );
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-100"
                  >
                    <option value="400">Regular (400)</option>
                    <option value="500">Medium (500)</option>
                    <option value="600">SemiBold (600)</option>
                    <option value="700">Bold (700)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Font Family</label>
                  <select
                    aria-label="Font Family"
                    disabled={disabled}
                    value={selectedTypo.fontFamily}
                    onChange={(e) => {
                      onUpdateElement(
                        selectedKey,
                        { ...selectedEl, fontFamily: e.target.value as VisualTextFontFamily },
                        true
                      );
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-slate-100"
                  >
                    <option value="sans">Sans (Noto Sans)</option>
                    <option value="serif">Serif (Georgia)</option>
                    <option value="mono">Monospace</option>
                    <option value="noto-kannada">Noto Sans Kannada</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Line Height</label>
                  <input
                    type="number"
                    step="0.05"
                    min={MIN_TEXT_LINE_HEIGHT}
                    max={MAX_TEXT_LINE_HEIGHT}
                    aria-label="Line Height"
                    disabled={disabled}
                    value={selectedTypo.lineHeight}
                    onChange={(e) => {
                      onUpdateElement(
                        selectedKey,
                        {
                          ...selectedEl,
                          lineHeight: clampLineHeight(e.target.value, selectedTypo.lineHeight),
                        },
                        true
                      );
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-[10px] text-slate-400 mb-1">Letter Spacing (pt)</label>
                  <input
                    type="number"
                    step="0.1"
                    min={MIN_TEXT_LETTER_SPACING}
                    max={MAX_TEXT_LETTER_SPACING}
                    aria-label="Letter Spacing (pt)"
                    disabled={disabled}
                    value={selectedTypo.letterSpacing}
                    onChange={(e) => {
                      onUpdateElement(
                        selectedKey,
                        {
                          ...selectedEl,
                          letterSpacing: clampLetterSpacing(e.target.value, selectedTypo.letterSpacing),
                        },
                        true
                      );
                    }}
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs font-mono tabular-nums text-slate-100"
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-[11px]">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={isElementVisibleOnOutput(selectedKey)}
                    onChange={(e) =>
                      onUpdateElement(selectedKey, { ...selectedEl, visible: e.target.checked }, true)
                    }
                    className="rounded border-slate-700 bg-slate-900 text-indigo-600"
                  />
                  {isElementVisibleOnOutput(selectedKey) ? (
                    <Eye className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <EyeOff className="w-3.5 h-3.5 text-slate-500" />
                  )}
                  <span>Visible on Output</span>
                </label>

                <label className="inline-flex items-center gap-1.5 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={selectedEl.lockAspectRatio}
                    onChange={(e) => {
                      const locked = e.target.checked;
                      const qrAsset = companyProfile?.brandingAssets?.paymentQr;
                      const naturalQrRatio =
                        selectedKey === 'paymentQr' &&
                        qrAsset &&
                        qrAsset.widthPx > 0 &&
                        qrAsset.heightPx > 0
                          ? Math.round((qrAsset.widthPx / qrAsset.heightPx) * 10000) / 10000
                          : null;
                      const ratio =
                        locked
                          ? naturalQrRatio ||
                            Math.max(
                              0.1,
                              Math.round((selectedEl.widthMm / Math.max(1, selectedEl.heightMm)) * 10000) / 10000
                            )
                          : selectedEl.aspectRatio || 1;
                      const next = preserveVisualElementGeometry({
                        ...selectedEl,
                        lockAspectRatio: locked,
                        aspectRatio: ratio,
                      });
                      onUpdateElement(selectedKey, next, true);
                    }}
                    className="rounded border-slate-700 bg-slate-900 text-indigo-600"
                  />
                  {selectedEl.lockAspectRatio ? (
                    <Lock className="w-3.5 h-3.5 text-indigo-400" />
                  ) : (
                    <Unlock className="w-3.5 h-3.5 text-slate-500" />
                  )}
                  <span>Lock Aspect Ratio</span>
                </label>
              </div>

              <div className="flex items-center gap-1.5 text-slate-400">
                <Move className="w-3.5 h-3.5 text-slate-500" />
                <span>
                  Selected: <strong className="text-slate-200">{ELEMENT_META[selectedKey].label}</strong>
                  {selectedElGeo.exceedsPageBoundary ? (
                    <span className="ml-1.5 text-rose-400">
                      (Outside page: {selectedElGeo.boundaryViolations.join(', ')})
                    </span>
                  ) : null}
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
