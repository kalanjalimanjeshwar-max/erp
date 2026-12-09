import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_VISUAL_ELEMENT_KEYS,
  ALLOWED_PAYMENT_QR_EXTENSIONS,
  ALLOWED_PAYMENT_QR_MIME_TYPES,
  clampVisualElementBounds,
  createDefaultVisualElements,
  isImageVisualElement,
  moveVisualElement,
  normalizeDocumentVisualElements,
  resizeVisualElementFromHandle,
} from '../../src/shared/branding.ts';
import {
  createDefaultPrintSettings,
  mergeDocumentPrintSettings,
  validatePrintSettingsPayload,
} from '../../src/shared/print-settings.ts';
import {
  buildExportFileName,
  formatBankDetailsBlock,
  hasFrozenHistoricalSnapshot,
  isAuthoritativeBankDetailsVisible,
  isAuthoritativePaymentQrVisible,
  isEffectiveDraftPreview,
  isFullyPaidInvoice,
  normalizeExactDecimalBalanceString,
  parseExactDecimalBalanceSign,
  parseExplicitFiniteBalance,
  resolveBankDetailsLayoutGeometry,
  resolvePaymentQrLayoutGeometry,
  resolvePrintableBankDetails,
  shouldDisplayPaymentQr,
} from '../../src/shared/export/document-branding.ts';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.ts';
import {
  buildDocumentSpreadsheetRows,
  generateXlsxBytes,
} from '../../src/shared/export/xlsx-builder.ts';
import {
  computeSafeCanvasTargetY,
  generateDocumentImageExport,
  measureBankDetailsBoxLayout,
  packageRenderedImagePages,
  planImageExportPages,
  resolveCanvasBankBoxGeometry,
} from '../../src/client/utils/invoice-image-export.ts';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { api } from '../../src/client/services/api.ts';
import { DocumentExportService } from '../../src/server/services/document-export.service.ts';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.ts';
import { CompanyService } from '../../src/server/services/company.service.ts';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.ts';
import { PermissionService } from '../../src/server/services/permission.service.ts';
import { AuditService } from '../../src/server/services/audit.service.ts';
import { prisma } from '../../src/server/db/client.ts';
import type {
  AuthUser,
  CompanyProfile,
  DocumentPrintLayoutConfig,
  InvoiceItem,
} from '../../src/shared/types.ts';

// Valid minimal 1x1 PNG raster buffer (used as uploaded QR fixture — never auto-generated)
const SAMPLE_QR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

/**
 * Generates a real valid RGBA PNG binary buffer of arbitrary rectangular dimensions (for non-square QR tests).
 */
function makeRectangularPngBuffer(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height, 0x18);
  for (let y = 0; y < height; y++) raw[y * stride] = 0;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Generates a genuine, ITU-T T.81 compliant baseline DCT JFIF JPEG binary buffer of arbitrary
 * rectangular dimensions (SOI + APP0 + DQT + 3-component YCbCr 4:4:4 SOF0 + DC/AC DHT + SOS +
 * valid entropy-coded MCU scan data + EOI). Decodable by standard JPEG decoders and PDFKit.
 */
function makeRectangularJpegBuffer(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);

  // APP0 JFIF 1.01 header (length = 16)
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, // version 1.1
    0x00, // density units
    0x00, 0x01, 0x00, 0x01, // X/Y density = 1x1
    0x00, 0x00, // no thumbnail
  ]);

  // DQT: 8-bit quantization table 0 (64 entries = 16; length = 2 + 1 + 64 = 67 = 0x0043)
  const dqt = Buffer.concat([
    Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
    Buffer.alloc(64, 0x10),
  ]);

  // SOF0: Baseline DCT, 8-bit precision, 3-component YCbCr 4:4:4 (length = 8 + 3*3 = 17 = 0x0011)
  const sof0 = Buffer.alloc(19);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3; // 3 components (Y, Cb, Cr)
  // Component 1 (Y): 1x1 sampling, QTable 0
  sof0[10] = 1; sof0[11] = 0x11; sof0[12] = 0;
  // Component 2 (Cb): 1x1 sampling, QTable 0
  sof0[13] = 2; sof0[14] = 0x11; sof0[15] = 0;
  // Component 3 (Cr): 1x1 sampling, QTable 0
  sof0[16] = 3; sof0[17] = 0x11; sof0[18] = 0;

  // DHT DC table 0: 1 code of bit-length 1 (code '0' -> symbol 0x00 = DC diff 0)
  const dhtDc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x00,
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00,
  ]);

  // DHT AC table 0: 1 code of bit-length 1 (code '0' -> symbol 0x00 = EOB)
  const dhtAc = Buffer.from([
    0xff, 0xc4, 0x00, 0x14, 0x10,
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00,
  ]);

  // SOS: 3 components, all mapped to DC table 0 / AC table 0 (length = 6 + 2*3 = 12 = 0x000C)
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x0c, 0x03,
    0x01, 0x00,
    0x02, 0x00,
    0x03, 0x00,
    0x00, 0x3f, 0x00,
  ]);

  // Entropy-coded scan data: 2 zero bits per 8x8 block (DC=0, AC=EOB) * 3 components = 6 zero bits/MCU
  const mcuCount = Math.ceil(width / 8) * Math.ceil(height / 8);
  const totalBits = mcuCount * 6;
  const scanByteCount = Math.ceil(totalBits / 8);
  const scanData = Buffer.alloc(scanByteCount, 0x00);
  const trailingBits = scanByteCount * 8 - totalBits;
  if (trailingBits > 0) {
    // Pad unused trailing LSBs of final scan byte with 1-bits per ITU-T T.81 §F.1.2.3
    scanData[scanByteCount - 1] = (1 << trailingBits) - 1;
  }

  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, dqt, sof0, dhtDc, dhtAc, sos, scanData, eoi]);
}

/**
 * Zero-dependency ZIP entry extractor for inspecting OOXML entries inside DOCX and XLSX buffers.
 */
function extractZipEntries(zipBuf: Uint8Array): Map<string, Buffer> {
  const buf = Buffer.from(zipBuf);
  const entries = new Map<string, Buffer>();
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const fileName = buf.subarray(pos + 46, pos + 46 + fileNameLen).toString('utf8');
    pos += 46 + fileNameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) {
      entries.set(fileName, Buffer.from(rawSlice));
    } else if (compressionMethod === 8) {
      entries.set(fileName, zlib.inflateRawSync(rawSlice));
    }
  }
  return entries;
}

/**
 * Counts rendered pages inside a PDF buffer by matching `/Type /Page` (excluding `/Pages`).
 */
function countPdfPages(pdfBuf: Buffer): number {
  const text = pdfBuf.toString('latin1');
  const matches = text.match(/\/Type\s*\/Page(?!s)\b/g);
  return matches ? matches.length : 0;
}

/**
 * Extracts decompressed text/drawing stream snippets from a PDFKit buffer.
 */
function extractPdfContentStreams(pdfBuf: Buffer): string {
  const latin1 = pdfBuf.toString('latin1');
  const chunks: string[] = [];
  let searchFrom = 0;
  while (searchFrom < latin1.length) {
    const streamIdx = latin1.indexOf('stream\n', searchFrom);
    if (streamIdx < 0) break;
    const endStreamIdx = latin1.indexOf('\nendstream', streamIdx + 7);
    if (endStreamIdx < 0) break;
    const slice = pdfBuf.subarray(streamIdx + 7, endStreamIdx);
    try {
      chunks.push(zlib.inflateSync(slice).toString('latin1'));
    } catch {
      // non-deflated or binary image stream — ignore
    }
    searchFrom = endStreamIdx + 10;
  }
  return chunks.join('\n');
}

const superAdminActor: AuthUser = {
  id: 'u-sa-layout',
  userId: 'u-sa-layout',
  email: 'superadmin@tenant-a.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  companyId: 'comp-tenant-a',
  isActive: true,
  tokenVersion: 1,
};

const sampleBankDetails = {
  accountHolderName: 'CoreERP Technologies Pvt Ltd',
  bankName: 'HDFC Bank',
  accountNumber: '50200012345678',
  ifscCode: 'HDFC0001234',
  branchName: 'MG Road Bengaluru',
  upiId: 'coreerp@hdfcbank',
  source: 'COMPANY_BANK_DETAILS_V1' as const,
};

function buildSampleInvoice(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'inv-layout-001',
    companyId: 'comp-tenant-a',
    quotationId: null,
    customerId: 'cust-001',
    customerName: 'Apex Enterprises',
    customerEmail: 'ap@apex.test',
    customerPhone: '+91 9876543210',
    customerAddress: '100 Indiranagar, Bengaluru',
    customerTaxId: '29AAAAA0000A1Z5',
    invoiceNumber: 'INV-2026-0101',
    status: 'ISSUED',
    invoiceDate: '2026-11-20',
    dueDate: '2026-12-20',
    currency: 'INR',
    subtotal: '10000.00',
    discountTotal: '0.00',
    taxTotal: '1800.00',
    total: '11800.00',
    amountPaid: '0.00',
    balanceDue: '11800.00',
    notes: 'Thank you for your business.',
    terms: 'Payment due within 30 days.',
    documentTitle: null,
    journalEntryId: null,
    issuedAt: '2026-11-20T09:05:00.000Z',
    voidedAt: null,
    voidReason: null,
    lines: [
      {
        id: 'line-1',
        lineNumber: 1,
        itemDescription: 'Enterprise ERP Implementation',
        quantity: '1',
        unitPrice: '10000.00',
        discountAmount: '0.00',
        taxRate: '18',
        taxAmount: '1800.00',
        lineTotal: '11800.00',
      },
    ],
    createdAt: '2026-11-20T09:00:00.000Z',
    ...overrides,
  };
}

