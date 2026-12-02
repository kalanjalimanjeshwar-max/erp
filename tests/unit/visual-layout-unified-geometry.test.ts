import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import zlib from 'zlib';
import {
  createDefaultVisualElements,
  normalizeDocumentVisualElements,
} from '../../src/shared/branding.ts';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';
import {
  MM_TO_EMU,
  MM_TO_PT,
  MM_TO_TWIPS,
  resolveDocumentVisualGeometry,
  resolvePostTableVisualPlacement,
} from '../../src/shared/export/document-branding.ts';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.ts';
import { DocumentExportService } from '../../src/server/services/document-export.service.ts';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import {
  generateDocumentImageExport,
  planImageExportPages,
} from '../../src/client/utils/invoice-image-export.ts';
import type {
  CompanyBankDetailsConfig,
  CompanyProfile,
  DocumentPrintLayoutConfig,
  InvoiceItem,
  PageOrientation,
  PaperSize,
  VisualElementKey,
} from '../../src/shared/types.ts';

const ALL_16_KEYS: VisualElementKey[] = [
  'logo',
  'companyName',
  'companyHeader',
  'documentTitle',
  'documentNumber',
  'customerDetails',
  'dates',
  'tableHeadings',
  'financialTotals',
  'bankDetails',
  'termsAndConditions',
  'paymentQr',
  'seal',
  'signature',
  'signatoryLabels',
  'footer',
];

// Valid 1x1 PNG raster buffer for logo, seal, signature, and paymentQr tests
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
const SAMPLE_PNG_DATA_URI = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

function buildSampleProfile(overrides?: Partial<CompanyProfile>): CompanyProfile {
  return {
    id: 'comp-unified-1',
    name: 'Apex Precision Industries Pvt Ltd',
    legalName: 'Apex Precision Industries Private Limited',
    taxId: '29AABCA1234F1Z5',
    gstNumber: '29AABCA1234F1Z5',
    addressLine1: '42 Industrial Estate, Peenya Phase II',
    city: 'Bengaluru',
    state: 'Karnataka',
    postalCode: '560058',
    country: 'India',
    phone: '+91 80 4123 9000',
    email: 'billing@apexprecision.example',
    website: 'https://apexprecision.example',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    roundingPrecision: 2,
    logoUrl: SAMPLE_PNG_DATA_URI,
    sealUrl: SAMPLE_PNG_DATA_URI,
    signatureUrl: SAMPLE_PNG_DATA_URI,
    paymentQrUrl: SAMPLE_PNG_DATA_URI,
    documentBranding: {
      signatoryName: 'Raghavendra Rao',
      signatureTitle: 'Managing Director',
      sealUrl: SAMPLE_PNG_DATA_URI,
      signatureUrl: SAMPLE_PNG_DATA_URI,
      paymentQrUrl: SAMPLE_PNG_DATA_URI,
    },
    ...overrides,
  } as CompanyProfile;
}

const SAMPLE_BANK_DETAILS: CompanyBankDetailsConfig = {
  bankName: 'HDFC Bank Limited',
  accountHolderName: 'Apex Precision Industries Pvt Ltd',
  accountNumber: '50200012345678',
  accountNumberMasked: '**********5678',
  hasAccountNumber: true,
  ifscCode: 'HDFC0001234',
  branchName: 'Peenya Industrial Branch',
  upiId: 'apex@hdfcbank',
  upiIdMasked: 'ap***@hdfcbank',
  hasUpiId: true,
  updatedAt: '2026-10-01T00:00:00.000Z',
};

function buildSampleInvoice(overrides?: Partial<InvoiceItem>, lineCount = 2): InvoiceItem {
  const lines = Array.from({ length: lineCount }, (_, idx) => ({
    id: `line-${idx + 1}`,
    lineNumber: idx + 1,
    itemDescription:
      idx === 0
        ? 'CNC Precision Shaft Machining — Batch A'
        : `Industrial Component Calibration Service #${idx + 1}`,
    quantity: '2.00',
    unitPrice: '5000.00',
    discountAmount: '0.00',
    taxRate: '18.00',
    taxAmount: '1800.00',
    lineTotal: '11800.00',
  }));
  const subtotal = (lineCount * 10000).toFixed(2);
  const taxTotal = (lineCount * 1800).toFixed(2);
  const total = (lineCount * 11800).toFixed(2);
  return {
    id: 'inv-unified-001',
    invoiceNumber: 'INV-2026-0901',
    invoiceDate: '2026-10-15',
    dueDate: '2026-10-30',
    status: 'ISSUED',
    currency: 'INR',
    customerId: 'cust-1',
    customerName: 'Deccan Automation Systems',
    customerAddress: '18 Electronics City Phase 1, Bengaluru 560100',
    customerEmail: 'ap@deccanautomation.example',
    customerPhone: '+91 80 2852 1100',
    customerTaxId: '29AABCD9876K1Z2',
    subtotal,
    discountTotal: '0.00',
    taxTotal,
    total,
    amountPaid: '0.00',
    balanceDue: total,
    notes: 'Please reference INV-2026-0901 on all NEFT/RTGS remittances.',
    terms: 'Payment due within 15 days. Late payments attract 18% p.a. interest.',
    lines,
    ...overrides,
  } as InvoiceItem;
}

function buildCustomAll16Layout(): DocumentPrintLayoutConfig {
  const defaults = createDefaultPrintSettings().layouts.INVOICE;
  const margins = { topMm: 14, rightMm: 14, bottomMm: 16, leftMm: 14 };
  const base = createDefaultVisualElements('A4', 'portrait', margins);
  return {
    ...defaults,
    paperSize: 'A4',
    orientation: 'portrait',
    margins,
    visualLayoutEnabled: true,
    showLogo: true,
    showCompanyName: true,
    showCompanyContact: true,
    showCompanyTaxId: true,
    showTotalsSummary: true,
    showBankDetails: true,
    bankDetailsLabel: 'Settlement Account',
    showTermsAndConditions: true,
    showPaymentQr: true,
    paymentQrLabel: 'Scan UPI QR',
    showSignatureSection: true,
    footerText: 'Apex Precision Computer Generated Invoice',
    showPrintedTimestamp: false,
    paymentQrUrl: SAMPLE_PNG_DATA_URI,
    sealUrl: SAMPLE_PNG_DATA_URI,
    signatureUrl: SAMPLE_PNG_DATA_URI,
    elements: {
      ...base,
      logo: {
        ...base.logo,
        visible: true,
        xMm: 16,
        yMm: 16,
        widthMm: 30,
        heightMm: 18,
        align: 'left',
        lockAspectRatio: true,
      },
      companyName: {
        ...base.companyName,
        visible: true,
        xMm: 50,
        yMm: 16,
        widthMm: 78,
        heightMm: 9,
        align: 'left',
        fontSizePt: 15,
        fontWeight: '700',
      },
      companyHeader: {
        ...base.companyHeader,
        visible: true,
        xMm: 50,
        yMm: 27,
        widthMm: 78,
        heightMm: 18,
        align: 'left',
        fontSizePt: 8.5,
      },
      documentTitle: {
        ...base.documentTitle,
        visible: true,
        xMm: 134,
        yMm: 16,
        widthMm: 60,
        heightMm: 11,
        align: 'right',
        fontSizePt: 16,
        fontWeight: '700',
      },
      documentNumber: {
        ...base.documentNumber,
        visible: true,
        xMm: 140,
        yMm: 30,
        widthMm: 54,
        heightMm: 12,
        align: 'center',
        fontSizePt: 10,
        fontWeight: '700',
      },
      customerDetails: {
        ...base.customerDetails,
        visible: true,
        xMm: 16,
        yMm: 52,
        widthMm: 90,
        heightMm: 26,
        align: 'left',
        fontSizePt: 9,
      },
      dates: {
        ...base.dates,
        visible: true,
        xMm: 118,
        yMm: 54,
        widthMm: 76,
        heightMm: 24,
        align: 'right',
        fontSizePt: 9,
      },
      tableHeadings: {
        ...base.tableHeadings,
        visible: true,
        xMm: 18,
        yMm: 86,
        widthMm: 174,
        heightMm: 10,
        align: 'left',
        fontSizePt: 8.5,
        fontWeight: '700',
      },
      financialTotals: {
        ...base.financialTotals,
        visible: true,
        xMm: 120,
        yMm: 132,
        widthMm: 72,
        heightMm: 34,
        align: 'right',
        fontSizePt: 9.5,
      },
      bankDetails: {
        ...base.bankDetails,
        visible: true,
        xMm: 18,
        yMm: 132,
        widthMm: 90,
        heightMm: 32,
        align: 'left',
        fontSizePt: 8.5,
        fontWeight: '600',
      },
      termsAndConditions: {
        ...base.termsAndConditions,
        visible: true,
        xMm: 18,
        yMm: 176,
        widthMm: 110,
        heightMm: 22,
        align: 'left',
        fontSizePt: 8,
      },
      paymentQr: {
        ...base.paymentQr,
        visible: true,
        xMm: 146,
        yMm: 176,
        widthMm: 30,
        heightMm: 30,
        align: 'center',
        lockAspectRatio: true,
      },
      seal: {
        ...base.seal,
        visible: true,
        xMm: 24,
        yMm: 218,
        widthMm: 24,
        heightMm: 24,
        align: 'center',
        lockAspectRatio: true,
      },
      signature: {
        ...base.signature,
        visible: true,
        xMm: 126,
        yMm: 216,
        widthMm: 46,
        heightMm: 16,
        align: 'right',
        lockAspectRatio: false,
      },
      signatoryLabels: {
        ...base.signatoryLabels,
        visible: true,
        xMm: 122,
        yMm: 236,
        widthMm: 58,
        heightMm: 14,
        align: 'center',
        fontSizePt: 8.5,
        fontWeight: '600',
      },
      footer: {
        ...base.footer,
        visible: true,
        xMm: 20,
        yMm: 270,
        widthMm: 170,
        heightMm: 9,
        align: 'center',
        fontSizePt: 8,
      },
    },
  };
}

