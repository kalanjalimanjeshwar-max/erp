import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  createDefaultVisualElements,
  isTableColumnValueElement,
  TABLE_COLUMN_VALUE_ELEMENT_KEYS,
  type DocumentVisualElements,
  type TableColumnValueElementKey,
  type VisualElementKey,
} from '../../src/shared/branding.ts';
import {
  createDefaultPrintSettings,
  mergeDocumentPrintSettings,
  validatePrintSettingsPayload,
} from '../../src/shared/print-settings.ts';
import {
  resolveDocumentVisualGeometry,
  resolveInvoiceTableColumnValues,
} from '../../src/shared/export/document-branding.ts';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.ts';
import {
  buildDocumentSpreadsheetRows,
  generateXlsxBytes,
} from '../../src/shared/export/xlsx-builder.ts';
import {
  generateDocumentImageExport,
  planImageExportPages,
} from '../../src/client/utils/invoice-image-export.ts';
import { VisualLayoutCanvas } from '../../src/client/components/company/VisualLayoutCanvas.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { DocumentExportService } from '../../src/server/services/document-export.service.ts';
import type {
  AuthUser,
  CompanyProfile,
  DocumentPrintLayoutConfig,
  InvoiceItem,
  InvoiceLineItem,
} from '../../src/shared/types.ts';

const MM_TO_PT = 72 / 25.4;
const MM_TO_TWIPS = 1440 / 25.4;

const ADMIN_USER = {
  id: 'usr-col-val-1',
  fullName: 'Layout Admin',
  email: 'admin@coreerp.test',
  role: 'ADMIN',
  companyId: 'cmp-col-val-1',
  permissions: ['company.manage', 'invoices.view'],
} as unknown as AuthUser;

const SAMPLE_PROFILE: CompanyProfile = {
  id: 'cmp-col-val-1',
  code: 'APEX',
  name: 'Apex Precision Engineering Pvt Ltd',
  legalName: 'Apex Precision Engineering Private Limited',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  country: 'India',
  addressLine1: '42 Industrial Estate, Peenya',
  city: 'Bengaluru',
  state: 'Karnataka',
  postalCode: '560058',
  email: 'billing@apexprecision.in',
  phone: '+91-80-4099-1100',
  taxId: '29AABCA4567F1Z5',
};

function buildMultiRowInvoice(rowCount = 4): InvoiceItem {
  const lines: InvoiceLineItem[] = Array.from({ length: rowCount }, (_, i) => {
    const qty = i + 1;
    const rate = 1000 * (i + 1);
    const gross = qty * rate;
    const disc = 100 * (i + 1);
    const taxable = gross - disc;
    const taxRate = 18;
    const taxAmt = Math.round(taxable * 0.18 * 100) / 100;
    const lineTotal = Math.round((taxable + taxAmt) * 100) / 100;
    return {
      id: `line-${i + 1}`,
      lineNumber: i + 1,
      itemDescription: `Precision Spindle Unit #${i + 1}`,
      quantity: qty.toFixed(2),
      unitPrice: rate.toFixed(2),
      discountAmount: disc.toFixed(2),
      taxRate: taxRate.toFixed(2),
      taxAmount: taxAmt.toFixed(2),
      lineTotal: lineTotal.toFixed(2),
    };
  });

  const subtotal = lines.reduce(
    (sum, l) => sum + Number(l.quantity) * Number(l.unitPrice),
    0
  );
  const discountTotal = lines.reduce((sum, l) => sum + Number(l.discountAmount), 0);
  const taxTotal = lines.reduce((sum, l) => sum + Number(l.taxAmount), 0);
  const total = lines.reduce((sum, l) => sum + Number(l.lineTotal), 0);

  return {
    id: 'inv-col-val-1',
    companyId: 'cmp-col-val-1',
    invoiceNumber: 'INV-2026-0701',
    quotationId: null,
    customerId: 'cust-1',
    customerName: 'Vikram Aerospace Components Ltd',
    customerEmail: 'ap@vikramaero.in',
    customerPhone: '+91-80-2211-8899',
    customerAddress: 'Plot 88, KIADB Aerospace Park, Devanahalli, Bengaluru',
    customerTaxId: '29AAACV8899K1Z2',
    invoiceDate: '2026-05-15',
    dueDate: '2026-06-14',
    status: 'ISSUED',
    currency: 'INR',
    subtotal: subtotal.toFixed(2),
    discountTotal: discountTotal.toFixed(2),
    taxTotal: taxTotal.toFixed(2),
    total: total.toFixed(2),
    amountPaid: '0.00',
    balanceDue: total.toFixed(2),
    notes: 'Verify calibrated tolerances upon delivery.',
    terms: 'Payment due within 30 days.',
    documentTitle: null,
    journalEntryId: null,
    issuedAt: '2026-05-15T09:30:00.000Z',
    voidedAt: null,
    voidReason: null,
    createdAt: '2026-05-15T09:00:00.000Z',
    lines,
  };
}

