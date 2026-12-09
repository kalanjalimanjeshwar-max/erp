import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import zlib from 'zlib';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  createDefaultVisualElements,
  isVisualElementGeometryConfigured,
  moveVisualElementExact,
  preserveVisualElementGeometry,
  resizeVisualElementFromHandleExact,
} from '../../src/shared/branding.ts';
import {
  createDefaultPrintSettings,
  mergeDocumentPrintSettings,
} from '../../src/shared/print-settings.ts';
import {
  isAuthoritativeBankDetailsVisible,
  MM_TO_PT,
  MM_TO_TWIPS,
  resolveDocumentTableColumns,
  resolveDocumentVisualGeometry,
  shouldDisplayPaymentQr,
} from '../../src/shared/export/document-branding.ts';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.ts';
import { buildDocumentSpreadsheetRows } from '../../src/shared/export/xlsx-builder.ts';
import { DocumentExportService } from '../../src/server/services/document-export.service.ts';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { VisualLayoutCanvas } from '../../src/client/components/company/VisualLayoutCanvas.tsx';
import {
  generateDocumentImageExport,
  planImageExportPages,
} from '../../src/client/utils/invoice-image-export.ts';
import type {
  CompanyBankDetailsConfig,
  CompanyProfile,
  DocumentPrintLayoutConfig,
  DocumentVisualElements,
  InvoiceItem,
  PageOrientation,
  PaperSize,
  VisualElementKey,
} from '../../src/shared/types.ts';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SAMPLE_PNG_BYTES = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
const SAMPLE_PNG_DATA_URI = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

const ADMIN_USER = {
  id: 'u-admin-1',
  companyId: 'comp-parity-1',
  email: 'admin@coreerp.test',
  name: 'CoreERP Admin',
  role: 'SUPER_ADMIN',
} as any;

const SAMPLE_BANK_DETAILS: CompanyBankDetailsConfig = {
  accountHolderName: 'Apex Precision Industries Pvt Ltd',
  bankName: 'HDFC Bank',
  accountNumber: '50200099887766',
  accountNumberMasked: '**********7766',
  hasAccountNumber: true,
  ifscCode: 'HDFC0001234',
  branchName: 'Peenya Industrial Branch',
  upiId: 'apex@hdfcbank',
  hasUpiId: true,
};

function buildSampleProfile(overrides?: Partial<CompanyProfile>): CompanyProfile {
  return {
    id: 'comp-parity-1',
    code: 'APEX',
    name: 'Apex Precision Industries Pvt Ltd',
    legalName: 'Apex Precision Industries Private Limited',
    taxId: '29AABCA1234F1Z5',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    addressLine1: 'Plot 42, Peenya Industrial Area',
    addressLine2: 'Phase 3',
    city: 'Bengaluru',
    state: 'Karnataka',
    postalCode: '560058',
    country: 'India',
    phone: '+91-80-41122334',
    email: 'billing@apexprecision.in',
    logoUrl: SAMPLE_PNG_DATA_URI,
    sealUrl: SAMPLE_PNG_DATA_URI,
    signatureUrl: SAMPLE_PNG_DATA_URI,
    paymentQrUrl: SAMPLE_PNG_DATA_URI,
    documentBranding: {
      logoSize: 'md',
      logoAlignment: 'left',
      sealUrl: SAMPLE_PNG_DATA_URI,
      signatureUrl: SAMPLE_PNG_DATA_URI,
      paymentQrUrl: SAMPLE_PNG_DATA_URI,
      signatoryName: 'Raghavendra Rao',
      signatureTitle: 'Managing Director',
    },
    ...overrides,
  };
}

function buildSampleInvoice(overrides?: Partial<InvoiceItem>, lineCount = 2): InvoiceItem {
  const lines = Array.from({ length: lineCount }, (_, idx) => ({
    id: `line-${idx + 1}`,
    lineNumber: idx + 1,
    itemDescription: `Precision CNC Hydraulic Manifold #${idx + 1}`,
    quantity: '2',
    unitPrice: '10000.00',
    discountAmount: '500.00',
    taxRate: '18.00',
    taxAmount: '3510.00',
    lineTotal: '23010.00',
  }));
  return {
    id: 'inv-2026-0021',
    companyId: 'comp-parity-1',
    invoiceNumber: 'INV-2026-0021',
    quotationId: null,
    status: 'ISSUED',
    customerId: 'cust-1',
    customerName: 'Vikram Aerospace Components Ltd',
    customerAddress: '77 HAL Airport Road, Bengaluru 560017',
    customerPhone: '+91-80-25251234',
    customerEmail: 'ap@vikramaero.in',
    customerTaxId: '29AABCV5678G1Z2',
    currency: 'INR',
    invoiceDate: '2026-04-01',
    dueDate: '2026-04-30',
    subtotal: String(lineCount * 20000),
    discountTotal: String(lineCount * 500),
    taxTotal: String(lineCount * 3510),
    total: String(lineCount * 23010),
    amountPaid: '0.00',
    balanceDue: String(lineCount * 23010),
    notes: 'Reference INV-2026-0021 on wire transfer.',
    terms: 'Payment due within 30 days.',
    documentTitle: 'TAX INVOICE',
    journalEntryId: null,
    issuedAt: '2026-04-01T10:00:00.000Z',
    voidedAt: null,
    voidReason: null,
    createdAt: '2026-04-01T09:00:00.000Z',
    lines,
    ...overrides,
  };
}

/**
 * Exact layout reproducing INV-2026-0021:
 * Bill To (customerDetails): X=15, Y=220, W=72, H=28
 * QR (paymentQr):            X=95, Y=205, W=30, H=30
 * Seal (seal):               X=130, Y=208, W=25, H=25
 * Signature (signature):     X=160, Y=215, W=35, H=18
 */