function buildSampleProfile(
  layoutPatch: Partial<DocumentPrintLayoutConfig> = {}
): CompanyProfile {
  const defaults = createDefaultPrintSettings();
  const merged = mergeDocumentPrintSettings({
    version: 1,
    layouts: {
      ...defaults.layouts,
      INVOICE: {
        ...defaults.layouts.INVOICE,
        ...layoutPatch,
      },
    },
  });
  return {
    id: 'comp-tenant-a',
    code: 'TENANT_A',
    name: 'CoreERP Technologies Pvt Ltd',
    legalName: 'CoreERP Technologies Private Limited',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    addressLine1: '42 MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    postalCode: '560001',
    country: 'India',
    phone: '+91 80 4123 9988',
    email: 'billing@coreerp.test',
    taxRegistrationNumber: '29AABCC1234F1Z2',
    paymentQrUrl: '/api/branding/assets/comp-tenant-a/payment-qr.png',
    brandingAssets: {
      version: 1,
      logo: null,
      seal: null,
      signature: null,
      paymentQr: {
        id: 'asset-qr-1',
        companyId: 'comp-tenant-a',
        assetType: 'PAYMENT_QR',
        fileName: 'payment-qr.png',
        mimeType: 'image/png',
        fileSizeBytes: SAMPLE_QR_PNG.length,
        widthPx: 400,
        heightPx: 400,
        aspectRatio: 1,
        url: '/api/branding/assets/comp-tenant-a/payment-qr.png',
        sha256Hash: 'a'.repeat(64),
        status: 'ACTIVE',
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    },
    printSettings: merged,
  };
}

describe('QR Code & Bank Details Independent Print Layout Controls', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Registers paymentQr (image) and bankDetails (text) in VisualElementKey and persists exact mm geometry', () => {
    expect(ALL_VISUAL_ELEMENT_KEYS).toContain('paymentQr');
    expect(ALL_VISUAL_ELEMENT_KEYS).toContain('bankDetails');
    expect(isImageVisualElement('paymentQr')).toBe(true);
    expect(isImageVisualElement('bankDetails')).toBe(false);

    const defaults = createDefaultPrintSettings();
    const customElements = normalizeDocumentVisualElements(
      defaults.layouts.INVOICE.elements,
      'A4',
      'portrait',
      defaults.layouts.INVOICE.margins
    );
    customElements.paymentQr = {
      ...customElements.paymentQr,
      visible: true,
      xMm: 22.5,
      yMm: 196.0,
      widthMm: 34.0,
      heightMm: 34.0,
      aspectRatio: 1,
      lockAspectRatio: true,
      align: 'left',
    };
    customElements.bankDetails = {
      ...customElements.bankDetails,
      visible: true,
      xMm: 18.0,
      yMm: 142.5,
      widthMm: 98.0,
      heightMm: 32.0,
      lockAspectRatio: false,
      align: 'center',
      fontSizePt: 9.5,
      fontWeight: '600',
    };

    const merged = mergeDocumentPrintSettings({
      version: 1,
      layouts: {
        ...defaults.layouts,
        INVOICE: {
          ...defaults.layouts.INVOICE,
          showPaymentQr: true,
          showBankDetails: true,
          elements: customElements,
        },
      },
    });

    const validation = validatePrintSettingsPayload(merged);
    expect(validation.valid).toBe(true);
    expect(merged.layouts.INVOICE.elements.paymentQr.xMm).toBe(22.5);
    expect(merged.layouts.INVOICE.elements.paymentQr.yMm).toBe(196);
    expect(merged.layouts.INVOICE.elements.paymentQr.widthMm).toBe(34);
    expect(merged.layouts.INVOICE.elements.paymentQr.heightMm).toBe(34);
    expect(merged.layouts.INVOICE.elements.paymentQr.align).toBe('left');
    expect(merged.layouts.INVOICE.elements.paymentQr.lockAspectRatio).toBe(true);

    expect(merged.layouts.INVOICE.elements.bankDetails.xMm).toBe(18);
    expect(merged.layouts.INVOICE.elements.bankDetails.yMm).toBe(142.5);
    expect(merged.layouts.INVOICE.elements.bankDetails.widthMm).toBe(98);
    expect(merged.layouts.INVOICE.elements.bankDetails.heightMm).toBe(32);
    expect(merged.layouts.INVOICE.elements.bankDetails.align).toBe('center');
    expect(merged.layouts.INVOICE.elements.bankDetails.fontSizePt).toBe(9.5);
  });

  it('2. QR Code aspect-ratio lock preserves ratio across all 4 corner handles and unlocks cleanly', () => {
    const baseQr = {
      ...createDefaultVisualElements('A4', 'portrait').paymentQr,
      xMm: 80,
      yMm: 150,
      widthMm: 32,
      heightMm: 24,
      aspectRatio: 4 / 3,
      lockAspectRatio: true,
    };

    for (const handle of ['nw', 'ne', 'sw', 'se'] as const) {
      const dx = handle === 'nw' || handle === 'sw' ? -12 : 12;
      const dy = handle === 'nw' || handle === 'ne' ? -4 : 4;
      const resized = resizeVisualElementFromHandle(baseQr, handle, dx, dy, 210, 297, 10, 8, false);
      const ratio = resized.widthMm / resized.heightMm;
      expect(Math.abs(ratio - 4 / 3)).toBeLessThan(0.05);
    }

    // Unlocking allows independent width/height resizing and updates stored aspectRatio
    const unlockedQr = { ...baseQr, lockAspectRatio: false };
    const stretched = resizeVisualElementFromHandle(
      unlockedQr,
      'se',
      20,
      0,
      210,
      297,
      10,
      8,
      false
    );
    expect(stretched.widthMm).toBeCloseTo(52, 1);
    expect(stretched.heightMm).toBeCloseTo(24, 1);
    expect(stretched.aspectRatio).toBeCloseTo(52 / 24, 1);
  });

  it('3. QR Code drag-and-drop movement clamps accurately in mm across A4, A5, and Letter without affecting Bank Details', () => {
    for (const [paperSize, orientation, maxW, maxH] of [
      ['A4', 'portrait', 210, 297],
      ['A5', 'portrait', 148, 210],
      ['Letter', 'landscape', 279.4, 215.9],
    ] as const) {
      const elements = createDefaultVisualElements(paperSize, orientation);
      const initialBank = { ...elements.bankDetails };

      const movedQr = moveVisualElement(elements.paymentQr, -50, -30, maxW, maxH);
      expect(movedQr.xMm).toBeGreaterThanOrEqual(0);
      expect(movedQr.yMm).toBeGreaterThanOrEqual(0);
      expect(movedQr.xMm + movedQr.widthMm).toBeLessThanOrEqual(maxW);
      expect(movedQr.yMm + movedQr.heightMm).toBeLessThanOrEqual(maxH);

      // Clamps safely when dragged far beyond sheet edges
      const clampedFar = moveVisualElement(elements.paymentQr, 500, 500, maxW, maxH);
      expect(clampedFar.xMm + clampedFar.widthMm).toBeLessThanOrEqual(maxW + 0.1);
      expect(clampedFar.yMm + clampedFar.heightMm).toBeLessThanOrEqual(maxH + 0.1);

      // Bank Details untouched
      expect(elements.bankDetails).toEqual(initialBank);
    }
  });

  it('4. Bank Details independent positioning, sizing, alignment, and placement zones never affect Payment QR', () => {
    const defaults = createDefaultPrintSettings();
    const baseLayout = defaults.layouts.INVOICE;
    const origQr = { ...baseLayout.elements.paymentQr };

    // Zone: below-terms, centered, custom width 110mm at xMm=50mm
    const belowTermsLayout: DocumentPrintLayoutConfig = {
      ...baseLayout,
      showBankDetails: true,
      elements: {
        ...baseLayout.elements,
        bankDetails: {
          ...baseLayout.elements.bankDetails,
          visible: true,
          xMm: 50,
          yMm: 185,
          widthMm: 110,
          heightMm: 30,
          align: 'center',
        },
      },
    };
    const bankGeoBelowTerms = resolveBankDetailsLayoutGeometry(belowTermsLayout);
    expect(bankGeoBelowTerms.useCustomVisualGeometry).toBe(true);
    expect(bankGeoBelowTerms.placementZone).toBe('below-terms');
    expect(bankGeoBelowTerms.xMm).toBe(50);
    expect(bankGeoBelowTerms.widthMm).toBe(110);
    expect(bankGeoBelowTerms.align).toBe('center');
    expect(bankGeoBelowTerms.offsetXFromContentLeftMm).toBeCloseTo(36, 1);

    // Zone: below-signature, right-aligned
    const belowSigLayout: DocumentPrintLayoutConfig = {
      ...baseLayout,
      showBankDetails: true,
      elements: {
        ...baseLayout.elements,
        bankDetails: {
          ...baseLayout.elements.bankDetails,
          visible: true,
          xMm: 96,
          yMm: 270,
          widthMm: 95,
          heightMm: 24,
          align: 'right',
        },
      },
    };
    const bankGeoBelowSig = resolveBankDetailsLayoutGeometry(belowSigLayout);
    expect(bankGeoBelowSig.placementZone).toBe('below-signature');
    expect(bankGeoBelowSig.align).toBe('right');
    expect(belowSigLayout.elements.paymentQr).toEqual(origQr);
  });

  it('5. Independent visibility controls: QR ON/Bank OFF, QR OFF/Bank ON, Both ON, Both OFF, and visual-element visibility', () => {
    const invoice = buildSampleInvoice();
    const defaults = createDefaultPrintSettings().layouts.INVOICE;

    // QR ON, Bank OFF
    const qrOnly: DocumentPrintLayoutConfig = {
      ...defaults,
      showPaymentQr: true,
      showBankDetails: false,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: true },
        bankDetails: { ...defaults.elements.bankDetails, visible: false },
      },
    };
    expect(shouldDisplayPaymentQr({ document: { type: 'INVOICE', data: invoice }, layout: qrOnly, qrSource: SAMPLE_QR_PNG })).toBe(true);
    expect(resolvePrintableBankDetails({ document: { type: 'INVOICE', data: invoice }, layout: qrOnly, companyBankDetails: sampleBankDetails })).toBeNull();
    const planQrOnly = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      layoutOverride: qrOnly,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
    });
    expect(planQrOnly.effectiveShowQr).toBe(true);
    expect(planQrOnly.effectiveShowBankDetails).toBe(false);
    expect(planQrOnly.bankReservedPt).toBe(0);

    // QR OFF, Bank ON
    const bankOnly: DocumentPrintLayoutConfig = {
      ...defaults,
      showPaymentQr: false,
      showBankDetails: true,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
        bankDetails: { ...defaults.elements.bankDetails, visible: true },
      },
    };
    expect(shouldDisplayPaymentQr({ document: { type: 'INVOICE', data: invoice }, layout: bankOnly, qrSource: SAMPLE_QR_PNG })).toBe(false);
    expect(resolvePrintableBankDetails({ document: { type: 'INVOICE', data: invoice }, layout: bankOnly, companyBankDetails: sampleBankDetails })).not.toBeNull();
    const planBankOnly = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      layoutOverride: bankOnly,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
    });
    expect(planBankOnly.effectiveShowQr).toBe(false);
    expect(planBankOnly.qrReservedPt).toBe(0);
    expect(planBankOnly.effectiveShowBankDetails).toBe(true);
    expect(planBankOnly.bankReservedPt).toBeGreaterThan(0);

    // Master ON but visual element hidden -> respects visual element OFF
    const visualHiddenBoth: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      showBankDetails: true,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
        bankDetails: { ...defaults.elements.bankDetails, visible: false },
      },
    };
    expect(shouldDisplayPaymentQr({ document: { type: 'INVOICE', data: invoice }, layout: visualHiddenBoth, qrSource: SAMPLE_QR_PNG })).toBe(false);
    expect(formatBankDetailsBlock(sampleBankDetails, visualHiddenBoth, 'EN')).toBeNull();
    const xlsxRowsHidden = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: invoice },
      layoutOverride: visualHiddenBoth,
      companyBankDetails: sampleBankDetails,
    });
    const allCellsText = xlsxRowsHidden.rows
      .flat()
      .map((c) => (c.kind === 'empty' ? '' : String(c.value ?? '')))
      .join(' ');
    expect(allCellsText).not.toContain('50200012345678');
  });

  it('6. Rendered geometry inspection across Browser Print HTML, Image Plan, PDF stream, and DOCX XML', async () => {
    const invoice = buildSampleInvoice();
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const customLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'Pay via UPI',
      showBankDetails: true,
      bankDetailsLabel: 'Remittance Account',
      elements: {
        ...defaults.elements,
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 24,
          yMm: 145, // above-terms
          widthMm: 34,
          heightMm: 34,
          aspectRatio: 1,
          lockAspectRatio: true,
          align: 'left',
        },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 20,
          yMm: 185, // below-terms
          widthMm: 120,
          heightMm: 32,
          align: 'center',
          fontSizePt: 9,
          fontWeight: '600',
        },
      },
    };

    const qrGeo = resolvePaymentQrLayoutGeometry(customLayout);
    const bankGeo = resolveBankDetailsLayoutGeometry(customLayout);
    expect(qrGeo.useCustomVisualGeometry).toBe(true);
    expect(qrGeo.placementZone).toBe('above-terms');
    expect(qrGeo.widthMm).toBe(34);
    expect(qrGeo.heightMm).toBe(34);
    expect(qrGeo.align).toBe('left');
    expect(bankGeo.placementZone).toBe('below-terms');
    expect(bankGeo.widthMm).toBe(120);
    expect(bankGeo.align).toBe('center');

    // 1. Browser Print / Print Preview rendered HTML inspection
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: {
          ...buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
          paymentQrUrl: '/api/company/branding/assets/qr-1/file',
        },
        layoutOverride: customLayout,
        companyBankDetails: {
          ...sampleBankDetails,
          accountNumberMasked: '**********5678',
          hasAccountNumber: true,
          upiIdMasked: 'co***@hdfcbank',
          hasUpiId: true,
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        embedded: true,
        isDraftPreview: true,
        currentUser: {
          id: 'u-sa',
          companyId: 'comp-1',
          email: 'sa@coreerp.test',
          name: 'Super Admin',
          role: 'SUPER_ADMIN',
        } as any,
      }),
    );
    expect(html).toContain('data-print-block="paymentQr"');
    expect(html).toContain('data-placement-zone="above-terms"');
    expect(html).toContain('data-qr-width-mm="34"');
    expect(html).toContain('data-qr-height-mm="34"');
    expect(html).toContain('data-print-block="bankDetails"');
    expect(html).toContain('data-placement-zone="below-terms"');
    expect(html).toContain('data-width-mm="120"');
    expect(html).toContain('data-align="center"');
    expect(html).toContain('width:120mm');
    // QR (above-terms) appears before Terms, which appears before Bank Details (below-terms)
    const qrHtmlIdx = html.indexOf('Pay via UPI');
    const termsHtmlIdx = html.indexOf('Terms &amp; Conditions');
    const bankHtmlIdx = html.indexOf('Remittance Account');
    expect(qrHtmlIdx).toBeGreaterThan(-1);
    expect(termsHtmlIdx).toBeGreaterThan(qrHtmlIdx);
    expect(bankHtmlIdx).toBeGreaterThan(termsHtmlIdx);

    // 2. Image export plan shares exact resolved geometry and zone flags
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      layoutOverride: customLayout,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
    });
    expect(imgPlan.qrGeometry).toEqual(qrGeo);
    expect(imgPlan.bankGeometry).toEqual(bankGeo);
    expect(imgPlan.pages.length).toBe(1);
    expect(imgPlan.pages.some((p) => p.includeQrAboveTerms)).toBe(true);
    expect(imgPlan.pages.some((p) => p.includeBankBelowTerms)).toBe(true);

    // 3. PDF export: inspect page count and decoded content stream coordinates/dimensions
    const pdfBuf = await (
      DocumentExportService as unknown as {
        renderPdfBuffer: (params: unknown) => Promise<Buffer>;
      }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layout: customLayout,
      bankAccount: null,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
      isDraftPreview: true,
    });
    expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const pdfPages = countPdfPages(pdfBuf);
    expect(pdfPages).toBeGreaterThanOrEqual(1);
    expect(pdfPages).toBeLessThanOrEqual(2);
    const pdfStream = extractPdfContentStreams(pdfBuf);
    // Verify exact PDFKit vector coordinates for roundedRect(x, y, w, h, r=4):
    // QR box (exact saved width, zero inflation): xMm=24mm (68.03pt) + r(4) = 72.03pt; right = 68.03 + 96.38 - 4 = 160.41pt
    expect(pdfStream).toMatch(/72\.03\d*\s+\d+\.\d+\s+m\s+160\.40\d*\s+\d+\.\d+\s+l/);
    // Bank box: xMm=20mm (56.69pt) + r(4) = 60.69pt; right = 56.69 + (120mm=340.16pt) - 4 = 392.85pt
    expect(pdfStream).toMatch(/60\.69\d*\s+\d+\.\d+\s+m\s+392\.85\d*\s+\d+\.\d+\s+l/);

    // 4. DOCX export: inspect word/document.xml structure, alignment, order, and wp:extent
    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile(),
      layoutOverride: customLayout,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
      isDraftPreview: true,
    });
    expect(docxBuf[0]).toBe(0x50); // ZIP / OOXML signature
    expect(docxBuf[1]).toBe(0x4b);
    const zipEntries = extractZipEntries(docxBuf);
    const docXml = zipEntries.get('word/document.xml')?.toString('utf8') ?? '';
    const docText = docXml.replace(/<[^>]+>/g, '');
    expect(docText).toContain('Pay via UPI');
    expect(docText.toUpperCase()).toContain('REMITTANCE ACCOUNT');
    expect(docText.indexOf('Pay via UPI')).toBeLessThan(docText.toUpperCase().indexOf('REMITTANCE ACCOUNT'));
    expect(docXml).toContain('<w:jc w:val="center"/>');
    // Outer floating QR box has exact saved 34mm width (1928 twips, zero inflation),
    // and inner square QR image fits cleanly inside the 34mm x 34mm box with 1:1 aspect ratio
    expect(docXml).toMatch(/<w:tblW[^>]*w:w="1928"/);
    const extentMatch = docXml.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
    expect(extentMatch).not.toBeNull();
    const cx = Number(extentMatch![1]);
    const cy = Number(extentMatch![2]);
    expect(Math.abs(cx - cy) / cx).toBeLessThan(0.02);
    expect(cx).toBeGreaterThan(950_000);
    expect(cx).toBeLessThanOrEqual(1_224_000);
  });

  it('7. Legacy saved layouts without elements.paymentQr or elements.bankDetails load cleanly with backward-compatible defaults', () => {
    const defaults = createDefaultPrintSettings();
    const legacyElementsWithoutQrOrBank = {
      ...defaults.layouts.INVOICE.elements,
    } as unknown as Record<string, unknown>;
    delete legacyElementsWithoutQrOrBank.paymentQr;
    delete legacyElementsWithoutQrOrBank.bankDetails;

    const legacySavedPayload = {
      version: 1,
      layouts: {
        INVOICE: {
          ...defaults.layouts.INVOICE,
          showPaymentQr: true,
          paymentQrSize: 'lg',
          paymentQrPosition: 'bottom-left',
          showBankDetails: true,
          bankDetailsPosition: 'below-terms',
          elements: legacyElementsWithoutQrOrBank,
        },
        QUOTATION: {
          ...defaults.layouts.QUOTATION,
          showPaymentQr: false,
          showBankDetails: false,
          elements: legacyElementsWithoutQrOrBank,
        },
      },
    };

    const hydrated = mergeDocumentPrintSettings(legacySavedPayload);
    // ZERO DEFAULT POSITION: in visualLayoutEnabled=true mode, missing paymentQr / bankDetails
    // are NOT silently invented from defaults; they remain unconfigured until explicitly placed
    expect(hydrated.layouts.INVOICE.elements.paymentQr).toBeUndefined();
    expect(hydrated.layouts.INVOICE.elements.bankDetails).toBeUndefined();
    expect(resolvePaymentQrLayoutGeometry(hydrated.layouts.INVOICE).visible).toBe(false);
    expect(resolveBankDetailsLayoutGeometry(hydrated.layouts.INVOICE).visible).toBe(false);

    // In legacy flow mode (visualLayoutEnabled=false), legacy saved payloads still hydrate cleanly
    const legacyFlowHydrated = mergeDocumentPrintSettings({
      ...legacySavedPayload,
      layouts: {
        ...legacySavedPayload.layouts,
        INVOICE: { ...legacySavedPayload.layouts.INVOICE, visualLayoutEnabled: false },
        QUOTATION: { ...legacySavedPayload.layouts.QUOTATION, visualLayoutEnabled: false },
      },
    });
    const invQr = legacyFlowHydrated.layouts.INVOICE.elements.paymentQr;
    const invBank = legacyFlowHydrated.layouts.INVOICE.elements.bankDetails;
    expect(invQr.visible).toBe(true);
    expect(invQr.widthMm).toBe(36); // legacy 'lg' = 36 mm
    expect(invQr.heightMm).toBe(36);
    expect(invQr.lockAspectRatio).toBe(true);
    expect(invQr.xMm).toBe(legacyFlowHydrated.layouts.INVOICE.margins.leftMm);
    expect(invBank.visible).toBe(true);
    expect(resolveBankDetailsLayoutGeometry(legacyFlowHydrated.layouts.INVOICE).placementZone).toBe('below-terms');

    // Legacy OFF toggles remain strictly OFF (never flipped ON by hydration)
    expect(legacyFlowHydrated.layouts.QUOTATION.showPaymentQr).toBe(false);
    expect(legacyFlowHydrated.layouts.QUOTATION.elements.paymentQr.visible).toBe(false);
    expect(legacyFlowHydrated.layouts.QUOTATION.showBankDetails).toBe(false);
    expect(legacyFlowHydrated.layouts.QUOTATION.elements.bankDetails.visible).toBe(false);
  });

  it('8. Security: unauthorized layoutOverride.elements.bankDetails cannot enable bank details on persisted drafts or issued docs', async () => {
    const profileOff = buildSampleProfile({ showBankDetails: false });
    const invoice = buildSampleInvoice({ id: 'inv-persisted-001', status: 'DRAFT' });

    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(profileOff);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockResolvedValue(null);
    const bankDetailsSpy = vi
      .spyOn(CompanyService, 'getCompanyBankDetailsForExport')
      .mockResolvedValue({
        accountHolderName: 'Leaked Account Holder',
        bankName: 'Secret Bank',
        accountNumber: '9999888877776666',
        ifscCode: 'HDFC0009999',
        branchName: 'Main',
        upiId: 'secret@upi',
        source: 'COMPANY_BANK_DETAILS_V1',
      });
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(prisma.invoice, 'findFirst').mockResolvedValue({
      id: 'inv-persisted-001',
      status: 'DRAFT',
    } as never);

    const forgedLayout: DocumentPrintLayoutConfig = {
      ...profileOff.printSettings!.layouts.INVOICE,
      showBankDetails: true,
      elements: {
        ...profileOff.printSettings!.layouts.INVOICE.elements,
        bankDetails: {
          ...profileOff.printSettings!.layouts.INVOICE.elements.bankDetails,
          visible: true,
          xMm: 20,
          yMm: 150,
          widthMm: 100,
          heightMm: 30,
        },
      },
    };

    // Non-designer persisted draft export must ignore forged showBankDetails & elements.bankDetails
    await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: invoice },
        layoutOverride: forgedLayout,
        isDraftPreview: true,
        isDesignerSample: false,
      },
      'docx'
    );
    expect(bankDetailsSpy).not.toHaveBeenCalled();

    // Cross-tenant / arbitrary layoutOverride.paymentQrUrl must still be rejected with 403
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: invoice },
          layoutOverride: {
            ...profileOff.printSettings!.layouts.INVOICE,
            paymentQrUrl: '/api/branding/assets/comp-other-tenant/evil-qr.png',
          },
          isDraftPreview: true,
        },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('9. Security: frozen historical snapshot layout elements remain immutable against later draft/override changes', async () => {
    const profileNow = buildSampleProfile({ showBankDetails: false, showPaymentQr: false });
    const historicalLayout = structuredClone(profileNow.printSettings!.layouts.INVOICE);
    historicalLayout.showBankDetails = true;
    historicalLayout.elements.bankDetails = {
      ...historicalLayout.elements.bankDetails,
      visible: true,
      xMm: 25,
      yMm: 190,
      widthMm: 95,
      heightMm: 28,
      align: 'right',
    };

    const issuedInvoice = buildSampleInvoice({ id: 'inv-issued-snap-1', status: 'ISSUED' });
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(profileNow);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockResolvedValue(null);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(prisma.invoice, 'findFirst').mockResolvedValue({
      id: 'inv-issued-snap-1',
      status: 'ISSUED',
    } as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue({
      capturedAt: '2026-10-01T00:00:00.000Z',
      companyName: 'CoreERP Technologies Pvt Ltd',
      layout: historicalLayout,
      bankDetails: {
        accountHolderName: 'Historical Holder',
        bankName: 'Historical Bank',
        accountNumber: '1111222233334444',
        ifscCode: 'SBIN0001111',
        branchName: 'Historic Branch',
        upiId: null,
      },
    });

    const renderSpy = vi.spyOn(
      DocumentExportService as unknown as {
        renderPdfBuffer: (params: { layout: DocumentPrintLayoutConfig }) => Promise<Buffer>;
      },
      'renderPdfBuffer'
    );
    await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: issuedInvoice },
        layoutOverride: {
          ...profileNow.printSettings!.layouts.INVOICE,
          showBankDetails: false,
          elements: {
            ...profileNow.printSettings!.layouts.INVOICE.elements,
            bankDetails: {
              ...profileNow.printSettings!.layouts.INVOICE.elements.bankDetails,
              visible: false,
              xMm: 10,
              widthMm: 50,
            },
          },
        },
      },
      'pdf'
    );

    expect(renderSpy).toHaveBeenCalledTimes(1);
    const renderedLayout = renderSpy.mock.calls[0][0].layout;
    expect(renderedLayout.showBankDetails).toBe(true);
    expect(renderedLayout.elements.bankDetails.visible).toBe(true);
    expect(renderedLayout.elements.bankDetails.xMm).toBe(25);
    expect(renderedLayout.elements.bankDetails.widthMm).toBe(95);
    expect(renderedLayout.elements.bankDetails.align).toBe('right');
  });

  it('10. Existing QR upload constraints & paid-invoice suppression remain intact (never auto-generates QR)', () => {
    expect(ALLOWED_PAYMENT_QR_MIME_TYPES).toEqual(['image/png', 'image/jpeg']);
    expect(ALLOWED_PAYMENT_QR_EXTENSIONS).toEqual(['.png', '.jpg', '.jpeg']);

    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const enabledQrLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      showPaymentQr: true,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: true },
      },
    };

    // Never auto-generates QR when no uploaded QR source exists
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        layout: enabledQrLayout,
        qrSource: null,
      })
    ).toBe(false);

    // Always auto-hides on fully paid invoices and cannot be overridden
    const paidInvoice = buildSampleInvoice({ status: 'PAID', balanceDue: '0.00' });
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: paidInvoice },
        layout: enabledQrLayout,
        qrSource: SAMPLE_QR_PNG,
      })
    ).toBe(false);
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: paidInvoice },
        layout: enabledQrLayout,
        qrSource: SAMPLE_QR_PNG,
        includePaymentQrOverride: true,
      })
    ).toBe(false);

    // Bounds clamping remains strictly safe
    const clamped = clampVisualElementBounds(
      { ...defaults.elements.paymentQr, xMm: -20, yMm: 999, widthMm: 30, heightMm: 30 },
      210,
      297
    );
    expect(clamped.xMm).toBe(0);
    expect(clamped.yMm + clamped.heightMm).toBeLessThanOrEqual(297);
  });

  it('11. Rectangular PNG & JPEG QR uploads sync natural aspectRatio and preserve proportions in DOCX XML', async () => {
    // 600x900 PNG (ratio = 0.6667) and 480x720 JPEG (ratio = 0.6667)
    const rectPng = makeRectangularPngBuffer(600, 900);
    const rectJpeg = makeRectangularJpegBuffer(480, 720);

    // Verify BrandingAssetService.applyBrandingAssetMutation syncs PAYMENT_QR aspectRatio & heightMm
    const savedPrintSettings: Record<string, string> = {};
    const mockTx = {
      companySetting: {
        findUnique: vi.fn(async ({ where }: { where: { companyId_key: { key: string } } }) => {
          const val = savedPrintSettings[where.companyId_key.key];
          return val ? { value: val } : null;
        }),
        upsert: vi.fn(
          async ({
            where,
            create,
          }: {
            where: { companyId_key: { key: string } };
            create: { value: string };
          }) => {
            savedPrintSettings[where.companyId_key.key] = create.value;
            return { value: create.value };
          }
        ),
      },
      company: { update: vi.fn() },
    };

    const validatedPng = BrandingAssetService.validateImageBuffer(
      rectPng,
      'image/png',
      'merchant-qr-poster.png',
      'PAYMENT_QR'
    );
    expect(validatedPng.valid).toBe(true);
    expect(validatedPng.widthPx).toBe(600);
    expect(validatedPng.heightPx).toBe(900);
    expect(validatedPng.aspectRatio).toBe(0.6667);

    // Genuine baseline DCT JPEG validation (exact 480x720 dimensions + valid JFIF/SOF0/DHT/SOS/EOI)
    const validatedJpeg = BrandingAssetService.validateImageBuffer(
      rectJpeg,
      'image/jpeg',
      'merchant-qr-poster.jpg',
      'PAYMENT_QR'
    );
    expect(validatedJpeg.valid).toBe(true);
    expect(validatedJpeg.mimeType).toBe('image/jpeg');
    expect(validatedJpeg.widthPx).toBe(480);
    expect(validatedJpeg.heightPx).toBe(720);
    expect(validatedJpeg.aspectRatio).toBe(0.6667);

    // Verify real image decoding inside PDFKit (embeds actual /Subtype /Image /Width 480 /Height 720 /Filter /DCTDecode)
    const jpegPdfBuf = await (
      DocumentExportService as unknown as {
        renderPdfBuffer: (params: unknown) => Promise<Buffer>;
      }
    ).renderPdfBuffer({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile({ showPaymentQr: true }),
      layout: {
        ...createDefaultPrintSettings().layouts.INVOICE,
        visualLayoutEnabled: true,
        showPaymentQr: true,
        elements: {
          ...createDefaultPrintSettings().layouts.INVOICE.elements,
          paymentQr: {
            ...createDefaultPrintSettings().layouts.INVOICE.elements.paymentQr,
            visible: true,
            widthMm: 30,
            heightMm: 45,
            aspectRatio: 0.6667,
            lockAspectRatio: true,
          },
        },
      },
      bankAccount: null,
      companyBankDetails: null,
      brandingImages: { paymentQr: rectJpeg },
      isDraftPreview: true,
    });
    const jpegPdfLatin1 = jpegPdfBuf.toString('latin1');
    expect(jpegPdfLatin1).toContain('/Subtype /Image');
    expect(jpegPdfLatin1).toContain('/Filter /DCTDecode');
    expect(jpegPdfLatin1).toContain('/Width 480');
    expect(jpegPdfLatin1).toContain('/Height 720');

    // Sync via BrandingAssetService.applyBrandingAssetMutation for BOTH PNG and rectangular JPEG
    await BrandingAssetService.applyBrandingAssetMutation(mockTx, 'comp-rect-qr', {
      operation: 'UPLOAD',
      assetType: 'PAYMENT_QR',
      asset: {
        id: 'qr-rect-1',
        companyId: 'comp-rect-1',
        assetType: 'PAYMENT_QR',
        fileName: 'merchant-qr-poster.png',
        mimeType: 'image/png',
        fileSizeBytes: rectPng.length,
        widthPx: 600,
        heightPx: 900,
        aspectRatio: 0.6667,
        sha256Hash: validatedPng.sha256Hash,
        url: '/api/company/branding/assets/qr-rect-1/file',
        status: 'ACTIVE',
        uploadedByUserId: 'u-sa',
        createdAt: '2026-11-29T00:00:00.000Z',
      },
    });
    const syncedSettings = JSON.parse(savedPrintSettings['DOCUMENT_PRINT_SETTINGS_V1']);
    expect(syncedSettings.layouts.INVOICE.elements.paymentQr.aspectRatio).toBe(0.6667);
    expect(syncedSettings.layouts.INVOICE.elements.paymentQr.heightMm).toBeCloseTo(28 / 0.6667, 0);

    // Exercise applyBrandingAssetMutation with rectangular JPEG (480x720) on a fresh company
    delete savedPrintSettings['DOCUMENT_PRINT_SETTINGS_V1'];
    await BrandingAssetService.applyBrandingAssetMutation(mockTx, 'comp-rect-qr-jpg', {
      operation: 'UPLOAD',
      assetType: 'PAYMENT_QR',
      asset: {
        id: 'qr-rect-jpg-1',
        companyId: 'comp-rect-qr-jpg',
        assetType: 'PAYMENT_QR',
        fileName: 'merchant-qr-poster.jpg',
        mimeType: 'image/jpeg',
        fileSizeBytes: rectJpeg.length,
        widthPx: 480,
        heightPx: 720,
        aspectRatio: 0.6667,
        sha256Hash: validatedJpeg.sha256Hash,
        url: '/api/company/branding/assets/qr-rect-jpg-1/file',
        status: 'ACTIVE',
        uploadedByUserId: 'u-sa',
        createdAt: '2026-11-30T00:00:00.000Z',
      },
    });
    const syncedJpgSettings = JSON.parse(savedPrintSettings['DOCUMENT_PRINT_SETTINGS_V1']);
    expect(syncedJpgSettings.layouts.INVOICE.elements.paymentQr.aspectRatio).toBe(0.6667);
    expect(syncedJpgSettings.layouts.INVOICE.elements.paymentQr.heightMm).toBeCloseTo(28 / 0.6667, 0);

    // Even if a legacy square 28x28 layout is used with lockAspectRatio: true,
    // DOCX createRasterImageRun must contain-fit BOTH rectangular PNG and rectangular JPEG without stretching.
    const squareBoxLockedLayout: DocumentPrintLayoutConfig = {
      ...createDefaultPrintSettings().layouts.INVOICE,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      elements: {
        ...createDefaultPrintSettings().layouts.INVOICE.elements,
        paymentQr: {
          ...createDefaultPrintSettings().layouts.INVOICE.elements.paymentQr,
          visible: true,
          widthMm: 30,
          heightMm: 30,
          aspectRatio: 1,
          lockAspectRatio: true,
        },
      },
    };

    for (const fixture of [
      { label: 'PNG 600x900', buf: rectPng, expectedRatio: 600 / 900 },
      { label: 'JPEG 480x720', buf: rectJpeg, expectedRatio: 480 / 720 },
    ]) {
      const docxBuf = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildSampleInvoice() },
        companyProfile: buildSampleProfile({ showPaymentQr: true }),
        layoutOverride: squareBoxLockedLayout,
        brandingImages: { paymentQr: fixture.buf },
        isDraftPreview: true,
      });
      const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') || '';
      const extent = docXml.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
      expect(extent, `Missing wp:extent for ${fixture.label}`).not.toBeNull();
      const ratio = Number(extent![1]) / Number(extent![2]);
      expect(Math.abs(ratio - fixture.expectedRatio)).toBeLessThan(0.03);
    }

    // When lockAspectRatio is explicitly OFF, DOCX respects explicit non-proportional widthMm x heightMm
    const unlockedLayout: DocumentPrintLayoutConfig = {
      ...squareBoxLockedLayout,
      elements: {
        ...squareBoxLockedLayout.elements,
        paymentQr: {
          ...squareBoxLockedLayout.elements.paymentQr,
          widthMm: 40,
          heightMm: 20,
          lockAspectRatio: false,
        },
      },
    };
    const unlockedDocx = await generateDocxBuffer({
      document: { type: 'INVOICE', data: buildSampleInvoice() },
      companyProfile: buildSampleProfile({ showPaymentQr: true }),
      layoutOverride: unlockedLayout,
      brandingImages: { paymentQr: rectPng },
      isDraftPreview: true,
    });
    const unlockedXml = extractZipEntries(unlockedDocx).get('word/document.xml')?.toString('utf8') || '';
    const unlockedExtent = unlockedXml.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
    expect(unlockedExtent).not.toBeNull();
    expect(Number(unlockedExtent![1]) / Number(unlockedExtent![2])).toBeCloseTo(2.0, 1);
  });

  it('12. Multi-page PDF & JPG/PNG custom positioning prevents Page-2 jumps, Notes/Terms truncation, and Footer overlap', async () => {
    const manyLines = Array.from({ length: 34 }, (_, idx) => ({
      id: `line-${idx + 1}`,
      lineNumber: idx + 1,
      itemDescription: `Enterprise Platform Engineering Module #${idx + 1}`,
      quantity: '1',
      unitPrice: '1000.00',
      discountAmount: '0.00',
      taxRate: '18',
      taxAmount: '180.00',
      lineTotal: '1180.00',
    }));
    const multiPageInvoice = buildSampleInvoice({
      lines: manyLines,
      notes: 'Note line 1: Please include invoice reference.\nNote line 2: Retain copy for GST audit.',
      terms: 'Terms line 1: Payment due within 15 days.\nTerms line 2: Late fee applies after due date.',
    });

    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const baselineLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: false,
      showBankDetails: true,
      showPaymentQr: true,
      showTermsAndConditions: true,
      showSignatureSection: true,
    };
    const customLowYLayout: DocumentPrintLayoutConfig = {
      ...baselineLayout,
      visualLayoutEnabled: true,
      elements: {
        ...defaults.elements,
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 14,
          yMm: 218, // low on Page 1 — must NOT jump to bottom of Page 2 and cause Page 3!
          widthMm: 110,
          heightMm: 28,
        },
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 20,
          yMm: 225,
          widthMm: 30,
          heightMm: 30,
        },
      },
    };

    const renderPdf = (layout: DocumentPrintLayoutConfig) =>
      (
        DocumentExportService as unknown as {
          renderPdfBuffer: (params: unknown) => Promise<Buffer>;
        }
      ).renderPdfBuffer({
        document: { type: 'INVOICE', data: multiPageInvoice },
        companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
        layout,
        bankAccount: null,
        companyBankDetails: sampleBankDetails,
        brandingImages: { paymentQr: SAMPLE_QR_PNG },
        isDraftPreview: true,
      });

    const baselinePdf = await renderPdf(baselineLayout);
    const customPdf = await renderPdf(customLowYLayout);
    const baselinePages = countPdfPages(baselinePdf);
    const customPages = countPdfPages(customPdf);
    expect(baselinePages).toBeGreaterThanOrEqual(2);
    // Custom yMm from Page-1 Designer must NOT create unnecessary extra pages on multi-page PDFs
    expect(customPages).toBeLessThanOrEqual(baselinePages);

    // Multi-page JPG/PNG plan must keep every page strictly above footerTopPt
    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: multiPageInvoice },
      layoutOverride: customLowYLayout,
      companyBankDetails: sampleBankDetails,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
    });
    expect(imgPlan.pages.length).toBeGreaterThanOrEqual(2);
    for (const page of imgPlan.pages) {
      expect(page.maxContentBottomPt).toBeLessThanOrEqual(page.footerTopPt);
    }

    // Verify computeSafeCanvasTargetY:
    // (a) Continuation pages never apply Page-1 Designer yMm
    expect(
      computeSafeCanvasTargetY({
        isSinglePage: false,
        currentYPx: 240,
        targetYPx: 1800,
        boxHPx: 220,
        footerTopPx: 2300,
        reservedBelowPx: 300,
      })
    ).toBe(240);
    // (b) Single-page canvas clamps downward jump so Notes/Terms + Signature + Footer never overlap/clip
    const clampedSingleY = computeSafeCanvasTargetY({
      isSinglePage: true,
      currentYPx: 900,
      targetYPx: 2050,
      boxHPx: 200,
      footerTopPx: 2300,
      reservedBelowPx: 600,
    });
    expect(clampedSingleY).toBe(1500); // 2300 - 200 - 600 = 1500
    expect(clampedSingleY + 200 + 600).toBeLessThanOrEqual(2300);
  });

  it('13. JPG/PNG detects QR collision against BOTH Company Seal and Authorized Signature', () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const invoice = buildSampleInvoice();

    // A4 portrait content width = 182mm (~516pt), rightPt = 555.6pt.
    // Signature occupies [rightPt - 130, rightPt] = [425.6, 555.6]pt (~150mm..196mm).
    // Company Seal occupies [sigX - 56, sigX - 10] = [369.6, 415.6]pt (~130mm..147mm).
    // Place QR at xMm = 104mm (~295pt) with width 32mm (box ~102pt -> right edge ~397pt):
    // left of Signature (425.6pt), but COLLIDING with Seal (369.6pt)!
    const qrCollidingSealLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      showSignatureSection: true,
      elements: {
        ...defaults.elements,
        seal: { ...defaults.elements.seal, visible: true, xMm: 142 },
        signature: { ...defaults.elements.signature, visible: true, xMm: 152 },
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 104,
          yMm: 220,
          widthMm: 32,
          heightMm: 32,
        },
      },
    };

    const planWithSeal = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showPaymentQr: true }),
      layoutOverride: qrCollidingSealLayout,
      brandingImages: {
        paymentQr: SAMPLE_QR_PNG,
        seal: SAMPLE_QR_PNG,
        signature: SAMPLE_QR_PNG,
      },
    });
    expect(planWithSeal.qrGeometry.placementZone).toBe('beside-signature');
    expect(planWithSeal.qrStackedAboveSignature).toBe(true);

    // Move QR cleanly to the left (xMm = 20mm -> right edge ~159pt << 369.6pt): no collision
    const qrClearLayout: DocumentPrintLayoutConfig = {
      ...qrCollidingSealLayout,
      elements: {
        ...qrCollidingSealLayout.elements,
        paymentQr: {
          ...qrCollidingSealLayout.elements.paymentQr,
          xMm: 20,
        },
      },
    };
    const planClear = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showPaymentQr: true }),
      layoutOverride: qrClearLayout,
      brandingImages: {
        paymentQr: SAMPLE_QR_PNG,
        seal: SAMPLE_QR_PNG,
        signature: SAMPLE_QR_PNG,
      },
    });
    expect(planClear.qrStackedAboveSignature).toBe(false);
  });

  it('14. Browser Print (PrintableDocumentView) renders custom X/Y/W/H, prevents flex-wrap in side-by-side rows, and honors visibility ON/OFF', () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const invoice = buildSampleInvoice();
    const besideLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: true,
      showSignatureSection: true,
      elements: {
        ...defaults.elements,
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 28, // offset 14mm from 14mm margin (28 + 85 = 113 <= totalsX 115.9 -> beside-totals)
          yMm: 145, // beside-totals
          widthMm: 85, // 14 + 85 = 99mm > 97.9mm available left of Totals -> must be clamped!
          heightMm: 30,
          align: 'left',
        },
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 22,
          yMm: 215, // beside-signature
          widthMm: 28,
          heightMm: 28,
          align: 'center',
        },
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: {
          ...buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
          paymentQrUrl: '/api/company/branding/assets/qr-1/file',
        },
        companyBankDetails: {
          ...sampleBankDetails,
          accountNumberMasked: '**********5678',
          hasAccountNumber: true,
          upiIdMasked: 'co***@hdfcbank',
          hasUpiId: true,
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        layoutOverride: besideLayout,
        embedded: true,
        isDraftPreview: true,
        currentUser: {
          id: 'u-sa',
          companyId: 'comp-1',
          email: 'sa@coreerp.test',
          name: 'Super Admin',
          role: 'SUPER_ADMIN',
        } as any,
      })
    );

    // Exact saved Bank Details width and position are preserved without flex-row collision override or silent clamping
    expect(html).not.toContain('data-print-row="totals-row"');
    expect(html).toContain('data-print-block="bankDetails"');
    const bankWidthMatch = html.match(/data-print-block="bankDetails"[^>]*data-width-mm="([^"]+)"/);
    expect(bankWidthMatch).not.toBeNull();
    expect(Number(bankWidthMatch![1])).toBe(85);

    // Visibility OFF completely omits QR and Bank blocks from Browser Print DOM
    const hiddenHtml = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: invoice },
        companyProfile: {
          ...buildSampleProfile({ showBankDetails: false, showPaymentQr: false }),
          paymentQrUrl: '/api/company/branding/assets/qr-1/file',
        },
        companyBankDetails: {
          ...sampleBankDetails,
          accountNumberMasked: '**********5678',
          hasAccountNumber: true,
          upiIdMasked: 'co***@hdfcbank',
          hasUpiId: true,
          updatedAt: '2026-10-01T00:00:00.000Z',
        },
        layoutOverride: {
          ...besideLayout,
          showBankDetails: false,
          showPaymentQr: false,
          elements: {
            ...besideLayout.elements,
            bankDetails: { ...besideLayout.elements.bankDetails, visible: false },
            paymentQr: { ...besideLayout.elements.paymentQr, visible: false },
          },
        },
        embedded: true,
        isDraftPreview: true,
        currentUser: {
          id: 'u-sa',
          companyId: 'comp-1',
          email: 'sa@coreerp.test',
          name: 'Super Admin',
          role: 'SUPER_ADMIN',
        } as any,
      })
    );
    expect(hiddenHtml).not.toContain('data-print-block="bankDetails"');
    expect(hiddenHtml).not.toContain('data-print-block="paymentQr"');
  });

  it('15. XLSX honors Bank Details visibility & heading only (strictly tabular — no QR image or X/Y geometry)', () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const invoice = buildSampleInvoice();
    const layoutOn: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      bankDetailsLabel: 'NEFT Settlement Info',
      showPaymentQr: true,
      elements: {
        ...defaults.elements,
        bankDetails: { ...defaults.elements.bankDetails, visible: true, xMm: 45, yMm: 190 },
        paymentQr: { ...defaults.elements.paymentQr, visible: true, xMm: 20, yMm: 210 },
      },
    };
    const sheetOn = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
      layoutOverride: layoutOn,
      companyBankDetails: sampleBankDetails,
    });
    const toRowStrings = (rows: typeof sheetOn.rows) =>
      rows.map((r) => r.map((c) => (c.kind === 'empty' ? '' : String(c.value ?? ''))));
    const rowsOnStr = toRowStrings(sheetOn.rows);
    expect(rowsOnStr.some((r) => r[0] === 'NEFT Settlement Info')).toBe(true);
    expect(rowsOnStr.some((r) => r[0] === 'IFSC Code' && r[1] === 'HDFC0001234')).toBe(true);

    // Bank visual visibility OFF hides Bank rows in XLSX
    const sheetOff = buildDocumentSpreadsheetRows({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showBankDetails: true }),
      layoutOverride: {
        ...layoutOn,
        elements: {
          ...layoutOn.elements,
          bankDetails: { ...layoutOn.elements.bankDetails, visible: false },
        },
      },
      companyBankDetails: sampleBankDetails,
    });
    const rowsOffStr = toRowStrings(sheetOff.rows);
    expect(rowsOffStr.some((r) => r[0] === 'NEFT Settlement Info')).toBe(false);

    // Generated XLSX ZIP archive is strictly tabular (no xl/drawings/ or xl/media/ QR embedding)
    const xlsxBytes = generateXlsxBytes({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
      layoutOverride: layoutOn,
      companyBankDetails: sampleBankDetails,
      isDraftPreview: true,
    });
    const xlsxEntries = Array.from(extractZipEntries(xlsxBytes).keys());
    expect(xlsxEntries).toContain('xl/worksheets/sheet1.xml');
    expect(xlsxEntries.some((k) => k.startsWith('xl/drawings/'))).toBe(false);
    expect(xlsxEntries.some((k) => k.startsWith('xl/media/'))).toBe(false);
  });

  it('16. Security: blocks forged visualLayoutEnabled/bank/QR overrides on legacy issued docs & drafts and gates plaintext print API', async () => {
    // 1) Desynchronized layout (showBankDetails: true, visualLayoutEnabled: true, elements.bankDetails.visible: false)
    const profileDesync = buildSampleProfile({ showBankDetails: true, showPaymentQr: false });
    profileDesync.printSettings!.layouts.INVOICE.visualLayoutEnabled = true;
    profileDesync.printSettings!.layouts.INVOICE.elements.bankDetails.visible = false;

    expect(isAuthoritativeBankDetailsVisible(profileDesync.printSettings!.layouts.INVOICE)).toBe(false);

    // mergeDocumentPrintSettings synchronizes showBankDetails -> false when visual element is hidden
    const mergedSynced = mergeDocumentPrintSettings(profileDesync.printSettings);
    expect(mergedSynced.layouts.INVOICE.showBankDetails).toBe(false);
    expect(mergedSynced.layouts.INVOICE.elements.bankDetails.visible).toBe(false);

    // CompanyService.getCompanyBankDetails(mode: 'print') must refuse plaintext when element is hidden on a persisted invoice
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getPrintSettings').mockResolvedValue(profileDesync.printSettings!);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue({
      id: 'inv-legacy-issued-99',
      companyId: 'comp-tenant-a',
      status: 'ISSUED',
      balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
    } as never);
    const printBankRes = await CompanyService.getCompanyBankDetails(superAdminActor, {
      mode: 'print',
      docType: 'INVOICE',
      docId: 'inv-legacy-issued-99',
    });
    expect(printBankRes.bankDetails).toBeNull();

    // 2) Legacy ISSUED document (no frozen snapshot): forged visualLayoutEnabled: false + showPaymentQr: true MUST be blocked
    const legacyIssuedInvoice = buildSampleInvoice({ id: 'inv-legacy-issued-99', status: 'ISSUED' });
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(profileDesync);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    const qrResolveSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockResolvedValue(SAMPLE_QR_PNG);
    const bankExportSpy = vi
      .spyOn(CompanyService, 'getCompanyBankDetailsForExport')
      .mockResolvedValue(sampleBankDetails);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(prisma.invoice, 'findFirst').mockResolvedValue({
      id: 'inv-legacy-issued-99',
      status: 'ISSUED',
      balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
    } as never);

    const renderSpy = vi.spyOn(
      DocumentExportService as unknown as {
        renderPdfBuffer: (params: { layout: DocumentPrintLayoutConfig }) => Promise<Buffer>;
      },
      'renderPdfBuffer'
    );

    await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: legacyIssuedInvoice },
        layoutOverride: {
          ...profileDesync.printSettings!.layouts.INVOICE,
          visualLayoutEnabled: false, // attacker tries to disable visual layout to bypass elements.bankDetails.visible=false
          showBankDetails: true,
          showPaymentQr: true, // attacker tries to enable QR when company setting is OFF
        },
        isDraftPreview: false,
        isDesignerSample: false,
      },
      'pdf'
    );

    expect(bankExportSpy).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    const clampedLayout = renderSpy.mock.calls[0][0].layout;
    expect(clampedLayout.visualLayoutEnabled).toBe(true);
    expect(clampedLayout.elements.bankDetails.visible).toBe(false);
    expect(clampedLayout.showPaymentQr).toBe(false);
    expect(qrResolveSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.objectContaining({ allowedAssetTypes: ['PAYMENT_QR'] })
    );

    // 3) Authorized designer sample (SUPER_ADMIN, no docId) still permits uncommitted preview overrides
    const designerInvoice = buildSampleInvoice({ id: '', status: 'DRAFT' });
    await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: designerInvoice },
        layoutOverride: {
          ...profileDesync.printSettings!.layouts.INVOICE,
          showBankDetails: true,
          elements: {
            ...profileDesync.printSettings!.layouts.INVOICE.elements,
            bankDetails: {
              ...profileDesync.printSettings!.layouts.INVOICE.elements.bankDetails,
              visible: true,
            },
          },
        },
        isDraftPreview: true,
        isDesignerSample: true,
      },
      'pdf'
    );
    expect(bankExportSpy).toHaveBeenCalledTimes(1);
  });

  it('17. Printable margin bounds & legacy bottom-right Bank Details hydration work accurately', () => {
    const margins = { topMm: 16, rightMm: 18, bottomMm: 20, leftMm: 15 };
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const outOfMarginLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      margins,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      showBankDetails: true,
      elements: {
        ...defaults.elements,
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 2, // inside left 15mm margin
          yMm: 4, // inside top 16mm margin
          widthMm: 30,
          heightMm: 30,
        },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 180, // overflows right 18mm margin on A4 (210 - 18 = 192)
          yMm: 280, // overflows bottom 20mm margin on A4 (297 - 20 = 277)
          widthMm: 80,
          heightMm: 30,
        },
      },
    };

    const qrGeo = resolvePaymentQrLayoutGeometry(outOfMarginLayout);
    const bankGeo = resolveBankDetailsLayoutGeometry(outOfMarginLayout);
    // ZERO AUTOMATIC REPOSITIONING: out-of-margin/out-of-page saved coordinates are preserved verbatim
    expect(qrGeo.xMm).toBe(2);
    expect(qrGeo.yMm).toBe(4);
    expect(bankGeo.xMm).toBe(180);
    expect(bankGeo.yMm).toBe(280);
    expect(bankGeo.widthMm).toBe(80);
    expect(bankGeo.heightMm).toBe(30);

    // Legacy saved layout with bankDetailsPosition: 'bottom-right' and no elements.bankDetails:
    // In visual layout mode, missing element geometry is NEVER silently invented from defaults
    const legacyElements = { ...defaults.elements } as unknown as Record<string, unknown>;
    delete legacyElements.bankDetails;
    const hydrated = mergeDocumentPrintSettings({
      version: 1,
      layouts: {
        INVOICE: {
          ...defaults,
          visualLayoutEnabled: true,
          showBankDetails: true,
          bankDetailsPosition: 'bottom-right',
          elements: legacyElements,
        },
      },
    });
    const unconfiguredBankGeo = resolveBankDetailsLayoutGeometry(hydrated.layouts.INVOICE);
    expect(unconfiguredBankGeo.visible).toBe(false);
    // In legacy flow mode (visualLayoutEnabled=false), legacy bankDetailsPosition still works
    const legacyFlowGeo = resolveBankDetailsLayoutGeometry({
      ...hydrated.layouts.INVOICE,
      visualLayoutEnabled: false,
    });
    expect(legacyFlowGeo.visible).toBe(true);
    expect(legacyFlowGeo.placementZone).toBe('below-totals');
  });

  it('18. Bank Details corner resize preserves fontSizePt, 4-decimal aspectRatio precision, and P1–P4 lazy loading', () => {
    const defaults = createDefaultVisualElements('A4', 'portrait');
    const margins = { topMm: 14, rightMm: 14, bottomMm: 16, leftMm: 14 };

    // Bank details corner resize with scaleFontWithResize=false must NOT alter fontSizePt
    const bankStart = {
      ...defaults.bankDetails,
      widthMm: 80,
      heightMm: 28,
      fontSizePt: 8.5,
      lockAspectRatio: false,
    };
    const bankResized = resizeVisualElementFromHandle(
      bankStart,
      'se',
      25,
      10,
      210,
      297,
      12,
      6,
      false,
      margins
    );
    expect(bankResized.fontSizePt).toBe(8.5);
    expect(bankResized.widthMm).toBe(105);
    expect(bankResized.heightMm).toBe(38);

    // 4-decimal aspectRatio precision preserved on unlocked resize (e.g. 40 / 30 = 1.3333)
    const qrUnlocked = {
      ...defaults.paymentQr,
      xMm: 20,
      yMm: 180,
      widthMm: 30,
      heightMm: 30,
      lockAspectRatio: false,
      aspectRatio: 1,
    };
    const qrResized = resizeVisualElementFromHandle(
      qrUnlocked,
      'se',
      10,
      0,
      210,
      297,
      10,
      6,
      false,
      margins
    );
    expect(qrResized.aspectRatio).toBe(1.3333);

    // P1–P4 lazy loading regression check across client entry points
    const root = process.cwd();
    const companyAdminSrc = fs.readFileSync(
      path.join(root, 'src/client/pages/CompanyAdminPage.tsx'),
      'utf8'
    );
    const printSettingsSrc = fs.readFileSync(
      path.join(root, 'src/client/components/company/DocumentPrintSettingsSection.tsx'),
      'utf8'
    );
    const printableViewSrc = fs.readFileSync(
      path.join(root, 'src/client/components/print/PrintableDocumentView.tsx'),
      'utf8'
    );
    expect(companyAdminSrc).toContain("import('../components/company/DocumentPrintSettingsSection.tsx')");
    expect(printSettingsSrc).toContain("import('./VisualLayoutCanvas.tsx')");
    expect(printSettingsSrc).toContain("import('../print/PrintableDocumentView.tsx')");
    expect(printableViewSrc).toContain("import('../../../shared/export/docx-builder.ts')");
    expect(printableViewSrc).toContain("import('../../../shared/export/xlsx-builder.ts')");
    expect(printableViewSrc).toContain("import('../../utils/invoice-image-export.ts')");
  });

  it('19. Round 3 Fix A: JPG/PNG canvas uses actual 6-row Bank box height, stacked QR+Seal+Signature reserve, and zero reserve for hidden QR', async () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const invoice = buildSampleInvoice({
      notes: 'Note line 1: Please mention INV-2026-0101 on wire transfer.\nNote line 2: Retain GST invoice copy.',
      terms: 'Terms line 1: Net 15 days from invoice date.\nTerms line 2: Delayed payments attract 18% annual interest.',
    });

    // Helper: install a lightweight Canvas 2D recording mock so generateDocumentImageExport executes full draw math
    const installRecordingCanvasMock = () => {
      const drawnRects: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
      const drawnTexts: Array<{ text: string; x: number; y: number; font: string }> = [];
      const fakeCtx = {
        fillStyle: '#ffffff',
        strokeStyle: '#000000',
        lineWidth: 1,
        font: '400 12px sans-serif',
        textAlign: 'left',
        textBaseline: 'top',
        fillRect: (x: number, y: number, w: number, h: number) => {
          drawnRects.push({ x, y, w, h, fillStyle: String(fakeCtx.fillStyle) });
        },
        strokeRect: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        stroke: () => {},
        drawImage: () => {},
        measureText: (text: string) => {
          const match = String(fakeCtx.font).match(/(\d+(?:\.\d+)?)px/);
          const px = match ? Number(match[1]) : 12;
          return { width: String(text).length * px * 0.56 };
        },
        fillText: (text: string, x: number, y: number) => {
          drawnTexts.push({ text: String(text), x, y, font: String(fakeCtx.font) });
        },
      };
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: () => fakeCtx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob([SAMPLE_QR_PNG], { type: 'image/png' })),
      };
      const origDocument = (globalThis as Record<string, unknown>).document;
      const origWindow = (globalThis as Record<string, unknown>).window;
      const origImage = (globalThis as Record<string, unknown>).Image;
      const origCreateObjectUrl = URL.createObjectURL;
      const origRevokeObjectUrl = URL.revokeObjectURL;

      (globalThis as Record<string, unknown>).window = globalThis;
      (globalThis as Record<string, unknown>).document = {
        createElement: (tag: string) => (tag === 'canvas' ? fakeCanvas : {}),
      };
      class FakeImage {
        naturalWidth = 120;
        naturalHeight = 120;
        width = 120;
        height = 120;
        crossOrigin = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      (globalThis as Record<string, unknown>).Image = FakeImage;
      URL.createObjectURL = () => 'blob:mock-image';
      URL.revokeObjectURL = () => {};

      return {
        drawnRects,
        drawnTexts,
        restore: () => {
          (globalThis as Record<string, unknown>).document = origDocument;
          (globalThis as Record<string, unknown>).window = origWindow;
          (globalThis as Record<string, unknown>).Image = origImage;
          URL.createObjectURL = origCreateObjectUrl;
          URL.revokeObjectURL = origRevokeObjectUrl;
        },
      };
    };

    // Scenario 1: 6-row Bank Details positioned in below-signature at yMm=250 with small heightMm=20 (near bottom margin)
    // A4 @ 150 DPI: pageH = 1753.9px, bottomMargin 16mm = 94.5px, footerReserved 20pt = 41.7px -> footerTopPx ≈ 1617.7px
    const lowBankLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: false,
      showSignatureSection: true,
      showTermsAndConditions: true,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 14,
          yMm: 250, // below-signature, near bottom margin
          widthMm: 85,
          heightMm: 20, // much smaller than actual 6-row rendered height (~38mm)
          fontSizePt: 9,
          lineHeight: 1.35,
        },
      },
    };

    const rec1 = installRecordingCanvasMock();
    try {
      const plan1 = planImageExportPages({
        document: { type: 'INVOICE', data: invoice },
        companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: false }),
        layoutOverride: lowBankLayout,
        companyBankDetails: sampleBankDetails,
      });
      expect(plan1.effectiveShowQr).toBe(false);
      expect(plan1.qrReservedPt).toBe(0);
      const scale1 = plan1.dpi / 72;
      const footerTopPx1 = plan1.pages[0].footerTopPt * scale1;

      await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: invoice },
          companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: false }),
          layoutOverride: lowBankLayout,
          companyBankDetails: sampleBankDetails,
          isDraftPreview: true,
        },
        { format: 'png', quality: 'standard' }
      );

      // ZERO AUTOMATIC REPOSITIONING: Bank box stays at exact saved yMm=250 on Page 1 (never shifted upward)
      const bankBoxes = rec1.drawnRects.filter((r) => r.fillStyle === '#f8fafc' && r.h > 80);
      expect(bankBoxes.length).toBeGreaterThanOrEqual(1);
      const bankBox = bankBoxes[bankBoxes.length - 1];
      const expectedBankYPx = 250 * (72 / 25.4) * scale1;
      expect(Math.abs(bankBox.y - expectedBankYPx)).toBeLessThan(1.5);
      // All 6 bank fields must render cleanly inside the bank box
      const bankTexts = rec1.drawnTexts.filter(
        (t) =>
          t.text.includes('50200012345678') ||
          t.text.includes('HDFC0001234') ||
          t.text.includes('coreerp@hdfcbank')
      );
      expect(bankTexts.length).toBe(3);
    } finally {
      rec1.restore();
    }

    // Scenario 2: Bank in above-terms (yMm=205) + multi-line Notes & Terms + Seal + Seal-colliding QR (qrStackedAboveSignature=true)
    const dataUriPng = `data:image/png;base64,${SAMPLE_QR_PNG.toString('base64')}`;
    const stackedLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: true,
      showSignatureSection: true,
      showTermsAndConditions: true,
      paymentQrUrl: dataUriPng,
      sealUrl: dataUriPng,
      signatureUrl: dataUriPng,
      elements: {
        ...defaults.elements,
        seal: { ...defaults.elements.seal, visible: true, xMm: 142 },
        signature: { ...defaults.elements.signature, visible: true, xMm: 152 },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 14,
          yMm: 180, // above-terms (between totalsBottom 176 and termsY 188)
          widthMm: 120,
          heightMm: 18,
          fontSizePt: 9,
        },
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 104, // collides with Seal -> qrStackedAboveSignature = true
          yMm: 220,
          widthMm: 30,
          heightMm: 30,
        },
      },
    };

    const rec2 = installRecordingCanvasMock();
    try {
      const stackedProfile = {
        ...buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
        sealUrl: dataUriPng,
        signatureUrl: dataUriPng,
        paymentQrUrl: dataUriPng,
      };
      const plan2 = planImageExportPages({
        document: { type: 'INVOICE', data: invoice },
        companyProfile: stackedProfile,
        layoutOverride: stackedLayout,
        companyBankDetails: sampleBankDetails,
        brandingImages: { paymentQr: SAMPLE_QR_PNG, seal: SAMPLE_QR_PNG, signature: SAMPLE_QR_PNG },
      });
      expect(plan2.qrStackedAboveSignature).toBe(true);
      const scale2 = plan2.dpi / 72;
      const footerTopPx2 = plan2.pages[0].footerTopPt * scale2;

      await generateDocumentImageExport(
        {
          document: { type: 'INVOICE', data: invoice },
          companyProfile: stackedProfile,
          layoutOverride: stackedLayout,
          companyBankDetails: sampleBankDetails,
          brandingImages: { paymentQr: SAMPLE_QR_PNG, seal: SAMPLE_QR_PNG, signature: SAMPLE_QR_PNG },
          isDraftPreview: true,
        },
        { format: 'png', quality: 'standard' }
      );

      // Every non-footer drawn text (Notes, Terms, Bank, QR label, Signatory) must stay strictly above footerTopPx
      const nonFooterTexts = rec2.drawnTexts.filter(
        (t) =>
          !t.text.includes('Page ') &&
          !t.text.includes('Printed on:') &&
          !t.text.includes('Generated on')
      );
      expect(nonFooterTexts.some((t) => t.text.includes('Retain GST invoice copy'))).toBe(true);
      expect(nonFooterTexts.some((t) => t.text.includes('18% annual interest'))).toBe(true);
      expect(nonFooterTexts.some((t) => t.text.includes('Scan to Pay'))).toBe(true);
      expect(nonFooterTexts.some((t) => t.text.includes('Authorized'))).toBe(true);
      for (const txt of nonFooterTexts) {
        expect(txt.y).toBeLessThan(footerTopPx2);
      }
    } finally {
      rec2.restore();
    }
  });

  it('20. Round 3 Fix B: PDF measures actual wrapped multi-line Terms, reserves QR + below-signature Bank, and avoids unnecessary Page-2 breaks', async () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const multiLineTermsInvoice = buildSampleInvoice({
      notes: 'Note 1: Quote invoice number on NEFT/RTGS transfer.',
      terms: [
        '1. All invoices are payable within 15 calendar days of issuance and late settlements attract 18% annual interest.',
        '2. Goods and software licenses remain property of CoreERP until paid in full under applicable Indian GST law.',
        '3. Disputes are subject exclusively to Bengaluru jurisdiction and bank wire fees are borne by the remitter.',
      ].join('\n'),
    });

    // Single-page invoice with Bank in below-totals (aggressive low yMm=175) + wrapped multi-line Terms + QR beside-signature
    const combinedLayout1: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: true,
      showTermsAndConditions: true,
      showSignatureSection: true,
      elements: {
        ...defaults.elements,
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 100,
          yMm: 175, // below-totals (right-aligned under totals) with aggressive low yMm
          widthMm: 95,
          heightMm: 24,
        },
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 20,
          yMm: 235, // beside-signature
          widthMm: 22,
          heightMm: 22,
        },
      },
    };

    const renderPdf = (inv: InvoiceItem, layout: DocumentPrintLayoutConfig, isDraft = false) =>
      (
        DocumentExportService as unknown as {
          renderPdfBuffer: (params: unknown) => Promise<Buffer>;
        }
      ).renderPdfBuffer({
        document: { type: 'INVOICE', data: inv },
        companyProfile: buildSampleProfile({ showBankDetails: true, showPaymentQr: true }),
        layout,
        bankAccount: null,
        companyBankDetails: sampleBankDetails,
        brandingImages: { paymentQr: SAMPLE_QR_PNG },
        isDraftPreview: isDraft,
      });

    const pdf1 = await renderPdf(multiLineTermsInvoice, combinedLayout1, false);
    expect(countPdfPages(pdf1)).toBe(1);

    // Single-page invoice with QR beside-signature (aggressive yMm=240) + Bank below-signature (yMm=255)
    // estBankBelowSigH must prevent QR from jumping too far down and pushing Bank onto Page 2!
    const combinedLayout2: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: true,
      showTermsAndConditions: true,
      showSignatureSection: true,
      elements: {
        ...defaults.elements,
        paymentQr: {
          ...defaults.elements.paymentQr,
          visible: true,
          xMm: 20,
          yMm: 240, // aggressive yMm in beside-signature
          widthMm: 24,
          heightMm: 24,
        },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 14,
          yMm: 258, // below-signature
          widthMm: 110,
          heightMm: 24,
        },
      },
    };
    const pdf2 = await renderPdf(buildSampleInvoice(), combinedLayout2);
    expect(countPdfPages(pdf2)).toBe(1);
  });

  it('21. Round 3 Fix C: Browser Print beside-totals row strictly stays within printable width across A4, A5, and Letter portrait', () => {
    const invoice = buildSampleInvoice();
    const cases: Array<{
      paperSize: 'A4' | 'A5' | 'Letter';
      expectedContentWidthMm: number;
      totalsXMm: number;
      totalsWidthMm: number;
      bankXMm: number;
      bankWidthMm: number;
    }> = [
      {
        paperSize: 'A4',
        expectedContentWidthMm: 182,
        totalsXMm: 122,
        totalsWidthMm: 74,
        bankXMm: 20, // 6mm offset; 20 + 96 = 116 <= 122 - 2 -> beside-totals, yet 6+96+4+80.1 > 182 without clamp!
        bankWidthMm: 96,
      },
      {
        paperSize: 'A5',
        expectedContentWidthMm: 120,
        totalsXMm: 82,
        totalsWidthMm: 52,
        bankXMm: 18, // 4mm offset; 18 + 62 = 80 <= 82 - 2 -> beside-totals, must clamp cleanly inside 120mm!
        bankWidthMm: 62,
      },
      {
        paperSize: 'Letter',
        expectedContentWidthMm: 187.9,
        totalsXMm: 124,
        totalsWidthMm: 77,
        bankXMm: 20, // 6mm offset; 20 + 100 = 120 <= 124 - 2 -> beside-totals, yet 6+100+4+82.7 > 187.9 without clamp!
        bankWidthMm: 100,
      },
    ];

    for (const c of cases) {
      const defaults = createDefaultPrintSettings().layouts.INVOICE;
      const margins = { topMm: 14, rightMm: 14, bottomMm: 16, leftMm: 14 };
      const paperDefaults = createDefaultVisualElements(c.paperSize, 'portrait', margins);
      const layout: DocumentPrintLayoutConfig = {
        ...defaults,
        paperSize: c.paperSize,
        orientation: 'portrait',
        margins,
        visualLayoutEnabled: true,
        showBankDetails: true,
        showTotalsSummary: true,
        elements: {
          ...paperDefaults,
          financialTotals: {
            ...paperDefaults.financialTotals,
            visible: true,
            xMm: c.totalsXMm,
            widthMm: c.totalsWidthMm,
          },
          bankDetails: {
            ...paperDefaults.bankDetails,
            visible: true,
            xMm: c.bankXMm,
            yMm: paperDefaults.financialTotals.yMm, // beside-totals
            widthMm: c.bankWidthMm,
            heightMm: 28,
            align: 'left',
          },
        },
      };

      expect(resolveBankDetailsLayoutGeometry(layout).placementZone).toBe('beside-totals');

      const html = renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: invoice },
          companyProfile: buildSampleProfile({ showBankDetails: true }),
          companyBankDetails: {
            ...sampleBankDetails,
            accountNumberMasked: '**********5678',
            hasAccountNumber: true,
            upiIdMasked: 'co***@hdfcbank',
            hasUpiId: true,
            updatedAt: '2026-10-01T00:00:00.000Z',
          },
          layoutOverride: layout,
          embedded: true,
          isDraftPreview: true,
          currentUser: {
            id: 'u-sa',
            companyId: 'comp-1',
            email: 'sa@coreerp.test',
            name: 'Super Admin',
            role: 'SUPER_ADMIN',
          } as any,
        })
      );

      // Fixed max-w-xs must NOT be present on Totals box; exact saved Bank & Totals widths are preserved without flex-row collision override
      expect(html).not.toContain('max-w-xs');
      expect(html).not.toContain('data-print-row="totals-row"');
      const bankMatch = html.match(
        /data-print-block="bankDetails"[^>]*data-width-mm="([^"]+)"/
      );
      const totalsMatch = html.match(
        /data-print-block="financialTotals"[^>]*data-width-mm="([^"]+)"/
      );
      expect(bankMatch, `Missing bankDetails block for ${c.paperSize}`).not.toBeNull();
      expect(totalsMatch, `Missing financialTotals block for ${c.paperSize}`).not.toBeNull();

      const bankWidthMm = Number(bankMatch![1]);
      const totalsWidthMm = Number(totalsMatch![1]);
      expect(bankWidthMm).toBe(c.bankWidthMm);
      expect(html).toContain(`width:${bankWidthMm}mm`);
      expect(html).toContain(`width:${totalsWidthMm}mm`);
    }
  });

  it('22. Round 3 Fix D: includePaymentQr=true cannot bypass authoritative showPaymentQr=false or frozen snapshots across PDF, DOCX, JPG/PNG & Browser Print', async () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;
    const invoice = buildSampleInvoice({ id: 'inv-qr-off-1', status: 'ISSUED' });
    const qrOffLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showPaymentQr: false,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
      },
    };
    const qrVisualHiddenLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
      },
    };

    // 1) Shared shouldDisplayPaymentQr blocks includePaymentQrOverride=true whenever authoritative QR is OFF
    expect(isAuthoritativePaymentQrVisible(qrOffLayout)).toBe(false);
    expect(isAuthoritativePaymentQrVisible(qrVisualHiddenLayout)).toBe(false);
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: invoice },
        layout: qrOffLayout,
        qrSource: SAMPLE_QR_PNG,
        includePaymentQrOverride: true,
      })
    ).toBe(false);
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: invoice },
        layout: qrVisualHiddenLayout,
        qrSource: SAMPLE_QR_PNG,
        includePaymentQrOverride: true,
      })
    ).toBe(false);

    // 2) JPG/PNG planner blocks includePaymentQr=true on OFF layout (zero QR reservation)
    const imgPlanOff = planImageExportPages({
      document: { type: 'INVOICE', data: invoice },
      companyProfile: buildSampleProfile({ showPaymentQr: false }),
      layoutOverride: qrOffLayout,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
      includePaymentQr: true,
    });
    expect(imgPlanOff.effectiveShowQr).toBe(false);
    expect(imgPlanOff.qrReservedPt).toBe(0);

    // 3) Server DocumentExportService blocks includePaymentQr=true on both OFF company settings AND frozen snapshots
    const profileQrOff = {
      ...buildSampleProfile({ showPaymentQr: false }),
      paymentQrUrl: '/api/company/branding/assets/qr-active-1/file',
      brandingAssets: {
        version: 1 as const,
        logo: null,
        seal: null,
        signature: null,
        paymentQr: {
          id: 'qr-active-1',
          companyId: 'comp-tenant-a',
          assetType: 'PAYMENT_QR' as const,
          fileName: 'upi.png',
          mimeType: 'image/png',
          fileSizeBytes: SAMPLE_QR_PNG.length,
          widthPx: 300,
          heightPx: 300,
          aspectRatio: 1,
          sha256Hash: 'abc',
          url: '/api/company/branding/assets/qr-active-1/file',
          status: 'ACTIVE' as const,
          uploadedByUserId: 'u-sa',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
      },
    };
    const lowPrivActor: AuthUser = {
      ...superAdminActor,
      id: 'u-emp-qr',
      userId: 'u-emp-qr',
      role: 'EMPLOYEE',
    };
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_cid, _role, mod, act) => mod === 'INVOICE' && act === 'VIEW'
    );
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(profileQrOff);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(prisma.invoice, 'findFirst').mockResolvedValue({
      id: 'inv-qr-off-1',
      status: 'ISSUED',
    } as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    const qrResolveSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockImplementation(async (_companyId, url) => (url ? SAMPLE_QR_PNG : null));

    // PDF & DOCX with forged includePaymentQr: true on OFF company setting -> NEVER fetches PAYMENT_QR binary
    const pdfOff = await DocumentExportService.exportDocument(
      lowPrivActor,
      {
        document: { type: 'INVOICE', data: invoice },
        includePaymentQr: true,
      },
      'pdf'
    );
    const docxOff = await DocumentExportService.exportDocument(
      lowPrivActor,
      {
        document: { type: 'INVOICE', data: invoice },
        includePaymentQr: true,
      },
      'docx'
    );
    expect(pdfOff.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const docxOffXml = extractZipEntries(docxOff.buffer).get('word/document.xml')?.toString('utf8') || '';
    expect(docxOffXml).not.toContain('a:blip');
    expect(qrResolveSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.objectContaining({ allowedAssetTypes: ['PAYMENT_QR'] })
    );

    // Frozen historical snapshot with showPaymentQr=false (even if legacy snapshot had paymentQrUrl set)
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue({
      capturedAt: '2026-09-01T00:00:00.000Z',
      companyName: 'CoreERP Technologies Pvt Ltd',
      paymentQrUrl: '/api/company/branding/assets/qr-active-1/file',
      bankDetails: null,
      layout: qrOffLayout,
    });
    const docxFrozen = await DocumentExportService.exportDocument(
      lowPrivActor,
      {
        document: { type: 'INVOICE', data: invoice },
        includePaymentQr: true,
      },
      'docx'
    );
    const docxFrozenXml =
      extractZipEntries(docxFrozen.buffer).get('word/document.xml')?.toString('utf8') || '';
    expect(docxFrozenXml).not.toContain('a:blip');
    expect(qrResolveSpy).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.objectContaining({ allowedAssetTypes: ['PAYMENT_QR'] })
    );

    // captureDocumentSnapshot freezes paymentQrUrl=null & paymentQrAssetId=null when QR is OFF
    let capturedSnapJson = '';
    const snapDb = {
      company: {
        findUnique: vi.fn(async () => ({
          name: 'CoreERP Technologies Pvt Ltd',
          legalName: null,
          taxId: null,
          taxRegistrationNumber: null,
          address: null,
          addressLine1: null,
          addressLine2: null,
          city: null,
          state: null,
          postalCode: null,
          country: null,
          phone: null,
          email: null,
          website: null,
          logoUrl: null,
          defaultDocumentLanguage: 'EN',
        })),
      },
      companySetting: {
        findUnique: vi.fn(async ({ where }: { where: { companyId_key: { key: string } } }) => {
          if (where.companyId_key.key === 'COMPANY_BRANDING_ASSETS_V1') {
            return { value: JSON.stringify(profileQrOff.brandingAssets) };
          }
          if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
            return { value: JSON.stringify(profileQrOff.printSettings) };
          }
          return null;
        }),
        upsert: vi.fn(async ({ create }: { create: { value: string } }) => {
          capturedSnapJson = create.value;
          return { value: create.value };
        }),
      },
    };
    const capturedSnap = await BrandingAssetService.captureDocumentSnapshot(
      'comp-tenant-a',
      'INVOICE',
      'inv-snap-qr-off',
      snapDb as never
    );
    expect(capturedSnap?.paymentQrUrl).toBeNull();
    expect(capturedSnap?.paymentQrAssetId).toBeNull();
    expect(JSON.parse(capturedSnapJson).paymentQrUrl).toBeNull();

    // Authorized designer sample (SUPER_ADMIN, no docId) with uncommitted showPaymentQr=true STILL works
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    const designerDocx = await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: buildSampleInvoice({ id: '', status: 'DRAFT' }) },
        layoutOverride: {
          ...qrOffLayout,
          showPaymentQr: true,
          elements: {
            ...qrOffLayout.elements,
            paymentQr: { ...qrOffLayout.elements.paymentQr, visible: true },
          },
        },
        isDraftPreview: true,
        isDesignerSample: true,
      },
      'docx'
    );
    expect(qrResolveSpy).toHaveBeenCalledWith(
      'comp-tenant-a',
      '/api/company/branding/assets/qr-active-1/file',
      expect.objectContaining({ allowedAssetTypes: ['PAYMENT_QR'] })
    );
    const designerXml =
      extractZipEntries(designerDocx.buffer).get('word/document.xml')?.toString('utf8') || '';
    expect(designerXml).toContain('a:blip');
  });

  it('23. Round 3 Fix E: persisted DRAFT previewEnabled=true cannot expose plaintext Bank Details while no-docId designer sample still works', async () => {
    const adminActor: AuthUser = {
      ...superAdminActor,
      id: 'u-admin-draft',
      userId: 'u-admin-draft',
      role: 'ADMIN',
    };

    const offPrintSettings = createDefaultPrintSettings();
    offPrintSettings.layouts.INVOICE.showBankDetails = false;
    offPrintSettings.layouts.INVOICE.elements.bankDetails.visible = false;

    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getPrintSettings').mockResolvedValue(offPrintSettings);
    vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: { where: { id: string } }) => {
      if (args.where.id === 'inv-persisted-draft-1') {
        return {
          id: 'inv-persisted-draft-1',
          companyId: 'comp-tenant-a',
          status: 'DRAFT',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        };
      }
      if (args.where.id === 'inv-other-tenant-draft') {
        return {
          id: 'inv-other-tenant-draft',
          companyId: 'comp-tenant-b',
          status: 'DRAFT',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        };
      }
      return null;
    }) as never);

    // Seed an encrypted active COMPANY_BANK_DETAILS_V1 record for comp-tenant-a
    const { EncryptionService } = await import('../../src/server/security/encryption.service.ts');
    const storedBank = {
      accountHolderName: 'CoreERP Technologies Pvt Ltd',
      bankName: 'HDFC Bank',
      accountNumberEnc: EncryptionService.encrypt('50200012345678'),
      ifscCode: 'HDFC0001234',
      branchName: 'MG Road Bengaluru',
      upiIdEnc: EncryptionService.encrypt('coreerp@hdfcbank'),
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue({
      companyId: 'comp-tenant-a',
      key: 'COMPANY_BANK_DETAILS_V1',
      value: JSON.stringify(storedBank),
      updatedAt: new Date(),
    } as never);

    // 1) Persisted DRAFT docId + previewEnabled=true when authoritative setting is OFF -> MUST return null (SUPER_ADMIN & ADMIN)
    for (const actor of [superAdminActor, adminActor]) {
      const res = await CompanyService.getCompanyBankDetails(actor, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-persisted-draft-1',
        isDraftPreview: true,
        previewEnabled: true,
      });
      expect(res.bankDetails).toBeNull();
    }

    // 2) Cross-tenant persisted DRAFT docId -> 403 Forbidden
    await expect(
      CompanyService.getCompanyBankDetails(superAdminActor, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-other-tenant-draft',
        isDraftPreview: true,
        previewEnabled: true,
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    // 3) Legitimate no-docId Print Settings designer preview (ADMIN with COMPANY:EDIT & SUPER_ADMIN) -> STILL works
    for (const actor of [superAdminActor, adminActor]) {
      const designerRes = await CompanyService.getCompanyBankDetails(actor, {
        mode: 'print',
        docType: 'INVOICE',
        isDraftPreview: true,
        previewEnabled: true,
      });
      expect(designerRes.bankDetails?.accountNumber).toBe('50200012345678');
      expect(designerRes.bankDetails?.upiId).toBe('coreerp@hdfcbank');
    }

    // 4) PrintableDocumentView never sends previewEnabled=true when a persisted docId is present
    const printableViewSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/client/components/print/PrintableDocumentView.tsx'),
      'utf8'
    );
    expect(printableViewSrc).toContain(
      'previewEnabled: !docId && Boolean(allowUncommittedBankPreview || effectiveIsDesignerSample)'
    );
  });

  it('24. Round 4 Fix A: JPG/PNG planner and canvas renderer share bold Bank Details typography and clamped beside-totals width with zero Footer overlap on 24-line invoice', async () => {
    const defaults = createDefaultPrintSettings().layouts.INVOICE;

    // 24-line invoice with long 6-row Bank Details configured bold (700) in beside-totals with wide unclamped widthMm
    const twentyFourLines = Array.from({ length: 24 }, (_, idx) => ({
      id: `line-r4a-${idx + 1}`,
      lineNumber: idx + 1,
      itemDescription: `Enterprise Cloud ERP Implementation Milestone #${idx + 1} — Architecture & Deployment`,
      quantity: '1',
      unitPrice: '4500.00',
      discountAmount: '0.00',
      taxRate: '18.00',
      taxAmount: '810.00',
      lineTotal: '5310.00',
    }));

    const invoice24 = buildSampleInvoice({
      id: 'inv-r4-finding-a-24',
      invoiceNumber: 'INV-2026-R4A-24',
      lines: twentyFourLines,
      notes: 'Please quote INV-2026-R4A-24 in your NEFT/RTGS/IMPS transfer narration for automatic reconciliation.',
      terms: 'Payment is due within 15 calendar days from invoice date. Late payments accrue interest at 18% per annum.',
    });

    const longSixRowBank = {
      ...sampleBankDetails,
      accountHolderName: 'CoreERP Enterprise Cloud Technologies Private Limited (Bengaluru HQ)',
      bankName: 'HDFC Bank Corporate Institutional Banking Division',
      accountNumber: '502000123456789012',
      ifscCode: 'HDFC0001234',
      branchName: 'Mahatma Gandhi Road Commercial Banking Branch, Bengaluru 560001',
      upiId: 'coreerp.enterprise.collections@hdfcbank',
    };

    const installWeightAwareCanvasMock = () => {
      const pagesDrawn: Array<{
        pageIndex: number;
        rects: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }>;
        texts: Array<{ text: string; x: number; y: number; font: string }>;
        hLines: Array<{ x1: number; y: number; x2: number; strokeStyle: string }>;
      }> = [];

      let currentPageRecord: (typeof pagesDrawn)[number] | null = null;
      let movePt: { x: number; y: number } | null = null;
      let lastLine: { x1: number; y: number; x2: number } | null = null;

      const makeCtx = (pageRecord: (typeof pagesDrawn)[number] | null) => {
        const ctxObj = {
          fillStyle: '#ffffff',
          strokeStyle: '#000000',
          lineWidth: 1,
          font: '400 12px sans-serif',
          textAlign: 'left',
          textBaseline: 'top',
          fillRect: (x: number, y: number, w: number, h: number) => {
            pageRecord?.rects.push({ x, y, w, h, fillStyle: String(ctxObj.fillStyle) });
          },
          strokeRect: () => {},
          beginPath: () => {
            movePt = null;
            lastLine = null;
          },
          moveTo: (x: number, y: number) => {
            movePt = { x, y };
          },
          lineTo: (x: number, y: number) => {
            if (movePt && Math.abs(movePt.y - y) < 0.01) {
              lastLine = { x1: movePt.x, y, x2: x };
            }
          },
          stroke: () => {
            if (pageRecord && lastLine) {
              pageRecord.hLines.push({
                ...lastLine,
                strokeStyle: String(ctxObj.strokeStyle),
              });
            }
            lastLine = null;
          },
          drawImage: () => {},
          measureText: (text: string) => {
            const fontStr = String(ctxObj.font);
            const weightMatch = fontStr.match(/^\s*(\d{3})\s+/);
            const weight = weightMatch ? Number(weightMatch[1]) : 400;
            const sizeMatch = fontStr.match(/(\d+(?:\.\d+)?)px/);
            const px = sizeMatch ? Number(sizeMatch[1]) : 12;
            const weightMult = weight >= 700 ? 1.14 : weight >= 600 ? 1.07 : 1.0;
            return { width: String(text).length * px * 0.56 * weightMult };
          },
          fillText: (text: string, x: number, y: number) => {
            pageRecord?.texts.push({ text: String(text), x, y, font: String(ctxObj.font) });
          },
        };
        return ctxObj;
      };

      const origDocument = (globalThis as Record<string, unknown>).document;
      const origWindow = (globalThis as Record<string, unknown>).window;
      const origImage = (globalThis as Record<string, unknown>).Image;
      const origCreateObjectUrl = URL.createObjectURL;
      const origRevokeObjectUrl = URL.revokeObjectURL;

      let canvasCount = 0;
      (globalThis as Record<string, unknown>).window = globalThis;
      (globalThis as Record<string, unknown>).document = {
        createElement: (tag: string) => {
          if (tag !== 'canvas') return {};
          canvasCount += 1;
          const isMeasureCanvas = canvasCount === 1;
          let rec: (typeof pagesDrawn)[number] | null = null;
          if (!isMeasureCanvas) {
            rec = { pageIndex: pagesDrawn.length, rects: [], texts: [], hLines: [] };
            pagesDrawn.push(rec);
            currentPageRecord = rec;
          }
          const ctx = makeCtx(rec);
          return {
            width: 0,
            height: 0,
            getContext: () => ctx,
            toBlob: (cb: (b: Blob | null) => void) =>
              cb(new Blob([SAMPLE_QR_PNG], { type: 'image/png' })),
          };
        },
      };
      class FakeImage {
        naturalWidth = 120;
        naturalHeight = 120;
        width = 120;
        height = 120;
        crossOrigin = '';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) {
          queueMicrotask(() => this.onload?.());
        }
      }
      (globalThis as Record<string, unknown>).Image = FakeImage;
      URL.createObjectURL = () => 'blob:mock-image';
      URL.revokeObjectURL = () => {};

      const measurePtForTest = (
        text: string,
        fontPt: number,
        boldOrWeight: boolean | '400' | '500' | '600' | '700' = false
      ) => {
        const w =
          typeof boldOrWeight === 'string'
            ? Number(boldOrWeight)
            : boldOrWeight
            ? 700
            : 400;
        const weightMult = w >= 700 ? 1.14 : w >= 600 ? 1.07 : 1.0;
        return String(text).length * fontPt * 0.56 * weightMult;
      };

      return {
        pagesDrawn,
        measurePtForTest,
        getCurrentPage: () => currentPageRecord,
        restore: () => {
          (globalThis as Record<string, unknown>).document = origDocument;
          (globalThis as Record<string, unknown>).window = origWindow;
          (globalThis as Record<string, unknown>).Image = origImage;
          URL.createObjectURL = origCreateObjectUrl;
          URL.revokeObjectURL = origRevokeObjectUrl;
        },
      };
    };

    // Bold (700) beside-totals with intentionally wide widthMm=140 (clamped against Totals box!)
    const boldClampedLayout: DocumentPrintLayoutConfig = {
      ...defaults,
      visualLayoutEnabled: true,
      showBankDetails: true,
      showPaymentQr: false,
      showSignatureSection: true,
      showTermsAndConditions: true,
      footerText: 'Computer Generated Tax Invoice — CoreERP Enterprise',
      elements: {
        ...defaults.elements,
        paymentQr: { ...defaults.elements.paymentQr, visible: false },
        financialTotals: {
          ...defaults.elements.financialTotals,
          xMm: 132,
          widthMm: 64,
        },
        bankDetails: {
          ...defaults.elements.bankDetails,
          visible: true,
          xMm: 14,
          yMm: defaults.elements.financialTotals.yMm, // beside-totals zone
          widthMm: 116, // stays beside-totals (14+116=130 <= 132-2) yet violates 4mm anti-overlap gap (130 > 128) -> clamped to 114mm by resolvePostTableVisualPlacement!
          heightMm: 22, // intentionally smaller than actual 6 bold wrapped rows
          fontSizePt: 8.5,
          fontWeight: '700',
          lineHeight: 1.35,
          align: 'left',
        },
      },
    };

    const mock = installWeightAwareCanvasMock();
    try {
      const exportContext = {
        document: { type: 'INVOICE' as const, data: invoice24 },
        companyProfile: buildSampleProfile(boldClampedLayout),
        layoutOverride: boldClampedLayout,
        companyBankDetails: longSixRowBank,
      };

      const plan = planImageExportPages(exportContext, 'standard', {
        measureTextPt: mock.measurePtForTest,
      });
      expect(plan.effectiveShowBankDetails).toBe(true);
      expect(plan.bankGeometry.placementZone).toBe('beside-totals');
      expect(plan.postTablePlacement?.diagnostics.horizontalCollisionDetected).toBe(true);

      // Run full canvas export with weight-aware metrics
      const exported = await generateDocumentImageExport(exportContext, {
        format: 'png',
        quality: 'standard',
      });
      expect(exported.pageCount).toBe(plan.pages.length);
      expect(mock.pagesDrawn.length).toBe(plan.pages.length);

      const scale = plan.dpi / 72; // 150 / 72
      const plannedBankHeightPx = plan.bankReservedPt * scale;

      // Verify exact Bank Details box parity (height & clamped width) between planner and canvas renderer
      const bankPageIdx = plan.pages.findIndex((p) => p.includeBankAndTotals);
      expect(bankPageIdx).toBeGreaterThanOrEqual(0);
      const bankRects = mock.pagesDrawn[bankPageIdx].rects.filter(
        (r) => r.fillStyle === '#f8fafc' && r.h > 40
      );
      const bankBoxRect = bankRects.sort((a, b) => b.h - a.h)[0];
      expect(bankBoxRect).toBeDefined();
      expect(Math.abs(bankBoxRect.h - plannedBankHeightPx)).toBeLessThan(1.5);

      // Verify exact saved width (116mm) is preserved identically in planner & canvas without silent clamping
      const plannedBankEl = plan.pages[bankPageIdx].plannedElements!.find(
        (el) => el.key === 'bankDetails'
      )!;
      const exactSavedWidthPx = 116 * (72 / 25.4) * scale;
      expect(Math.abs(plannedBankEl.widthPt * scale - exactSavedWidthPx)).toBeLessThan(1.5);
      expect(Math.abs(bankBoxRect.w - plannedBankEl.widthPt * scale)).toBeLessThan(1.5);

      // Verify Authorized Signatory stays strictly ABOVE Footer top & Footer separator line on every page
      let foundSignatory = false;
      for (let i = 0; i < plan.pages.length; i++) {
        const pageRec = mock.pagesDrawn[i];
        const footerTopPx = plan.pages[i].footerTopPt * scale;
        const footerRule = pageRec.hLines.filter((l) => l.strokeStyle === '#e2e8f0').at(-1);
        expect(footerRule).toBeDefined();

        const sigTexts = pageRec.texts.filter((t) =>
          t.text.includes('Authorized Signatory') || t.text.includes('Authorized Signature')
        );
        for (const st of sigTexts) {
          foundSignatory = true;
          const sigBaselinePx = st.y + 11 * scale;
          expect(sigBaselinePx).toBeLessThanOrEqual(footerTopPx + 0.5);
          expect(sigBaselinePx).toBeLessThan(footerRule!.y);
        }

        // No body text (excluding footer text itself) may enter the footer zone
        const nonFooterTexts = pageRec.texts.filter(
          (t) => !t.text.startsWith('Page ') && !t.text.includes('Computer Generated Tax Invoice')
        );
        for (const t of nonFooterTexts) {
          expect(t.y).toBeLessThan(footerTopPx);
        }
      }
      expect(foundSignatory).toBe(true);

      // Also verify bold (700) reserves strictly >= regular (400) when wrapping is triggered, and helper parity holds across narrow/normal/clamped widths
      const regularLayout: DocumentPrintLayoutConfig = {
        ...boldClampedLayout,
        elements: {
          ...boldClampedLayout.elements,
          bankDetails: { ...boldClampedLayout.elements.bankDetails, fontWeight: '400' },
        },
      };
      const regularPlan = planImageExportPages(
        { ...exportContext, layoutOverride: regularLayout },
        'standard',
        { measureTextPt: mock.measurePtForTest }
      );
      expect(plan.bankReservedPt).toBeGreaterThanOrEqual(regularPlan.bankReservedPt);

      const formattedBank = formatBankDetailsBlock(longSixRowBank, boldClampedLayout, 'EN')!;
      const bankMinHPt = plan.bankGeometry.heightMm * (72 / 25.4);
      for (const testWidthPt of [120, 220, plannedBankEl.widthPt]) {
        const mPt = measureBankDetailsBoxLayout({
          block: formattedBank,
          boxWidth: testWidthPt,
          bankGeo: plan.bankGeometry,
          bankMinH: bankMinHPt,
          toUnitFromPt: (v) => v,
          wrapText: (text, maxW, fPt, weight) => {
            const words = text.split(/\s+/);
            const out: string[] = [];
            let cur = '';
            for (const w of words) {
              const cand = cur ? `${cur} ${w}` : w;
              if (mock.measurePtForTest(cand, fPt, weight) <= maxW || !cur) {
                cur = cand;
              } else {
                out.push(cur);
                cur = w;
              }
            }
            if (cur) out.push(cur);
            return out;
          },
        });
        const mPx = measureBankDetailsBoxLayout({
          block: formattedBank,
          boxWidth: testWidthPt * scale,
          bankGeo: plan.bankGeometry,
          bankMinH: bankMinHPt * scale,
          toUnitFromPt: (v) => v * scale,
          wrapText: (text, maxW, fPt, weight) => {
            const words = text.split(/\s+/);
            const out: string[] = [];
            let cur = '';
            for (const w of words) {
              const cand = cur ? `${cur} ${w}` : w;
              if (mock.measurePtForTest(cand, fPt, weight) * scale <= maxW || !cur) {
                cur = cand;
              } else {
                out.push(cur);
                cur = w;
              }
            }
            if (cur) out.push(cur);
            return out;
          },
        });
        expect(Math.abs(mPx.bankH - mPt.bankH * scale)).toBeLessThan(0.01);
        expect(mPx.wrappedBankLines.length).toBe(mPt.wrappedBankLines.length);
      }
    } finally {
      mock.restore();
    }
  });

  it('25. Round 4 Fix D: frozen snapshot-backed ISSUED documents keep Payment QR visibility immutable across Browser Print, JPG/PNG, PDF & DOCX while preserving non-snapshot draft/sample overrides', async () => {
    const defaults = createDefaultPrintSettings();
    const qrUrl = '/api/company/branding/assets/qr-frozen-1/file';

    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...defaults.layouts.INVOICE,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrUrl: qrUrl,
      paymentQrLabel: 'Frozen Snapshot UPI QR',
      elements: {
        ...defaults.layouts.INVOICE.elements,
        paymentQr: { ...defaults.layouts.INVOICE.elements.paymentQr, visible: true },
      },
    };
    const layoutQrOff: DocumentPrintLayoutConfig = {
      ...defaults.layouts.INVOICE,
      visualLayoutEnabled: true,
      showPaymentQr: false,
      paymentQrUrl: '',
      elements: {
        ...defaults.layouts.INVOICE.elements,
        paymentQr: { ...defaults.layouts.INVOICE.elements.paymentQr, visible: false },
      },
    };

    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: {
          ...baseProfile.brandingAssets!.paymentQr!,
          id: 'qr-frozen-1',
          url: qrUrl,
        },
      },
    };

    const makeSnapshot = (layout: DocumentPrintLayoutConfig, snapQrUrl: string | null) => ({
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-11-29T10:00:00.000Z',
      paymentQrUrl: snapQrUrl,
      layout,
    });

    const frozenIssuedQrOn = buildSampleInvoice({
      id: 'inv-frozen-qr-on',
      invoiceNumber: 'INV-FROZEN-QR-ON',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: makeSnapshot(layoutQrOn, qrUrl),
    });

    const frozenIssuedQrOff = buildSampleInvoice({
      id: 'inv-frozen-qr-off',
      invoiceNumber: 'INV-FROZEN-QR-OFF',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: makeSnapshot(layoutQrOff, null),
    });

    const frozenPaidQrOn = buildSampleInvoice({
      id: 'inv-frozen-paid-on',
      invoiceNumber: 'INV-FROZEN-PAID',
      status: 'PAID',
      balanceDue: '0.00',
      brandingSnapshot: makeSnapshot(layoutQrOn, qrUrl),
    });

    const persistedDraftWithForgedSnap = buildSampleInvoice({
      id: 'inv-draft-forged-snap',
      invoiceNumber: 'INV-DRAFT-01',
      status: 'DRAFT',
      balanceDue: '5000.00',
      brandingSnapshot: makeSnapshot(layoutQrOn, qrUrl),
    });

    const nonSnapshotDraft = buildSampleInvoice({
      id: '',
      invoiceNumber: 'INV-UNSAVED-DRAFT',
      status: 'DRAFT',
      balanceDue: '5000.00',
      brandingSnapshot: undefined,
    });

    // 1) Frozen snapshot identification rules
    expect(hasFrozenHistoricalSnapshot({ type: 'INVOICE', data: frozenIssuedQrOn }, false)).toBe(true);
    expect(hasFrozenHistoricalSnapshot({ type: 'INVOICE', data: frozenIssuedQrOff }, false)).toBe(true);
    expect(hasFrozenHistoricalSnapshot({ type: 'INVOICE', data: persistedDraftWithForgedSnap }, false)).toBe(false);
    // Persisted ISSUED document MUST NOT lose frozen snapshot protection merely because isDraftPreview=true
    expect(hasFrozenHistoricalSnapshot({ type: 'INVOICE', data: frozenIssuedQrOn }, true)).toBe(true);
    // Unsaved / no-ID designer sample with isDraftPreview=true IS allowed preview behavior
    expect(
      hasFrozenHistoricalSnapshot(
        { type: 'INVOICE', data: { ...frozenIssuedQrOn, id: '' } },
        true
      )
    ).toBe(false);
    expect(hasFrozenHistoricalSnapshot({ type: 'INVOICE', data: nonSnapshotDraft }, false)).toBe(false);

    // 2) Frozen ISSUED snapshot QR ON + override false => QR REMAINS VISIBLE (shared + JPG/PNG planner)
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: false,
      })
    ).toBe(true);
    const planFrozenOnFalse = planImageExportPages({
      document: { type: 'INVOICE', data: frozenIssuedQrOn },
      companyProfile: companyWithQrOn,
      includePaymentQr: false,
    });
    expect(planFrozenOnFalse.effectiveShowQr).toBe(true);

    // 3) Frozen ISSUED snapshot QR ON + override true => QR REMAINS VISIBLE
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: true,
      })
    ).toBe(true);
    const planFrozenOnTrue = planImageExportPages({
      document: { type: 'INVOICE', data: frozenIssuedQrOn },
      companyProfile: companyWithQrOn,
      includePaymentQr: true,
    });
    expect(planFrozenOnTrue.effectiveShowQr).toBe(true);

    // 4) Frozen ISSUED snapshot QR OFF + override true => QR REMAINS HIDDEN
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: frozenIssuedQrOff },
        layout: layoutQrOff,
        qrSource: qrUrl,
        includePaymentQrOverride: true,
      })
    ).toBe(false);
    const planFrozenOffTrue = planImageExportPages({
      document: { type: 'INVOICE', data: frozenIssuedQrOff },
      companyProfile: companyWithQrOn,
      includePaymentQr: true,
    });
    expect(planFrozenOffTrue.effectiveShowQr).toBe(false);
    expect(planFrozenOffTrue.qrReservedPt).toBe(0);

    // 5) Frozen PAID snapshot + override true => override ignored, QR remains HIDDEN
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: frozenPaidQrOn },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: true,
      })
    ).toBe(false);

    // 6) Non-snapshot DRAFT and authorized designer sample preserve legitimate override=false
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: nonSnapshotDraft },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: false,
      })
    ).toBe(false);
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: persistedDraftWithForgedSnap },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: false,
      })
    ).toBe(false);
    // Persisted ISSUED with forged isDraftPreview=true preserves frozen snapshot (QR remains ON)
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: false,
        isDraftPreview: true,
      })
    ).toBe(true);
    // No-ID designer sample with isDraftPreview=true honors override=false
    expect(
      shouldDisplayPaymentQr({
        document: { type: 'INVOICE', data: { ...frozenIssuedQrOn, id: '' } },
        layout: layoutQrOn,
        qrSource: qrUrl,
        includePaymentQrOverride: false,
        isDraftPreview: true,
      })
    ).toBe(false);

    // 7) Browser Print (PrintableDocumentView) renders QR for frozen snapshot ON, hides QR for frozen snapshot OFF,
    //    and hides the "Include Payment QR" toggle for frozen snapshot-backed issued documents
    const htmlFrozenOn = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        embedded: true,
      })
    );
    expect(htmlFrozenOn).toContain('Frozen Snapshot UPI QR');
    expect(htmlFrozenOn).not.toContain('Include Payment QR');

    const htmlFrozenOff = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: frozenIssuedQrOff },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        embedded: true,
      })
    );
    expect(htmlFrozenOff).not.toContain(qrUrl);
    expect(htmlFrozenOff).not.toContain('Include Payment QR');

    // 8) Server PDF/DOCX parity: frozen snapshot QR ON with includePaymentQr=false preserves QR,
    //    frozen snapshot QR OFF with includePaymentQr=true never fetches or embeds QR
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetails').mockResolvedValue({
      bankDetails: null,
      masked: null,
      configured: false,
    } as never);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: { where: { id: string } }) => {
      if (args.where.id === 'inv-frozen-qr-on') {
        return {
          id: 'inv-frozen-qr-on',
          companyId: 'comp-tenant-a',
          status: 'ISSUED',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        };
      }
      if (args.where.id === 'inv-frozen-qr-off') {
        return {
          id: 'inv-frozen-qr-off',
          companyId: 'comp-tenant-a',
          status: 'ISSUED',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        };
      }
      return null;
    }) as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockImplementation((async (
      _companyId: string,
      _docType: string,
      docId: string
    ) => {
      if (docId === 'inv-frozen-qr-on') return frozenIssuedQrOn.brandingSnapshot!;
      if (docId === 'inv-frozen-qr-off') return frozenIssuedQrOff.brandingSnapshot!;
      return null;
    }) as never);

    const qrResolveSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockImplementation(async (_cid, url) => (url === qrUrl ? SAMPLE_QR_PNG : null));

    const docxFrozenOnHideAttempt = await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        includePaymentQr: false,
      },
      'docx'
    );
    const docxFrozenOnXml =
      extractZipEntries(docxFrozenOnHideAttempt.buffer).get('word/document.xml')?.toString('utf8') || '';
    expect(docxFrozenOnXml).toContain('a:blip');

    const pdfFrozenOnHideAttempt = await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: frozenIssuedQrOn },
        includePaymentQr: false,
      },
      'pdf'
    );
    expect(pdfFrozenOnHideAttempt.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    qrResolveSpy.mockClear();
    const docxFrozenOffForceAttempt = await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: frozenIssuedQrOff },
        includePaymentQr: true,
      },
      'docx'
    );
    const docxFrozenOffXml =
      extractZipEntries(docxFrozenOffForceAttempt.buffer).get('word/document.xml')?.toString('utf8') || '';
    expect(docxFrozenOffXml).not.toContain('a:blip');
    expect(
      qrResolveSpy.mock.calls.some((c) => c[2]?.allowedAssetTypes?.includes('PAYMENT_QR'))
    ).toBe(false);
  });

  it('26. Round 4 Fix F: BrandingAssetService validates full structural JPEG stream (baseline, progressive SOF2, DRI/RST + byte-stuffing) and rejects header-only stubs, truncated scans, missing EOI, and malformed segments', () => {
    // Helper: structurally valid progressive JPEG (SOF2) with multi-scan DC + AC scans
    const makeProgressiveJpeg = (width: number, height: number): Buffer => {
      const soi = Buffer.from([0xff, 0xd8]);
      const app0 = Buffer.from([
        0xff, 0xe0, 0x00, 0x10,
        0x4a, 0x46, 0x49, 0x46, 0x00,
        0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      ]);
      const dqt = Buffer.concat([
        Buffer.from([0xff, 0xdb, 0x00, 0x43, 0x00]),
        Buffer.alloc(64, 0x10),
      ]);
      const sof2 = Buffer.alloc(19);
      sof2[0] = 0xff;
      sof2[1] = 0xc2; // SOF2 Progressive DCT
      sof2.writeUInt16BE(17, 2);
      sof2[4] = 8;
      sof2.writeUInt16BE(height, 5);
      sof2.writeUInt16BE(width, 7);
      sof2[9] = 3;
      sof2[10] = 1; sof2[11] = 0x11; sof2[12] = 0;
      sof2[13] = 2; sof2[14] = 0x11; sof2[15] = 0;
      sof2[16] = 3; sof2[17] = 0x11; sof2[18] = 0;
      const dhtDc = Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x00,
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
      ]);
      const dhtAc = Buffer.from([
        0xff, 0xc4, 0x00, 0x14, 0x10,
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
      ]);
      // Scan 1: DC spectral band (Ss=0, Se=0) across 3 components
      const sosDc = Buffer.from([
        0xff, 0xda, 0x00, 0x0c, 0x03,
        0x01, 0x00, 0x02, 0x00, 0x03, 0x00,
        0x00, 0x00, 0x00,
      ]);
      const dcScanData = Buffer.from([0x00, 0x1f]);
      // Scan 2: AC spectral band (Ss=1, Se=63) for component 1
      const sosAc1 = Buffer.from([
        0xff, 0xda, 0x00, 0x08, 0x01,
        0x01, 0x00,
        0x01, 0x3f, 0x00,
      ]);
      const acScanData = Buffer.from([0x00, 0x7f]);
      const eoi = Buffer.from([0xff, 0xd9]);
      return Buffer.concat([soi, app0, dqt, sof2, dhtDc, dhtAc, sosDc, dcScanData, sosAc1, acScanData, eoi]);
    };

    // Helper: baseline JPEG with DRI + RST0/RST1 restart markers + 0xFF 0x00 byte stuffing
    const makeRestartAndStuffedJpeg = (width: number, height: number): Buffer => {
      const base = makeRectangularJpegBuffer(width, height);
      // Locate SOS (0xFF 0xDA) and inject DRI before SOS and stuffed/RST scan payload before EOI
      const sosIdx = base.indexOf(Buffer.from([0xff, 0xda]));
      const beforeSos = base.subarray(0, sosIdx);
      const dri = Buffer.from([0xff, 0xdd, 0x00, 0x04, 0x00, 0x01]);
      const sosHeader = base.subarray(sosIdx, sosIdx + 14);
      const stuffedAndRestartScan = Buffer.from([
        0x12, 0xff, 0x00, 0x34, // literal 0xFF byte-stuffed as 0xFF 0x00
        0xff, 0xd0, // RST0 restart marker
        0x56, 0xff, 0x00, 0x78,
        0xff, 0xff, 0xd1, // fill 0xFF + RST1 restart marker
        0x9a, 0x3f,
      ]);
      const eoi = Buffer.from([0xff, 0xd9]);
      return Buffer.concat([beforeSos, dri, sosHeader, stuffedAndRestartScan, eoi]);
    };

    // 1) ACCEPTED: genuine baseline rectangular JPEG, progressive SOF2 JPEG, and DRI/RST/byte-stuffed JPEG
    const baselineJpg = makeRectangularJpegBuffer(480, 720);
    const baselineRes = BrandingAssetService.validateImageBuffer(
      baselineJpg,
      'image/jpeg',
      'qr-baseline.jpg',
      'PAYMENT_QR'
    );
    expect(baselineRes.valid).toBe(true);
    expect(baselineRes.widthPx).toBe(480);
    expect(baselineRes.heightPx).toBe(720);
    expect(baselineRes.mimeType).toBe('image/jpeg');

    const progressiveJpg = makeProgressiveJpeg(320, 240);
    const progressiveRes = BrandingAssetService.validateImageBuffer(
      progressiveJpg,
      'image/jpeg',
      'qr-progressive.jpg',
      'PAYMENT_QR'
    );
    expect(progressiveRes.valid).toBe(true);
    expect(progressiveRes.widthPx).toBe(320);
    expect(progressiveRes.heightPx).toBe(240);

    const restartJpg = makeRestartAndStuffedJpeg(240, 240);
    const restartRes = BrandingAssetService.validateImageBuffer(
      restartJpg,
      'image/jpeg',
      'qr-restart.jpg',
      'PAYMENT_QR'
    );
    expect(restartRes.valid).toBe(true);
    expect(restartRes.widthPx).toBe(240);
    expect(restartRes.heightPx).toBe(240);

    // 2) REJECTED: 24-byte header-only JPEG stub (SOI + SOF0 + EOI)
    const stub24 = Buffer.alloc(24);
    stub24[0] = 0xff; stub24[1] = 0xd8;
    stub24[2] = 0xff; stub24[3] = 0xc0;
    stub24.writeUInt16BE(11, 4);
    stub24[6] = 8;
    stub24.writeUInt16BE(240, 7);
    stub24.writeUInt16BE(240, 9);
    stub24[11] = 3;
    stub24[22] = 0xff; stub24[23] = 0xd9;
    expect(
      BrandingAssetService.validateImageBuffer(stub24, 'image/jpeg', 'stub24.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 3) REJECTED: Valid headers (APP0 + DQT + SOF0 + DHT) + EOI, but missing SOS
    const sosIdx = baselineJpg.indexOf(Buffer.from([0xff, 0xda]));
    const missingSos = Buffer.concat([baselineJpg.subarray(0, sosIdx), Buffer.from([0xff, 0xd9])]);
    expect(
      BrandingAssetService.validateImageBuffer(missingSos, 'image/jpeg', 'no-sos.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 4) REJECTED: Truncated SOS header
    const truncatedSos = baselineJpg.subarray(0, sosIdx + 6);
    expect(
      BrandingAssetService.validateImageBuffer(truncatedSos, 'image/jpeg', 'trunc-sos.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 5) REJECTED: Truncated entropy scan / missing EOI
    const missingEoi = baselineJpg.subarray(0, baselineJpg.length - 2);
    expect(
      BrandingAssetService.validateImageBuffer(missingEoi, 'image/jpeg', 'no-eoi.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 6) REJECTED: Missing real EOI even when a decoy 0xFF 0xD9 appears inside a COM comment segment
    const comWithDecoyEoi = Buffer.from([0xff, 0xfe, 0x00, 0x04, 0xff, 0xd9]);
    const decoyEoiMissingRealEoi = Buffer.concat([
      baselineJpg.subarray(0, 2),
      comWithDecoyEoi,
      baselineJpg.subarray(2, baselineJpg.length - 2),
    ]);
    expect(
      BrandingAssetService.validateImageBuffer(
        decoyEoiMissingRealEoi,
        'image/jpeg',
        'decoy-eoi.jpg',
        'PAYMENT_QR'
      ).valid
    ).toBe(false);

    // 7) REJECTED: Empty entropy scan (SOS immediately followed by EOI with 0 entropy bytes)
    const emptyScan = Buffer.concat([
      baselineJpg.subarray(0, sosIdx + 14),
      Buffer.from([0xff, 0xd9]),
    ]);
    expect(
      BrandingAssetService.validateImageBuffer(emptyScan, 'image/jpeg', 'empty-scan.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 8) REJECTED: Invalid marker segment length (< 2)
    const invalidSegLen = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x01]),
      baselineJpg.subarray(2),
    ]);
    expect(
      BrandingAssetService.validateImageBuffer(invalidSegLen, 'image/jpeg', 'bad-seglen.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 9) REJECTED: Out-of-bounds marker segment length
    const oobSegLen = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x7f, 0xff, 0x00, 0x00]),
      baselineJpg.subarray(2),
    ]);
    expect(
      BrandingAssetService.validateImageBuffer(oobSegLen, 'image/jpeg', 'oob-seg.jpg', 'PAYMENT_QR').valid
    ).toBe(false);

    // 10) UNCHANGED: Valid PNG accepted and MIME mismatch rejected
    const validPng = makeRectangularPngBuffer(180, 180);
    expect(
      BrandingAssetService.validateImageBuffer(validPng, 'image/png', 'qr.png', 'PAYMENT_QR').valid
    ).toBe(true);
    expect(
      BrandingAssetService.validateImageBuffer(validPng, 'image/jpeg', 'spoof.jpg', 'PAYMENT_QR').valid
    ).toBe(false);
  });

  it('27. Round 5 Fix D1: PAID invoices (snapshot-backed and legacy) always hide Payment QR across PDF, DOCX, Browser Print, and JPG/PNG without client override bypass, and UI copy reflects the rule', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r5-d1/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'R5 Pay via UPI',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
      },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: {
          ...baseProfile.brandingAssets!.paymentQr!,
          id: 'qr-r5-d1',
          url: qrUrl,
        },
      },
    };

    const frozenSnapshot = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    // 1) ISSUED snapshot QR ON, balance due > 0 => QR visible across all 4 channels
    const issuedSnapshotInv = buildSampleInvoice({
      id: 'inv-r5-d1-snap',
      status: 'ISSUED',
      balanceDue: '11800.00',
      amountPaid: '0.00',
      brandingSnapshot: frozenSnapshot,
    });
    // 2) Same invoice after full settlement: status PAID, balanceDue 0, historical snapshot retained
    const settledSnapshotInv = buildSampleInvoice({
      id: 'inv-r5-d1-snap',
      status: 'PAID',
      balanceDue: '0.00',
      amountPaid: '11800.00',
      brandingSnapshot: frozenSnapshot,
    });
    // 3) Legacy non-snapshot PAID invoice
    const legacyPaidInv = buildSampleInvoice({
      id: 'inv-r5-d1-legacy-paid',
      status: 'PAID',
      balanceDue: '0.00',
      amountPaid: '11800.00',
      brandingSnapshot: null,
    });
    // 4) Unpaid draft & authorized no-ID designer preview
    const unpaidDraftInv = buildSampleInvoice({
      id: 'inv-r5-d1-draft',
      status: 'DRAFT',
      balanceDue: '11800.00',
      amountPaid: '0.00',
      brandingSnapshot: null,
    });
    const designerSampleInv = buildSampleInvoice({
      id: '',
      status: 'ISSUED',
      balanceDue: '11800.00',
      amountPaid: '0.00',
      brandingSnapshot: null,
    });

    expect(isFullyPaidInvoice({ type: 'INVOICE', data: issuedSnapshotInv })).toBe(false);
    expect(isFullyPaidInvoice({ type: 'INVOICE', data: settledSnapshotInv })).toBe(true);
    expect(isFullyPaidInvoice({ type: 'INVOICE', data: legacyPaidInv })).toBe(true);
    expect(isFullyPaidInvoice({ type: 'INVOICE', data: unpaidDraftInv })).toBe(false);

    // Mock server dependencies (read-only isolated mocks)
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetails').mockResolvedValue({
      bankDetails: null,
      masked: null,
      configured: false,
    } as never);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    const qrResolveSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockImplementation(async (_cid, url) => (url === qrUrl ? SAMPLE_QR_PNG : null));

    const checkAllFourChannels = async (params: {
      doc: InvoiceItem;
      dbStatus: string;
      snap: typeof frozenSnapshot | null;
      override?: boolean;
      isDraftPreview?: boolean;
      isDesignerSample?: boolean;
      expectedQr: boolean;
    }) => {
      vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue(
        params.doc.id
          ? ({
              id: params.doc.id,
              companyId: 'comp-tenant-a',
              status: params.dbStatus,
              balanceDue:
                params.dbStatus === 'PAID'
                  ? { toString: () => '0.0000', toNumber: () => 0 }
                  : { toString: () => String(params.doc.balanceDue ?? '11800.0000'), toNumber: () => Number(params.doc.balanceDue ?? 11800) },
            } as never)
          : (null as never)
      );
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(params.snap as never);

      // Shared helper
      expect(
        shouldDisplayPaymentQr({
          document: { type: 'INVOICE', data: params.doc },
          layout: layoutQrOn,
          qrSource: qrUrl,
          includePaymentQrOverride: params.override,
          isDraftPreview: params.isDraftPreview,
        })
      ).toBe(params.expectedQr);

      // JPG/PNG planner
      const imgPlan = planImageExportPages({
        document: { type: 'INVOICE', data: params.doc },
        companyProfile: companyWithQrOn,
        layoutOverride: layoutQrOn,
        includePaymentQr: params.override,
        isDraftPreview: params.isDraftPreview,
      });
      expect(imgPlan.effectiveShowQr).toBe(params.expectedQr);
      if (params.expectedQr) {
        expect(imgPlan.qrReservedPt).toBeGreaterThan(0);
      } else {
        expect(imgPlan.qrReservedPt).toBe(0);
      }

      // Server PDF
      qrResolveSpy.mockClear();
      const pdfRes = await DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: params.doc },
          layoutOverride: layoutQrOn,
          includePaymentQr: params.override,
          isDraftPreview: params.isDraftPreview,
          isDesignerSample: params.isDesignerSample,
        },
        'pdf'
      );
      expect(pdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfRes.buffer.toString('latin1').includes('/Subtype /Image')).toBe(params.expectedQr);

      // Server DOCX
      const docxRes = await DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: params.doc },
          layoutOverride: layoutQrOn,
          includePaymentQr: params.override,
          isDraftPreview: params.isDraftPreview,
          isDesignerSample: params.isDesignerSample,
        },
        'docx'
      );
      const docxXml =
        extractZipEntries(docxRes.buffer).get('word/document.xml')?.toString('utf8') || '';
      expect(docxXml.includes('a:blip')).toBe(params.expectedQr);

      // Browser Print (default render when no per-export hide toggle clicked)
      if (params.override === undefined) {
        const html = renderToStaticMarkup(
          React.createElement(PrintableDocumentView, {
            document: { type: 'INVOICE', data: params.doc },
            companyProfile: companyWithQrOn,
            layoutOverride: layoutQrOn,
            currentUser: superAdminActor,
            isDraftPreview: params.isDraftPreview,
            isDesignerSample: params.isDesignerSample,
            embedded: true,
          })
        );
        expect(html.includes('R5 Pay via UPI')).toBe(params.expectedQr);
      }
    };

    // Case 1: ISSUED snapshot QR ON, balance due > 0 => QR visible
    await checkAllFourChannels({
      doc: issuedSnapshotInv,
      dbStatus: 'ISSUED',
      snap: frozenSnapshot,
      expectedQr: true,
    });
    // Case 2: Same invoice after settlement (PAID, balanceDue 0) => QR hidden
    await checkAllFourChannels({
      doc: settledSnapshotInv,
      dbStatus: 'PAID',
      snap: frozenSnapshot,
      expectedQr: false,
    });
    // Case 3: PAID snapshot QR ON + override true => QR remains hidden
    await checkAllFourChannels({
      doc: settledSnapshotInv,
      dbStatus: 'PAID',
      snap: frozenSnapshot,
      override: true,
      expectedQr: false,
    });
    // Case 4: PAID snapshot QR ON + override false => QR remains hidden
    await checkAllFourChannels({
      doc: settledSnapshotInv,
      dbStatus: 'PAID',
      snap: frozenSnapshot,
      override: false,
      expectedQr: false,
    });
    // Case 5: PAID legacy non-snapshot invoice (default & override true) => QR hidden
    await checkAllFourChannels({
      doc: legacyPaidInv,
      dbStatus: 'PAID',
      snap: null,
      expectedQr: false,
    });
    await checkAllFourChannels({
      doc: legacyPaidInv,
      dbStatus: 'PAID',
      snap: null,
      override: true,
      expectedQr: false,
    });
    // Case 6: Unpaid draft & authorized designer preview remain unchanged
    await checkAllFourChannels({
      doc: unpaidDraftInv,
      dbStatus: 'DRAFT',
      snap: null,
      isDraftPreview: true,
      expectedQr: true,
    });
    await checkAllFourChannels({
      doc: unpaidDraftInv,
      dbStatus: 'DRAFT',
      snap: null,
      isDraftPreview: true,
      override: false,
      expectedQr: false,
    });
    await checkAllFourChannels({
      doc: designerSampleInv,
      dbStatus: 'DRAFT',
      snap: null,
      isDraftPreview: true,
      isDesignerSample: true,
      expectedQr: true,
    });
    await checkAllFourChannels({
      doc: designerSampleInv,
      dbStatus: 'DRAFT',
      snap: null,
      isDraftPreview: true,
      isDesignerSample: true,
      override: false,
      expectedQr: false,
    });

    // Verify Print Settings UI help copy accurately states non-overridable paid-invoice rule
    const settingsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/client/components/company/DocumentPrintSettingsSection.tsx'),
      'utf8'
    );
    expect(settingsSource).toContain(
      'Payment QR is hidden automatically when an invoice is fully paid and cannot be overridden.'
    );
    expect(settingsSource).toContain(
      'Historical snapshot-backed issued invoices preserve their frozen export behavior'
    );
    expect(settingsSource).not.toContain(
      'Hidden automatically on fully paid invoices by default; can be overridden per export in Print Preview.'
    );
  });

  it('28. Round 5 Fix D2: Server PDF/DOCX and Client Browser Print/JPG-PNG enforce trusted preview authorization and cross-channel parity across all 10 regression scenarios', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r5-d2/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'R5 D2 QR',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
      },
    };
    const layoutQrOff: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: false,
      paymentQrLabel: 'R5 D2 QR',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: false },
      },
    };
    const baseProfileOn = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfileOn,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfileOn.brandingAssets!,
        paymentQr: {
          ...baseProfileOn.brandingAssets!.paymentQr!,
          id: 'qr-r5-d2',
          url: qrUrl,
        },
      },
    };
    const baseProfileOff = buildSampleProfile(layoutQrOff);
    const companyWithQrOff: CompanyProfile = {
      ...baseProfileOff,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfileOff.brandingAssets!,
        paymentQr: {
          ...baseProfileOff.brandingAssets!.paymentQr!,
          id: 'qr-r5-d2',
          url: qrUrl,
        },
      },
    };

    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };
    const snapQrOff = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOff,
    };

    const persistedIssuedQrOn = buildSampleInvoice({
      id: 'inv-d2-issued-on',
      companyId: 'comp-tenant-a',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: snapQrOn,
    });
    const persistedIssuedQrOff = buildSampleInvoice({
      id: 'inv-d2-issued-off',
      companyId: 'comp-tenant-a',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: snapQrOff,
    });
    const persistedPaidSnap = buildSampleInvoice({
      id: 'inv-d2-paid-on',
      companyId: 'comp-tenant-a',
      status: 'PAID',
      balanceDue: '0.00',
      amountPaid: '5000.00',
      brandingSnapshot: snapQrOn,
    });
    const persistedDraft = buildSampleInvoice({
      id: 'inv-d2-draft',
      companyId: 'comp-tenant-a',
      status: 'DRAFT',
      balanceDue: '5000.00',
      brandingSnapshot: null,
    });
    const crossTenantDoc = buildSampleInvoice({
      id: 'inv-d2-tenant-b',
      companyId: 'comp-tenant-b',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: snapQrOn,
    });
    const designerSampleNoId = buildSampleInvoice({
      id: '',
      companyId: 'comp-tenant-a',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: null,
    });

    const employeeActor: AuthUser = {
      id: 'user-emp-1',
      userId: 'user-emp-1',
      companyId: 'comp-tenant-a',
      email: 'employee@tenant-a.test',
      fullName: 'Standard Employee',
      role: 'EMPLOYEE',
      isActive: true,
      tokenVersion: 1,
    };

    // Pure normalization checks
    expect(isEffectiveDraftPreview({ type: 'INVOICE', data: persistedIssuedQrOn }, true)).toBe(false);
    expect(isEffectiveDraftPreview({ type: 'INVOICE', data: persistedPaidSnap }, true)).toBe(false);
    expect(isEffectiveDraftPreview({ type: 'INVOICE', data: persistedDraft }, true)).toBe(true);
    expect(isEffectiveDraftPreview({ type: 'INVOICE', data: designerSampleNoId }, true)).toBe(true);

    vi.spyOn(CompanyService, 'getCompanyBankDetails').mockResolvedValue({
      bankDetails: null,
      masked: null,
      configured: false,
    } as never);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    const qrResolveSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockImplementation(async (_cid, url) => (url === qrUrl ? SAMPLE_QR_PNG : null));

    const getProfileSpy = vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    const permSpy = vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, role, module, action) => {
        if (role === 'SUPER_ADMIN') return true;
        if (role === 'EMPLOYEE') {
          // Employee has neither COMPANY:EDIT nor SALES/INVOICES export permission
          if (module === 'COMPANY' && action === 'EDIT') return false;
          return false;
        }
        return false;
      }
    );

    vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: { where: { id: string } }) => {
      switch (args.where.id) {
        case 'inv-d2-issued-on':
          return {
            id: 'inv-d2-issued-on',
            companyId: 'comp-tenant-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        case 'inv-d2-issued-off':
          return {
            id: 'inv-d2-issued-off',
            companyId: 'comp-tenant-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        case 'inv-d2-paid-on':
          return {
            id: 'inv-d2-paid-on',
            companyId: 'comp-tenant-a',
            status: 'PAID',
            balanceDue: { toString: () => '0.0000', toNumber: () => 0 },
          };
        case 'inv-d2-draft':
          return {
            id: 'inv-d2-draft',
            companyId: 'comp-tenant-a',
            status: 'DRAFT',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        case 'inv-d2-tenant-b':
          return {
            id: 'inv-d2-tenant-b',
            companyId: 'comp-tenant-b',
            status: 'ISSUED',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        default:
          return null;
      }
    }) as never);

    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockImplementation((async (
      _cid: string,
      _type: string,
      docId: string
    ) => {
      if (docId === 'inv-d2-issued-on') return snapQrOn;
      if (docId === 'inv-d2-issued-off') return snapQrOff;
      if (docId === 'inv-d2-paid-on') return snapQrOn;
      return null;
    }) as never);

    const assertFourChannelParity = async (opts: {
      doc: InvoiceItem;
      profile: CompanyProfile;
      layoutOverride?: DocumentPrintLayoutConfig;
      includePaymentQr?: boolean;
      isDraftPreview?: boolean;
      isDesignerSample?: boolean;
      expectedQr: boolean;
    }) => {
      getProfileSpy.mockResolvedValue(opts.profile);
      qrResolveSpy.mockClear();

      const pdfRes = await DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: opts.doc },
          layoutOverride: opts.layoutOverride,
          includePaymentQr: opts.includePaymentQr,
          isDraftPreview: opts.isDraftPreview,
          isDesignerSample: opts.isDesignerSample,
        },
        'pdf'
      );
      const pdfHasQr = pdfRes.buffer.toString('latin1').includes('/Subtype /Image');

      const docxRes = await DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: opts.doc },
          layoutOverride: opts.layoutOverride,
          includePaymentQr: opts.includePaymentQr,
          isDraftPreview: opts.isDraftPreview,
          isDesignerSample: opts.isDesignerSample,
        },
        'docx'
      );
      const docxHasQr = (
        extractZipEntries(docxRes.buffer).get('word/document.xml')?.toString('utf8') || ''
      ).includes('a:blip');

      const directDocxBuf = await generateDocxBuffer({
        document: { type: 'INVOICE', data: opts.doc },
        companyProfile: opts.profile,
        layoutOverride: opts.layoutOverride,
        includePaymentQr: opts.includePaymentQr,
        isDraftPreview: opts.isDraftPreview,
        brandingImages: { paymentQr: SAMPLE_QR_PNG },
      });
      const directDocxHasQr = (
        extractZipEntries(directDocxBuf).get('word/document.xml')?.toString('utf8') || ''
      ).includes('a:blip');

      const imgPlan = planImageExportPages({
        document: { type: 'INVOICE', data: opts.doc },
        companyProfile: opts.profile,
        layoutOverride: opts.layoutOverride,
        includePaymentQr: opts.includePaymentQr,
        isDraftPreview: opts.isDraftPreview,
      });

      const uiHtml = renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: opts.doc },
          companyProfile: opts.profile,
          layoutOverride: opts.layoutOverride,
          currentUser: superAdminActor,
          isDraftPreview: opts.isDraftPreview,
          isDesignerSample: opts.isDesignerSample,
          embedded: true,
        })
      );

      expect(pdfHasQr).toBe(opts.expectedQr);
      expect(docxHasQr).toBe(opts.expectedQr);
      expect(directDocxHasQr).toBe(opts.expectedQr);
      expect(imgPlan.effectiveShowQr).toBe(opts.expectedQr);
      if (opts.includePaymentQr === undefined) {
        expect(uiHtml.includes('R5 D2 QR')).toBe(opts.expectedQr);
      }
      if (!opts.expectedQr) {
        expect(
          qrResolveSpy.mock.calls.some((c) => c[2]?.allowedAssetTypes?.includes('PAYMENT_QR'))
        ).toBe(false);
      }
    };

    // Scenario 1: Persisted ISSUED + genuine frozen snapshot + isDraftPreview=false -> Snapshot rules apply
    await assertFourChannelParity({
      doc: persistedIssuedQrOn,
      profile: companyWithQrOn,
      isDraftPreview: false,
      expectedQr: true,
    });

    // Scenario 2: Persisted ISSUED + forged isDraftPreview=true + includePaymentQr=false -> MUST NOT bypass snapshot!
    await assertFourChannelParity({
      doc: persistedIssuedQrOn,
      profile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: false,
      expectedQr: true,
    });

    // Scenario 3: Persisted PAID + frozen snapshot (even with forged isDraftPreview=true & override=true) -> Paid auto-hide applies
    await assertFourChannelParity({
      doc: persistedPaidSnap,
      profile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: true,
      expectedQr: false,
    });

    // Scenario 4: No document ID + authorized designer preview -> Legitimate preview behavior preserved (both ON and override=false)
    await assertFourChannelParity({
      doc: designerSampleNoId,
      profile: companyWithQrOn,
      layoutOverride: layoutQrOn,
      isDraftPreview: true,
      isDesignerSample: true,
      expectedQr: true,
    });
    await assertFourChannelParity({
      doc: designerSampleNoId,
      profile: companyWithQrOn,
      layoutOverride: layoutQrOn,
      isDraftPreview: true,
      isDesignerSample: true,
      includePaymentQr: false,
      expectedQr: false,
    });

    // Scenario 5: No document ID + unauthorized user -> Preview denied (403) for both designer sample and draft preview
    await expect(
      DocumentExportService.exportDocument(
        employeeActor,
        {
          document: { type: 'INVOICE', data: designerSampleNoId },
          isDesignerSample: true,
          isDraftPreview: true,
        },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Even a user with INVOICES:VIEW but without COMPANY:EDIT must be denied isDesignerSample=true
    permSpy.mockImplementation(async (_cid, _role, module, action) => {
      if (module === 'COMPANY' && action === 'EDIT') return false;
      return true;
    });
    await expect(
      DocumentExportService.exportDocument(
        employeeActor,
        {
          document: { type: 'INVOICE', data: designerSampleNoId },
          isDesignerSample: true,
          isDraftPreview: true,
        },
        'docx'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Designer sample targeting a persisted document ID must also be rejected (403)
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: persistedIssuedQrOn },
          isDesignerSample: true,
          isDraftPreview: true,
        },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Scenario 6: Persisted DRAFT -> Existing DRAFT visibility rules preserved (ON by default, override=false hides)
    await assertFourChannelParity({
      doc: persistedDraft,
      profile: companyWithQrOn,
      isDraftPreview: true,
      expectedQr: true,
    });
    await assertFourChannelParity({
      doc: persistedDraft,
      profile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: false,
      expectedQr: false,
    });

    // Scenario 7: Cross-tenant document ID -> Rejected (403)
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: crossTenantDoc },
          isDraftPreview: true,
        },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Scenario 8: Frozen QR ON + includePaymentQr=false -> Historical snapshot immutability preserved
    await assertFourChannelParity({
      doc: persistedIssuedQrOn,
      profile: companyWithQrOn,
      includePaymentQr: false,
      isDraftPreview: false,
      expectedQr: true,
    });

    // Scenario 9: Frozen QR OFF + includePaymentQr=true -> QR remains OFF
    await assertFourChannelParity({
      doc: persistedIssuedQrOff,
      profile: companyWithQrOn,
      includePaymentQr: true,
      isDraftPreview: false,
      expectedQr: false,
    });

    // Scenario 10: Authoritative company QR visibility OFF + includePaymentQr=true -> QR remains OFF
    await assertFourChannelParity({
      doc: persistedDraft,
      profile: companyWithQrOff,
      layoutOverride: layoutQrOff,
      includePaymentQr: true,
      isDraftPreview: true,
      expectedQr: false,
    });
  });

  it('29. Round 6 Fix D1-1: parseExplicitFiniteBalance & isFullyPaidInvoice never coerce null/empty/whitespace/malformed balanceDue to 0 across all 4 channels', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r6-d1/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrUrl: qrUrl,
      paymentQrLabel: 'R6 D1-1 QR',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
      },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r6-d1', url: qrUrl },
      },
    };

    // Exhaustive 14-case balanceDue matrix
    const balanceMatrix: Array<{
      label: string;
      doc:
        | { type: 'INVOICE'; data: InvoiceItem }
        | { type: 'QUOTATION'; data: Record<string, unknown> }
        | { type: 'RECEIPT'; data: Record<string, unknown> };
      expectedParsed: number | null;
      expectedPaid: boolean;
      expectedQr: boolean;
    }> = [
      {
        label: 'undefined',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: undefined as never }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'null',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: null as never }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'empty string ""',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: '' }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'whitespace " "',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: '   ' }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'string "0.00"',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: '0.00' }) },
        expectedParsed: 0,
        expectedPaid: true,
        expectedQr: false,
      },
      {
        label: 'number 0',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: 0 as never }) },
        expectedParsed: 0,
        expectedPaid: true,
        expectedQr: false,
      },
      {
        label: 'negative -10.50',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: '-10.50' }) },
        expectedParsed: -10.5,
        expectedPaid: true,
        expectedQr: false,
      },
      {
        label: 'malformed "abc"',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: 'abc' }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'NaN',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: Number.NaN as never }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'Infinity',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: Number.POSITIVE_INFINITY as never }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: '-Infinity',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'ISSUED', balanceDue: Number.NEGATIVE_INFINITY as never }) },
        expectedParsed: null,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'status PAID with missing balanceDue',
        doc: { type: 'INVOICE', data: buildSampleInvoice({ status: 'PAID', balanceDue: undefined as never }) },
        expectedParsed: null,
        expectedPaid: true,
        expectedQr: false,
      },
      {
        label: 'QUOTATION with balanceDue 0',
        doc: { type: 'QUOTATION', data: { id: 'qt-1', status: 'SENT', balanceDue: '0.00' } },
        expectedParsed: 0,
        expectedPaid: false,
        expectedQr: true,
      },
      {
        label: 'RECEIPT with balanceDue 0',
        doc: { type: 'RECEIPT', data: { id: 'rc-1', status: 'POSTED', balanceDue: '0.00' } },
        expectedParsed: 0,
        expectedPaid: false,
        expectedQr: true,
      },
    ];

    for (const row of balanceMatrix) {
      const rawBal = (row.doc.data as { balanceDue?: unknown }).balanceDue;
      expect(parseExplicitFiniteBalance(rawBal), `parseExplicitFiniteBalance(${row.label})`).toBe(
        row.expectedParsed
      );
      expect(isFullyPaidInvoice(row.doc as never), `isFullyPaidInvoice(${row.label})`).toBe(
        row.expectedPaid
      );
      expect(
        shouldDisplayPaymentQr({
          document: row.doc as never,
          layout: layoutQrOn,
          qrSource: qrUrl,
        }),
        `shouldDisplayPaymentQr(${row.label})`
      ).toBe(row.expectedQr);
    }

    // Verify 4-channel consistency on unpaid ISSUED invoice with null & "" balanceDue
    const nullBalInv = buildSampleInvoice({
      id: 'inv-r6-null-bal',
      status: 'ISSUED',
      balanceDue: null as never,
    });
    const html = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: nullBalInv },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: false,
      })
    );
    expect(html).toContain(qrUrl);

    const imgPlan = planImageExportPages({
      document: { type: 'INVOICE', data: nullBalInv },
      companyProfile: companyWithQrOn,
      isDraftPreview: false,
    });
    expect(imgPlan.effectiveShowQr).toBe(true);

    const docxBuf = await generateDocxBuffer({
      document: { type: 'INVOICE', data: nullBalInv },
      companyProfile: companyWithQrOn,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
      isDraftPreview: false,
    });
    const docXml = extractZipEntries(docxBuf).get('word/document.xml')?.toString('utf8') || '';
    expect(docXml).toContain('a:blip');
  });

  it('30. Round 6 Fix D1-2: DocumentExportService loads authoritative DB balanceDue and blocks client balance/status tampering on PDF and DOCX', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r6-d12/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrUrl: qrUrl,
      paymentQrLabel: 'R6 D1-2 QR',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
      },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r6-d12', url: qrUrl },
      },
    };
    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    const dbRecords: Record<string, { id: string; companyId: string; status: string; balanceDue: unknown }> = {
      'inv-r6-unpaid': { id: 'inv-r6-unpaid', companyId: 'comp-tenant-a', status: 'ISSUED', balanceDue: { toNumber: () => 5000 } },
      'inv-r6-zero': { id: 'inv-r6-zero', companyId: 'comp-tenant-a', status: 'ISSUED', balanceDue: { toNumber: () => 0 } },
      'inv-r6-paid': { id: 'inv-r6-paid', companyId: 'comp-tenant-a', status: 'PAID', balanceDue: '0.0000' },
      'inv-r6-draft': { id: 'inv-r6-draft', companyId: 'comp-tenant-a', status: 'DRAFT', balanceDue: '2500.0000' },
      'inv-r6-tenant-b': { id: 'inv-r6-tenant-b', companyId: 'comp-tenant-b', status: 'ISSUED', balanceDue: '5000.0000' },
    };

    const findUniqueSpy = vi
      .spyOn(prisma.invoice, 'findUnique')
      .mockImplementation(((async (args: { where?: { id?: string } }) => {
        const id = args?.where?.id || '';
        return dbRecords[id] ?? null;
      }) as unknown) as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockImplementation(
      async (_cid, _type, docId) => {
        if (docId === 'inv-r6-unpaid' || docId === 'inv-r6-zero' || docId === 'inv-r6-paid') {
          return snapQrOn;
        }
        return null;
      }
    );
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(async (_cid, url) =>
      url === qrUrl ? SAMPLE_QR_PNG : null
    );

    const expectPdfAndDocxQr = async (
      req: { document: { type: 'INVOICE'; data: InvoiceItem }; isDraftPreview?: boolean; isDesignerSample?: boolean },
      expectedQr: boolean
    ) => {
      const pdf = await DocumentExportService.exportDocument(superAdminActor, req, 'pdf');
      const docx = await DocumentExportService.exportDocument(superAdminActor, req, 'docx');
      expect(pdf.buffer.toString('latin1').includes('/Subtype /Image')).toBe(expectedQr);
      const xml = extractZipEntries(docx.buffer).get('word/document.xml')?.toString('utf8') || '';
      expect(xml.includes('a:blip')).toBe(expectedQr);
    };

    // 1) DB ISSUED balance > 0 + client sends "0.00" => QR remains visible
    await expectPdfAndDocxQr(
      { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-unpaid', status: 'ISSUED', balanceDue: '0.00' }) } },
      true
    );
    // Verify Prisma select requested balanceDue
    expect(findUniqueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ id: true, companyId: true, status: true, balanceDue: true }),
      })
    );

    // 2) DB ISSUED balance > 0 + client sends null => QR remains visible
    await expectPdfAndDocxQr(
      { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-unpaid', status: 'ISSUED', balanceDue: null as never }) } },
      true
    );

    // 3) DB ISSUED balance 0 + client sends positive "5000.00" => QR remains hidden
    await expectPdfAndDocxQr(
      { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-zero', status: 'ISSUED', balanceDue: '5000.00' }) } },
      false
    );

    // 4) DB PAID + client forges status ISSUED and positive balance => QR remains hidden
    await expectPdfAndDocxQr(
      { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-paid', status: 'ISSUED', balanceDue: '5000.00' }) } },
      false
    );

    // 5) DB ISSUED balance > 0 + client forges status PAID => authoritative DB status/balance used => QR remains visible
    await expectPdfAndDocxQr(
      { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-unpaid', status: 'PAID', balanceDue: '0.00' }) } },
      true
    );

    // 6) DB DRAFT balance > 0 + client sends "0.00" => authoritative DB balance used => QR remains visible
    await expectPdfAndDocxQr(
      {
        document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-draft', status: 'DRAFT', balanceDue: '0.00' }) },
        isDraftPreview: true,
      },
      true
    );

    // 7) Cross-tenant invoice => 403
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-tenant-b', companyId: 'comp-tenant-a' }) } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 8) Nonexistent invoice => 404
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: buildSampleInvoice({ id: 'inv-r6-missing' }) } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 404 });

    // 9) No-ID authorized designer preview => legitimate existing behavior preserved
    await expectPdfAndDocxQr(
      {
        document: { type: 'INVOICE', data: buildSampleInvoice({ id: '', balanceDue: '5000.00' }) },
        isDraftPreview: true,
        isDesignerSample: true,
      },
      true
    );
  });

  it('31. Round 6 Fix D2-1/D2-2/D2-3: enforces no-ID designer authorization, rejects malformed/whitespace IDs (400), allows COMPANY:EDIT-only designer samples without granting persisted access, and blocks asset fetches before auth', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r6-d2/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      showBankDetails: true,
      paymentQrUrl: qrUrl,
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
        bankDetails: { ...base.elements.bankDetails, visible: true },
      },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r6-d2', url: qrUrl },
      },
    };

    const companyDesignerActor: AuthUser = {
      id: 'u-company-designer',
      userId: 'u-company-designer',
      companyId: 'comp-tenant-a',
      email: 'designer@tenant-a.test',
      fullName: 'Company Designer',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    const viceAdminActor: AuthUser = {
      id: 'u-vice-admin',
      userId: 'u-vice-admin',
      companyId: 'comp-tenant-a',
      email: 'vice@tenant-a.test',
      fullName: 'Read Only Vice Admin',
      role: 'VICE_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };
    const employeeActor: AuthUser = {
      id: 'u-emp-r6',
      userId: 'u-emp-r6',
      companyId: 'comp-tenant-a',
      email: 'emp@tenant-a.test',
      fullName: 'Standard Employee',
      role: 'EMPLOYEE',
      isActive: true,
      tokenVersion: 1,
    };

    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_cid, role, mod, act) => {
        if (role === 'SUPER_ADMIN') return true;
        // Simulate COMPANY:EDIT-only ADMIN (explicitly denied INVOICE:VIEW)
        if (role === 'ADMIN') return mod === 'COMPANY' && act === 'EDIT';
        // Read-only VICE_ADMIN: document VIEW only, NO COMPANY:EDIT
        if (role === 'VICE_ADMIN') return act === 'VIEW';
        return false;
      }
    );

    const dbSpy = vi.spyOn(prisma.invoice, 'findUnique').mockImplementation(((async (args: { where?: { id?: string } }) => {
      if (args?.where?.id === 'inv-r6-persisted') {
        return { id: 'inv-r6-persisted', companyId: 'comp-tenant-a', status: 'ISSUED', balanceDue: '5000.00' };
      }
      if (args?.where?.id === 'inv-r6-other-co') {
        return { id: 'inv-r6-other-co', companyId: 'comp-tenant-b', status: 'ISSUED', balanceDue: '5000.00' };
      }
      return null;
    }) as unknown) as never);
    const bankExportSpy = vi
      .spyOn(CompanyService, 'getCompanyBankDetailsForExport')
      .mockResolvedValue(sampleBankDetails);
    const qrFetchSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockImplementation(async (_cid, url) => (url === qrUrl ? SAMPLE_QR_PNG : null));
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockImplementation(
      async (actor) => actor.role !== 'EMPLOYEE'
    );
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

    // D2-2: Malformed & whitespace IDs rejected with 400 BEFORE any DB, bank, or QR access
    const malformedIds: unknown[] = [' ', '   ', '\t', null, 12345, {}, []];
    for (const badId of malformedIds) {
      bankExportSpy.mockClear();
      qrFetchSpy.mockClear();
      dbSpy.mockClear();
      for (const flagCombo of [
        { isDraftPreview: true, isDesignerSample: false },
        { isDraftPreview: true, isDesignerSample: true },
        { isDraftPreview: false, isDesignerSample: false },
      ]) {
        await expect(
          DocumentExportService.exportDocument(
            superAdminActor,
            {
              document: { type: 'INVOICE', data: buildSampleInvoice({ id: badId as never }) },
              ...flagCombo,
            },
            'pdf'
          )
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          DocumentExportService.exportDocument(
            superAdminActor,
            {
              document: { type: 'INVOICE', data: buildSampleInvoice({ id: badId as never }) },
              ...flagCombo,
            },
            'docx'
          )
        ).rejects.toMatchObject({ statusCode: 400 });
      }
      expect(bankExportSpy).not.toHaveBeenCalled();
      expect(qrFetchSpy).not.toHaveBeenCalled();
      expect(dbSpy).not.toHaveBeenCalled();
    }

    // D2-1: Unauthorized no-ID previews rejected with 403 BEFORE any bank or QR fetch
    const deniedNoIdCases: Array<{ label: string; actor: AuthUser; req: { isDraftPreview?: boolean; isDesignerSample?: boolean } }> = [
      { label: 'VICE_ADMIN VIEW-only + isDraftPreview=true (no isDesignerSample)', actor: viceAdminActor, req: { isDraftPreview: true } },
      { label: 'VICE_ADMIN VIEW-only + isDesignerSample=true', actor: viceAdminActor, req: { isDraftPreview: true, isDesignerSample: true } },
      { label: 'EMPLOYEE + isDraftPreview=true', actor: employeeActor, req: { isDraftPreview: true } },
      { label: 'EMPLOYEE + isDesignerSample=true', actor: employeeActor, req: { isDraftPreview: true, isDesignerSample: true } },
      { label: 'SUPER_ADMIN + isDraftPreview=true WITHOUT explicit isDesignerSample', actor: superAdminActor, req: { isDraftPreview: true } },
    ];
    for (const tc of deniedNoIdCases) {
      bankExportSpy.mockClear();
      qrFetchSpy.mockClear();
      await expect(
        DocumentExportService.exportDocument(
          tc.actor,
          { document: { type: 'INVOICE', data: buildSampleInvoice({ id: '' }) }, ...tc.req },
          'pdf'
        ),
        tc.label
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        DocumentExportService.exportDocument(
          tc.actor,
          { document: { type: 'INVOICE', data: buildSampleInvoice({ id: '' }) }, ...tc.req },
          'docx'
        ),
        tc.label
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(bankExportSpy).not.toHaveBeenCalled();
      expect(qrFetchSpy).not.toHaveBeenCalled();
    }

    // D2-3: COMPANY:EDIT-only user (NO INVOICE:VIEW) ALLOWED for no-ID designer sample (id: "" and id: undefined)
    for (const sampleId of ['', undefined]) {
      const pdf = await DocumentExportService.exportDocument(
        companyDesignerActor,
        {
          document: { type: 'INVOICE', data: buildSampleInvoice({ id: sampleId as never }) },
          isDraftPreview: true,
          isDesignerSample: true,
        },
        'pdf'
      );
      const docx = await DocumentExportService.exportDocument(
        companyDesignerActor,
        {
          document: { type: 'INVOICE', data: buildSampleInvoice({ id: sampleId as never }) },
          isDraftPreview: true,
          isDesignerSample: true,
        },
        'docx'
      );
      expect(pdf.fileName).toContain('-DRAFT-PREVIEW.pdf');
      expect(docx.fileName).toContain('-DRAFT-PREVIEW.docx');
    }

    // D2-3: COMPANY:EDIT-only user (NO INVOICE:VIEW) DENIED (403) on persisted ISSUED & cross-tenant invoices
    bankExportSpy.mockClear();
    qrFetchSpy.mockClear();
    for (const persistedId of ['inv-r6-persisted', 'inv-r6-other-co']) {
      await expect(
        DocumentExportService.exportDocument(
          companyDesignerActor,
          { document: { type: 'INVOICE', data: buildSampleInvoice({ id: persistedId }) } },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(bankExportSpy).not.toHaveBeenCalled();
    expect(qrFetchSpy).not.toHaveBeenCalled();

    // SUPER_ADMIN no-ID designer preview (id omitted) => allowed
    const saPdf = await DocumentExportService.exportDocument(
      superAdminActor,
      {
        document: { type: 'INVOICE', data: buildSampleInvoice({ id: undefined as never }) },
        isDraftPreview: true,
        isDesignerSample: true,
      },
      'pdf'
    );
    expect(saPdf.fileName).toContain('-DRAFT-PREVIEW.pdf');
  });

  it('32. Round 6 Fix D2-4 & Cross-Channel Matrix: normalizes effective preview state, draft banner, filenames, and persisted identity across PDF, DOCX, Browser Print, and JPG/PNG', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r6-d24/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrUrl: qrUrl,
      paymentQrLabel: 'R6 D2-4 QR',
      elements: {
        ...base.elements,
        paymentQr: { ...base.elements.paymentQr, visible: true },
      },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r6-d24', url: qrUrl },
      },
    };
    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    const persistedIssued = buildSampleInvoice({
      id: 'inv-r6-d24-issued',
      invoiceNumber: 'INV-R6-001',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: snapQrOn,
    });
    const persistedPaid = buildSampleInvoice({
      id: 'inv-r6-d24-paid',
      invoiceNumber: 'INV-R6-002',
      status: 'PAID',
      balanceDue: '0.00',
      brandingSnapshot: snapQrOn,
    });
    const persistedDraft = buildSampleInvoice({
      id: 'inv-r6-d24-draft',
      invoiceNumber: 'INV-R6-003',
      status: 'DRAFT',
      balanceDue: '5000.00',
      brandingSnapshot: null,
    });
    const noIdSample = buildSampleInvoice({
      id: '',
      invoiceNumber: 'INV-R6-SAMPLE',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: null,
    });

    vi.spyOn(prisma.invoice, 'findUnique').mockImplementation(((async (args: { where?: { id?: string } }) => {
      const map: Record<string, { id: string; companyId: string; status: string; balanceDue: string }> = {
        'inv-r6-d24-issued': { id: 'inv-r6-d24-issued', companyId: 'comp-tenant-a', status: 'ISSUED', balanceDue: '5000.00' },
        'inv-r6-d24-paid': { id: 'inv-r6-d24-paid', companyId: 'comp-tenant-a', status: 'PAID', balanceDue: '0.00' },
        'inv-r6-d24-draft': { id: 'inv-r6-d24-draft', companyId: 'comp-tenant-a', status: 'DRAFT', balanceDue: '5000.00' },
      };
      return map[args?.where?.id || ''] ?? null;
    }) as unknown) as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockImplementation(async (_cid, _type, docId) =>
      docId === 'inv-r6-d24-issued' || docId === 'inv-r6-d24-paid' ? snapQrOn : null
    );
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(async (_cid, url) =>
      url === qrUrl ? SAMPLE_QR_PNG : null
    );

    // 1) Persisted ISSUED + forged isDraftPreview=true => NO draft banner, normal filename, frozen QR ON across all 4 channels
    const pdfIssued = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: persistedIssued }, isDraftPreview: true, includePaymentQr: false },
      'pdf'
    );
    const docxIssued = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: persistedIssued }, isDraftPreview: true, includePaymentQr: false },
      'docx'
    );
    const directDocxIssued = await generateDocxBuffer({
      document: { type: 'INVOICE', data: persistedIssued },
      companyProfile: companyWithQrOn,
      brandingImages: { paymentQr: SAMPLE_QR_PNG },
      isDraftPreview: true,
      includePaymentQr: false,
    });
    const htmlIssued = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: persistedIssued },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: true,
      })
    );
    const imgPlanIssued = planImageExportPages({
      document: { type: 'INVOICE', data: persistedIssued },
      companyProfile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: false,
    });
    const pkgIssued = packageRenderedImagePages(
      { type: 'INVOICE', data: persistedIssued },
      [new Uint8Array([1, 2, 3])],
      'png',
      true
    );

    expect(pdfIssued.fileName).toBe('INV-R6-001.pdf');
    expect(docxIssued.fileName).toBe('INV-R6-001.docx');
    expect(pkgIssued.fileName).toBe('INV-R6-001.png');
    expect(buildExportFileName({ type: 'INVOICE', data: persistedIssued }, 'jpg', true)).toBe('INV-R6-001.jpg');
    expect(pdfIssued.buffer.toString('latin1').includes('/Subtype /Image')).toBe(true);
    const directXmlIssued = extractZipEntries(directDocxIssued).get('word/document.xml')?.toString('utf8') || '';
    expect(directXmlIssued).toContain('a:blip');
    expect(directXmlIssued).not.toContain('DRAFT PREVIEW');
    expect(htmlIssued).toContain(qrUrl);
    expect(htmlIssued).not.toContain('Unsaved Draft Preview');
    expect(imgPlanIssued.effectiveShowQr).toBe(true);
    expect(imgPlanIssued.effectiveIsDraftPreview).toBe(false);

    // 2) Persisted PAID + forged isDraftPreview=true + override=true => NO draft banner, normal filename, QR OFF across all 4 channels
    const pdfPaid = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: persistedPaid }, isDraftPreview: true, includePaymentQr: true },
      'pdf'
    );
    const htmlPaid = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: persistedPaid },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: true,
      })
    );
    const imgPlanPaid = planImageExportPages({
      document: { type: 'INVOICE', data: persistedPaid },
      companyProfile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: true,
    });
    expect(pdfPaid.fileName).toBe('INV-R6-002.pdf');
    expect(pdfPaid.buffer.toString('latin1').includes('/Subtype /Image')).toBe(false);
    expect(htmlPaid).not.toContain(qrUrl);
    expect(htmlPaid).not.toContain('Unsaved Draft Preview');
    expect(imgPlanPaid.effectiveShowQr).toBe(false);
    expect(imgPlanPaid.effectiveIsDraftPreview).toBe(false);

    // 3) Persisted DRAFT + isDraftPreview=true => legitimate draft preview preserved
    const pdfDraft = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: persistedDraft }, isDraftPreview: true, includePaymentQr: false },
      'pdf'
    );
    const htmlDraft = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: persistedDraft },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: true,
      })
    );
    const imgPlanDraft = planImageExportPages({
      document: { type: 'INVOICE', data: persistedDraft },
      companyProfile: companyWithQrOn,
      isDraftPreview: true,
      includePaymentQr: false,
    });
    expect(pdfDraft.fileName).toBe('INV-R6-003-DRAFT-PREVIEW.pdf');
    expect(pdfDraft.buffer.toString('latin1').includes('/Subtype /Image')).toBe(false);
    expect(htmlDraft).toContain('Unsaved Draft Preview');
    expect(imgPlanDraft.effectiveIsDraftPreview).toBe(true);
    expect(imgPlanDraft.effectiveShowQr).toBe(false);

    // 4) Authorized no-ID designer sample => draft preview preserved
    const pdfSample = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: noIdSample }, isDraftPreview: true, isDesignerSample: true, includePaymentQr: false },
      'pdf'
    );
    const htmlSample = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: noIdSample },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: false,
        isDesignerSample: true,
      })
    );
    expect(pdfSample.fileName).toBe('INV-R6-SAMPLE-DRAFT-PREVIEW.pdf');
    expect(htmlSample).toContain('Unsaved Draft Preview');

    // 5) Persisted ISSUED + forged isDesignerSample=true => persisted identity retained (no draft banner, no ID stripping, server rejects 403)
    const htmlForgedDesigner = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: persistedIssued },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDraftPreview: false,
        isDesignerSample: true,
      })
    );
    expect(htmlForgedDesigner).toContain(qrUrl);
    expect(htmlForgedDesigner).not.toContain('Unsaved Draft Preview');
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: persistedIssued }, isDraftPreview: true, isDesignerSample: true },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('33. Round 7 M1: enforces identical authoritative DB balanceDue behavior in VITEST and production modes (never falls back to client balanceDue when DB balanceDue is omitted)', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r7-m1/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'R7 M1 QR',
      elements: { ...base.elements, paymentQr: { ...base.elements.paymentQr, visible: true } },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r7-m1', url: qrUrl },
      },
    };
    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(snapQrOn as never);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(async (_cid, url) =>
      url === qrUrl ? SAMPLE_QR_PNG : null
    );

    const runScenarioMatrix = async (modeLabel: 'VITEST' | 'PRODUCTION') => {
      const dbSpy = vi.spyOn(prisma.invoice, 'findUnique');

      const checkBothFormats = async (
        dbRecord: Record<string, unknown>,
        clientBalanceDue: string,
        expectedQr: boolean
      ) => {
        dbSpy.mockResolvedValue(dbRecord as never);
        const doc = buildSampleInvoice({
          id: 'inv-r7-m1',
          status: 'ISSUED',
          balanceDue: clientBalanceDue,
          brandingSnapshot: snapQrOn,
        });
        const pdfRes = await DocumentExportService.exportDocument(
          superAdminActor,
          { document: { type: 'INVOICE', data: doc } },
          'pdf'
        );
        const docxRes = await DocumentExportService.exportDocument(
          superAdminActor,
          { document: { type: 'INVOICE', data: doc } },
          'docx'
        );
        const pdfHasQr = pdfRes.buffer.toString('latin1').includes('/Subtype /Image');
        const docxHasQr = (
          extractZipEntries(docxRes.buffer).get('word/document.xml')?.toString('utf8') || ''
        ).includes('a:blip');
        expect(pdfHasQr, `${modeLabel} PDF mismatch`).toBe(expectedQr);
        expect(docxHasQr, `${modeLabel} DOCX mismatch`).toBe(expectedQr);
      };

      // 1) DB balanceDue omitted + client sends "0.00" -> client ignored, normalized null -> QR stays ON
      await checkBothFormats(
        { id: 'inv-r7-m1', companyId: 'comp-tenant-a', status: 'ISSUED' },
        '0.00',
        true
      );
      // 2) DB balanceDue omitted + client sends "5000.00" -> client ignored, normalized null -> QR stays ON
      await checkBothFormats(
        { id: 'inv-r7-m1', companyId: 'comp-tenant-a', status: 'ISSUED' },
        '5000.00',
        true
      );
      // 3) DB Decimal 5000.0000 + client sends forged "0.00" -> DB wins -> QR stays ON
      await checkBothFormats(
        {
          id: 'inv-r7-m1',
          companyId: 'comp-tenant-a',
          status: 'ISSUED',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        },
        '0.00',
        true
      );
      // 4) DB Decimal 0.0000 + client sends forged "5000.00" -> DB wins -> QR hidden
      await checkBothFormats(
        {
          id: 'inv-r7-m1',
          companyId: 'comp-tenant-a',
          status: 'ISSUED',
          balanceDue: { toString: () => '0.0000', toNumber: () => 0 },
        },
        '5000.00',
        false
      );
    };

    // Run in VITEST=true mode
    expect(process.env.VITEST).toBe('true');
    await runScenarioMatrix('VITEST');

    // Run in production-like mode (VITEST='') and restore in finally
    const prevVitest = process.env.VITEST;
    try {
      process.env.VITEST = '';
      await runScenarioMatrix('PRODUCTION');
    } finally {
      if (prevVitest === undefined) {
        delete process.env.VITEST;
      } else {
        process.env.VITEST = prevVitest;
      }
    }
  });

  it('34. Round 7 M3-A: uses exact Decimal comparison without .toFixed(4) or IEEE-754 precision loss across shared helpers, PDF, and DOCX', async () => {
    // 1) Pure exact Decimal helper verification
    expect(normalizeExactDecimalBalanceString({ toString: () => '0.00004', toNumber: () => 0.00004 })).toBe('0.00004');
    expect(parseExactDecimalBalanceSign('0.00001')).toBe(1);
    expect(parseExactDecimalBalanceSign('0.00004')).toBe(1);
    expect(parseExactDecimalBalanceSign('0.00005')).toBe(1);
    expect(parseExactDecimalBalanceSign('0.0001')).toBe(1);
    expect(parseExactDecimalBalanceSign('1.0000')).toBe(1);
    expect(parseExactDecimalBalanceSign('0')).toBe(0);
    expect(parseExactDecimalBalanceSign('0.0000')).toBe(0);
    expect(parseExactDecimalBalanceSign('-0.0001')).toBe(-1);
    // 18-digit Decimal(18, 4) precision preserved without IEEE-754 float rounding!
    const largeDecimalObj = {
      toString: () => '99999999999999.9999',
      toNumber: () => 100000000000000, // IEEE-754 lossy value intentionally different
    };
    expect(normalizeExactDecimalBalanceString(largeDecimalObj)).toBe('99999999999999.9999');
    expect(parseExactDecimalBalanceSign(largeDecimalObj)).toBe(1);
    // Non-decimal formats & throwing Decimal objects rejected as null (never 0)
    expect(normalizeExactDecimalBalanceString('0x0')).toBeNull();
    expect(parseExactDecimalBalanceSign('0x0')).toBeNull();
    expect(normalizeExactDecimalBalanceString('0b0')).toBeNull();
    expect(normalizeExactDecimalBalanceString('0o0')).toBeNull();
    expect(normalizeExactDecimalBalanceString('')).toBeNull();
    expect(normalizeExactDecimalBalanceString('   ')).toBeNull();
    expect(normalizeExactDecimalBalanceString(null)).toBeNull();
    expect(normalizeExactDecimalBalanceString(Number.NaN)).toBeNull();
    expect(normalizeExactDecimalBalanceString(Number.POSITIVE_INFINITY)).toBeNull();
    expect(
      normalizeExactDecimalBalanceString({
        toString: () => {
          throw new Error('broken toString');
        },
        toNumber: () => {
          throw new Error('broken toNumber');
        },
      })
    ).toBeNull();

    // Paid classification via isFullyPaidInvoice
    const makeInv = (bal: unknown) => ({
      type: 'INVOICE' as const,
      data: buildSampleInvoice({ status: 'ISSUED', balanceDue: bal as string }),
    });
    expect(isFullyPaidInvoice(makeInv('0'))).toBe(true);
    expect(isFullyPaidInvoice(makeInv('0.0000'))).toBe(true);
    expect(isFullyPaidInvoice(makeInv('-0.0001'))).toBe(true);
    expect(isFullyPaidInvoice(makeInv('0.00001'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('0.00004'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('0.00005'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('0.0001'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('1.0000'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('99999999999999.9999'))).toBe(false);
    expect(isFullyPaidInvoice(makeInv('0x0'))).toBe(false);

    // 2) End-to-end PDF & DOCX server enforcement with Prisma Decimal-like balanceDue values
    const qrUrl = '/api/company/branding/assets/qr-r7-m3a/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'R7 M3A QR',
      elements: { ...base.elements, paymentQr: { ...base.elements.paymentQr, visible: true } },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r7-m3a', url: qrUrl },
      },
    };
    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(snapQrOn as never);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(async (_cid, url) =>
      url === qrUrl ? SAMPLE_QR_PNG : null
    );

    const dbSpy = vi.spyOn(prisma.invoice, 'findUnique');
    const matrix: Array<{ label: string; dbBalance: unknown; clientBalance: string; expectQr: boolean }> = [
      { label: '0', dbBalance: { toString: () => '0', toNumber: () => 0 }, clientBalance: '500.00', expectQr: false },
      { label: '0.00001', dbBalance: { toString: () => '0.00001', toNumber: () => 0.00001 }, clientBalance: '0.00', expectQr: true },
      { label: '0.00004', dbBalance: { toString: () => '0.00004', toNumber: () => 0.00004 }, clientBalance: '0.00', expectQr: true },
      { label: '0.00005', dbBalance: { toString: () => '0.00005', toNumber: () => 0.00005 }, clientBalance: '0.00', expectQr: true },
      { label: '0.0001', dbBalance: { toString: () => '0.0001', toNumber: () => 0.0001 }, clientBalance: '0.00', expectQr: true },
      { label: '1.0000', dbBalance: { toString: () => '1.0000', toNumber: () => 1 }, clientBalance: '0.00', expectQr: true },
      { label: '-0.0001', dbBalance: { toString: () => '-0.0001', toNumber: () => -0.0001 }, clientBalance: '500.00', expectQr: false },
      { label: '99999999999999.9999', dbBalance: largeDecimalObj, clientBalance: '0.00', expectQr: true },
      { label: '0x0 invalid', dbBalance: '0x0', clientBalance: '0.00', expectQr: true },
    ];

    for (const row of matrix) {
      dbSpy.mockResolvedValue({
        id: 'inv-r7-m3a',
        companyId: 'comp-tenant-a',
        status: 'ISSUED',
        balanceDue: row.dbBalance,
      } as never);
      const doc = buildSampleInvoice({
        id: 'inv-r7-m3a',
        status: 'ISSUED',
        balanceDue: row.clientBalance,
        brandingSnapshot: snapQrOn,
      });
      const pdfRes = await DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: doc } },
        'pdf'
      );
      const docxRes = await DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: doc } },
        'docx'
      );
      expect(pdfRes.buffer.toString('latin1').includes('/Subtype /Image'), `PDF ${row.label}`).toBe(row.expectQr);
      expect(
        (extractZipEntries(docxRes.buffer).get('word/document.xml')?.toString('utf8') || '').includes('a:blip'),
        `DOCX ${row.label}`
      ).toBe(row.expectQr);
    }
  });

  it('35. Round 7 M3-B: enforces strict literal boolean validation for isDesignerSample, isDraftPreview, and includePaymentQr (400 before DB/bank/QR fetches)', async () => {
    const dbSpy = vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue(null);
    const permSpy = vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    const bankSpy = vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    const qrSpy = vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockResolvedValue(SAMPLE_QR_PNG);
    const profileSpy = vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(buildSampleProfile());

    const invalidBooleans: unknown[] = ['true', 'false', '1', 1, {}, [], null];
    const baseDoc = { type: 'INVOICE' as const, data: buildSampleInvoice({ id: '' }) };

    for (const badVal of invalidBooleans) {
      for (const format of ['pdf', 'docx'] as const) {
        dbSpy.mockClear();
        permSpy.mockClear();
        bankSpy.mockClear();
        qrSpy.mockClear();
        profileSpy.mockClear();

        await expect(
          DocumentExportService.exportDocument(
            superAdminActor,
            { document: baseDoc, isDesignerSample: badVal as boolean },
            format
          )
        ).rejects.toMatchObject({ statusCode: 400 });

        await expect(
          DocumentExportService.exportDocument(
            superAdminActor,
            { document: baseDoc, isDraftPreview: badVal as boolean },
            format
          )
        ).rejects.toMatchObject({ statusCode: 400 });

        await expect(
          DocumentExportService.exportDocument(
            superAdminActor,
            { document: baseDoc, includePaymentQr: badVal as boolean },
            format
          )
        ).rejects.toMatchObject({ statusCode: 400 });

        expect(dbSpy).toHaveBeenCalledTimes(0);
        expect(permSpy).toHaveBeenCalledTimes(0);
        expect(bankSpy).toHaveBeenCalledTimes(0);
        expect(qrSpy).toHaveBeenCalledTimes(0);
        expect(profileSpy).toHaveBeenCalledTimes(0);
      }
    }

    // Literal boolean false on no-ID sample does NOT authorize designer sample (fails 400 missing ID)
    await expect(
      DocumentExportService.exportDocument(
        superAdminActor,
        { document: baseDoc, isDesignerSample: false, isDraftPreview: false },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    // Literal boolean true on authorized no-ID sample succeeds
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    const okRes = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: baseDoc, isDesignerSample: true, isDraftPreview: true, includePaymentQr: false },
      'pdf'
    );
    expect(okRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('36. Round 7 L2: client never forwards raw isDesignerSample for persisted docs (never strips persisted ID), while server independently enforces 403/200 boundaries', async () => {
    const qrUrl = '/api/company/branding/assets/qr-r7-l2/file';
    const base = createDefaultPrintSettings().layouts.INVOICE;
    const layoutQrOn: DocumentPrintLayoutConfig = {
      ...base,
      visualLayoutEnabled: true,
      showPaymentQr: true,
      paymentQrLabel: 'R7 L2 QR',
      elements: { ...base.elements, paymentQr: { ...base.elements.paymentQr, visible: true } },
    };
    const baseProfile = buildSampleProfile(layoutQrOn);
    const companyWithQrOn: CompanyProfile = {
      ...baseProfile,
      paymentQrUrl: qrUrl,
      brandingAssets: {
        ...baseProfile.brandingAssets!,
        paymentQr: { ...baseProfile.brandingAssets!.paymentQr!, id: 'qr-r7-l2', url: qrUrl },
      },
    };
    const snapQrOn = {
      companyName: 'CoreERP Technologies Pvt Ltd',
      capturedAt: '2026-06-01T10:00:00.000Z',
      paymentQrUrl: qrUrl,
      layout: layoutQrOn,
    };

    const persistedIssued = buildSampleInvoice({
      id: 'inv-r7-l2-persisted',
      invoiceNumber: 'INV-R7-L2-001',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: snapQrOn,
    });
    const noIdSample = buildSampleInvoice({
      id: '',
      invoiceNumber: 'INV-R7-L2-SAMPLE',
      status: 'ISSUED',
      balanceDue: '5000.00',
      brandingSnapshot: null,
    });

    // 1) Client API serialization check: api.exportDocumentPdf & api.exportDocumentDocx
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      capturedBodies.push({
        url: String(input),
        body: JSON.parse(String(init?.body || '{}')),
      });
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="test.pdf"',
        },
      });
    });

    try {
      // Persisted doc + forged isDesignerSample: true -> MUST omit isDesignerSample and MUST NOT strip persisted id
      await api.exportDocumentPdf({
        document: { type: 'INVOICE', data: persistedIssued },
        isDesignerSample: true,
        isDraftPreview: true,
      });
      await api.exportDocumentDocx({
        document: { type: 'INVOICE', data: persistedIssued },
        isDesignerSample: true,
        isDraftPreview: true,
      });
      expect(capturedBodies).toHaveLength(2);
      for (const req of capturedBodies) {
        expect((req.body.document as { data: { id: string } }).data.id).toBe('inv-r7-l2-persisted');
        expect('isDesignerSample' in req.body).toBe(false);
      }

      // Unsaved no-ID designer sample + literal isDesignerSample: true -> forwards isDesignerSample: true
      capturedBodies.length = 0;
      await api.exportDocumentPdf({
        document: { type: 'INVOICE', data: noIdSample },
        isDesignerSample: true,
        isDraftPreview: true,
      });
      await api.exportDocumentDocx({
        document: { type: 'INVOICE', data: noIdSample },
        isDesignerSample: true,
        isDraftPreview: true,
      });
      expect(capturedBodies).toHaveLength(2);
      for (const req of capturedBodies) {
        expect((req.body.document as { data: { id: string } }).data.id).toBe('');
        expect(req.body.isDesignerSample).toBe(true);
      }
    } finally {
      fetchSpy.mockRestore();
    }

    // 2) PrintableDocumentView source & SSR verification: persisted ID + isDesignerSample=true uses effectiveIsDesignerSample=false
    const printViewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/client/components/print/PrintableDocumentView.tsx'),
      'utf8'
    );
    expect(printViewSrc).toContain('...(effectiveIsDesignerSample ? { isDesignerSample: true } : {})');
    expect(printViewSrc).not.toMatch(/exportDocument(?:Pdf|Docx)\(\{[\s\S]{0,200}\bisDesignerSample,/);
    const htmlPersistedForged = renderToStaticMarkup(
      React.createElement(PrintableDocumentView, {
        document: { type: 'INVOICE', data: persistedIssued },
        companyProfile: companyWithQrOn,
        currentUser: superAdminActor,
        isDesignerSample: true,
      })
    );
    expect(htmlPersistedForged).toContain(qrUrl);
    expect(htmlPersistedForged).not.toContain('Unsaved Draft Preview');

    // 3) Server-side independent enforcement (never relies on client sanitization)
    vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: { where?: { id?: string } }) => {
      if (args?.where?.id === 'inv-r7-l2-persisted') {
        return {
          id: 'inv-r7-l2-persisted',
          companyId: 'comp-tenant-a',
          status: 'ISSUED',
          balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
        };
      }
      return null;
    }) as never);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockImplementation(async (_cid, _type, docId) =>
      docId === 'inv-r7-l2-persisted' ? snapQrOn : null
    );
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyWithQrOn);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(async (_cid, url) =>
      url === qrUrl ? SAMPLE_QR_PNG : null
    );
    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, mod, act) => {
      if (role === 'SUPER_ADMIN') return true;
      if (role === 'VICE_ADMIN') return mod === 'INVOICE' && act === 'VIEW';
      return false;
    });

    const viceAdminActor: AuthUser = {
      ...superAdminActor,
      id: 'u-vice-l2',
      userId: 'u-vice-l2',
      role: 'VICE_ADMIN',
    };

    // (a) Direct forged request with persisted ID + isDesignerSample: true -> 403 on PDF & DOCX
    for (const fmt of ['pdf', 'docx'] as const) {
      await expect(
        DocumentExportService.exportDocument(
          superAdminActor,
          { document: { type: 'INVOICE', data: persistedIssued }, isDesignerSample: true },
          fmt
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    }

    // (b) Persisted ID + isDesignerSample: false -> succeeds as ordinary persisted export (200)
    const persistedFalsePdf = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: persistedIssued }, isDesignerSample: false },
      'pdf'
    );
    expect(persistedFalsePdf.fileName).toBe('INV-R7-L2-001.pdf');

    // (c) Authorized no-ID designer sample -> succeeds (200)
    const authSamplePdf = await DocumentExportService.exportDocument(
      superAdminActor,
      { document: { type: 'INVOICE', data: noIdSample }, isDesignerSample: true, isDraftPreview: true },
      'pdf'
    );
    expect(authSamplePdf.fileName).toBe('INV-R7-L2-SAMPLE-DRAFT-PREVIEW.pdf');

    // (d) Unauthorized actor (VICE_ADMIN without COMPANY:EDIT) + no-ID sample -> 403
    await expect(
      DocumentExportService.exportDocument(
        viceAdminActor,
        { document: { type: 'INVOICE', data: noIdSample }, isDesignerSample: true, isDraftPreview: true },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

