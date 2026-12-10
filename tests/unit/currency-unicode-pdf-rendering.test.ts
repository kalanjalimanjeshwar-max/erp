import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  SUPPORTED_CURRENCY_CODES,
  formatMoney,
  formatNumberForCurrency,
  getCurrencyMeta,
  getCurrencySymbol,
  normalizeCurrencyCode,
} from '../../src/shared/currency.ts';
import {
  DocumentFontError,
  REQUIRED_CURRENCY_CODE_POINTS,
  assertKannadaFontAvailable,
  loadDocumentFontAssets,
  resetDocumentFontAssetsCache,
} from '../../src/server/services/document-fonts.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.ts';
import { generateXlsxBytes } from '../../src/shared/export/xlsx-builder.ts';
import { planImageExportPages } from '../../src/client/utils/invoice-image-export.ts';
import type { AuthUser, CompanyProfile, InvoiceItem } from '../../src/shared/types.ts';

const cjsRequire = createRequire(import.meta.url);
const fontkit = cjsRequire('fontkit') as {
  create: (buf: Buffer) => {
    postscriptName: string;
    hasGlyphForCodePoint: (cp: number) => boolean;
  };
};

// ---------------------------------------------------------------------------
// Minimal ZIP & PDF ToUnicode Text Extraction Helpers (zero extra test deps)
// ---------------------------------------------------------------------------

function readZipEntryText(zipBytes: Uint8Array, targetName: string): string {
  const buf = Buffer.from(zipBytes);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP archive: EOCD not found');

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name === targetName) {
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compData = buf.subarray(dataStart, dataStart + compSize);
      const raw = compressionMethod === 8 ? zlib.inflateRawSync(compData) : compData;
      return raw.toString('utf8');
    }
  }
  throw new Error(`ZIP entry "${targetName}" not found`);
}

function decodePdfUtf16BeHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 3 < clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  return out;
}

/**
 * Extracts all embedded /BaseFont names and decodes all Unicode text written via
 * embedded Type0 CIDFont /ToUnicode CMaps from a PDFKit-generated PDF buffer.
 */