function buildCustomColumnValueLayout(
  overrides?: Partial<DocumentPrintLayoutConfig>
): DocumentPrintLayoutConfig {
  const base = createDefaultPrintSettings().layouts.INVOICE;
  const elements: DocumentVisualElements = {
    ...base.elements,
    tableHeadings: {
      ...base.elements.tableHeadings,
      visible: true,
      xMm: 14,
      yMm: 78,
      widthMm: 182,
      heightMm: 9,
      align: 'left',
      fontSizePt: 8,
      fontWeight: '700',
      fontFamily: 'sans',
    },
    tableDateValues: {
      ...base.elements.tableDateValues,
      visible: true,
      xMm: 22,
      yMm: 89,
      widthMm: 24,
      heightMm: 7,
      align: 'left',
      fontSizePt: 8,
      fontWeight: '500',
      fontFamily: 'mono',
    },
    tableDiscountValues: {
      ...base.elements.tableDiscountValues,
      visible: true,
      xMm: 108,
      yMm: 89.5,
      widthMm: 25,
      heightMm: 7,
      align: 'center',
      fontSizePt: 8.5,
      fontWeight: '500',
      fontFamily: 'serif',
    },
    tableTaxValues: {
      ...base.elements.tableTaxValues,
      visible: true,
      xMm: 136,
      yMm: 90,
      widthMm: 28,
      heightMm: 7.5,
      align: 'right',
      fontSizePt: 9,
      fontWeight: '600',
      fontFamily: 'sans',
    },
    tableAmountValues: {
      ...base.elements.tableAmountValues,
      visible: true,
      xMm: 166,
      yMm: 89,
      widthMm: 30,
      heightMm: 7.5,
      align: 'right',
      fontSizePt: 9.5,
      fontWeight: '700',
      fontFamily: 'mono',
    },
  };

  return {
    ...base,
    visualLayoutEnabled: true,
    showDiscountColumn: true,
    showTaxColumn: true,
    serviceLayout: 'detailed',
    elements,
    ...overrides,
  };
}

function extractZipEntries(zipBuf: Buffer | Uint8Array): Map<string, Buffer> {
  const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compression = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = compression === 8 ? zlib.inflateRawSync(raw) : raw;
    entries.set(name, data);
    offset = dataStart + compSize;
  }
  return entries;
}

function extractHtmlBlock(html: string, key: VisualElementKey) {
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
    align: tag.match(/data-align="([^"]+)"/)?.[1] ?? '',
    tag,
  };
}