function buildInv20260021Layout(
  overrides?: Partial<DocumentPrintLayoutConfig>
): DocumentPrintLayoutConfig {
  const base = createDefaultPrintSettings().layouts.INVOICE;
  const elements: Partial<DocumentVisualElements> = {
    logo: { visible: true, xMm: 14, yMm: 14, widthMm: 30, heightMm: 16, align: 'left', spacingMm: 0, lockAspectRatio: true, aspectRatio: 1.875 },
    companyName: { visible: true, xMm: 48, yMm: 14, widthMm: 82, heightMm: 8, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 82 / 8, fontSizePt: 15, fontWeight: '700', fontFamily: 'sans', lineHeight: 1.2, letterSpacing: 0 },
    companyHeader: { visible: true, xMm: 48, yMm: 23, widthMm: 82, heightMm: 14, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 82 / 14, fontSizePt: 8.5, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.35, letterSpacing: 0 },
    documentTitle: { visible: true, xMm: 136, yMm: 14, widthMm: 60, heightMm: 10, align: 'right', spacingMm: 0, lockAspectRatio: false, aspectRatio: 60 / 10, fontSizePt: 16, fontWeight: '700', fontFamily: 'sans', lineHeight: 1.2, letterSpacing: 0 },
    documentNumber: { visible: true, xMm: 136, yMm: 26, widthMm: 60, heightMm: 8, align: 'right', spacingMm: 0, lockAspectRatio: false, aspectRatio: 60 / 8, fontSizePt: 9.5, fontWeight: '600', fontFamily: 'mono', lineHeight: 1.25, letterSpacing: 0 },
    dates: { visible: true, xMm: 136, yMm: 36, widthMm: 60, heightMm: 14, align: 'right', spacingMm: 0, lockAspectRatio: false, aspectRatio: 60 / 14, fontSizePt: 8.5, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.3, letterSpacing: 0 },
    tableHeadings: { visible: true, xMm: 14, yMm: 64, widthMm: 182, heightMm: 10, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 182 / 10, fontSizePt: 8.5, fontWeight: '700', fontFamily: 'sans', lineHeight: 1.25, letterSpacing: 0 },
    financialTotals: { visible: true, xMm: 122, yMm: 128, widthMm: 74, heightMm: 36, align: 'right', spacingMm: 0, lockAspectRatio: false, aspectRatio: 74 / 36, fontSizePt: 9, fontWeight: '600', fontFamily: 'sans', lineHeight: 1.35, letterSpacing: 0 },
    bankDetails: { visible: true, xMm: 14, yMm: 128, widthMm: 96, heightMm: 36, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 96 / 36, fontSizePt: 8.5, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.35, letterSpacing: 0 },
    termsAndConditions: { visible: true, xMm: 14, yMm: 170, widthMm: 182, heightMm: 22, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 182 / 22, fontSizePt: 8, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.35, letterSpacing: 0 },
    // Exact INV-2026-0021 user placements:
    customerDetails: { visible: true, xMm: 15, yMm: 220, widthMm: 72, heightMm: 28, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 72 / 28, fontSizePt: 9, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.35, letterSpacing: 0 },
    paymentQr: { visible: true, xMm: 95, yMm: 205, widthMm: 30, heightMm: 30, align: 'center', spacingMm: 0, lockAspectRatio: true, aspectRatio: 1 },
    seal: { visible: true, xMm: 130, yMm: 208, widthMm: 25, heightMm: 25, align: 'center', spacingMm: 0, lockAspectRatio: true, aspectRatio: 1 },
    signature: { visible: true, xMm: 160, yMm: 215, widthMm: 35, heightMm: 18, align: 'right', spacingMm: 0, lockAspectRatio: false, aspectRatio: 35 / 18 },
    signatoryLabels: { visible: true, xMm: 156, yMm: 238, widthMm: 40, heightMm: 12, align: 'center', spacingMm: 0, lockAspectRatio: false, aspectRatio: 40 / 12, fontSizePt: 8.5, fontWeight: '600', fontFamily: 'sans', lineHeight: 1.25, letterSpacing: 0 },
    footer: { visible: true, xMm: 14, yMm: 272, widthMm: 182, heightMm: 9, align: 'left', spacingMm: 0, lockAspectRatio: false, aspectRatio: 182 / 9, fontSizePt: 7.5, fontWeight: '400', fontFamily: 'sans', lineHeight: 1.3, letterSpacing: 0 },
  };
  return {
    ...base,
    paperSize: 'A4',
    orientation: 'portrait',
    margins: { topMm: 14, rightMm: 14, bottomMm: 16, leftMm: 14 },
    visualLayoutEnabled: true,
    showLogo: true,
    showBankDetails: true,
    showPaymentQr: true,
    showSignatureSection: true,
    showTermsAndConditions: true,
    showTotalsSummary: true,
    showDiscountColumn: true,
    showTaxColumn: true,
    serviceLayout: 'detailed',
    paymentQrLabel: 'Scan UPI',
    footerText: 'Apex Precision Tax Invoice',
    elements: elements as DocumentVisualElements,
    ...overrides,
  };
}

function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compression = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = compression === 8 ? zlib.inflateRawSync(raw) : raw;
    entries.set(name, data);
    offset = dataStart + compSize;
  }
  return entries;
}

function countPdfPages(pdfBuf: Buffer): number {
  const raw = pdfBuf.toString('latin1');
  const matches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

function extractPdfContentStreams(pdfBuf: Buffer): string {
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < pdfBuf.length) {
    const streamIdx = pdfBuf.indexOf('stream', cursor, 'latin1');
    if (streamIdx === -1) break;
    let start = streamIdx + 6;
    if (pdfBuf[start] === 0x0d && pdfBuf[start + 1] === 0x0a) start += 2;
    else if (pdfBuf[start] === 0x0a) start += 1;
    const endIdx = pdfBuf.indexOf('endstream', start, 'latin1');
    if (endIdx === -1) break;
    const raw = pdfBuf.subarray(start, endIdx);
    try {
      chunks.push(zlib.inflateSync(raw).toString('latin1'));
    } catch {
      chunks.push(raw.toString('latin1'));
    }
    cursor = endIdx + 9;
  }
  return chunks.join('\n');
}

function extractHtmlBlock(html: string, key: VisualElementKey): {
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  offsetXMm: number;
  offsetYMm: number;
  tag: string;
} | null {
  const re = new RegExp(`<div[^>]*data-print-block="${key}"[^>]*>`, 'i');
  const match = html.match(re);
  if (!match) return null;
  const tag = match[0];
  const attr = (name: string) => {
    const m = tag.match(new RegExp(`${name}="([^"]+)"`));
    return m ? Number(m[1]) : Number.NaN;
  };
  return {
    xMm: attr('data-x-mm'),
    yMm: attr('data-y-mm'),
    widthMm: attr('data-width-mm'),
    heightMm: attr('data-height-mm'),
    offsetXMm: attr('data-offset-x-mm'),
    offsetYMm: attr('data-offset-y-mm'),
    tag,
  };
}

interface DocxFloatingBox {
  xMm: number;
  yMm: number;
  widthMm: number;
  xml: string;
  text: string;
}

function extractDocxFloatingBoxes(docXml: string): DocxFloatingBox[] {
  const boxes: DocxFloatingBox[] = [];
  const tblRe = /<w:tbl\b[\s\S]*?<\/w:tbl>/g;
  let match: RegExpExecArray | null;
  while ((match = tblRe.exec(docXml)) !== null) {
    const xml = match[0];
    const pPrMatch = xml.match(/<w:tblpPr[^>]*>/);
    if (!pPrMatch) continue;
    const tblpXMatch = pPrMatch[0].match(/w:tblpX="(-?\d+)"/);
    const tblpYMatch = pPrMatch[0].match(/w:tblpY="(-?\d+)"/);
    const tblWMatch = xml.match(/<w:tblW[^>]*w:w="(\d+)"/);
    if (!tblpXMatch || !tblpYMatch || !tblWMatch) continue;
    boxes.push({
      xMm: Number(tblpXMatch[1]) / MM_TO_TWIPS,
      yMm: Number(tblpYMatch[1]) / MM_TO_TWIPS,
      widthMm: Number(tblWMatch[1]) / MM_TO_TWIPS,
      xml,
      text: xml.replace(/<[^>]+>/g, ''),
    });
  }
  return boxes;
}

interface RecordedCanvasPage {
  width: number;
  height: number;
  rects: Array<{ x: number; y: number; w: number; h: number; fillStyle?: string; strokeStyle?: string }>;
  texts: Array<{ text: string; x: number; y: number; align: string; width: number; font: string }>;
  images: Array<{ x: number; y: number; w: number; h: number }>;
}