function inspectPdfFontsAndUnicodeText(pdfBuffer: Buffer): {
  baseFonts: string[];
  extractedText: string;
} {
  const latin = pdfBuffer.toString('latin1');
  const baseFonts = Array.from(latin.matchAll(/\/BaseFont\s*\/([^\s/[\]<>()]+)/g)).map(
    (m) => m[1]
  );

  // Parse numbered PDF objects so we can map Font resource (/F1 -> fontObj -> /ToUnicode -> cmapObj)
  const objects = new Map<number, { dict: string; stream: Buffer | null }>();
  const objRegex = /(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objRegex.exec(latin)) !== null) {
    const objNum = Number(objMatch[1]);
    const body = objMatch[2];
    const streamIdx = body.indexOf('stream');
    if (streamIdx >= 0) {
      const dict = body.slice(0, streamIdx);
      const endStreamIdx = body.lastIndexOf('endstream');
      if (endStreamIdx > streamIdx) {
        let dataStart = streamIdx + 'stream'.length;
        if (body[dataStart] === '\r' && body[dataStart + 1] === '\n') dataStart += 2;
        else if (body[dataStart] === '\n') dataStart += 1;

        const absObjStart = objMatch.index + objMatch[0].indexOf(body);
        const rawStream = pdfBuffer.subarray(
          absObjStart + dataStart,
          absObjStart + endStreamIdx
        );
        let decoded: Buffer | null = rawStream;
        if (/\/FlateDecode\b/.test(dict)) {
          try {
            decoded = zlib.inflateSync(rawStream);
          } catch {
            try {
              decoded = zlib.inflateSync(
                rawStream.subarray(0, rawStream.length - (rawStream[rawStream.length - 1] === 0x0a ? 1 : 0))
              );
            } catch {
              decoded = null;
            }
          }
        }
        objects.set(objNum, { dict, stream: decoded });
      }
    } else {
      objects.set(objNum, { dict: body, stream: null });
    }
  }

  // Parse ToUnicode CMaps keyed by CMap object number
  const cmapsByObj = new Map<number, Map<string, string>>();
  for (const [objNum, obj] of objects.entries()) {
    if (!obj.stream) continue;
    const text = obj.stream.toString('latin1');
    if (!text.includes('begincmap')) continue;
    const glyphMap = new Map<string, string>();

    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f\s]*)>/g)) {
        glyphMap.set(pair[1].toUpperCase(), decodePdfUtf16BeHex(pair[2]));
      }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const rangeBody = block[1];
      const arrayRangeRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g;
      // Array form: <start> <end> [<u1> <u2> ...]
      for (const range of rangeBody.matchAll(arrayRangeRegex)) {
        const start = parseInt(range[1], 16);
        const end = parseInt(range[2], 16);
        const hexLen = range[1].length;
        const targets = Array.from(range[3].matchAll(/<([0-9A-Fa-f\s]*)>/g)).map((m) => m[1]);
        for (let code = start, idx = 0; code <= end && idx < targets.length; code++, idx++) {
          const srcHex = code.toString(16).toUpperCase().padStart(hexLen, '0');
          glyphMap.set(srcHex, decodePdfUtf16BeHex(targets[idx]));
        }
      }
      // Scalar form: <start> <end> <dst> (excluding array-form payloads)
      const scalarRangeBody = rangeBody.replace(arrayRangeRegex, ' ');
      for (const range of scalarRangeBody.matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f\s]+)>/g
      )) {
        const start = parseInt(range[1], 16);
        const end = parseInt(range[2], 16);
        const hexLen = range[1].length;
        const dstClean = range[3].replace(/\s+/g, '');
        if (!dstClean) continue;
        if (dstClean.length <= 4) {
          let dst = parseInt(dstClean, 16);
          for (let code = start; code <= end; code++, dst++) {
            const srcHex = code.toString(16).toUpperCase().padStart(hexLen, '0');
            if (!glyphMap.has(srcHex)) {
              glyphMap.set(srcHex, String.fromCodePoint(dst));
            }
          }
        } else {
          const prefixHex = dstClean.slice(0, -4);
          let lowUnit = parseInt(dstClean.slice(-4), 16);
          for (let code = start; code <= end; code++, lowUnit++) {
            const srcHex = code.toString(16).toUpperCase().padStart(hexLen, '0');
            if (!glyphMap.has(srcHex)) {
              const fullHex =
                prefixHex + (lowUnit & 0xffff).toString(16).toUpperCase().padStart(4, '0');
              glyphMap.set(srcHex, decodePdfUtf16BeHex(fullHex));
            }
          }
        }
      }
    }
    cmapsByObj.set(objNum, glyphMap);
  }

  // Map font object number -> ToUnicode CMap
  const cmapByFontObj = new Map<number, Map<string, string>>();
  for (const [objNum, obj] of objects.entries()) {
    const tuMatch = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (tuMatch) {
      const cmap = cmapsByObj.get(Number(tuMatch[1]));
      if (cmap) cmapByFontObj.set(objNum, cmap);
    }
  }

  // Build resource font alias map (/F1 -> ToUnicode CMap) from page/resource dicts
  const fontAliasToCmap = new Map<string, Map<string, string>>();
  for (const obj of objects.values()) {
    const fontBlock = obj.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    if (!fontBlock) continue;
    for (const ref of fontBlock[1].matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const cmap = cmapByFontObj.get(Number(ref[2]));
      if (cmap) fontAliasToCmap.set(ref[1], cmap);
    }
  }

  // Decode page content streams
  const extractedChunks: string[] = [];
  for (const obj of objects.values()) {
    if (!obj.stream) continue;
    const content = obj.stream.toString('latin1');
    if (!content.includes('BT') || (!content.includes('Tj') && !content.includes('TJ'))) {
      continue;
    }

    let currentFont = '';
    const tokenRegex = /\/(F\d+)\s+[\d.]+\s+Tf|\[([^\]]+)\]\s*TJ|<([0-9A-Fa-f]+)>\s*Tj/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRegex.exec(content)) !== null) {
      if (tok[1]) {
        currentFont = tok[1];
        continue;
      }
      const cmap = fontAliasToCmap.get(currentFont);
      if (!cmap) continue;

      const hexRuns = tok[2]
        ? Array.from(tok[2].matchAll(/<([0-9A-Fa-f]+)>/g)).map((m) => m[1])
        : tok[3]
        ? [tok[3]]
        : [];

      let line = '';
      for (const hex of hexRuns) {
        const upper = hex.toUpperCase();
        // PDFKit CID fonts use 4-hex-digit (2-byte) glyph IDs
        for (let i = 0; i + 3 < upper.length; i += 4) {
          const code = upper.slice(i, i + 4);
          line += cmap.get(code) ?? '';
        }
      }
      if (line) extractedChunks.push(line);
    }
  }

  return {
    baseFonts,
    extractedText: extractedChunks.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function buildProfile(overrides: Partial<CompanyProfile> = {}): CompanyProfile {
  return {
    id: 'comp-unicode-1',
    name: 'Namma Media Pvt Ltd',
    legalName: 'Namma Media Private Limited',
    code: 'NAMMA',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    roundingPrecision: 2,
    email: 'billing@nammamedia.test',
    phone: '+91 80 4123 9900',
    website: 'https://nammamedia.test',
    taxRegistrationNumber: '29AABCN1234F1Z5',
    addressLine1: '42 MG Road',
    city: 'Bengaluru',
    state: 'Karnataka',
    postalCode: '560001',
    country: 'India',
    logoUrl: null,
    defaultDocumentLanguage: 'EN',
    printSettings: createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' }),
    ...overrides,
  };
}

function buildInvoice(overrides: Partial<InvoiceItem> = {}): InvoiceItem {
  return {
    id: 'inv-unicode-1',
    companyId: 'comp-unicode-1',
    invoiceNumber: 'INV-2026-0099',
    quotationId: null,
    customerId: 'cust-1',
    customerName: 'Global Studio Client',
    customerEmail: 'ap@globalstudio.test',
    customerPhone: '+91 98450 11223',
    customerAddress: '10 Residency Road, Bengaluru',
    customerTaxId: '29AABCG9999K1Z1',
    invoiceDate: '2026-04-10',
    dueDate: '2026-04-25',
    status: 'ISSUED',
    currency: 'INR',
    subtotal: '105932.20',
    discountTotal: '0.00',
    taxTotal: '19067.80',
    total: '125000.00',
    amountPaid: '0.00',
    balanceDue: '125000.00',
    notes: 'Thank you for your business.',
    terms: 'Payment due within 15 days.',
    documentTitle: null,
    journalEntryId: null,
    issuedAt: '2026-04-10T09:00:00.000Z',
    voidedAt: null,
    voidReason: null,
    lines: [
      {
        id: 'line-1',
        lineNumber: 1,
        itemDescription: 'Commercial Video Production',
        quantity: '1',
        unitPrice: '105932.20',
        discountAmount: '0.00',
        taxRate: '18',
        taxAmount: '19067.80',
        lineTotal: '125000.00',
      },
    ],
    createdAt: '2026-04-10T09:00:00.000Z',
    ...overrides,
  };
}

const superAdminActor: AuthUser = {
  id: 'user-sa-1',
  userId: 'user-sa-1',
  companyId: 'comp-unicode-1',
  email: 'admin@nammamedia.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('CoreERP Permanent Currency Encoding & Cross-Platform Unicode PDF Rendering', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetDocumentFontAssetsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDocumentFontAssetsCache();
  });

  describe('A. Canonical Currency Encoding & Code-Point Verification', () => {
    it('stores exact Unicode code points for all 10 supported currencies with zero mojibake in source', () => {
      expect(SUPPORTED_CURRENCY_CODES).toEqual([
        'INR',
        'USD',
        'EUR',
        'GBP',
        'AED',
        'SAR',
        'CAD',
        'AUD',
        'SGD',
        'JPY',
      ]);

      const expectedSymbols: Record<string, { symbol: string; codePoints: number[]; decimals: number }> = {
        INR: { symbol: '\u20B9', codePoints: [0x20b9], decimals: 2 },
        USD: { symbol: '$', codePoints: [0x0024], decimals: 2 },
        EUR: { symbol: '\u20AC', codePoints: [0x20ac], decimals: 2 },
        GBP: { symbol: '\u00A3', codePoints: [0x00a3], decimals: 2 },
        AED: { symbol: 'AED', codePoints: [0x41, 0x45, 0x44], decimals: 2 },
        SAR: { symbol: 'SAR', codePoints: [0x53, 0x41, 0x52], decimals: 2 },
        CAD: { symbol: 'CA$', codePoints: [0x43, 0x41, 0x24], decimals: 2 },
        AUD: { symbol: 'A$', codePoints: [0x41, 0x24], decimals: 2 },
        SGD: { symbol: 'S$', codePoints: [0x53, 0x24], decimals: 2 },
        JPY: { symbol: '\u00A5', codePoints: [0x00a5], decimals: 0 },
      };

      for (const [code, spec] of Object.entries(expectedSymbols)) {
        const meta = getCurrencyMeta(code);
        const sym = getCurrencySymbol(code);
        expect(sym).toBe(spec.symbol);
        expect([...sym].map((ch) => ch.codePointAt(0))).toEqual(spec.codePoints);
        expect(meta.defaultDecimals).toBe(spec.decimals);
      }

      // Source file must remain free of mojibake sequences
      const sourceText = fs.readFileSync(
        path.resolve(process.cwd(), 'src/shared/currency.ts'),
        'utf8'
      );
      expect(sourceText).not.toMatch(/â‚¹|â‚¬|Â£|Â¥/);
    });

    it('formats symbol, code, and both modes, negative amounts, grouping, and decimal precision accurately', () => {
      // INR Indian grouping + all 3 display modes + negative
      expect(formatMoney(125000, 'INR')).toBe('\u20B91,25,000.00');
      expect(formatMoney(125000, 'INR', { displayMode: 'symbol' })).toBe('\u20B91,25,000.00');
      expect(formatMoney(125000, 'INR', { displayMode: 'code' })).toBe('INR 1,25,000.00');
      expect(formatMoney(125000, 'INR', { displayMode: 'both' })).toBe('\u20B91,25,000.00 (INR)');
      expect(formatMoney(-500.5, 'INR')).toBe('-\u20B9500.50');
      expect(formatMoney(-500.5, 'INR', { displayMode: 'code' })).toBe('-INR 500.50');
      expect(formatMoney(-500.5, 'INR', { displayMode: 'both' })).toBe('-\u20B9500.50 (INR)');

      // EUR, GBP, JPY, USD, CAD, AUD, SGD, AED, SAR
      expect(formatMoney(1234.56, 'EUR')).toBe('\u20AC1.234,56');
      expect(formatMoney(-1234.56, 'EUR', { displayMode: 'both' })).toBe('-\u20AC1.234,56 (EUR)');
      expect(formatMoney(2500, 'GBP')).toBe('\u00A32,500.00');
      expect(formatMoney(-99.95, 'GBP')).toBe('-\u00A399.95');
      expect(formatMoney(10000, 'JPY')).toBe('\u00A510,000');
      expect(formatMoney(-1000, 'JPY', { displayMode: 'both' })).toBe('-\u00A51,000 (JPY)');
      expect(formatMoney(500, 'USD')).toBe('$500.00');
      expect(formatMoney(500, 'CAD')).toBe('CA$500.00');
      expect(formatMoney(500, 'AUD')).toBe('A$500.00');
      expect(formatMoney(500, 'SGD')).toBe('S$500.00');
      expect(formatMoney(500, 'AED')).toBe('AED 500.00');
      expect(formatMoney(500, 'AED', { displayMode: 'both' })).toBe('AED 500.00');
      expect(formatMoney(500, 'SAR', { displayMode: 'both' })).toBe('SAR 500.00');

      // Explicit decimal precision overrides (0, 2, 3, 4)
      expect(formatNumberForCurrency('1234.5678', 'INR', 0)).toBe('1,235');
      expect(formatNumberForCurrency('1234.5678', 'INR', 2)).toBe('1,234.57');
      expect(formatNumberForCurrency('1234.5678', 'INR', 3)).toBe('1,234.568');
      expect(formatNumberForCurrency('1234.5678', 'INR', 4)).toBe('1,234.5678');
      expect(formatMoney('1234.5678', 'INR', { decimals: 3 })).toBe('\u20B91,234.568');
      expect(normalizeCurrencyCode(' eur ')).toBe('EUR');
    });
  });

  describe('B. Centralized Cross-Platform Unicode Font Pipeline (Zero Linux-Only Paths)', () => {
    it('loads project-managed DejaVu and Noto Sans Kannada fonts with full currency glyph coverage and no Linux system paths', () => {
      const fonts = loadDocumentFontAssets({ bypassCache: true });

      const allSources = [
        fonts.sources.latinRegular,
        fonts.sources.latinBold,
        fonts.sources.serifRegular,
        fonts.sources.serifBold,
        fonts.sources.monoRegular,
        fonts.sources.monoBold,
        fonts.sources.kannadaRegular,
        fonts.sources.kannadaBold,
      ];

      for (const src of allSources) {
        expect(src).toBeTruthy();
        expect(src!).not.toMatch(/^\/usr\/share\/fonts/i);
        expect(src!).toMatch(/dejavu-fonts-ttf|@fontsource[\\/]noto-sans-kannada/i);
      }

      // Inspect every embedded TTF buffer via fontkit to verify exact glyph support
      const latinVariants: Array<[string, Buffer, string]> = [
        ['latinRegular', fonts.latinRegular, 'DejaVuSans'],
        ['latinBold', fonts.latinBold, 'DejaVuSans-Bold'],
        ['serifRegular', fonts.serifRegular, 'DejaVuSerif'],
        ['serifBold', fonts.serifBold, 'DejaVuSerif-Bold'],
        ['monoRegular', fonts.monoRegular, 'DejaVuSansMono'],
        ['monoBold', fonts.monoBold, 'DejaVuSansMono-Bold'],
      ];

      for (const [label, buf, expectedPsName] of latinVariants) {
        const parsed = fontkit.create(buf);
        expect(parsed.postscriptName, `${label} PostScript name`).toBe(expectedPsName);
        for (const cp of REQUIRED_CURRENCY_CODE_POINTS) {
          expect(
            parsed.hasGlyphForCodePoint(cp),
            `${label} must have glyph for U+${cp.toString(16).toUpperCase()}`
          ).toBe(true);
        }
      }

      // Kannada regular & bold converted from WOFF -> TTF
      expect(fonts.kannadaRegular).not.toBeNull();
      expect(fonts.kannadaBold).not.toBeNull();
      const knReg = fontkit.create(fonts.kannadaRegular!);
      const knBold = fontkit.create(fonts.kannadaBold!);
      expect(knReg.postscriptName).toBe('NotoSansKannada-Regular');
      expect(knBold.postscriptName).toBe('NotoSansKannada-Bold');
      expect(knReg.hasGlyphForCodePoint(0x0c95)).toBe(true); // ಕ
      expect(knBold.hasGlyphForCodePoint(0x0c95)).toBe(true); // ಕ

      // Static verification: neither document-fonts.ts nor document-export.service.ts references /usr/share/fonts or Helvetica fallback
      const exportSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/server/services/document-export.service.ts'),
        'utf8'
      );
      const fontsSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/server/services/document-fonts.ts'),
        'utf8'
      );
      expect(exportSrc).not.toContain('/usr/share/fonts');
      expect(exportSrc).not.toMatch(/['"]Helvetica(?:-Bold)?['"]/);
      expect(exportSrc).not.toMatch(/['"]Times-(?:Roman|Bold)['"]/);
      expect(exportSrc).not.toMatch(/['"]Courier(?:-Bold)?['"]/);
      expect(fontsSrc).not.toContain('/usr/share/fonts/truetype');
    });

    it('fails clearly with DocumentFontError when required Unicode Latin or Kannada fonts are missing (never silently falls back to Helvetica)', () => {
      expect(() =>
        loadDocumentFontAssets({
          bypassCache: true,
          resolvePackageAsset: () => null,
        })
      ).toThrowError(DocumentFontError);

      try {
        loadDocumentFontAssets({
          bypassCache: true,
          resolvePackageAsset: () => null,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(DocumentFontError);
        expect((err as DocumentFontError).code).toBe('UNICODE_LATIN_FONT_MISSING');
        expect((err as DocumentFontError).message).toMatch(/DejaVuSans\.ttf/);
        expect((err as DocumentFontError).message).toMatch(/Helvetica/);
      }

      // Deterministic in-family Unicode fallback when optional Bold/Serif/Mono variants are absent
      const realFonts = loadDocumentFontAssets({ bypassCache: true });
      const minimalUnicodeFonts = loadDocumentFontAssets({
        bypassCache: true,
        resolvePackageAsset: (specifier) =>
          specifier === 'dejavu-fonts-ttf/ttf/DejaVuSans.ttf' ? 'virtual://DejaVuSans.ttf' : null,
        readFile: (p) => (p === 'virtual://DejaVuSans.ttf' ? realFonts.latinRegular : null),
      });
      expect(minimalUnicodeFonts.latinRegular).toBe(realFonts.latinRegular);
      expect(minimalUnicodeFonts.latinBold).toBe(realFonts.latinRegular);
      expect(minimalUnicodeFonts.serifRegular).toBe(realFonts.latinRegular);
      expect(minimalUnicodeFonts.monoRegular).toBe(realFonts.latinRegular);
      expect(minimalUnicodeFonts.kannadaRegular).toBeNull();

      // Kannada guard fails clearly if Kannada text is requested without Kannada font
      expect(() => assertKannadaFontAvailable(minimalUnicodeFonts)).toThrowError(DocumentFontError);
    });
  });

  describe('C. PDF Embedded Unicode Fonts & Extracted Text Verification (INR, EUR, GBP, JPY, Bilingual EN_KN)', () => {
    function setupExportMocks(profile: CompanyProfile) {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(profile);
      vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
      vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockResolvedValue(null);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    }

    it('embeds DejaVuSans Regular & Bold (never Helvetica) and preserves exact ₹ (U+20B9) in extracted INR PDF text', async () => {
      const profile = buildProfile({ currency: 'INR', roundingPrecision: 2 });
      setupExportMocks(profile);
      const invoice = buildInvoice({ currency: 'INR', total: '125000.00', balanceDue: '125000.00' });

      const pdf = await DocumentExportService.exportDocument(
        superAdminActor,
        { document: { type: 'INVOICE', data: invoice }, isDraftPreview: true },
        'pdf'
      );

      expect(pdf.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      const { baseFonts, extractedText } = inspectPdfFontsAndUnicodeText(pdf.buffer);

      // Must embed DejaVuSans Unicode fonts and NEVER Standard 14 Helvetica/Times/Courier
      expect(baseFonts.some((f) => f.includes('DejaVuSans'))).toBe(true);
      expect(baseFonts.some((f) => f.includes('DejaVuSans-Bold'))).toBe(true);
      expect(baseFonts.some((f) => /^Helvetica/i.test(f))).toBe(false);
      expect(baseFonts.some((f) => /^Times-/i.test(f))).toBe(false);
      expect(baseFonts.some((f) => /^Courier/i.test(f))).toBe(false);

      // Extracted Unicode text must contain exact ₹ (U+20B9) formatted INR amount
      expect(extractedText).toContain('\u20B91,25,000.00');
      expect(extractedText).not.toContain('â‚¹');
    });

    it('preserves exact €, £, and ¥ symbols in extracted PDF text across EUR, GBP, and JPY exports', async () => {
      const cases: Array<{
        currency: string;
        decimals: number;
        total: string;
        expectedRendered: string;
      }> = [
        { currency: 'EUR', decimals: 2, total: '1234.56', expectedRendered: '\u20AC1.234,56' },
        { currency: 'GBP', decimals: 2, total: '2500.00', expectedRendered: '\u00A32,500.00' },
        { currency: 'JPY', decimals: 0, total: '10000', expectedRendered: '\u00A510,000' },
      ];

      for (const c of cases) {
        vi.restoreAllMocks();
        const profile = buildProfile({ currency: c.currency, roundingPrecision: c.decimals });
        setupExportMocks(profile);
        const invoice = buildInvoice({
          currency: c.currency,
          subtotal: c.total,
          taxTotal: '0',
          total: c.total,
          balanceDue: c.total,
          lines: [
            {
              id: `line-${c.currency}`,
              lineNumber: 1,
              itemDescription: `Service (${c.currency})`,
              quantity: '1',
              unitPrice: c.total,
              discountAmount: '0',
              taxRate: '0',
              taxAmount: '0',
              lineTotal: c.total,
            },
          ],
        });

        const pdf = await DocumentExportService.exportDocument(
          superAdminActor,
          { document: { type: 'INVOICE', data: invoice }, isDraftPreview: true },
          'pdf'
        );

        const { baseFonts, extractedText } = inspectPdfFontsAndUnicodeText(pdf.buffer);
        expect(baseFonts.some((f) => f.includes('DejaVuSans'))).toBe(true);
        expect(baseFonts.some((f) => /^Helvetica/i.test(f))).toBe(false);
        expect(extractedText).toContain(c.expectedRendered);
      }
    });

    it('preserves bilingual Kannada (NotoSansKannada) + INR ₹ (DejaVuSans) rendering in EN_KN PDFs', async () => {
      const printSettings = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN_KN' });
      const profile = buildProfile({
        currency: 'INR',
        defaultDocumentLanguage: 'EN_KN',
        printSettings,
      });
      setupExportMocks(profile);
      const invoice = buildInvoice({ currency: 'INR', total: '125000.00', balanceDue: '125000.00' });

      const pdf = await DocumentExportService.exportDocument(
        superAdminActor,
        {
          document: { type: 'INVOICE', data: invoice },
          layoutOverride: printSettings.layouts.INVOICE,
          isDraftPreview: true,
        },
        'pdf'
      );

      const { baseFonts, extractedText } = inspectPdfFontsAndUnicodeText(pdf.buffer);
      expect(baseFonts.some((f) => f.includes('DejaVuSans'))).toBe(true);
      expect(baseFonts.some((f) => f.includes('NotoSansKannada'))).toBe(true);
      expect(baseFonts.some((f) => /^Helvetica/i.test(f))).toBe(false);
      expect(extractedText).toContain('\u20B91,25,000.00');
      expect(/[\u0C80-\u0CFF]/.test(extractedText)).toBe(true);
    });
  });

  describe('D. Cross-Format Parity (DOCX, XLSX, JPG/PNG Planner, Browser Print)', () => {
    it('renders exact UTF-8 ₹, €, £, ¥ currency symbols and Kannada text in DOCX', async () => {
      const printSettings = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN_KN' });
      const profile = buildProfile({
        currency: 'INR',
        defaultDocumentLanguage: 'EN_KN',
        printSettings,
      });

      const inrDocx = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'INR', total: '125000.00' }) },
        companyProfile: profile,
        layoutOverride: printSettings.layouts.INVOICE,
      });
      const inrXml = readZipEntryText(new Uint8Array(inrDocx), 'word/document.xml');
      expect(inrXml).toContain('\u20B91,25,000.00');
      expect(inrXml).not.toContain('â‚¹');
      expect(/[\u0C80-\u0CFF]/.test(inrXml)).toBe(true);

      const eurDocx = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'EUR', total: '1234.56' }) },
        companyProfile: buildProfile({ currency: 'EUR' }),
      });
      expect(readZipEntryText(new Uint8Array(eurDocx), 'word/document.xml')).toContain('\u20AC1.234,56');

      const gbpDocx = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'GBP', total: '2500.00' }) },
        companyProfile: buildProfile({ currency: 'GBP' }),
      });
      expect(readZipEntryText(new Uint8Array(gbpDocx), 'word/document.xml')).toContain('\u00A32,500.00');

      const jpyDocx = await generateDocxBuffer({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'JPY', total: '10000' }) },
        companyProfile: buildProfile({ currency: 'JPY', roundingPrecision: 0 }),
      });
      expect(readZipEntryText(new Uint8Array(jpyDocx), 'word/document.xml')).toContain('\u00A510,000');
    });

    it('writes canonical UTF-8 currency number formats in XLSX styles.xml while keeping numeric cells', () => {
      const inrXlsx = generateXlsxBytes({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'INR', total: '125000.00' }) },
        companyProfile: buildProfile({ currency: 'INR', roundingPrecision: 2 }),
      });
      const inrStyles = readZipEntryText(inrXlsx, 'xl/styles.xml');
      const inrSheet = readZipEntryText(inrXlsx, 'xl/worksheets/sheet1.xml');
      expect(inrStyles).toContain('\u20B9');
      expect(inrStyles).not.toContain('â‚¹');
      expect(inrSheet).toMatch(/t="n"[^>]*><v>125000<\/v>/);

      const jpyXlsx = generateXlsxBytes({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'JPY', total: '10000' }) },
        companyProfile: buildProfile({ currency: 'JPY', roundingPrecision: 0 }),
      });
      const jpyStyles = readZipEntryText(jpyXlsx, 'xl/styles.xml');
      expect(jpyStyles).toContain('\u00A5');
      expect(jpyStyles).toContain('#,##0');

      const codeModeLayout = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        currencyDisplayMode: 'code' as const,
      };
      const codeXlsx = generateXlsxBytes({
        document: { type: 'INVOICE', data: buildInvoice({ currency: 'INR' }) },
        companyProfile: buildProfile({ currency: 'INR' }),
        layoutOverride: codeModeLayout,
      });
      expect(readZipEntryText(codeXlsx, 'xl/styles.xml')).toContain('INR ');
    });

    it('aligns JPG/PNG planner and Browser Print View with canonical formatMoney and Unicode font stacks', () => {
      const measuredStrings: string[] = [];
      const profile = buildProfile({ currency: 'INR', roundingPrecision: 2 });
      const layoutBoth = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        currencyDisplayMode: 'both' as const,
      };
      // Omitting document.currency must still fall back to companyProfile.currency (INR) and honor displayMode='both'
      const invoiceWithoutCurrency = buildInvoice({ currency: '' });

      planImageExportPages(
        {
          document: { type: 'INVOICE', data: invoiceWithoutCurrency },
          companyProfile: profile,
          layoutOverride: layoutBoth,
        },
        'standard',
        {
          measureTextPt: (text) => {
            measuredStrings.push(text);
            return text.length * 5;
          },
        }
      );

      expect(measuredStrings.some((s) => s.includes('\u20B91,25,000.00 (INR)'))).toBe(true);

      // Browser Print View imports canonical formatMoney & loads Noto Sans Kannada covering ₹ (U+20B9)
      const printViewSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/client/components/print/PrintableDocumentView.tsx'),
        'utf8'
      );
      const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
      expect(printViewSrc).toContain("import { formatMoney, normalizeCurrencyCode } from '../../../shared/currency.ts'");
      expect(printViewSrc).toContain("'Noto Sans Kannada'");
      expect(mainSrc).toContain("@fontsource/noto-sans-kannada/400.css");
      expect(mainSrc).toContain("@fontsource/noto-sans-kannada/700.css");
    });
  });
});