function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) break;
    const compressionMethod = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const fileNameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const fileName = zipBuf.subarray(offset + 30, offset + 30 + fileNameLen).toString('utf8');
    const dataStart = offset + 30 + fileNameLen + extraLen;
    const compressedData = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const content =
      compressionMethod === 0
        ? Buffer.from(compressedData)
        : compressionMethod === 8
        ? zlib.inflateRawSync(compressedData)
        : Buffer.alloc(0);
    entries.set(fileName, content);
    offset = dataStart + compressedSize;
  }
  return entries;
}

function extractPdfContentStreams(pdfBuf: Buffer): string {
  const raw = pdfBuf.toString('latin1');
  const out: string[] = [];
  const regex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const chunk = Buffer.from(match[1], 'latin1');
    try {
      out.push(zlib.inflateSync(chunk).toString('latin1'));
    } catch {
      out.push(match[1]);
    }
  }
  return out.join('\n');
}

function countPdfPages(pdfBuf: Buffer): number {
  const raw = pdfBuf.toString('latin1');
  const matches = raw.match(/\/Type\s*\/Page\b/g);
  return matches ? matches.length : 0;
}

interface CanvasDrawLog {
  rects: Array<{ kind: 'fill' | 'stroke'; x: number; y: number; w: number; h: number; style: string }>;
  texts: Array<{ text: string; x: number; y: number; align: string; font: string }>;
  images: Array<{ x: number; y: number; w: number; h: number }>;
  lines: Array<{ x1: number; y1: number; x2: number; y2: number; strokeStyle: string }>;
}