function installRecordingCanvasEnv() {
  const pages: RecordedCanvasPage[] = [];
  const origDocument = (globalThis as any).document;
  const origWindow = (globalThis as any).window;
  const origImage = (globalThis as any).Image;
  const origFetch = (globalThis as any).fetch;
  (globalThis as any).window = globalThis;

  (globalThis as any).Image = class MockImage {
    naturalWidth = 200;
    naturalHeight = 200;
    width = 200;
    height = 200;
    crossOrigin = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => this.onload?.());
    }
  };

  (globalThis as any).document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') return {};
      const page: RecordedCanvasPage = { width: 0, height: 0, rects: [], texts: [], images: [] };
      pages.push(page);
      let currentFont = '12px sans-serif';
      let currentAlign = 'left';
      let currentFill = '#000000';
      let currentStroke = '#000000';
      let scaleX = 1;
      let scaleY = 1;
      const scaleStack: Array<{ sx: number; sy: number }> = [];
      let pathStartX = 0;
      let pathStartY = 0;
      let pathMinX = Infinity;
      let pathMinY = Infinity;
      let pathMaxX = -Infinity;
      let pathMaxY = -Infinity;
      const trackPt = (x: number, y: number) => {
        const sx = x * scaleX;
        const sy = y * scaleY;
        pathMinX = Math.min(pathMinX, sx);
        pathMinY = Math.min(pathMinY, sy);
        pathMaxX = Math.max(pathMaxX, sx);
        pathMaxY = Math.max(pathMaxY, sy);
      };
      const measureWidth = (txt: string) => {
        const pxMatch = currentFont.match(/(\d+(?:\.\d+)?)px/);
        const px = pxMatch ? Number(pxMatch[1]) : 12;
        const isBold = /bold|700|600/.test(currentFont);
        return String(txt).length * px * (isBold ? 0.62 : 0.56);
      };

      const ctx = {
        get font() { return currentFont; },
        set font(v: string) { currentFont = v; },
        get textAlign() { return currentAlign; },
        set textAlign(v: string) { currentAlign = v; },
        get fillStyle() { return currentFill; },
        set fillStyle(v: string) { currentFill = v; },
        get strokeStyle() { return currentStroke; },
        set strokeStyle(v: string) { currentStroke = v; },
        textBaseline: 'top',
        lineWidth: 1,
        globalAlpha: 1,
        save: () => {
          scaleStack.push({ sx: scaleX, sy: scaleY });
        },
        restore: () => {
          const prev = scaleStack.pop();
          if (prev) {
            scaleX = prev.sx;
            scaleY = prev.sy;
          }
        },
        scale: (sx: number, sy: number) => {
          scaleX *= sx;
          scaleY *= sy;
        },
        translate: () => {},
        rotate: () => {},
        clip: () => {},
        setLineDash: () => {},
        beginPath: () => {
          pathMinX = Infinity;
          pathMinY = Infinity;
          pathMaxX = -Infinity;
          pathMaxY = -Infinity;
        },
        closePath: () => {},
        moveTo: (x: number, y: number) => { pathStartX = x; pathStartY = y; trackPt(x, y); },
        lineTo: (x: number, y: number) => { trackPt(x, y); },
        quadraticCurveTo: (cpx: number, cpy: number, x: number, y: number) => { trackPt(cpx, cpy); trackPt(x, y); },
        arcTo: (x1: number, y1: number, x2: number, y2: number) => { trackPt(x1, y1); trackPt(x2, y2); },
        rect: (x: number, y: number, w: number, h: number) => { trackPt(x, y); trackPt(x + w, y + h); },
        roundRect: (x: number, y: number, w: number, h: number) => { trackPt(x, y); trackPt(x + w, y + h); },
        fill: () => {
          if (Number.isFinite(pathMinX) && Number.isFinite(pathMaxX)) {
            page.rects.push({ x: pathMinX, y: pathMinY, w: pathMaxX - pathMinX, h: pathMaxY - pathMinY, fillStyle: currentFill });
          }
        },
        stroke: () => {
          if (Number.isFinite(pathMinX) && Number.isFinite(pathMaxX)) {
            page.rects.push({ x: pathMinX, y: pathMinY, w: pathMaxX - pathMinX, h: pathMaxY - pathMinY, strokeStyle: currentStroke });
          }
        },
        fillRect: (x: number, y: number, w: number, h: number) => {
          page.rects.push({ x: x * scaleX, y: y * scaleY, w: w * scaleX, h: h * scaleY, fillStyle: currentFill });
        },
        strokeRect: (x: number, y: number, w: number, h: number) => {
          page.rects.push({ x: x * scaleX, y: y * scaleY, w: w * scaleX, h: h * scaleY, strokeStyle: currentStroke });
        },
        measureText: (txt: string) => ({ width: measureWidth(txt) }),
        fillText: (txt: string, x: number, y: number) => {
          page.texts.push({
            text: String(txt),
            x: x * scaleX,
            y: y * scaleY,
            align: currentAlign,
            width: measureWidth(String(txt)) * scaleX,
            font: currentFont,
          });
        },
        drawImage: (_img: unknown, x: number, y: number, w: number, h: number) => {
          page.images.push({ x: x * scaleX, y: y * scaleY, w: w * scaleX, h: h * scaleY });
        },
        // suppress unused warning
        _pathStart: () => [pathStartX, pathStartY],
      };

      return {
        get width() { return page.width; },
        set width(v: number) { page.width = v; },
        get height() { return page.height; },
        set height(v: number) { page.height = v; },
        getContext: () => ctx,
        toBlob: (cb: (b: Blob) => void, mime = 'image/png') => {
          cb(new Blob([SAMPLE_PNG_BYTES], { type: mime }));
        },
        toDataURL: () => SAMPLE_PNG_DATA_URI,
      };
    },
  };

  return {
    pages,
    drawnPages: () => pages.filter((p) => p.width > 0 && p.height > 0),
    restore: () => {
      (globalThis as any).document = origDocument;
      (globalThis as any).window = origWindow;
      (globalThis as any).Image = origImage;
      (globalThis as any).fetch = origFetch;
    },
  };
}