function extractDocxFloatingBoxes(xml: string): Array<{
  xMm: number;
  yMm: number;
  widthMm: number;
  text: string;
}> {
  const boxes: Array<{ xMm: number; yMm: number; widthMm: number; text: string }> = [];
  const tblRe = /<w:tbl\b[\s\S]*?<\/w:tbl>/g;
  let m: RegExpExecArray | null;
  while ((m = tblRe.exec(xml)) !== null) {
    const block = m[0];
    const tblp = block.match(/<w:tblpPr[^>]*>/);
    if (!tblp) continue;
    const xMatch = tblp[0].match(/w:tblpX="(-?\d+)"/);
    const yMatch = tblp[0].match(/w:tblpY="(-?\d+)"/);
    const wMatch = block.match(/<w:tblW[^>]*w:w="(\d+)"/);
    if (!xMatch || !yMatch || !wMatch) continue;
    const text = [...block.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join('');
    boxes.push({
      xMm: Number(xMatch[1]) / MM_TO_TWIPS,
      yMm: Number(yMatch[1]) / MM_TO_TWIPS,
      widthMm: Number(wMatch[1]) / MM_TO_TWIPS,
      text,
    });
  }
  return boxes;
}

function extractPdfStreamsText(pdfBuf: Buffer): string {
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

function installMockCanvasEnvironment() {
  const origDoc = (globalThis as any).document;
  const origImage = (globalThis as any).Image;
  const recordedFillTexts: Array<{
    text: string;
    x: number;
    y: number;
    maxWidth?: number;
    font: string;
    textAlign: string;
  }> = [];

  (globalThis as any).Image = class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width = 100;
    height = 100;
    set src(_v: string) {
      queueMicrotask(() => this.onload?.());
    }
  };

  (globalThis as any).document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') return {};
      let _font = '400 12px sans-serif';
      let _textAlign = 'left';
      const ctx = {
        fillStyle: '#000000',
        strokeStyle: '#000000',
        lineWidth: 1,
        textBaseline: 'top',
        get font() {
          return _font;
        },
        set font(v: string) {
          _font = v;
        },
        get textAlign() {
          return _textAlign;
        },
        set textAlign(v: string) {
          _textAlign = v;
        },
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        stroke: () => {},
        fill: () => {},
        rect: () => {},
        roundRect: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        setLineDash: () => {},
        drawImage: () => {},
        measureText: (txt: string) => ({ width: String(txt).length * 6 }),
        fillText: (text: string, x: number, y: number, maxWidth?: number) => {
          recordedFillTexts.push({
            text: String(text),
            x,
            y,
            maxWidth,
            font: _font,
            textAlign: _textAlign,
          });
        },
      };
      return {
        width: 1240,
        height: 1754,
        getContext: () => ctx,
        toBlob: (cb: (b: Blob) => void, mime: string) =>
          cb(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: mime })),
      };
    },
  };

  return {
    recordedFillTexts,
    restore: () => {
      (globalThis as any).document = origDoc;
      (globalThis as any).Image = origImage;
    },
  };
}