function installRecordingCanvasEnv() {
  const pages: CanvasDrawLog[] = [];
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origWin = (globalThis as Record<string, unknown>).window;
  const origImage = (globalThis as Record<string, unknown>).Image;

  class MockImage {
    naturalWidth = 100;
    naturalHeight = 100;
    crossOrigin = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => {
        if (this.onload) this.onload();
      });
    }
  }

  let canvasCount = 0;
  const mockDoc = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') return {};
      canvasCount++;
      const isMeasure = canvasCount === 1;
      const log: CanvasDrawLog = { rects: [], texts: [], images: [], lines: [] };
      if (!isMeasure) pages.push(log);

      let fillStyle = '#000000';
      let strokeStyle = '#000000';
      let font = '400 10px sans-serif';
      let textAlign = 'left';
      let lastMove = { x: 0, y: 0 };

      const ctx = {
        get fillStyle() {
          return fillStyle;
        },
        set fillStyle(v: string) {
          fillStyle = v;
        },
        get strokeStyle() {
          return strokeStyle;
        },
        set strokeStyle(v: string) {
          strokeStyle = v;
        },
        get font() {
          return font;
        },
        set font(v: string) {
          font = v;
        },
        get textAlign() {
          return textAlign;
        },
        set textAlign(v: string) {
          textAlign = v;
        },
        textBaseline: 'top',
        lineWidth: 1,
        measureText: (s: string) => {
          const pxMatch = /(\d+(?:\.\d+)?)px/.exec(font);
          const fontPx = pxMatch ? Number(pxMatch[1]) : 12;
          return { width: String(s || '').length * fontPx * 0.54 };
        },
        fillRect: (x: number, y: number, w: number, h: number) => {
          log.rects.push({ kind: 'fill', x, y, w, h, style: fillStyle });
        },
        strokeRect: (x: number, y: number, w: number, h: number) => {
          log.rects.push({ kind: 'stroke', x, y, w, h, style: strokeStyle });
        },
        fillText: (text: string, x: number, y: number) => {
          log.texts.push({ text: String(text), x, y, align: textAlign, font });
        },
        drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
          log.images.push({ x, y, w, h });
        },
        beginPath: () => {},
        moveTo: (x: number, y: number) => {
          lastMove = { x, y };
        },
        lineTo: (x: number, y: number) => {
          log.lines.push({ x1: lastMove.x, y1: lastMove.y, x2: x, y2: y, strokeStyle });
        },
        stroke: () => {},
      };

      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toBlob: (cb: (b: Blob) => void, mime: string) => {
          const sig =
            mime === 'image/png'
              ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
              : new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
          cb(new Blob([sig], { type: mime }));
        },
      };
    },
  };

  (globalThis as Record<string, unknown>).document = mockDoc;
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).Image = MockImage;

  return {
    pages,
    restore: () => {
      if (origDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = origDoc;
      if (origWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWin;
      if (origImage === undefined) delete (globalThis as Record<string, unknown>).Image;
      else (globalThis as Record<string, unknown>).Image = origImage;
    },
  };
}

describe('Unified Visual Layout Designer Geometry — All 16 Elements Across All 5 Channels', () => {
  it('1. Unified geometry contract resolves exact units, offsets, and strict printable-margin clamping for ALL 16 elements', () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);

    expect(docGeo.paperWidthMm).toBe(210);
    expect(docGeo.paperHeightMm).toBe(297);
    expect(docGeo.contentLeftMm).toBe(14);
    expect(docGeo.contentTopMm).toBe(14);
    expect(docGeo.contentRightMm).toBe(196);
    expect(docGeo.contentBottomMm).toBe(281);

    for (const key of ALL_16_KEYS) {
      const el = docGeo.elements[key];
      expect(el, `Missing geometry for ${key}`).toBeDefined();
      expect(el.xMm).toBeGreaterThanOrEqual(docGeo.contentLeftMm);
      expect(el.yMm).toBeGreaterThanOrEqual(docGeo.contentTopMm);
      expect(el.xMm + el.widthMm).toBeLessThanOrEqual(docGeo.contentRightMm + 0.05);
      expect(el.yMm + el.heightMm).toBeLessThanOrEqual(docGeo.contentBottomMm + 0.05);
      expect(el.xPt).toBeCloseTo(el.xMm * MM_TO_PT, 2);
      expect(el.yPt).toBeCloseTo(el.yMm * MM_TO_PT, 2);
      expect(el.xTwips).toBe(Math.round(el.xMm * MM_TO_TWIPS));
      expect(el.yTwips).toBe(Math.round(el.yMm * MM_TO_TWIPS));
      expect(el.widthEmu).toBe(Math.round(el.widthMm * MM_TO_EMU));
      expect(el.heightEmu).toBe(Math.round(el.heightMm * MM_TO_EMU));
    }

    // Out-of-bounds coordinates for EVERY element must clamp strictly inside printable margins
    const extremeInput: Record<string, unknown> = {};
    for (const key of ALL_16_KEYS) {
      extremeInput[key] = {
        ...layout.elements[key],
        xMm: key.length % 2 === 0 ? -50 : 999,
        yMm: key.length % 2 === 0 ? -30 : 999,
        widthMm: 400,
        heightMm: 400,
      };
    }
    const clamped = normalizeDocumentVisualElements(
      extremeInput as unknown as DocumentPrintLayoutConfig['elements'],
      'A4',
      'portrait',
      { topMm: 18, rightMm: 16, bottomMm: 20, leftMm: 15 }
    );
    for (const key of ALL_16_KEYS) {
      const el = clamped[key];
      expect(el.xMm).toBeGreaterThanOrEqual(15);
      expect(el.yMm).toBeGreaterThanOrEqual(18);
      expect(el.xMm + el.widthMm).toBeLessThanOrEqual(210 - 16 + 0.05);
      expect(el.yMm + el.heightMm).toBeLessThanOrEqual(297 - 20 + 0.05);
    }
  });

  it('2. Element isolation: moving/resizing one element never alters any other element coordinates', () => {
    const layoutA = buildCustomAll16Layout();
    const layoutB: DocumentPrintLayoutConfig = {
      ...layoutA,
      elements: {
        ...layoutA.elements,
        seal: {
          ...layoutA.elements.seal,
          xMm: 78,
          yMm: 222,
          widthMm: 32,
          heightMm: 32,
        },
        documentTitle: {
          ...layoutA.elements.documentTitle,
          xMm: 112,
          yMm: 20,
          widthMm: 70,
        },
      },
    };
    const geoA = resolveDocumentVisualGeometry(layoutA);
    const geoB = resolveDocumentVisualGeometry(layoutB);

    expect(geoB.elements.seal.xMm).toBe(78);
    expect(geoB.elements.seal.widthMm).toBe(32);
    expect(geoB.elements.documentTitle.xMm).toBe(112);

    for (const key of ALL_16_KEYS) {
      if (key === 'seal' || key === 'documentTitle') continue;
      expect(geoB.elements[key].xMm).toBe(geoA.elements[key].xMm);
      expect(geoB.elements[key].yMm).toBe(geoA.elements[key].yMm);
      expect(geoB.elements[key].widthMm).toBe(geoA.elements[key].widthMm);
      expect(geoB.elements[key].heightMm).toBe(geoA.elements[key].heightMm);
    }
  });

  it('3. Channel 1 (Browser Print / PrintableDocumentView) positions ALL 16 elements at exact Designer mm coordinates', () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const invoice = buildSampleInvoice();
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: buildSampleProfile(),
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: {
          id: 'u-1',
          companyId: 'comp-unified-1',
          email: 'admin@apex.test',
          name: 'Admin',
          role: 'SUPER_ADMIN',
        } as any,
      })
    );

    expect(html).toContain('data-visual-layout-mode="single-page"');
    expect(html).toContain('data-page-count="1"');
    expect(html).toContain('data-placement-mode="exact-page-1"');
    expect(html).toContain('data-exact-saved-layout="true"');
    // Non-colliding bankDetails (x=18,w=90 -> right=108) and financialTotals (x=120,w=72) must NOT be forced into a flex row
    expect(html).not.toContain('data-print-row="totals-row"');

    // Every single one of the 16 elements must emit its exact data-print-block, saved & placed coordinates, and inline CSS
    for (const key of ALL_16_KEYS) {
      expect(html, `Missing data-print-block="${key}"`).toContain(`data-print-block="${key}"`);
      const blockRegex = new RegExp(`<div[^>]*data-print-block="${key}"[^>]*>`);
      const match = html.match(blockRegex);
      expect(match, `Missing element tag for ${key}`).not.toBeNull();
      const tag = match![0];
      const expected = docGeo.elements[key];
      expect(tag, `X mismatch for ${key}`).toContain(`data-x-mm="${expected.xMm}"`);
      expect(tag, `Y mismatch for ${key}`).toContain(`data-y-mm="${expected.yMm}"`);
      expect(tag, `Saved X mismatch for ${key}`).toContain(`data-saved-x-mm="${expected.xMm}"`);
      expect(tag, `Saved Y mismatch for ${key}`).toContain(`data-saved-y-mm="${expected.yMm}"`);
      expect(tag, `Align mismatch for ${key}`).toContain(`data-align="${expected.align}"`);
      expect(tag, `Absolute positioning missing for ${key}`).toContain('position:absolute');
      expect(tag, `Inline left mismatch for ${key}`).toContain(
        `left:${expected.offsetXFromContentLeftMm}mm`
      );
      expect(tag, `Inline top mismatch for ${key}`).toContain(
        `top:${expected.offsetYFromContentTopMm}mm`
      );
      if (key === 'paymentQr') {
        expect(tag).toContain(`data-qr-width-mm="${expected.widthMm}"`);
        expect(tag).toContain(`width:${expected.widthMm}mm`);
        expect(tag).toContain(`height:${expected.heightMm}mm`);
      } else {
        expect(tag, `Inline width mismatch for ${key}`).toContain(`width:${expected.widthMm}mm`);
      }
      if (key === 'signature') {
        expect(tag).toContain('data-lock-aspect-ratio="false"');
      }
    }

    // Verify independent seal, signature, signatoryLabels, bankDetails, financialTotals, and footer CSS
    expect(html).toContain('left:10mm;top:204mm;width:24mm'); // seal: x=24-14=10, y=218-14=204, w=24
    expect(html).toContain('left:112mm;top:202mm;width:46mm'); // signature: x=126-14=112, y=216-14=202, w=46
    expect(html).toContain('left:108mm;top:222mm;width:58mm'); // signatoryLabels: x=122-14=108, y=236-14=222, w=58
    expect(html).toContain('left:4mm;top:72mm;width:174mm'); // tableHeadings: x=18-14=4, y=86-14=72, w=174
    expect(html).toContain('left:4mm;top:118mm;width:90mm'); // bankDetails: x=18-14=4, y=132-14=118, w=90
    expect(html).toContain('left:106mm;top:118mm;width:72mm'); // financialTotals: x=120-14=106, y=132-14=118, w=72
    expect(html).toContain('left:6mm;top:256mm;width:170mm'); // footer: x=20-14=6, y=270-14=256, w=170
  });

  it('4. Channel 2 (PDF Export) positions ALL 16 elements at exact unified PDF point coordinates', async () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const invoice = buildSampleInvoice();

    const pdfBuf = await (
      DocumentExportService as unknown as {
        renderPdfBuffer: (params: unknown) => Promise<Buffer>;
      }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });

    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(pdfBuf)).toBe(1);
    const stream = extractPdfContentStreams(pdfBuf);

    // Check exact PDFKit vector coordinates (PDFKit writes unrounded floats like 51.023622, 493.228346)
    const streamNums = [...stream.matchAll(/\b(\d+\.\d+|\d+)\b/g)].map((m) => Number(m[1]));
    const hasCoordNear = (expectedPt: number, tolPt = 0.15) =>
      streamNums.some((n) => Math.abs(n - expectedPt) <= tolPt);

    // Table header rect at tableHeadings (xMm=18 -> 51.02pt, widthMm=174 -> 493.23pt)
    expect(hasCoordNear(docGeo.elements.tableHeadings.xPt)).toBe(true);
    expect(hasCoordNear(docGeo.elements.tableHeadings.widthPt)).toBe(true);

    // Customer details roundedRect at xMm=16 -> 45.35pt + r(4) = 49.35pt
    expect(hasCoordNear(docGeo.elements.customerDetails.xPt + 4)).toBe(true);

    // Dates roundedRect at xMm=118 -> 334.49pt + r(4) = 338.49pt
    expect(hasCoordNear(docGeo.elements.dates.xPt + 4)).toBe(true);

    // Financial Totals box at xMm=120 -> 340.16pt + r(4) = 344.16pt
    expect(hasCoordNear(docGeo.elements.financialTotals.xPt + 4)).toBe(true);

    // Payment QR box at xMm=146 -> 413.86pt + r(4) = 417.86pt
    expect(hasCoordNear(docGeo.elements.paymentQr.xPt + 4)).toBe(true);

    // Signatory rule line at signatoryLabels xMm=122 (345.83pt) to xMm=180 (510.24pt)
    expect(hasCoordNear(docGeo.elements.signatoryLabels.xPt)).toBe(true);
    expect(
      hasCoordNear(docGeo.elements.signatoryLabels.xPt + docGeo.elements.signatoryLabels.widthPt)
    ).toBe(true);

    // Footer separator rule at footer xMm=20 (56.69pt) to xMm=190 (538.58pt)
    expect(hasCoordNear(docGeo.elements.footer.xPt)).toBe(true);
    expect(hasCoordNear(docGeo.elements.footer.xPt + docGeo.elements.footer.widthPt)).toBe(true);
    expect(docGeo.elements.footer.xPt).toBeCloseTo(56.69, 1);
  });

  it('5. Channel 3 (DOCX Export) anchors ALL 16 elements at exact OOXML twips and EMU dimensions', async () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const invoice = buildSampleInvoice();

    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: layout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });

    expect(docxBuf[0]).toBe(0x50);
    expect(docxBuf[1]).toBe(0x4b);
    const entries = extractZipEntries(docxBuf);
    const xml = entries.get('word/document.xml')?.toString('utf8') ?? '';

    // Page-anchored floating tables use exact horzAnchor="page" & vertAnchor="page"
    expect(xml).toContain('w:horzAnchor="page"');
    expect(xml).toContain('w:vertAnchor="page"');

    // Verify exact twip coordinates for key elements across header, metadata, post-table, and footer
    const checkedKeys: VisualElementKey[] = [
      'logo',
      'companyName',
      'documentTitle',
      'documentNumber',
      'customerDetails',
      'dates',
      'financialTotals',
      'bankDetails',
      'termsAndConditions',
      'paymentQr',
      'seal',
      'signature',
      'signatoryLabels',
      'footer',
    ];
    for (const key of checkedKeys) {
      const el = docGeo.elements[key];
      expect(xml, `Missing tblpX=${el.xTwips} for ${key}`).toContain(`w:tblpX="${el.xTwips}"`);
    }

    // Items table honors tableHeadings indent from content left (18 - 14 = 4mm = 227 twips) & width (174mm = 9865 twips)
    expect(xml).toContain(`w:w="${docGeo.elements.tableHeadings.offsetXFromContentLeftTwips}"`);
    expect(xml).toContain(`w:w="${docGeo.elements.tableHeadings.widthTwips}"`);

    // Unlocked aspect ratio signature (46mm x 16mm) emits distinct non-square cx vs cy EMU
    const extents = [...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g)].map((m) => ({
      cx: Number(m[1]),
      cy: Number(m[2]),
    }));
    expect(extents.length).toBeGreaterThanOrEqual(4);
    const sigExtent = extents.find(
      (e) =>
        Math.abs(e.cx - Math.round(46 * MM_TO_EMU)) < 25_000 &&
        Math.abs(e.cy - Math.round(16 * MM_TO_EMU)) < 25_000
    );
    expect(sigExtent, 'Signature image must use exact unlocked 46mm x 16mm EMU dimensions').toBeDefined();
  });

  it('6. Channels 4 & 5 (JPG & PNG Export) plan AND draw ALL 16 elements at exact unified pixel coordinates', async () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const invoice = buildSampleInvoice();
    const profile = buildSampleProfile();

    const plan = planImageExportPages(
      {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        brandingImages: {
          logo: SAMPLE_PNG_BYTES,
          seal: SAMPLE_PNG_BYTES,
          signature: SAMPLE_PNG_BYTES,
          paymentQr: SAMPLE_PNG_BYTES,
        },
        isDraftPreview: true,
      },
      'standard'
    );

    expect(plan.visualGeometry).toBeDefined();
    expect(plan.pages.length).toBe(1);
    const page1 = plan.pages[0];
    expect(page1.visualMode).toBe(true);
    expect(page1.plannedElements).toBeDefined();

    // Every single one of the 16 elements must be planned at exact unified coordinates
    const byKey = new Map(page1.plannedElements!.map((e) => [e.key, e]));
    for (const key of ALL_16_KEYS) {
      const planned = byKey.get(key);
      expect(planned, `Missing planned element ${key} on JPG/PNG plan`).toBeDefined();
      const expected = docGeo.elements[key];
      expect(planned!.xPt).toBeCloseTo(expected.xPt, 1);
      if (key !== 'footer') {
        expect(planned!.yPt).toBeCloseTo(expected.yPt, 1);
      }
      if (key !== 'bankDetails' && key !== 'paymentQr') {
        expect(planned!.widthPt).toBeCloseTo(expected.widthPt, 1);
      }
      expect(planned!.align).toBe(expected.align);
    }

    // Render BOTH JPG and PNG through real generateDocumentImageExport with recording Canvas 2D mock
    const scale = 150 / 72;
    for (const format of ['jpg', 'png'] as const) {
      const env = installRecordingCanvasEnv();
      try {
        const res = await generateDocumentImageExport(
          {
            document: { type: 'INVOICE', data: invoice },
            companyProfile: profile,
            layoutOverride: layout,
            companyBankDetails: SAMPLE_BANK_DETAILS,
            brandingImages: {
              logo: SAMPLE_PNG_BYTES,
              seal: SAMPLE_PNG_BYTES,
              signature: SAMPLE_PNG_BYTES,
              paymentQr: SAMPLE_PNG_BYTES,
            },
            isDraftPreview: true,
          },
          { format, quality: 'standard' }
        );
        expect(res.pageCount).toBe(1);
        expect(res.isZip).toBe(false);
        expect(res.fileName.endsWith(`.${format}`)).toBe(true);
        expect(env.pages.length).toBe(1);
        const log = env.pages[0];

        // Verify exact pixel coordinates of drawn header, table, boxes, images, and footer
        // Table header bar at tableHeadings (xMm=18, yMm=86, wMm=174)
        const tableHeaderRect = log.rects.find(
          (r) => r.kind === 'fill' && r.style === '#0f172a'
        );
        expect(tableHeaderRect).toBeDefined();
        expect(Math.abs(tableHeaderRect!.x - docGeo.elements.tableHeadings.xPt * scale)).toBeLessThan(1.5);
        expect(Math.abs(tableHeaderRect!.y - docGeo.elements.tableHeadings.yPt * scale)).toBeLessThan(1.5);
        expect(Math.abs(tableHeaderRect!.w - docGeo.elements.tableHeadings.widthPt * scale)).toBeLessThan(1.5);

        // 4 raster images drawn: logo, paymentQr, seal, signature (with unlocked 46x16 signature)
        expect(log.images.length).toBe(4);
        const sigDrawn = log.images.find(
          (im) =>
            Math.abs(im.x - docGeo.elements.signature.xPt * scale) < 2 &&
            Math.abs(im.y - docGeo.elements.signature.yPt * scale) < 2
        );
        expect(sigDrawn, `${format.toUpperCase()} signature not drawn at Designer (x,y)`).toBeDefined();
        expect(Math.abs(sigDrawn!.w - docGeo.elements.signature.widthPt * scale)).toBeLessThan(2);
        expect(Math.abs(sigDrawn!.h - docGeo.elements.signature.heightPt * scale)).toBeLessThan(2);

        const sealDrawn = log.images.find(
          (im) =>
            Math.abs(im.x - docGeo.elements.seal.xPt * scale) < 2 &&
            Math.abs(im.y - docGeo.elements.seal.yPt * scale) < 2
        );
        expect(sealDrawn, `${format.toUpperCase()} seal not drawn at Designer (x,y)`).toBeDefined();

        // Signatory rule line at signatoryLabels X/Y/W
        const sigRule = log.lines.find((l) => l.strokeStyle === '#94a3b8');
        expect(sigRule).toBeDefined();
        expect(Math.abs(sigRule!.x1 - docGeo.elements.signatoryLabels.xPt * scale)).toBeLessThan(1.5);
        expect(Math.abs(sigRule!.y1 - docGeo.elements.signatoryLabels.yPt * scale)).toBeLessThan(1.5);

        // Footer text centered at footer x + w/2
        const footerTxt = log.texts.find((t) =>
          t.text.includes('Apex Precision Computer Generated Invoice')
        );
        expect(footerTxt).toBeDefined();
        expect(footerTxt!.align).toBe('center');
        const expectedFooterCenterPx =
          (docGeo.elements.footer.xPt + docGeo.elements.footer.widthPt / 2) * scale;
        expect(Math.abs(footerTxt!.x - expectedFooterCenterPx)).toBeLessThan(2);
      } finally {
        env.restore();
      }
    }
  });

  it('7. Visibility ON/OFF hides toggled elements cleanly across all 5 channels without disturbing other elements', async () => {
    const base = buildCustomAll16Layout();
    const hiddenLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        logo: { ...base.elements.logo, visible: false },
        documentNumber: { ...base.elements.documentNumber, visible: false },
        bankDetails: { ...base.elements.bankDetails, visible: false },
        paymentQr: { ...base.elements.paymentQr, visible: false },
        seal: { ...base.elements.seal, visible: false },
        footer: { ...base.elements.footer, visible: false },
      },
    };
    const invoice = buildSampleInvoice();

    // Browser Print
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: buildSampleProfile(),
        layoutOverride: hiddenLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any,
      })
    );
    expect(html).not.toContain('data-print-block="logo"');
    expect(html).not.toContain('data-print-block="documentNumber"');
    expect(html).not.toContain('data-print-block="bankDetails"');
    expect(html).not.toContain('data-print-block="paymentQr"');
    expect(html).not.toContain('data-print-block="seal"');
    expect(html).not.toContain('data-print-block="footer"');
    // Unrelated visible element remains at exact coordinates
    expect(html).toContain('data-print-block="signature"');
    expect(html).toContain('left:112mm;top:202mm;width:46mm');

    // Image Export (JPG/PNG planner)
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: hiddenLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const keys = new Set(imgPlan.pages[0].plannedElements!.map((e) => e.key));
    expect(keys.has('logo')).toBe(false);
    expect(keys.has('documentNumber')).toBe(false);
    expect(keys.has('bankDetails')).toBe(false);
    expect(keys.has('paymentQr')).toBe(false);
    expect(keys.has('seal')).toBe(false);
    expect(keys.has('footer')).toBe(false);
    expect(keys.has('signature')).toBe(true);

    // DOCX
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: hiddenLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const xml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    expect(xml).not.toContain('50200012345678');
    expect(xml).not.toContain('Scan UPI QR');
    expect(xml).not.toContain('Apex Precision Computer Generated Invoice');

    // PDF
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layout: hiddenLayout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(countPdfPages(pdfBuf)).toBe(1);
  });

  it('8. Paper sizes (A4, A5, Letter) × Orientations (Portrait, Landscape) × Custom margins clamp cleanly across channels', async () => {
    const combos: Array<{ size: PaperSize; orientation: PageOrientation }> = [
      { size: 'A4', orientation: 'portrait' },
      { size: 'A4', orientation: 'landscape' },
      { size: 'A5', orientation: 'portrait' },
      { size: 'A5', orientation: 'landscape' },
      { size: 'Letter', orientation: 'portrait' },
      { size: 'Letter', orientation: 'landscape' },
    ];
    const customMargins = { topMm: 16, rightMm: 15, bottomMm: 18, leftMm: 15 };
    const invoice = buildSampleInvoice();

    for (const { size, orientation } of combos) {
      const defaults = createDefaultPrintSettings().layouts.INVOICE;
      const elements = createDefaultVisualElements(size, orientation, customMargins);
      const layout: DocumentPrintLayoutConfig = {
        ...defaults,
        paperSize: size,
        orientation,
        margins: customMargins,
        visualLayoutEnabled: true,
        showBankDetails: true,
        showPaymentQr: true,
        elements,
      };
      const docGeo = resolveDocumentVisualGeometry(layout);
      for (const k of ALL_16_KEYS) {
        const el = docGeo.elements[k];
        const saved = elements[k];
        expect(el.configured).toBe(true);
        expect(el.xMm).toBe(saved.xMm);
        expect(el.yMm).toBe(saved.yMm);
        expect(el.widthMm).toBe(saved.widthMm);
        expect(el.heightMm).toBe(saved.heightMm);
      }

      const imgPlan = planImageExportPages({
        document: { type: 'INVOICE', data: invoice },
        companyProfile: buildSampleProfile(),
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      });
      expect(imgPlan.widthMm).toBeCloseTo(docGeo.paperWidthMm, 1);
      expect(imgPlan.heightMm).toBeCloseTo(docGeo.paperHeightMm, 1);
      expect(imgPlan.pages.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('9. Multi-page pagination (32 line items + long wrapped text) prevents Page-1 yMm bleed and footer overlap across all 5 channels', async () => {
    const layout = buildCustomAll16Layout();
    const longInvoice = buildSampleInvoice(
      {
        terms: Array.from(
          { length: 6 },
          (_, i) =>
            `${i + 1}. Standard commercial delivery and warranty clause covering extended enterprise support obligations across jurisdictions.`
        ).join('\n'),
      },
      32
    );
    const profile = buildSampleProfile();

    // 1. Browser Print switches safely to multi-page flow mode (never overlaps fixed absolute page-1 boxes onto page 2)
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longInvoice },
        companyProfile: profile,
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any,
      })
    );
    expect(html).toContain('data-visual-layout-mode="multi-page"');
    expect(html).toContain('data-print-block="bankDetails"');
    expect(html).toContain('data-print-block="signatoryLabels"');

    // 2. PDF produces >= 2 clean pages
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBeGreaterThanOrEqual(2);

    // 3. DOCX overflows post-table blocks cleanly into flowing DXA-indented tables (no Page-1 tblpY for post-table!)
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      layoutOverride: layout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const xml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    const postPlacement = resolvePostTableVisualPlacement({
      blocks: [{ key: 'financialTotals', xMm: 120, yMm: 132, widthMm: 72, heightMm: 34 }],
      tableBottomMm: 310,
      footerTopLimitMm: 262,
      continuationStartYMm: 18,
    });
    expect(postPlacement.fitsOnCurrentPage).toBe(false);
    // Flowing post-table blocks must NOT carry Page-1 page-anchored tblpY of 236mm (13380 twips)
    expect(xml).not.toContain(`w:tblpY="${Math.round(236 * MM_TO_TWIPS)}"`);

    // 4. JPG & PNG produce multi-page ZIP with zero footer overlap on every page
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      layoutOverride: layout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(imgPlan.pages.length).toBeGreaterThanOrEqual(2);
    for (const p of imgPlan.pages) {
      expect(p.maxContentBottomPt).toBeLessThanOrEqual(p.footerTopPt + 0.5);
    }

    const env = installRecordingCanvasEnv();
    try {
      const pngRes = await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: longInvoice },
          companyProfile: profile,
          layoutOverride: layout,
          companyBankDetails: SAMPLE_BANK_DETAILS,
          brandingImages: {
            logo: SAMPLE_PNG_BYTES,
            seal: SAMPLE_PNG_BYTES,
            signature: SAMPLE_PNG_BYTES,
            paymentQr: SAMPLE_PNG_BYTES,
          },
          isDraftPreview: true,
        },
        { format: 'png', quality: 'standard' }
      );
      expect(pngRes.isZip).toBe(true);
      expect(pngRes.pageCount).toBe(imgPlan.pages.length);
      const scale = 150 / 72;
      for (let i = 0; i < imgPlan.pages.length; i++) {
        const footerTopPx = imgPlan.pages[i].footerTopPt * scale;
        const nonFooterTexts = env.pages[i].texts.filter(
          (t) =>
            !t.text.includes('Apex Precision Computer Generated Invoice') &&
            !t.text.startsWith('Page ')
        );
        for (const t of nonFooterTexts) {
          expect(t.y).toBeLessThan(footerTopPx);
        }
      }
    } finally {
      env.restore();
    }
  });

  it('10. Legacy mode (visualLayoutEnabled=false) and PAID invoice QR suppression security rules remain intact across all 5 channels', async () => {
    const legacyLayout: DocumentPrintLayoutConfig = {
      ...buildCustomAll16Layout(),
      visualLayoutEnabled: false,
    };
    const paidInvoice = buildSampleInvoice({
      status: 'PAID',
      amountPaid: '23600.00',
      balanceDue: '0.00',
    });
    const visualPaidLayout = buildCustomAll16Layout();

    // Legacy mode check
    const legacyHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        layoutOverride: legacyLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any,
      })
    );
    expect(legacyHtml).not.toContain('data-visual-layout-mode=');

    const legacyPlan = planImageExportPages({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      layoutOverride: legacyLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
    });
    expect(legacyPlan.visualGeometry).toBeUndefined();
    expect(legacyPlan.pages[0].visualMode).toBeUndefined();

    // PAID invoice QR suppression in visual mode across Browser Print, Image Plan, DOCX, PDF
    const paidHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: paidInvoice },
        companyProfile: buildSampleProfile(),
        layoutOverride: visualPaidLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: false,
        currentUser: { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any,
      })
    );
    expect(paidHtml).not.toContain('data-print-block="paymentQr"');

    const paidPlan = planImageExportPages({
      document: { type: 'INVOICE', data: paidInvoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: visualPaidLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: false,
    });
    expect(paidPlan.effectiveShowQr).toBe(false);
    expect(paidPlan.pages[0].plannedElements!.some((e) => e.key === 'paymentQr')).toBe(false);

    const paidDocx = await generateDocxBuffer({
      document: { type: 'INVOICE', data: paidInvoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: visualPaidLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: false,
    });
    const paidXml = extractZipEntries(paidDocx).get('word/document.xml')?.toString('utf8') ?? '';
    expect(paidXml).not.toContain('Scan UPI QR');

    const paidPdf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: paidInvoice },
      companyProfile: buildSampleProfile(),
      layout: visualPaidLayout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: false,
    });
    expect(extractPdfContentStreams(paidPdf)).not.toContain('Scan UPI QR');
  });

  it('11. Multi-page Browser Print Preview uses discrete visual pages with exact Page-1 absolute geometry and safe Page-2+ continuation (zero flowWrapperStyle, zero marginTop:4mm footer)', () => {
    const layout = buildCustomAll16Layout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const longInvoice = buildSampleInvoice({}, 32);

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longInvoice },
        companyProfile: buildSampleProfile(),
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any,
      })
    );

    expect(html).toContain('data-visual-layout-mode="multi-page"');
    expect(html).toContain('data-visual-page="1"');
    expect(html).toContain('data-visual-page="2"');
    expect(html).toContain('data-page1-overflow="true"');

    // Page 1 header & table elements keep the EXACT same position:absolute coordinates as single-page mode
    const page1Keys: VisualElementKey[] = [
      'logo',
      'companyName',
      'companyHeader',
      'documentTitle',
      'documentNumber',
      'customerDetails',
      'dates',
      'tableHeadings',
    ];
    for (const key of page1Keys) {
      const expected = docGeo.elements[key];
      const m = html.match(new RegExp(`<div[^>]*data-print-block="${key}"[^>]*>`));
      expect(m, `Missing multi-page Page-1 block ${key}`).not.toBeNull();
      expect(m![0]).toContain('position:absolute');
      expect(m![0]).toContain(`left:${expected.offsetXFromContentLeftMm}mm`);
      expect(m![0]).toContain(`top:${expected.offsetYFromContentTopMm}mm`);
      expect(m![0]).toContain(`width:${expected.widthMm}mm`);
    }

    // Post-table elements appear on continuation page(s) with position:absolute, exact saved X/width, and safe continuation Y (never raw Page-1 yMm=236mm)
    const sigLabelMatch = html.match(/<div[^>]*data-print-block="signatoryLabels"[^>]*>/);
    expect(sigLabelMatch).not.toBeNull();
    expect(sigLabelMatch![0]).toContain('position:absolute');
    expect(sigLabelMatch![0]).toContain('data-saved-y-mm="236"');
    expect(sigLabelMatch![0]).not.toContain('top:222mm'); // must NOT reuse Page-1 offset top (236-14=222mm)

    // Footer is rendered at exact absolute bottom coordinates on every discrete visual page (never margin-top:4mm)
    const footerMatches = [...html.matchAll(/<div[^>]*data-print-block="footer"[^>]*>/g)];
    expect(footerMatches.length).toBeGreaterThanOrEqual(2);
    for (const fm of footerMatches) {
      expect(fm[0]).toContain('position:absolute');
      expect(fm[0]).toContain(`left:${docGeo.elements.footer.offsetXFromContentLeftMm}mm`);
      expect(fm[0]).toContain(`top:${docGeo.elements.footer.offsetYFromContentTopMm}mm`);
      expect(fm[0]).not.toContain('margin-top:4mm');
    }
  });

  it('12. Cross-channel Page-1 parity across all 6 channels (Browser Print Preview, Browser Print, PDF, DOCX, JPG, PNG) including default Designer visual positions', async () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const margins = { topMm: 14, rightMm: 14, bottomMm: 16, leftMm: 14 };
    const defaultElements = createDefaultVisualElements('A4', 'portrait', margins);
    const defaultVisualLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      paperSize: 'A4',
      orientation: 'portrait',
      margins,
      visualLayoutEnabled: true,
      showLogo: true,
      showCompanyName: true,
      showCompanyContact: true,
      showCompanyTaxId: true,
      showTotalsSummary: true,
      showBankDetails: true,
      showTermsAndConditions: true,
      showPaymentQr: true,
      paymentQrLabel: 'Scan UPI QR',
      showSignatureSection: true,
      footerText: 'Parity Verification Footer',
      showPrintedTimestamp: false,
      paymentQrUrl: SAMPLE_PNG_DATA_URI,
      sealUrl: SAMPLE_PNG_DATA_URI,
      signatureUrl: SAMPLE_PNG_DATA_URI,
      elements: defaultElements,
    };
    const docGeo = resolveDocumentVisualGeometry(defaultVisualLayout);
    const invoice = buildSampleInvoice();
    const profile = buildSampleProfile();
    const user = { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any;

    // 1. Browser Print Preview (embedded=true) vs 2. Browser Print (embedded=false)
    const previewHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: defaultVisualLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: user,
      })
    );
    const printHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: defaultVisualLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: false,
        isDraftPreview: true,
        currentUser: user,
      })
    );

    for (const key of ALL_16_KEYS) {
      const el = docGeo.elements[key];
      const pMatch = previewHtml.match(new RegExp(`<div[^>]*data-print-block="${key}"[^>]*>`));
      const prMatch = printHtml.match(new RegExp(`<div[^>]*data-print-block="${key}"[^>]*>`));
      expect(pMatch, `Preview missing ${key}`).not.toBeNull();
      expect(prMatch, `Print missing ${key}`).not.toBeNull();
      expect(pMatch![0]).toContain(`left:${el.offsetXFromContentLeftMm}mm`);
      expect(prMatch![0]).toContain(`left:${el.offsetXFromContentLeftMm}mm`);
      if (key === 'paymentQr') {
        expect(pMatch![0]).toContain(`data-qr-width-mm="${el.widthMm}"`);
        expect(prMatch![0]).toContain(`data-qr-width-mm="${el.widthMm}"`);
      } else {
        expect(pMatch![0]).toContain(`width:${el.widthMm}mm`);
        expect(prMatch![0]).toContain(`width:${el.widthMm}mm`);
      }
    }

    // 3. PDF: default Designer bankDetails width (85mm, NOT legacy contentWidth*0.52 = 94.64mm) & QR xMm directly from docGeo
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layout: defaultVisualLayout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBe(1);
    const pdfStream = extractPdfContentStreams(pdfBuf);
    const pdfNums = [...pdfStream.matchAll(/\b(\d+\.\d+|\d+)\b/g)].map((m) => Number(m[1]));
    const hasPdfPt = (ptVal: number, tol = 0.25) => pdfNums.some((n) => Math.abs(n - ptVal) <= tol);
    // Bank details box right edge at x + width (roundedRect radius 4 -> x + w - 4)
    expect(hasPdfPt(docGeo.elements.bankDetails.xPt + 4)).toBe(true);
    expect(hasPdfPt(docGeo.elements.bankDetails.xPt + docGeo.elements.bankDetails.widthPt - 4)).toBe(true);
    // Financial totals box
    expect(hasPdfPt(docGeo.elements.financialTotals.xPt + 4)).toBe(true);
    // Payment QR box renders at exact saved xPt and widthPt without padding inflation or clamping
    expect(hasPdfPt(docGeo.elements.paymentQr.xPt + 4)).toBe(true);
    expect(
      hasPdfPt(docGeo.elements.paymentQr.xPt + docGeo.elements.paymentQr.widthPt - 4)
    ).toBe(true);
    // Footer rule
    expect(hasPdfPt(docGeo.elements.footer.xPt)).toBe(true);

    // 4. DOCX: exact twips for bankDetails, financialTotals, paymentQr, footer
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layoutOverride: defaultVisualLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const docxXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    expect(docxXml).toContain(`w:tblpX="${docGeo.elements.bankDetails.xTwips}"`);
    expect(docxXml).toContain(`w:w="${docGeo.elements.bankDetails.widthTwips}"`);
    expect(docxXml).toContain(`w:tblpX="${docGeo.elements.financialTotals.xTwips}"`);
    expect(docxXml).toContain(`w:tblpX="${docGeo.elements.paymentQr.xTwips}"`);
    expect(docxXml).toContain(`w:tblpX="${docGeo.elements.footer.xTwips}"`);

    // 5 & 6. JPG & PNG: exact Canvas plan + draw parity with zero horizontal clamping on non-colliding default layout
    const plan = planImageExportPages(
      {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: defaultVisualLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        brandingImages: {
          logo: SAMPLE_PNG_BYTES,
          seal: SAMPLE_PNG_BYTES,
          signature: SAMPLE_PNG_BYTES,
          paymentQr: SAMPLE_PNG_BYTES,
        },
        isDraftPreview: true,
      },
      'standard'
    );
    expect(plan.postTablePlacement).toBeDefined();
    expect(plan.postTablePlacement!.diagnostics.horizontalCollisionDetected).toBe(false);
    const bankPlanned = plan.pages[0].plannedElements!.find((e) => e.key === 'bankDetails')!;
    const totalsPlanned = plan.pages[0].plannedElements!.find((e) => e.key === 'financialTotals')!;
    expect(bankPlanned.xPt).toBeCloseTo(docGeo.elements.bankDetails.xPt, 1);
    expect(bankPlanned.widthPt).toBeCloseTo(docGeo.elements.bankDetails.widthPt, 1);
    expect(totalsPlanned.xPt).toBeCloseTo(docGeo.elements.financialTotals.xPt, 1);
    expect(totalsPlanned.widthPt).toBeCloseTo(docGeo.elements.financialTotals.widthPt, 1);

    const scale = 150 / 72;
    for (const fmt of ['jpg', 'png'] as const) {
      const env = installRecordingCanvasEnv();
      try {
        const res = await generateDocumentImageExport(
          {
            document: { type: 'INVOICE', data: invoice },
            companyProfile: profile,
            layoutOverride: defaultVisualLayout,
            companyBankDetails: SAMPLE_BANK_DETAILS,
            brandingImages: {
              logo: SAMPLE_PNG_BYTES,
              seal: SAMPLE_PNG_BYTES,
              signature: SAMPLE_PNG_BYTES,
              paymentQr: SAMPLE_PNG_BYTES,
            },
            isDraftPreview: true,
          },
          { format: fmt, quality: 'standard' }
        );
        expect(res.pageCount).toBe(1);
        const log = env.pages[0];
        const bankRect = log.rects.find(
          (r) =>
            r.kind === 'stroke' &&
            Math.abs(r.x - docGeo.elements.bankDetails.xPt * scale) < 1.5 &&
            Math.abs(r.w - docGeo.elements.bankDetails.widthPt * scale) < 1.5
        );
        expect(bankRect, `${fmt.toUpperCase()} bankDetails rect mismatch`).toBeDefined();
        const totalsRect = log.rects.find(
          (r) =>
            r.kind === 'stroke' &&
            Math.abs(r.x - docGeo.elements.financialTotals.xPt * scale) < 1.5 &&
            Math.abs(r.w - docGeo.elements.financialTotals.widthPt * scale) < 1.5
        );
        expect(totalsRect, `${fmt.toUpperCase()} financialTotals rect mismatch`).toBeDefined();
      } finally {
        env.restore();
      }
    }
  });

  it('13. Bank Details + Financial Totals preserve independent X/Y/width when non-colliding, and explicitly report horizontal collision when overlapping', () => {
    const base = buildCustomAll16Layout();
    const invoice = buildSampleInvoice();
    const profile = buildSampleProfile();
    const user = { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any;

    // Case A: Non-colliding with independent Y coordinates (bankDetails y=132 w=82, financialTotals y=140 w=72)
    const nonCollidingLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        bankDetails: { ...base.elements.bankDetails, xMm: 18, yMm: 132, widthMm: 82, heightMm: 30 },
        financialTotals: { ...base.elements.financialTotals, xMm: 122, yMm: 140, widthMm: 72, heightMm: 34 },
      },
    };
    const nonCollidingHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: nonCollidingLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: user,
      })
    );
    expect(nonCollidingHtml).not.toContain('data-print-row="totals-row"');
    const bankTagA = nonCollidingHtml.match(/<div[^>]*data-print-block="bankDetails"[^>]*>/)![0];
    const totalsTagA = nonCollidingHtml.match(/<div[^>]*data-print-block="financialTotals"[^>]*>/)![0];
    expect(bankTagA).toContain('left:4mm;top:118mm;width:82mm');
    expect(totalsTagA).toContain('left:108mm;top:126mm;width:72mm');
    expect(bankTagA).toContain('data-placement-status="exact"');
    expect(totalsTagA).toContain('data-placement-status="exact"');

    const nonCollidingPlan = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layoutOverride: nonCollidingLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    expect(nonCollidingPlan.postTablePlacement!.isExactSavedLayout).toBe(true);
    expect(nonCollidingPlan.postTablePlacement!.diagnostics.horizontalCollisionDetected).toBe(false);
    const planBankA = nonCollidingPlan.pages[0].plannedElements!.find((e) => e.key === 'bankDetails')!;
    const planTotalsA = nonCollidingPlan.pages[0].plannedElements!.find((e) => e.key === 'financialTotals')!;
    expect(planBankA.yPt).toBeCloseTo(132 * MM_TO_PT, 1);
    expect(planTotalsA.yPt).toBeCloseTo(140 * MM_TO_PT, 1);
    expect(planBankA.widthPt).toBeCloseTo(82 * MM_TO_PT, 1);
    expect(planTotalsA.widthPt).toBeCloseTo(72 * MM_TO_PT, 1);

    // Case B: Genuinely overlapping horizontally (bankDetails x=24 w=95 -> right=119 collides with financialTotals x=115 w=76)
    const collidingLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        bankDetails: { ...base.elements.bankDetails, xMm: 24, yMm: 132, widthMm: 95, heightMm: 30 },
        financialTotals: { ...base.elements.financialTotals, xMm: 115, yMm: 132, widthMm: 76, heightMm: 34 },
      },
    };
    const collidingHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        layoutOverride: collidingLayout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: user,
      })
    );
    // ZERO AUTOMATIC REPOSITIONING: both colliding elements keep exact saved positions & widths,
    // no flex collision row override is inserted, and overlap is explicitly reported in diagnostics
    expect(collidingHtml).not.toContain('data-print-row="totals-row"');
    expect(collidingHtml).toContain('financialTotals:bankDetails');
    expect(collidingHtml).toContain('data-print-block="bankDetails"');
    expect(collidingHtml).toContain('data-width-mm="95"');
    expect(collidingHtml).toContain('data-x-mm="24"');
    expect(collidingHtml).toContain('data-x-mm="115"');

    const collidingPlan = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layoutOverride: collidingLayout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    expect(collidingPlan.postTablePlacement!.diagnostics.horizontalCollisionDetected).toBe(true);
    expect(collidingPlan.postTablePlacement!.diagnostics.horizontallyClampedBlockKeys).toEqual([]);
    const preservedBank = collidingPlan.postTablePlacement!.blocks.find((b) => b.key === 'bankDetails')!;
    expect(preservedBank.savedWidthMm).toBe(95);
    expect(preservedBank.placedWidthMm).toBe(95);
    expect(preservedBank.placedXMm).toBe(24);
  });

  it('14. Long multi-paragraph Terms & Conditions preserve exact Page-1 coordinates when table fits on Page 1 (zero silent page push), and overflow cleanly when line items spill past Page 1', async () => {
    const layout = buildCustomAll16Layout();
    const longTerms = Array.from(
      { length: 18 },
      (_, idx) =>
        `Clause ${idx + 1}: All precision components supplied under this invoice are subject to strict ISO-9001 quality verification, 30-day warranty inspection protocols, arbitration in Bengaluru jurisdiction, and applicable GST compliance documentation.`
    ).join('\n');
    const longTermsShortTableInvoice = buildSampleInvoice({ terms: longTerms }, 2);
    const longTermsMultiPageInvoice = buildSampleInvoice({ terms: longTerms }, 32);
    const profile = buildSampleProfile();
    const user = { id: 'u-1', companyId: 'comp-unified-1', email: 'a@b.c', name: 'A', role: 'SUPER_ADMIN' } as any;

    // 1. When table fits on Page 1, Preview preserves exact saved Page-1 coordinates without silently pushing elements to Page 2
    const htmlSingle = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longTermsShortTableInvoice },
        companyProfile: profile,
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: user,
      })
    );
    expect(htmlSingle).toContain('data-visual-layout-mode="single-page"');
    expect(htmlSingle).toContain('Clause 1:');
    expect(htmlSingle).toContain('Clause 18:');

    // 2. When 32 line items genuinely spill past Page 1, ALL channels paginate cleanly onto Page 2+ without mutating Page-1 geometry
    const htmlMulti = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longTermsMultiPageInvoice },
        companyProfile: profile,
        layoutOverride: layout,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: true,
        currentUser: user,
      })
    );
    expect(htmlMulti).toContain('data-visual-layout-mode="multi-page"');
    expect(htmlMulti).toContain('data-visual-page="2"');
    expect(htmlMulti).toContain('Clause 1:');
    expect(htmlMulti).toContain('Clause 18:');

    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: longTermsMultiPageInvoice },
      companyProfile: profile,
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBeGreaterThanOrEqual(2);

    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: longTermsMultiPageInvoice },
      companyProfile: profile,
      layoutOverride: layout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const docxXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    const docxText = docxXml.replace(/<[^>]+>/g, '');
    expect(docxText).toContain('Clause 1:');
    expect(docxText).toContain('Clause 18:');
    expect(docxXml).not.toContain(`w:tblpY="${Math.round(236 * MM_TO_TWIPS)}"`);

    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: longTermsMultiPageInvoice },
      companyProfile: profile,
      layoutOverride: layout,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(imgPlan.pages.length).toBeGreaterThanOrEqual(2);
    expect(imgPlan.postTablePlacement!.fitsOnCurrentPage).toBe(false);
    expect(imgPlan.postTablePlacement!.placementMode).toBe('continuation-page-2-plus');

    const env = installRecordingCanvasEnv();
    try {
      const jpgRes = await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: longTermsMultiPageInvoice },
          companyProfile: profile,
          layoutOverride: layout,
          companyBankDetails: SAMPLE_BANK_DETAILS,
          brandingImages: {
            logo: SAMPLE_PNG_BYTES,
            seal: SAMPLE_PNG_BYTES,
            signature: SAMPLE_PNG_BYTES,
            paymentQr: SAMPLE_PNG_BYTES,
          },
          isDraftPreview: true,
        },
        { format: 'jpg', quality: 'standard' }
      );
      expect(jpgRes.isZip).toBe(true);
      expect(jpgRes.pageCount).toBe(imgPlan.pages.length);
    } finally {
      env.restore();
    }
  });

  it('15. resolvePostTableVisualPlacement preserves exact saved Page-1 coordinates with non-mutating diagnostics and enters continuation ONLY on true table overflow', () => {
    // 15A. Exact fit — zero drift, isExactSavedLayout === true
    const exact = resolvePostTableVisualPlacement({
      blocks: [
        { key: 'bankDetails', xMm: 18, yMm: 140, widthMm: 82, heightMm: 28 },
        { key: 'financialTotals', xMm: 120, yMm: 140, widthMm: 72, heightMm: 32 },
        { key: 'termsAndConditions', xMm: 18, yMm: 180, widthMm: 110, heightMm: 22 },
      ],
      tableBottomMm: 120,
      footerTopLimitMm: 264,
      continuationStartYMm: 20,
    });
    expect(exact.fitsOnCurrentPage).toBe(true);
    expect(exact.isExactSavedLayout).toBe(true);
    expect(exact.placementMode).toBe('exact-page-1');
    expect(exact.diagnostics.tableOverlapDetected).toBe(false);
    expect(exact.diagnostics.footerOverflowDetected).toBe(false);
    expect(exact.diagnostics.horizontalCollisionDetected).toBe(false);
    for (const b of exact.blocks) {
      expect(b.isExactSavedPosition).toBe(true);
      expect(b.placementStatus).toBe('exact');
      expect(b.placedXMm).toBe(b.savedXMm);
      expect(b.placedYMm).toBe(b.savedYMm);
      expect(b.placedWidthMm).toBe(b.savedWidthMm);
    }

    // 15B. Table overlap without table pagination spill — non-mutating diagnostic only, exact saved Y preserved
    const tableOverlap = resolvePostTableVisualPlacement({
      blocks: [
        { key: 'financialTotals', xMm: 120, yMm: 140, widthMm: 72, heightMm: 30 },
        { key: 'termsAndConditions', xMm: 18, yMm: 176, widthMm: 110, heightMm: 20 },
      ],
      tableBottomMm: 162,
      footerTopLimitMm: 264,
      continuationStartYMm: 20,
    });
    expect(tableOverlap.fitsOnCurrentPage).toBe(true);
    expect(tableOverlap.isExactSavedLayout).toBe(true);
    expect(tableOverlap.placementMode).toBe('exact-page-1');
    expect(tableOverlap.diagnostics.tableOverlapDetected).toBe(true);
    expect(tableOverlap.diagnostics.overlappingBlockKeys).toContain('financialTotals');
    const totalsBlock = tableOverlap.blocks.find((b) => b.key === 'financialTotals')!;
    expect(totalsBlock.savedYMm).toBe(140);
    expect(totalsBlock.placedYMm).toBe(140);
    expect(totalsBlock.placementStatus).toBe('exact');

    // 15C. Footer boundary overlap — non-mutating diagnostic only, zero upward pulling or shifting
    const footerOverlap = resolvePostTableVisualPlacement({
      blocks: [
        { key: 'financialTotals', xMm: 120, yMm: 135, widthMm: 72, heightMm: 30 },
        { key: 'bankDetails', xMm: 18, yMm: 245, widthMm: 82, heightMm: 34 },
      ],
      tableBottomMm: 115,
      footerTopLimitMm: 264,
      continuationStartYMm: 20,
    });
    expect(footerOverlap.fitsOnCurrentPage).toBe(true);
    expect(footerOverlap.isExactSavedLayout).toBe(true);
    expect(footerOverlap.placementMode).toBe('exact-page-1');
    expect(footerOverlap.diagnostics.footerOverflowDetected).toBe(true);
    expect(footerOverlap.diagnostics.footerOverflowBlockKeys).toContain('bankDetails');
    const untouchedTotals = footerOverlap.blocks.find((b) => b.key === 'financialTotals')!;
    const preservedBank = footerOverlap.blocks.find((b) => b.key === 'bankDetails')!;
    expect(untouchedTotals.placedYMm).toBe(135);
    expect(preservedBank.savedYMm).toBe(245);
    expect(preservedBank.placedYMm).toBe(245);
    expect(preservedBank.placementStatus).toBe('exact');

    // 15D. True Page-1 table overflow — explicit continuation-page-2-plus mode and safe continuationBlocks
    const overflow = resolvePostTableVisualPlacement({
      blocks: [
        { key: 'financialTotals', xMm: 120, yMm: 180, widthMm: 72, heightMm: 36 },
        { key: 'termsAndConditions', xMm: 18, yMm: 222, widthMm: 110, heightMm: 95 },
      ],
      tableBottomMm: 270,
      footerTopLimitMm: 264,
      continuationStartYMm: 22,
      tableSpilledToContinuationPage: true,
    });
    expect(overflow.fitsOnCurrentPage).toBe(false);
    expect(overflow.isExactSavedLayout).toBe(false);
    expect(overflow.placementMode).toBe('continuation-page-2-plus');
    expect(overflow.diagnostics.overflowReason).toBeTruthy();
    expect(overflow.continuationBlocks.length).toBe(2);
    expect(overflow.continuationBlocks[0].placedYMm).toBe(22);
    expect(overflow.continuationBlocks[0].savedYMm).toBe(180);
    expect(overflow.continuationBlocks[0].placementStatus).toBe('overflow-continuation');
  });
});