describe('CoreERP Universal Visual Layout Fix — Exact User Positioning, Zero Defaults, All-Format Parity (Tests A–M)', () => {
  it('Test A: Exact INV-2026-0021 coordinates (Bill To 15/220, QR 95/205, Seal 130/208, Signature 160/215) match across Preview, Print, PDF, DOCX, JPG, and PNG', async () => {
    const layout = buildInv20260021Layout();
    const invoice = buildSampleInvoice();
    const profile = buildSampleProfile();
    const docGeo = resolveDocumentVisualGeometry(layout);

    expect(docGeo.elements.customerDetails).toMatchObject({ xMm: 15, yMm: 220, widthMm: 72, heightMm: 28, configured: true });
    expect(docGeo.elements.paymentQr).toMatchObject({ xMm: 95, yMm: 205, widthMm: 30, heightMm: 30, configured: true });
    expect(docGeo.elements.seal).toMatchObject({ xMm: 130, yMm: 208, widthMm: 25, heightMm: 25, configured: true });
    expect(docGeo.elements.signature).toMatchObject({ xMm: 160, yMm: 215, widthMm: 35, heightMm: 18, configured: true });

    // 1. Operational Settings / Browser Print Preview (embedded=true) & 2. Browser Print (embedded=false)
    for (const embedded of [true, false]) {
      const html = renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: invoice },
          companyProfile: profile,
          companyBankDetails: SAMPLE_BANK_DETAILS,
          layoutOverride: layout,
          embedded,
          isDraftPreview: true,
          currentUser: ADMIN_USER,
        })
      );
      const billTo = extractHtmlBlock(html, 'customerDetails')!;
      const qr = extractHtmlBlock(html, 'paymentQr')!;
      const seal = extractHtmlBlock(html, 'seal')!;
      const sig = extractHtmlBlock(html, 'signature')!;
      expect(billTo).toMatchObject({ xMm: 15, yMm: 220, widthMm: 72, heightMm: 28 });
      expect(qr).toMatchObject({ xMm: 95, yMm: 205, widthMm: 30, heightMm: 30 });
      expect(qr.tag).toContain('width:30mm');
      expect(qr.tag).toContain('height:30mm');
      expect(seal).toMatchObject({ xMm: 130, yMm: 208, widthMm: 25, heightMm: 25 });
      expect(sig).toMatchObject({ xMm: 160, yMm: 215, widthMm: 35, heightMm: 18 });
    }

    // 3. PDF content stream verification (converted back to mm)
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBe(1);
    const pdfStream = extractPdfContentStreams(pdfBuf);
    const pdfNums = [...pdfStream.matchAll(/\b(-?\d+\.\d+|-?\d+)\b/g)].map((m) => Number(m[1]));
    const hasPdfMm = (mm: number, tolMm = 0.25) =>
      pdfNums.some((pt) => Math.abs(pt / MM_TO_PT - mm) <= tolMm);
    // Bill To roundedRect: left edge x+4pt, right edge x+w-4pt
    expect(hasPdfMm(15 + 4 / MM_TO_PT)).toBe(true);
    expect(hasPdfMm(15 + 72 - 4 / MM_TO_PT)).toBe(true);
    // QR card exact box: x=95mm, width=30mm (zero +12pt inflation!)
    expect(hasPdfMm(95 + 4 / MM_TO_PT)).toBe(true);
    expect(hasPdfMm(95 + 30 - 4 / MM_TO_PT)).toBe(true);
    // Seal image matrix (130mm) & Signature image matrix (160mm)
    expect(hasPdfMm(130, 0.4)).toBe(true);
    expect(hasPdfMm(160, 0.4)).toBe(true);

    // 4. DOCX OOXML floating table verification (twips converted back to mm)
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: {
        logo: SAMPLE_PNG_BYTES,
        paymentQr: SAMPLE_PNG_BYTES,
        seal: SAMPLE_PNG_BYTES,
        signature: SAMPLE_PNG_BYTES,
      },
      isDraftPreview: true,
    });
    const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    const boxes = extractDocxFloatingBoxes(docXml);
    const hasDocxBox = (xMm: number, yMm: number, widthMm: number) =>
      boxes.some(
        (b) =>
          Math.abs(b.xMm - xMm) <= 0.3 &&
          Math.abs(b.yMm - yMm) <= 0.3 &&
          Math.abs(b.widthMm - widthMm) <= 0.3
      );
    expect(hasDocxBox(15, 220, 72)).toBe(true); // Bill To
    expect(hasDocxBox(95, 205, 30)).toBe(true); // QR (exact 30mm, zero +7mm inflation!)
    expect(hasDocxBox(130, 208, 25)).toBe(true); // Seal
    expect(hasDocxBox(160, 215, 35)).toBe(true); // Signature

    // 5 & 6. JPG & PNG Canvas 2D verification (pixels converted back to mm)
    for (const format of ['jpg', 'png'] as const) {
      const env = installRecordingCanvasEnv();
      try {
        const res = await generateDocumentImageExport(
          {
            document: { type: 'INVOICE', data: invoice },
            companyProfile: profile,
            companyBankDetails: SAMPLE_BANK_DETAILS,
            layoutOverride: layout,
            brandingImages: {
              logo: SAMPLE_PNG_BYTES,
              paymentQr: SAMPLE_PNG_BYTES,
              seal: SAMPLE_PNG_BYTES,
              signature: SAMPLE_PNG_BYTES,
            },
            isDraftPreview: true,
          },
          { format, quality: 'standard' }
        );
        expect(res.pageCount).toBe(1);
        const page = env.drawnPages()[0];
        const pxPerMm = (150 / 72) * MM_TO_PT;
        const hasRectMm = (xMm: number, yMm: number, wMm: number, hMm: number) =>
          page.rects.some(
            (r) =>
              Math.abs(r.x / pxPerMm - xMm) <= 0.5 &&
              Math.abs(r.y / pxPerMm - yMm) <= 0.5 &&
              Math.abs(r.w / pxPerMm - wMm) <= 0.5 &&
              Math.abs(r.h / pxPerMm - hMm) <= 0.8
          );
        const hasImgInsideMm = (xMm: number, yMm: number, wMm: number, hMm: number) =>
          page.images.some(
            (img) =>
              img.x / pxPerMm >= xMm - 0.5 &&
              img.y / pxPerMm >= yMm - 0.5 &&
              (img.x + img.w) / pxPerMm <= xMm + wMm + 0.5 &&
              (img.y + img.h) / pxPerMm <= yMm + hMm + 0.5
          );
        // Bill To box at exact (15, 220, 72)
        expect(
          page.rects.some(
            (r) =>
              Math.abs(r.x / pxPerMm - 15) <= 0.5 &&
              Math.abs(r.y / pxPerMm - 220) <= 0.5 &&
              Math.abs(r.w / pxPerMm - 72) <= 0.5
          )
        ).toBe(true);
        // QR exact card box at (95, 205, 30, 30) with QR image strictly inside
        expect(hasRectMm(95, 205, 30, 30)).toBe(true);
        expect(hasImgInsideMm(95, 205, 30, 30)).toBe(true);
        // Seal image at (130, 208, 25, 25) and Signature image at (160, 215, 35, 18)
        expect(hasImgInsideMm(130, 208, 25, 25)).toBe(true);
        expect(hasImgInsideMm(160, 215, 35, 18)).toBe(true);
      } finally {
        env.restore();
      }
    }
  });

  it('Test B: Zero default positions across ALL 16 element types (non-standard coordinates honored verbatim)', () => {
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const customElements = {} as DocumentVisualElements;
    ALL_VISUAL_ELEMENT_KEYS.forEach((key, idx) => {
      customElements[key] = {
        ...base.elements[key],
        visible: true,
        xMm: 12 + (idx % 4) * 44,
        yMm: 260 - idx * 14, // deliberately reversed vertical positions (e.g. logo near bottom, footer near top)
        widthMm: 36,
        heightMm: 12,
      };
    });
    const layout: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showLogo: true,
      showBankDetails: true,
      showPaymentQr: true,
      showSignatureSection: true,
      showTermsAndConditions: true,
      showTotalsSummary: true,
      elements: customElements,
    };

    const docGeo = resolveDocumentVisualGeometry(layout);
    for (const key of ALL_VISUAL_ELEMENT_KEYS) {
      const saved = customElements[key];
      const resolved = docGeo.elements[key];
      expect(resolved.configured).toBe(true);
      expect(resolved.xMm).toBe(saved.xMm);
      expect(resolved.yMm).toBe(saved.yMm);
      expect(resolved.widthMm).toBe(saved.widthMm);
      expect(resolved.heightMm).toBe(saved.heightMm);
      expect(resolved.placementStatus).toBe('exact');
    }

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    for (const key of ALL_VISUAL_ELEMENT_KEYS) {
      const block = extractHtmlBlock(html, key);
      expect(block, `Missing block ${key}`).not.toBeNull();
      expect(block!.xMm).toBe(customElements[key].xMm);
      expect(block!.yMm).toBe(customElements[key].yMm);
      expect(block!.widthMm).toBe(customElements[key].widthMm);
    }
  });

  it('Test C: Element order independence — permuting key order produces identical coordinates everywhere', async () => {
    const layoutA = buildInv20260021Layout();
    const reversedEntries = [...Object.entries(layoutA.elements)].reverse();
    const layoutB: DocumentPrintLayoutConfig = {
      ...layoutA,
      elements: Object.fromEntries(reversedEntries) as DocumentVisualElements,
    };

    const geoA = resolveDocumentVisualGeometry(layoutA);
    const geoB = resolveDocumentVisualGeometry(layoutB);
    for (const key of ALL_VISUAL_ELEMENT_KEYS) {
      expect(geoB.elements[key].xMm).toBe(geoA.elements[key].xMm);
      expect(geoB.elements[key].yMm).toBe(geoA.elements[key].yMm);
      expect(geoB.elements[key].widthMm).toBe(geoA.elements[key].widthMm);
      expect(geoB.elements[key].heightMm).toBe(geoA.elements[key].heightMm);
    }

    const planA = planImageExportPages({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layoutA,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const planB = planImageExportPages({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layoutB,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    expect(planB.pages[0].plannedElements).toEqual(planA.pages[0].plannedElements);
  });

  it('Test D: Bill To & QR isolation — moving one never shifts the other across channels', async () => {
    const base = buildInv20260021Layout();
    const movedBillTo: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        customerDetails: { ...base.elements.customerDetails, xMm: 22, yMm: 46 },
      },
    };
    const movedQr: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, xMm: 148, yMm: 184 },
      },
    };

    const renderHtml = (layout: DocumentPrintLayoutConfig) =>
      renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: buildSampleInvoice() },
          companyProfile: buildSampleProfile(),
          companyBankDetails: SAMPLE_BANK_DETAILS,
          layoutOverride: layout,
          embedded: true,
          isDraftPreview: true,
          currentUser: ADMIN_USER,
        })
      );

    const htmlMovedBillTo = renderHtml(movedBillTo);
    expect(extractHtmlBlock(htmlMovedBillTo, 'customerDetails')).toMatchObject({ xMm: 22, yMm: 46 });
    expect(extractHtmlBlock(htmlMovedBillTo, 'paymentQr')).toMatchObject({ xMm: 95, yMm: 205, widthMm: 30, heightMm: 30 });

    const htmlMovedQr = renderHtml(movedQr);
    expect(extractHtmlBlock(htmlMovedQr, 'paymentQr')).toMatchObject({ xMm: 148, yMm: 184, widthMm: 30, heightMm: 30 });
    expect(extractHtmlBlock(htmlMovedQr, 'customerDetails')).toMatchObject({ xMm: 15, yMm: 220, widthMm: 72, heightMm: 28 });

    // DOCX verification for moved QR keeps Bill To untouched at (15, 220)
    const docxMovedQr = await generateDocxBuffer({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: movedQr,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const boxes = extractDocxFloatingBoxes(
      extractZipEntries(docxMovedQr).get('word/document.xml')?.toString('utf8') ?? ''
    );
    expect(boxes.some((b) => Math.abs(b.xMm - 15) <= 0.3 && Math.abs(b.yMm - 220) <= 0.3)).toBe(true);
    expect(boxes.some((b) => Math.abs(b.xMm - 148) <= 0.3 && Math.abs(b.yMm - 184) <= 0.3)).toBe(true);
  });

  it('Test E: Seal & Signature isolation — moving one never affects the other', async () => {
    const base = buildInv20260021Layout();
    const movedSeal: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        seal: { ...base.elements.seal, xMm: 26, yMm: 196, widthMm: 28, heightMm: 28 },
      },
    };
    const movedSig: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        signature: { ...base.elements.signature, xMm: 144, yMm: 230, widthMm: 42, heightMm: 16 },
      },
    };

    const htmlSeal = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: movedSeal,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(extractHtmlBlock(htmlSeal, 'seal')).toMatchObject({ xMm: 26, yMm: 196, widthMm: 28, heightMm: 28 });
    expect(extractHtmlBlock(htmlSeal, 'signature')).toMatchObject({ xMm: 160, yMm: 215, widthMm: 35, heightMm: 18 });

    const htmlSig = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: movedSig,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(extractHtmlBlock(htmlSig, 'signature')).toMatchObject({ xMm: 144, yMm: 230, widthMm: 42, heightMm: 16 });
    expect(extractHtmlBlock(htmlSig, 'seal')).toMatchObject({ xMm: 130, yMm: 208, widthMm: 25, heightMm: 25 });
  });

  it('Test F: Six-channel physical position parity converted independently back to mm', async () => {
    const layout = buildInv20260021Layout();
    const invoice = buildSampleInvoice();
    const profile = buildSampleProfile();
    const targets: Array<{ key: VisualElementKey; xMm: number; yMm: number; wMm: number }> = [
      { key: 'bankDetails', xMm: 14, yMm: 128, wMm: 96 },
      { key: 'financialTotals', xMm: 122, yMm: 128, wMm: 74 },
      { key: 'customerDetails', xMm: 15, yMm: 220, wMm: 72 },
      { key: 'paymentQr', xMm: 95, yMm: 205, wMm: 30 },
      { key: 'footer', xMm: 14, yMm: 272, wMm: 182 },
    ];

    // Preview & Print HTML
    const previewHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    const printHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: profile,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: false,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );

    // DOCX
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const docxBoxes = extractDocxFloatingBoxes(
      extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? ''
    );

    // PDF
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const pdfNums = [...extractPdfContentStreams(pdfBuf).matchAll(/\b(-?\d+\.\d+|-?\d+)\b/g)].map((m) =>
      Number(m[1])
    );

    // JPG & PNG plans converted from pt back to mm
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: profile,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });

    for (const t of targets) {
      const prevBlock = extractHtmlBlock(previewHtml, t.key)!;
      const prntBlock = extractHtmlBlock(printHtml, t.key)!;
      expect(Math.abs(prevBlock.xMm - t.xMm)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(prevBlock.yMm - t.yMm)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(prntBlock.xMm - t.xMm)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(prntBlock.yMm - t.yMm)).toBeLessThanOrEqual(0.1);

      expect(
        docxBoxes.some(
          (b) =>
            Math.abs(b.xMm - t.xMm) <= 0.3 &&
            Math.abs(b.yMm - t.yMm) <= 0.3 &&
            Math.abs(b.widthMm - t.wMm) <= 0.3
        ),
        `DOCX parity mismatch for ${t.key}`
      ).toBe(true);

      const expectedPdfXMm = t.key === 'footer' ? t.xMm : t.xMm + 4 / MM_TO_PT;
      expect(
        pdfNums.some((pt) => Math.abs(pt / MM_TO_PT - expectedPdfXMm) <= 0.3),
        `PDF parity mismatch for ${t.key}`
      ).toBe(true);

      const planned = imgPlan.pages[0].plannedElements!.find((el) => el.key === t.key)!;
      expect(Math.abs(planned.xPt / MM_TO_PT - t.xMm)).toBeLessThanOrEqual(0.2);
      expect(Math.abs(planned.yPt / MM_TO_PT - t.yMm)).toBeLessThanOrEqual(0.2);
      expect(Math.abs(planned.widthPt / MM_TO_PT - t.wMm)).toBeLessThanOrEqual(0.2);
    }
  });

  it('Test G: Missing geometry is NEVER substituted with default positions across settings, Designer UI, Preview, PDF, DOCX, JPG/PNG, and XLSX', async () => {
    const base = buildInv20260021Layout();
    const partialElements = { ...base.elements } as unknown as Record<string, unknown>;
    delete partialElements.paymentQr;
    delete partialElements.bankDetails;
    delete partialElements.seal;
    delete partialElements.signature;
    partialElements.customerDetails = { visible: true, xMm: Number.NaN, yMm: 100, widthMm: 60, heightMm: 20 };

    // 1. mergeDocumentPrintSettings must NOT invent default coordinates for omitted/invalid elements
    const merged = mergeDocumentPrintSettings({
      version: 1,
      layouts: {
        INVOICE: {
          ...base,
          elements: partialElements as any,
        },
      },
    });
    const layout = merged.layouts.INVOICE;
    expect(isVisualElementGeometryConfigured(layout.elements.paymentQr)).toBe(false);
    expect(isVisualElementGeometryConfigured(layout.elements.bankDetails)).toBe(false);
    expect(isVisualElementGeometryConfigured(layout.elements.seal)).toBe(false);
    expect(isVisualElementGeometryConfigured(layout.elements.signature)).toBe(false);
    expect(isVisualElementGeometryConfigured(layout.elements.customerDetails)).toBe(false);

    // 2. resolveDocumentVisualGeometry marks them unconfigured & surfaces warnings
    const docGeo = resolveDocumentVisualGeometry(layout);
    for (const missingKey of ['paymentQr', 'bankDetails', 'seal', 'signature', 'customerDetails'] as const) {
      expect(docGeo.elements[missingKey].configured).toBe(false);
      expect(docGeo.elements[missingKey].visible).toBe(false);
      expect(docGeo.elements[missingKey].placementStatus).toBe('unconfigured');
      expect(docGeo.validation.unconfiguredElements).toContain(missingKey);
    }
    expect(docGeo.validation.hasWarnings).toBe(true);

    // 3. VisualLayoutCanvas renders explicit warning banner and does NOT render unconfigured boxes on the sheet
    const designerHtml = renderToStaticMarkup(
      React.createElement(VisualLayoutCanvas, {
        docType: 'INVOICE',
        layout,
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        selectedKey: 'paymentQr',
        onSelectElement: () => {},
        onUpdateElement: () => {},
      })
    );
    expect(designerHtml).toContain('data-visual-layout-warnings="true"');
    expect(designerHtml).toContain('UPI Payment QR has no saved coordinates');
    expect(designerHtml).toContain('Place Element on Sheet');

    // 4. Preview/Print HTML omits all unconfigured elements & exposes data-unconfigured-elements
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).toContain('data-unconfigured-elements=');
    expect(extractHtmlBlock(html, 'paymentQr')).toBeNull();
    expect(extractHtmlBlock(html, 'bankDetails')).toBeNull();
    expect(extractHtmlBlock(html, 'seal')).toBeNull();
    expect(extractHtmlBlock(html, 'signature')).toBeNull();
    expect(extractHtmlBlock(html, 'customerDetails')).toBeNull();

    // 5. DOCX omits unconfigured bankDetails, customerDetails, paymentQr
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const docxText = (extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '').replace(/<[^>]+>/g, '');
    expect(docxText).not.toContain('50200099887766');
    expect(docxText).not.toContain('Vikram Aerospace Components Ltd');

    // 6. JPG/PNG plan omits unconfigured elements
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const plannedKeys = imgPlan.pages[0].plannedElements!.map((el) => el.key);
    expect(plannedKeys).not.toContain('paymentQr');
    expect(plannedKeys).not.toContain('bankDetails');
    expect(plannedKeys).not.toContain('seal');
    expect(plannedKeys).not.toContain('signature');
    expect(plannedKeys).not.toContain('customerDetails');

    // 7. XLSX omits unconfigured bankDetails & customerDetails
    const sheet = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    const flatText = sheet.rows.flat().map((c) => (c.kind === 'text' ? c.value : '')).join(' ');
    expect(flatText).not.toContain('50200099887766');
    expect(flatText).not.toContain('Vikram Aerospace Components Ltd');
  });

  it('Test H: Overlapping elements keep exact saved positions (zero rearrangement/clamping) and report overlap warnings', async () => {
    const base = buildInv20260021Layout();
    const overlappingLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        customerDetails: { ...base.elements.customerDetails, xMm: 40, yMm: 200, widthMm: 70, heightMm: 30 },
        paymentQr: { ...base.elements.paymentQr, xMm: 90, yMm: 205, widthMm: 30, heightMm: 30 },
        bankDetails: { ...base.elements.bankDetails, xMm: 20, yMm: 130, widthMm: 115, heightMm: 34 },
        financialTotals: { ...base.elements.financialTotals, xMm: 115, yMm: 130, widthMm: 76, heightMm: 34 },
      },
    };

    const docGeo = resolveDocumentVisualGeometry(overlappingLayout);
    expect(docGeo.validation.overlappingPairs.length).toBeGreaterThanOrEqual(2);
    expect(docGeo.elements.customerDetails.overlappingWith).toContain('paymentQr');
    expect(docGeo.elements.bankDetails.overlappingWith).toContain('financialTotals');

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: overlappingLayout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).not.toContain('data-print-row="totals-row"');
    expect(extractHtmlBlock(html, 'customerDetails')).toMatchObject({ xMm: 40, yMm: 200, widthMm: 70 });
    expect(extractHtmlBlock(html, 'paymentQr')).toMatchObject({ xMm: 90, yMm: 205, widthMm: 30, heightMm: 30 });
    expect(extractHtmlBlock(html, 'bankDetails')).toMatchObject({ xMm: 20, yMm: 130, widthMm: 115 });
    expect(extractHtmlBlock(html, 'financialTotals')).toMatchObject({ xMm: 115, yMm: 130, widthMm: 76 });
    expect(html).toContain('customerDetails:paymentQr');
    expect(html).toContain('financialTotals:bankDetails');
  });

  it('Test I: Page boundary overflow (negative X/Y & beyond paper W/H) preserved verbatim with warnings and 1-page PDF', async () => {
    const base = buildInv20260021Layout();
    const overflowLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        logo: moveVisualElementExact(base.elements.logo, -24, -19), // 14-24=-10, 14-19=-5
        seal: preserveVisualElementGeometry({
          ...base.elements.seal,
          xMm: 198,
          yMm: 286,
          widthMm: 24,
          heightMm: 24,
        }),
      },
    };

    // Exact move & resize helpers never silently clamp
    const resizedExact = resizeVisualElementFromHandleExact(overflowLayout.elements.seal, 'se', 10, 10, 4, 4, false);
    expect(resizedExact.xMm).toBe(198);
    expect(resizedExact.widthMm).toBe(34);

    // mergeDocumentPrintSettings preserves out-of-page coordinates verbatim
    const persisted = mergeDocumentPrintSettings({
      version: 1,
      layouts: { INVOICE: overflowLayout },
    }).layouts.INVOICE;
    expect(persisted.elements.logo.xMm).toBe(-10);
    expect(persisted.elements.logo.yMm).toBe(-5);
    expect(persisted.elements.seal.xMm).toBe(198);
    expect(persisted.elements.seal.yMm).toBe(286);

    const docGeo = resolveDocumentVisualGeometry(persisted);
    expect(docGeo.elements.logo.exceedsPageBoundary).toBe(true);
    expect(docGeo.elements.logo.boundaryViolations).toContain('left');
    expect(docGeo.elements.logo.boundaryViolations).toContain('top');
    expect(docGeo.elements.seal.exceedsPageBoundary).toBe(true);
    expect(docGeo.elements.seal.boundaryViolations).toContain('right');
    expect(docGeo.elements.seal.boundaryViolations).toContain('bottom');
    expect(docGeo.validation.outOfPageElements.map((e) => e.key)).toEqual(
      expect.arrayContaining(['logo', 'seal'])
    );

    // Preview HTML preserves exact out-of-page coordinates and surfaces data-out-of-page-elements
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: persisted,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(extractHtmlBlock(html, 'logo')).toMatchObject({ xMm: -10, yMm: -5 });
    expect(extractHtmlBlock(html, 'seal')).toMatchObject({ xMm: 198, yMm: 286, widthMm: 24, heightMm: 24 });
    expect(html).toContain('data-out-of-page-elements="logo,seal"');

    // PDF stays strictly 1 page (never triggers blank Page 2 from out-of-bounds element!)
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile(),
      layout: persisted,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { logo: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBe(1);
  });

  it('Test J: Table numeric alignment — ZERO overlap between long Discount, detailed Tax (18.0%), and Amount across JPG, PNG, PDF, DOCX, Preview/Print, and XLSX', async () => {
    const layout = buildInv20260021Layout({
      showDiscountColumn: true,
      showTaxColumn: true,
      serviceLayout: 'detailed',
    });

    const columns = resolveDocumentTableColumns(layout, 182);
    const totalPct = columns.reduce((s, c) => s + c.percent, 0);
    expect(Math.abs(totalPct - 100)).toBeLessThan(0.2);
    const discCol = columns.find((c) => c.key === 'disc')!;
    const taxCol = columns.find((c) => c.key === 'tax')!;
    const amtCol = columns.find((c) => c.key === 'amt')!;
    expect(discCol.percent).toBeGreaterThanOrEqual(12);
    expect(taxCol.percent).toBeGreaterThanOrEqual(16);
    expect(amtCol.percent).toBeGreaterThanOrEqual(15);

    const bigMoneyInvoice = buildSampleInvoice({
      currency: 'INR',
      lines: [
        {
          id: 'big-1',
          lineNumber: 1,
          itemDescription: 'Enterprise ERP Deployment & Integration Suite',
          quantity: '10',
          unitPrice: '137500.00',
          discountAmount: '125000.00',
          taxRate: '18.00',
          taxAmount: '225000.00',
          lineTotal: '1475000.00',
        },
      ],
      subtotal: '1375000.00',
      discountTotal: '125000.00',
      taxTotal: '225000.00',
      total: '1475000.00',
      balanceDue: '1475000.00',
    });

    // 1. Preview/Print HTML: table-fixed, colgroup, and 2-line stacked Tax amount + (18.0%)
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: bigMoneyInvoice },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).toContain('table-fixed');
    expect(html).toContain('<colgroup>');
    expect(html).toContain('data-cell-col="disc"');
    expect(html).toContain('data-cell-col="tax"');
    expect(html).toContain('<div>₹2,25,000.00</div>');
    expect(html).toContain('(18.0%)');

    // 2 & 3. JPG & PNG Canvas 2D: verify ZERO horizontal glyph overlap between Discount, Tax, and Amount
    for (const format of ['jpg', 'png'] as const) {
      const env = installRecordingCanvasEnv();
      try {
        await generateDocumentImageExport(
          {
            document: { type: 'INVOICE', data: bigMoneyInvoice },
            companyProfile: buildSampleProfile(),
            companyBankDetails: SAMPLE_BANK_DETAILS,
            layoutOverride: layout,
            isDraftPreview: true,
          },
          { format, quality: 'standard' }
        );
        const page = env.drawnPages()[0];
        const rowTexts = page.texts.filter((t) => t.y > 350 && t.y < 750);
        const discTexts = rowTexts.filter((t) => /1,25,000|125,000/.test(t.text));
        const taxAmtTexts = rowTexts.filter((t) => /2,25,000|225,000/.test(t.text));
        const taxRateTexts = rowTexts.filter((t) => t.text.includes('(18.0%)'));
        const amtTexts = rowTexts.filter((t) => /14,75,000|1,475,000/.test(t.text));
        expect(discTexts.length).toBeGreaterThanOrEqual(1);
        expect(taxAmtTexts.length).toBeGreaterThanOrEqual(1);
        expect(taxRateTexts.length).toBeGreaterThanOrEqual(1);
        expect(amtTexts.length).toBeGreaterThanOrEqual(1);

        // Detailed tax rate renders on a separate line BELOW tax amount (never colliding horizontally!)
        expect(taxRateTexts[0].y).toBeGreaterThan(taxAmtTexts[0].y);

        // Right-aligned bounding boxes [x - width, x] MUST NEVER overlap horizontally!
        const leftEdge = (t: { x: number; width: number; align: string }) =>
          t.align === 'right' ? t.x - t.width : t.x;
        const rightEdge = (t: { x: number; width: number; align: string }) =>
          t.align === 'right' ? t.x : t.x + t.width;

        expect(rightEdge(discTexts[0])).toBeLessThan(leftEdge(taxAmtTexts[0]));
        expect(rightEdge(discTexts[0])).toBeLessThan(leftEdge(taxRateTexts[0]));
        expect(rightEdge(taxAmtTexts[0])).toBeLessThan(leftEdge(amtTexts[0]));
      } finally {
        env.restore();
      }
    }

    // 4. DOCX uses shared fixed column widths and emits separate paragraphs for tax amount & (18.0%)
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: bigMoneyInvoice },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    expect(docXml).toContain('(18.0%)');
    expect(docXml).toContain('2,25,000.00');

    // 5. PDF renders cleanly on 1 page with both tax amount and (18.0%)
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: bigMoneyInvoice },
      companyProfile: buildSampleProfile(),
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      isDraftPreview: true,
    });
    expect(countPdfPages(pdfBuf)).toBe(1);

    // 6. XLSX provides widened numeric columns >= 16 characters wide
    const sheet = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: bigMoneyInvoice },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    expect(sheet.colWidths[4]).toBeGreaterThanOrEqual(18); // Discount
    expect(sheet.colWidths[5]).toBeGreaterThanOrEqual(16); // Tax Rate
    expect(sheet.colWidths[6]).toBeGreaterThanOrEqual(20); // Tax Amount
    expect(sheet.colWidths[7]).toBeGreaterThanOrEqual(20); // Line Total
  });

  it('Test K: Preserved business & security rules (PAID QR suppression, visibility toggles, frozen snapshots, legacy flow mode)', async () => {
    const layout = buildInv20260021Layout();
    const paidInvoice = buildSampleInvoice({
      status: 'PAID',
      amountPaid: '46020.00',
      balanceDue: '0.00',
    });

    // 1. PAID invoice strictly suppresses Payment QR across all channels
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: paidInvoice },
        layout,
        qrSource: SAMPLE_PNG_BYTES,
        isDraftPreview: false,
      })
    ).toBe(false);

    const paidHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: paidInvoice },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: false,
        currentUser: ADMIN_USER,
      })
    );
    expect(extractHtmlBlock(paidHtml, 'paymentQr')).toBeNull();

    const paidPlan = planImageExportPages({
      document: { type: 'INVOICE', data: paidInvoice },
      companyProfile: buildSampleProfile(),
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
      isDraftPreview: false,
    });
    expect(paidPlan.effectiveShowQr).toBe(false);

    // 2. Bank Details visibility authorization preserved
    expect(
      isAuthoritativeBankDetailsVisible({
        ...layout,
        showBankDetails: false,
      })
    ).toBe(false);

    // 3. Frozen historical snapshot overrides live company profile on issued document
    const frozenInvoice = buildSampleInvoice({
      status: 'ISSUED',
      brandingSnapshot: {
        capturedAt: '2026-04-01T10:00:00.000Z',
        companyName: 'Historical Snapshot Co Ltd',
        legalName: 'Historical Snapshot Co Ltd',
        taxId: '29HISTORICAL001Z1',
        layout,
      },
    });
    const frozenHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: frozenInvoice },
        companyProfile: buildSampleProfile({ name: 'Renamed Live Company Pvt Ltd' }),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        embedded: true,
        isDraftPreview: false,
        currentUser: ADMIN_USER,
      })
    );
    expect(frozenHtml).toContain('Historical Snapshot Co Ltd');
    expect(frozenHtml).not.toContain('Renamed Live Company Pvt Ltd');

    // 4. Legacy flow mode (visualLayoutEnabled=false) continues rendering cleanly
    const legacyLayout: DocumentPrintLayoutConfig = {
      ...layout,
      visualLayoutEnabled: false,
    };
    const legacyHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: legacyLayout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(legacyHtml).not.toContain('data-visual-layout-mode="single-page"');
    expect(legacyHtml).toContain('Vikram Aerospace Components Ltd');
  });

  it('Test L: All 6 paper size × orientation combinations (A4, A5, Letter × Portrait, Landscape) preserve exact coordinates & page dimensions', async () => {
    const combos: Array<{ size: PaperSize; orientation: PageOrientation; wMm: number; hMm: number }> = [
      { size: 'A4', orientation: 'portrait', wMm: 210, hMm: 297 },
      { size: 'A4', orientation: 'landscape', wMm: 297, hMm: 210 },
      { size: 'A5', orientation: 'portrait', wMm: 148, hMm: 210 },
      { size: 'A5', orientation: 'landscape', wMm: 210, hMm: 148 },
      { size: 'Letter', orientation: 'portrait', wMm: 215.9, hMm: 279.4 },
      { size: 'Letter', orientation: 'landscape', wMm: 279.4, hMm: 215.9 },
    ];

    for (const c of combos) {
      const elements = createDefaultVisualElements(c.size, c.orientation, {
        topMm: 12,
        rightMm: 12,
        bottomMm: 12,
        leftMm: 12,
      });
      elements.paymentQr = {
        ...elements.paymentQr,
        visible: true,
        xMm: 20,
        yMm: Math.min(110, c.hMm - 36),
        widthMm: 24,
        heightMm: 24,
      };
      const layout: DocumentPrintLayoutConfig = {
        ...buildInv20260021Layout(),
        paperSize: c.size,
        orientation: c.orientation,
        margins: { topMm: 12, rightMm: 12, bottomMm: 12, leftMm: 12 },
        elements,
      };
      const docGeo = resolveDocumentVisualGeometry(layout);
      expect(docGeo.paperWidthMm).toBeCloseTo(c.wMm, 1);
      expect(docGeo.paperHeightMm).toBeCloseTo(c.hMm, 1);
      expect(docGeo.elements.paymentQr.xMm).toBe(20);
      expect(docGeo.elements.paymentQr.yMm).toBe(elements.paymentQr.yMm);

      const docxBuf = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile(),
        layoutOverride: layout,
        brandingImages: { paymentQr: SAMPLE_PNG_BYTES },
        isDraftPreview: true,
      });
      const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
      const pgSz = docXml.match(/<w:pgSz[^>]*w:w="(\d+)"[^>]*w:h="(\d+)"/);
      expect(pgSz, `Missing pgSz for ${c.size} ${c.orientation}`).not.toBeNull();
      const docxW = Number(pgSz![1]) / MM_TO_TWIPS;
      const docxH = Number(pgSz![2]) / MM_TO_TWIPS;
      expect(Math.max(docxW, docxH)).toBeCloseTo(Math.max(c.wMm, c.hMm), 0);
      expect(Math.min(docxW, docxH)).toBeCloseTo(Math.min(c.wMm, c.hMm), 0);
    }
  });

  it('Test M: Multi-page invoice (32 line items) preserves exact Page-1 geometry and paginates cleanly without blank pages or Page-1 coordinate bleed', async () => {
    const layout = buildInv20260021Layout();
    const longInvoice = buildSampleInvoice({}, 32);
    const profile = buildSampleProfile();

    // 1. Preview multi-page
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longInvoice },
        companyProfile: profile,
        companyBankDetails: SAMPLE_BANK_DETAILS,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).toContain('data-visual-layout-mode="multi-page"');
    expect(html).toContain('data-visual-page="1"');
    expect(html).toContain('data-visual-page="2"');
    // Page-1 header elements remain at exact saved positions
    expect(extractHtmlBlock(html, 'logo')).toMatchObject({ xMm: 14, yMm: 14, widthMm: 30, heightMm: 16 });
    expect(extractHtmlBlock(html, 'documentTitle')).toMatchObject({ xMm: 136, yMm: 14, widthMm: 60 });

    // 2. PDF multi-page (2..3 pages, never excessive blank pages)
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      layout,
      bankAccount: null,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      brandingImages: { logo: SAMPLE_PNG_BYTES, paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const pdfPages = countPdfPages(pdfBuf);
    expect(pdfPages).toBeGreaterThanOrEqual(2);
    expect(pdfPages).toBeLessThanOrEqual(4);

    // 3. DOCX flows post-table blocks cleanly after multi-page items table (no raw Page-1 tblpY bleed for QR/Signature)
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { logo: SAMPLE_PNG_BYTES, paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    expect(docXml).not.toContain(`w:tblpY="${Math.round(205 * MM_TO_TWIPS)}"`);
    expect(docXml).not.toContain(`w:tblpY="${Math.round(215 * MM_TO_TWIPS)}"`);

    // 4 & 5. JPG & PNG multi-page ZIP export
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: longInvoice },
      companyProfile: profile,
      companyBankDetails: SAMPLE_BANK_DETAILS,
      layoutOverride: layout,
      brandingImages: { logo: SAMPLE_PNG_BYTES, paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
      isDraftPreview: true,
    });
    expect(imgPlan.pages.length).toBeGreaterThanOrEqual(2);
    expect(imgPlan.postTablePlacement!.placementMode).toBe('continuation-page-2-plus');

    const env = installRecordingCanvasEnv();
    try {
      const jpg = await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: longInvoice },
          companyProfile: profile,
          companyBankDetails: SAMPLE_BANK_DETAILS,
          layoutOverride: layout,
          brandingImages: { logo: SAMPLE_PNG_BYTES, paymentQr: SAMPLE_PNG_BYTES, seal: SAMPLE_PNG_BYTES, signature: SAMPLE_PNG_BYTES },
          isDraftPreview: true,
        },
        { format: 'jpg', quality: 'standard' }
      );
      expect(jpg.isZip).toBe(true);
      expect(jpg.pageCount).toBe(imgPlan.pages.length);
    } finally {
      env.restore();
    }
  });
});