describe('Invoice Table Column Data-Value Independent Positioning & Sizing', () => {
  it('1. Shared contract registers Date, Discount, Tax, and Amount value elements with independent geometry and typography', () => {
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      expect(ALL_VISUAL_ELEMENT_KEYS).toContain(key);
      expect(isTableColumnValueElement(key)).toBe(true);
    }
    expect(isTableColumnValueElement('tableHeadings')).toBe(false);

    const layout = buildCustomColumnValueLayout();
    const docGeo = resolveDocumentVisualGeometry(layout);
    const colVals = resolveInvoiceTableColumnValues(layout, docGeo);

    expect(colVals.activeChannels.map((c) => c.key)).toEqual([
      'tableDateValues',
      'tableDiscountValues',
      'tableTaxValues',
      'tableAmountValues',
    ]);

    expect(colVals.date.geometry).toMatchObject({
      configured: true,
      visible: true,
      xMm: 22,
      yMm: 89,
      widthMm: 24,
      heightMm: 7,
      align: 'left',
      typography: { fontSizePt: 8, fontWeight: '500', fontFamily: 'mono', align: 'left' },
    });
    expect(colVals.disc.geometry).toMatchObject({
      configured: true,
      visible: true,
      xMm: 108,
      yMm: 89.5,
      widthMm: 25,
      heightMm: 7,
      align: 'center',
      typography: { fontSizePt: 8.5, fontWeight: '500', fontFamily: 'serif', align: 'center' },
    });
    expect(colVals.tax.geometry).toMatchObject({
      configured: true,
      visible: true,
      xMm: 136,
      yMm: 90,
      widthMm: 28,
      heightMm: 7.5,
      align: 'right',
      typography: { fontSizePt: 9, fontWeight: '600', fontFamily: 'sans', align: 'right' },
    });
    expect(colVals.amt.geometry).toMatchObject({
      configured: true,
      visible: true,
      xMm: 166,
      yMm: 89,
      widthMm: 30,
      heightMm: 7.5,
      align: 'right',
      typography: { fontSizePt: 9.5, fontWeight: '700', fontFamily: 'mono', align: 'right' },
    });
  });

  it('2. Independent header vs. data-value and column-to-column isolation (moving one never moves another)', () => {
    const base = buildCustomColumnValueLayout();
    const movedHeader: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        tableHeadings: {
          ...base.elements.tableHeadings,
          xMm: 18,
          yMm: 70,
          widthMm: 170,
          heightMm: 11,
        },
      },
    };
    const baseGeo = resolveDocumentVisualGeometry(base);
    const movedHeaderGeo = resolveDocumentVisualGeometry(movedHeader);

    // Moving tableHeadings must NOT move any data-value column
    expect(movedHeaderGeo.elements.tableHeadings.xMm).toBe(18);
    expect(movedHeaderGeo.elements.tableHeadings.yMm).toBe(70);
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      expect(movedHeaderGeo.elements[key].xMm).toBe(baseGeo.elements[key].xMm);
      expect(movedHeaderGeo.elements[key].yMm).toBe(baseGeo.elements[key].yMm);
      expect(movedHeaderGeo.elements[key].widthMm).toBe(baseGeo.elements[key].widthMm);
      expect(movedHeaderGeo.elements[key].heightMm).toBe(baseGeo.elements[key].heightMm);
    }

    // Moving & resizing Discount values must NOT shift Tax, Amount, Date, or Headings
    const movedDiscount: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        tableDiscountValues: {
          ...base.elements.tableDiscountValues,
          xMm: 96.5,
          yMm: 93,
          widthMm: 32,
          heightMm: 8.5,
          fontSizePt: 10,
          align: 'left',
        },
      },
    };
    const movedDiscGeo = resolveDocumentVisualGeometry(movedDiscount);
    expect(movedDiscGeo.elements.tableDiscountValues).toMatchObject({
      xMm: 96.5,
      yMm: 93,
      widthMm: 32,
      heightMm: 8.5,
      align: 'left',
    });
    for (const untouched of [
      'tableHeadings',
      'tableDateValues',
      'tableTaxValues',
      'tableAmountValues',
    ] as const) {
      expect(movedDiscGeo.elements[untouched].xMm).toBe(baseGeo.elements[untouched].xMm);
      expect(movedDiscGeo.elements[untouched].yMm).toBe(baseGeo.elements[untouched].yMm);
      expect(movedDiscGeo.elements[untouched].widthMm).toBe(baseGeo.elements[untouched].widthMm);
      expect(movedDiscGeo.elements[untouched].heightMm).toBe(baseGeo.elements[untouched].heightMm);
    }
  });

  it('3. Save/reload persistence round-trip preserves exact coordinates, dimensions, typography, alignment, and visibility verbatim', () => {
    const layout = buildCustomColumnValueLayout({
      elements: {
        ...buildCustomColumnValueLayout().elements,
        tableDiscountValues: {
          ...buildCustomColumnValueLayout().elements.tableDiscountValues,
          xMm: 103.3,
          yMm: 91.7,
          widthMm: 27.4,
          heightMm: 8.2,
          fontSizePt: 10.5,
          fontWeight: '700',
          fontFamily: 'serif',
          align: 'center',
          visible: true,
        },
        tableTaxValues: {
          ...buildCustomColumnValueLayout().elements.tableTaxValues,
          xMm: 133.8,
          yMm: 92.1,
          widthMm: 29.5,
          heightMm: 9.1,
          fontSizePt: 7.5,
          fontWeight: '400',
          fontFamily: 'mono',
          align: 'left',
          visible: false,
        },
      },
    });

    const payload = { version: 1 as const, layouts: { INVOICE: layout } };
    expect(validatePrintSettingsPayload(payload)).toEqual({ valid: true });

    // Simulate DB JSON serialization & reload
    const serialized = JSON.parse(JSON.stringify(payload));
    const reloaded = mergeDocumentPrintSettings(serialized).layouts.INVOICE;

    expect(reloaded.elements.tableDiscountValues).toMatchObject({
      xMm: 103.3,
      yMm: 91.7,
      widthMm: 27.4,
      heightMm: 8.2,
      fontSizePt: 10.5,
      fontWeight: '700',
      fontFamily: 'serif',
      align: 'center',
      visible: true,
    });
    expect(reloaded.elements.tableTaxValues).toMatchObject({
      xMm: 133.8,
      yMm: 92.1,
      widthMm: 29.5,
      heightMm: 9.1,
      fontSizePt: 7.5,
      fontWeight: '400',
      fontFamily: 'mono',
      align: 'left',
      visible: false,
    });
  });

  it('4. Visual Layout Designer renders independently selectable column data-value controls with clear Header vs. Data distinction', () => {
    const layout = buildCustomColumnValueLayout();
    const html = renderToStaticMarkup(
      React.createElement(VisualLayoutCanvas, {
        docType: 'INVOICE',
        layout,
        companyProfile: SAMPLE_PROFILE,
        selectedKey: 'tableDiscountValues',
        onSelectElement: () => {},
        onUpdateElement: () => {},
      })
    );

    expect(html).toContain('data-element-key="tableHeadings"');
    expect(html).toContain('data-element-role="table-header"');
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      expect(html).toContain(`data-element-key="${key}"`);
      expect(html).toContain(`data-element-selector="${key}"`);
    }
    expect(html).toContain('data-element-role="table-column-value"');
    expect(html).toContain('DATA · DATE');
    expect(html).toContain('DATA · DISCOUNT');
    expect(html).toContain('DATA · TAX');
    expect(html).toContain('DATA · AMOUNT');
    // Inspector displays exact saved Discount Values coordinates
    expect(html).toContain('value="108"');
    expect(html).toContain('value="89.5"');
    expect(html).toContain('value="25"');
  });

  it('5. Multi-row Browser Print Preview & Print apply exact column geometry to EVERY row without duplicating inline cells', () => {
    const layout = buildCustomColumnValueLayout();
    const invoice = buildMultiRowInvoice(4);

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );

    // Every configured column data-value element renders at exact saved coordinates
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      const saved = layout.elements[key];
      const block = extractHtmlBlock(html, key);
      expect(block, `Missing HTML block for ${key}`).not.toBeNull();
      expect(block!.xMm).toBe(saved.xMm);
      expect(block!.yMm).toBe(saved.yMm);
      expect(block!.widthMm).toBe(saved.widthMm);
      expect(block!.heightMm).toBe(saved.heightMm);
      expect(block!.align).toBe(saved.align);

      // Applies automatically across all 4 data rows with monotonically increasing Y
      const rowMatches = [
        ...html.matchAll(
          new RegExp(`data-column-value-key="${key}"[^>]*data-row-index="(\\d+)"[^>]*data-row-y-mm="([^"]+)"`, 'g')
        ),
      ];
      expect(rowMatches).toHaveLength(4);
      const ys = rowMatches.map((m) => Number(m[2]));
      expect(ys[0]).toBe(saved.yMm);
      for (let i = 1; i < ys.length; i++) {
        expect(ys[i]).toBeGreaterThan(ys[i - 1]);
      }
    }

    // Inline <td> cells for independently controlled columns are blank (no duplicate text)
    const discTdMatches = [...html.matchAll(/<td[^>]*data-cell-col="disc"[^>]*>([\s\S]*?)<\/td>/g)];
    expect(discTdMatches).toHaveLength(4);
    for (const m of discTdMatches) {
      expect(m[1].trim()).toBe('');
    }

    // Exact stored line figures appear in the rendered output (zero recalculation)
    expect(html).toContain('2026-05-15');
    expect(html).toContain('₹100.00');
    expect(html).toContain('₹400.00');
    expect(html).toContain('₹1,062.00');
    expect(html).toContain('₹18,408.00');
  });

  it('6. Hiding an individual column data-value element suppresses ONLY its data values while keeping header & other columns visible', () => {
    const base = buildCustomColumnValueLayout();
    const hiddenDiscountLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        tableDiscountValues: {
          ...base.elements.tableDiscountValues,
          visible: false,
        },
      },
    };
    const invoice = buildMultiRowInvoice(3);

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: hiddenDiscountLayout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );

    expect(extractHtmlBlock(html, 'tableHeadings')).not.toBeNull();
    expect(extractHtmlBlock(html, 'tableDiscountValues')).toBeNull();
    expect(extractHtmlBlock(html, 'tableTaxValues')).not.toBeNull();
    expect(extractHtmlBlock(html, 'tableAmountValues')).not.toBeNull();

    // Discount inline <td> is also suppressed when explicitly hidden
    const discTdMatches = [...html.matchAll(/<td[^>]*data-cell-col="disc"[^>]*>([\s\S]*?)<\/td>/g)];
    for (const m of discTdMatches) {
      expect(m[1].trim()).toBe('');
    }
  });

  it('7. Cross-channel parity: PDF, DOCX, JPG/PNG, and XLSX honor exact column data-value geometry across multi-row invoices', async () => {
    const layout = buildCustomColumnValueLayout();
    const invoice = buildMultiRowInvoice(4);
    const docGeo = resolveDocumentVisualGeometry(layout);

    // A. PDF export
    const pdfBuf = await (
      DocumentExportService as unknown as { renderPdfBuffer: (p: unknown) => Promise<Buffer> }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: SAMPLE_PROFILE,
      layout,
      bankAccount: null,
      companyBankDetails: null,
      brandingImages: {},
      isDraftPreview: true,
    });
    expect(pdfBuf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const pdfStreams = extractPdfStreamsText(pdfBuf);
    const pdfXCoordsMm = [...pdfStreams.matchAll(/1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Tm/g)]
      .map((m) => Number(m[1]) / MM_TO_PT);
    // Left-aligned Date column starts at exact xMm=22 in PDF content stream
    expect(pdfXCoordsMm.some((x) => Math.abs(x - 22) <= 0.6)).toBe(true);
    // Discount (center within [108..133]), Tax (right-aligned inside [136..164]), Amount (right-aligned inside [166..196])
    expect(pdfXCoordsMm.some((x) => x >= 107.5 && x <= 133.5)).toBe(true);
    expect(pdfXCoordsMm.some((x) => x >= 135.5 && x <= 164.5)).toBe(true);
    expect(pdfXCoordsMm.some((x) => x >= 165.5 && x <= 196.5)).toBe(true);

    // B. DOCX export
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: SAMPLE_PROFILE,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    const docxXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '';
    const floatingBoxes = extractDocxFloatingBoxes(docxXml);

    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      const el = docGeo.elements[key];
      const matches = floatingBoxes.filter(
        (b) => Math.abs(b.xMm - el.xMm) <= 0.25 && Math.abs(b.widthMm - el.widthMm) <= 0.25
      );
      expect(matches.length, `Expected 4 DOCX row frames for ${key}`).toBe(4);
      // Row 0 anchored at exact saved yMm
      expect(Math.abs(matches[0].yMm - el.yMm)).toBeLessThanOrEqual(0.25);
      // Subsequent rows strictly advance downward
      for (let i = 1; i < matches.length; i++) {
        expect(matches[i].yMm).toBeGreaterThan(matches[i - 1].yMm);
      }
    }
    // Verify row values in DOCX floating boxes
    expect(floatingBoxes.some((b) => b.text.includes('2026-05-15'))).toBe(true);
    expect(floatingBoxes.some((b) => b.text.includes('₹100.00'))).toBe(true);
    expect(floatingBoxes.some((b) => b.text.includes('₹400.00'))).toBe(true);
    expect(floatingBoxes.some((b) => b.text.includes('₹18,408.00'))).toBe(true);

    // C. JPG & PNG image export planner + Canvas 2D renderer
    const imgPlan = planImageExportPages(
      {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: layout,
        isDraftPreview: true,
      },
      'standard'
    );
    const plannedColVals = imgPlan.pages[0].plannedColumnValues ?? [];
    expect(plannedColVals).toHaveLength(16); // 4 rows × 4 active columns

    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      const el = docGeo.elements[key];
      const rowsForCol = plannedColVals.filter((p) => p.key === key);
      expect(rowsForCol).toHaveLength(4);
      expect(Math.abs(rowsForCol[0].xPt - el.xPt)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(rowsForCol[0].yPt - el.yPt)).toBeLessThanOrEqual(0.1);
      expect(Math.abs(rowsForCol[0].widthPt - el.widthPt)).toBeLessThanOrEqual(0.1);
      expect(rowsForCol[0].align).toBe(el.typography.align);
      expect(rowsForCol[0].fontSizePt).toBe(el.typography.fontSizePt);
      expect(rowsForCol[0].fontWeight).toBe(el.typography.fontWeight);
      expect(rowsForCol[0].fontFamily).toBe(el.typography.fontFamily);
      for (let i = 1; i < rowsForCol.length; i++) {
        expect(rowsForCol[i].yPt).toBeGreaterThan(rowsForCol[i - 1].yPt);
      }
    }

    const mockEnv = installMockCanvasEnvironment();
    try {
      const rendered = await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: invoice },
          companyProfile: SAMPLE_PROFILE,
          layoutOverride: layout,
          isDraftPreview: true,
        },
        { format: 'png', quality: 'standard' }
      );
      expect(rendered.pageCount).toBe(1);
      const scale = imgPlan.dpi / 72;
      // Row 0 Date at exact left xMm=22
      const dateDraw = mockEnv.recordedFillTexts.find(
        (t) => t.text === '2026-05-15' && Math.abs(t.x - docGeo.elements.tableDateValues.xPt * scale) < 1.5
      );
      expect(dateDraw).toBeDefined();
      expect(dateDraw!.textAlign).toBe('left');
      // Row 0 Discount center-aligned at x + w/2
      const expectedDiscCenterX =
        (docGeo.elements.tableDiscountValues.xPt + docGeo.elements.tableDiscountValues.widthPt / 2) *
        scale;
      const discDraw = mockEnv.recordedFillTexts.find(
        (t) => t.text === '₹100.00' && Math.abs(t.x - expectedDiscCenterX) < 1.5
      );
      expect(discDraw).toBeDefined();
      expect(discDraw!.textAlign).toBe('center');
      // Row 3 Amount right-aligned at x + w
      const expectedAmtRightX =
        (docGeo.elements.tableAmountValues.xPt + docGeo.elements.tableAmountValues.widthPt) * scale;
      const amtDraw = mockEnv.recordedFillTexts.find(
        (t) => t.text === '₹18,408.00' && Math.abs(t.x - expectedAmtRightX) < 1.5
      );
      expect(amtDraw).toBeDefined();
      expect(amtDraw!.textAlign).toBe('right');
    } finally {
      mockEnv.restore();
    }

    // D. XLSX export reflects Date inclusion, visibility, and proportional column widths
    const sheet = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: SAMPLE_PROFILE,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    const headerRow = sheet.rows.find(
      (r) => r.length > 0 && r[0].kind === 'text' && r[0].value === '#'
    );
    expect(headerRow).toBeDefined();
    const headers = headerRow!.map((c) => (c.kind === 'text' ? c.value : ''));
    expect(headers).toContain('Date');
    expect(headers.some((h) => h.startsWith('Discount'))).toBe(true);
    expect(headers.some((h) => h.startsWith('Tax Amount'))).toBe(true);
    expect(headers.some((h) => h.startsWith('Line Total'))).toBe(true);

    const xlsxBytes = generateXlsxBytes({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: SAMPLE_PROFILE,
      layoutOverride: layout,
      isDraftPreview: true,
    });
    expect(xlsxBytes[0]).toBe(0x50);
    expect(xlsxBytes[1]).toBe(0x4b);
  });

  it('8. Intentional overlap preservation: overlapping column values and Signature-over-Seal are preserved verbatim without silent clamping', () => {
    const base = buildCustomColumnValueLayout();
    const overlappingLayout: DocumentPrintLayoutConfig = {
      ...base,
      elements: {
        ...base.elements,
        // Deliberately overlap Discount and Tax horizontally + Seal and Signature
        tableDiscountValues: {
          ...base.elements.tableDiscountValues,
          xMm: 120,
          yMm: 92,
          widthMm: 30,
          heightMm: 7,
        },
        tableTaxValues: {
          ...base.elements.tableTaxValues,
          xMm: 135,
          yMm: 92,
          widthMm: 30,
          heightMm: 7,
        },
        seal: {
          ...base.elements.seal,
          visible: true,
          xMm: 145,
          yMm: 220,
          widthMm: 24,
          heightMm: 24,
        },
        signature: {
          ...base.elements.signature,
          visible: true,
          xMm: 152,
          yMm: 224,
          widthMm: 34,
          heightMm: 16,
        },
      },
    };

    const docGeo = resolveDocumentVisualGeometry(overlappingLayout);
    // Exact coordinates preserved verbatim (zero shifting)
    expect(docGeo.elements.tableDiscountValues.xMm).toBe(120);
    expect(docGeo.elements.tableTaxValues.xMm).toBe(135);
    expect(docGeo.elements.seal.xMm).toBe(145);
    expect(docGeo.elements.signature.xMm).toBe(152);
    // Overlaps are reported non-destructively
    expect(
      docGeo.validation.overlappingPairs.some(
        (p) =>
          (p.a === 'tableDiscountValues' && p.b === 'tableTaxValues') ||
          (p.a === 'tableTaxValues' && p.b === 'tableDiscountValues')
      )
    ).toBe(true);
    expect(
      docGeo.validation.overlappingPairs.some(
        (p) =>
          (p.a === 'seal' && p.b === 'signature') || (p.a === 'signature' && p.b === 'seal')
      )
    ).toBe(true);
  });

  it('9. Multi-page invoice (28 rows) applies independent column values across Page 1 and continuation pages cleanly', async () => {
    const layout = buildCustomColumnValueLayout();
    const longInvoice = buildMultiRowInvoice(28);

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: longInvoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: layout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).toContain('data-visual-layout-mode="multi-page"');
    expect(html).toContain('data-visual-page="2"');

    // All 28 rows receive independent Amount values across pages
    const amtRows = [
      ...html.matchAll(/data-column-value-key="tableAmountValues"[^>]*data-row-index="(\d+)"/g),
    ];
    expect(amtRows).toHaveLength(28);

    // JPG/PNG planner paginates cleanly across >= 2 pages and plans all 28 rows per active column
    const plan = planImageExportPages(
      {
        document: { type: 'INVOICE', data: longInvoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: layout,
        isDraftPreview: true,
      },
      'standard'
    );
    expect(plan.pages.length).toBeGreaterThanOrEqual(2);
    const totalPlannedAmt = plan.pages.reduce(
      (sum, p) => sum + (p.plannedColumnValues?.filter((c) => c.key === 'tableAmountValues').length ?? 0),
      0
    );
    expect(totalPlannedAmt).toBe(28);
  });

  it('10. Legacy saved layouts without the 4 new keys remain valid with zero false warnings and render inline table values untouched', async () => {
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const legacyElements = { ...base.elements } as unknown as Record<string, unknown>;
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      delete legacyElements[key];
    }
    const merged = mergeDocumentPrintSettings({
      version: 1,
      layouts: {
        INVOICE: {
          ...base,
          visualLayoutEnabled: true,
          showDiscountColumn: true,
          showTaxColumn: true,
          elements: legacyElements as unknown as DocumentVisualElements,
        },
      },
    });
    const legacyLayout = merged.layouts.INVOICE;
    const docGeo = resolveDocumentVisualGeometry(legacyLayout);
    const colVals = resolveInvoiceTableColumnValues(legacyLayout, docGeo);

    // Zero invented defaults AND zero spurious legacy warnings
    for (const key of TABLE_COLUMN_VALUE_ELEMENT_KEYS) {
      expect(docGeo.elements[key].configured).toBe(false);
      expect(docGeo.validation.unconfiguredElements).not.toContain(key);
    }
    expect(colVals.activeChannels).toHaveLength(0);
    expect(colVals.disc.hasIndependentGeometry).toBe(false);
    expect(colVals.tax.hasIndependentGeometry).toBe(false);
    expect(colVals.amt.hasIndependentGeometry).toBe(false);

    // Preview/Print still renders inline Discount, Tax, and Amount inside <td>
    const invoice = buildMultiRowInvoice(2);
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: SAMPLE_PROFILE,
        layoutOverride: legacyLayout,
        embedded: true,
        isDraftPreview: true,
        currentUser: ADMIN_USER,
      })
    );
    expect(html).toContain('₹100.00');
    expect(html).toContain('₹200.00');
    expect(html).toContain('₹1,062.00');
    expect(extractHtmlBlock(html, 'tableDiscountValues')).toBeNull();

    // DOCX still renders inline values cleanly
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: SAMPLE_PROFILE,
      layoutOverride: legacyLayout,
      isDraftPreview: true,
    });
    const docxText = (extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') ?? '').replace(
      /<[^>]+>/g,
      ''
    );
    expect(docxText).toContain('₹100.00');
    expect(docxText).toContain('₹1,062.00');
  });
});
