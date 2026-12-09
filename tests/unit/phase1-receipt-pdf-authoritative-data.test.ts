import zlib from 'node:zlib';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { resetDocumentFontAssetsCache } from '../../src/server/services/document-fonts.js';
import { prisma } from '../../src/server/db/client.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';
import {
  adjustPostTableBlocksForFallbackReceipt,
  buildVoidReceiptNotice,
  estimateVoidReceiptBannerHeightMm,
} from '../../src/shared/export/document-branding.ts';
import type {
  AuthUser,
  CompanyProfile,
  CustomerReceiptItem,
  InvoiceItem,
  QuotationItem,
} from '../../src/shared/types.ts';

// ---------------------------------------------------------------------------
// Zero-Dependency PDF /ToUnicode Text & ZIP/DOCX Entry Inspection Helpers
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

function extractPdfUnicodeText(pdfBuffer: Buffer): string {
  const latin = pdfBuffer.toString('latin1');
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
                rawStream.subarray(
                  0,
                  rawStream.length - (rawStream[rawStream.length - 1] === 0x0a ? 1 : 0)
                )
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

  const cmapsByObj = new Map<number, Map<string, string>>();
  for (const [objNum, obj] of objects.entries()) {
    if (!obj.stream) continue;
    const text = obj.stream.toString('latin1');
    if (!text.includes('begincmap')) continue;
    const glyphMap = new Map<string, string>();

    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        glyphMap.set(pair[1].toUpperCase(), decodePdfUtf16BeHex(pair[2]));
      }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const rangeBody = block[1];
      for (const range of rangeBody.matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g
      )) {
        const start = parseInt(range[1], 16);
        const end = parseInt(range[2], 16);
        const hexLen = range[1].length;
        const targets = Array.from(range[3].matchAll(/<([0-9A-Fa-f]+)>/g)).map((m) => m[1]);
        for (let code = start, idx = 0; code <= end && idx < targets.length; code++, idx++) {
          const srcHex = code.toString(16).toUpperCase().padStart(hexLen, '0');
          glyphMap.set(srcHex, decodePdfUtf16BeHex(targets[idx]));
        }
      }
      for (const range of rangeBody.matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
      )) {
        const start = parseInt(range[1], 16);
        const end = parseInt(range[2], 16);
        const hexLen = range[1].length;
        let dst = parseInt(range[3], 16);
        for (let code = start; code <= end; code++, dst++) {
          const srcHex = code.toString(16).toUpperCase().padStart(hexLen, '0');
          if (!glyphMap.has(srcHex)) {
            glyphMap.set(srcHex, String.fromCodePoint(dst));
          }
        }
      }
    }
    cmapsByObj.set(objNum, glyphMap);
  }

  const cmapByFontObj = new Map<number, Map<string, string>>();
  for (const [objNum, obj] of objects.entries()) {
    const tuMatch = obj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (tuMatch) {
      const cmap = cmapsByObj.get(Number(tuMatch[1]));
      if (cmap) cmapByFontObj.set(objNum, cmap);
    }
  }

  const fontAliasToCmap = new Map<string, Map<string, string>>();
  for (const obj of objects.values()) {
    const fontBlock = obj.dict.match(/\/Font\s*<<([\s\S]*?)>>/);
    if (!fontBlock) continue;
    for (const ref of fontBlock[1].matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const cmap = cmapByFontObj.get(Number(ref[2]));
      if (cmap) fontAliasToCmap.set(ref[1], cmap);
    }
  }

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
        for (let i = 0; i + 3 < upper.length; i += 4) {
          const code = upper.slice(i, i + 4);
          line += cmap.get(code) ?? '';
        }
      }
      if (line) extractedChunks.push(line);
    }
  }

  return extractedChunks.join('\n');
}

function extractPdfInflatedContentStreams(pdfBuffer: Buffer): string {
  const latin = pdfBuffer.toString('latin1');
  const streams: string[] = [];
  const objRegex = /(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g;
  let objMatch: RegExpExecArray | null;

  while ((objMatch = objRegex.exec(latin)) !== null) {
    const body = objMatch[2];
    const streamIdx = body.indexOf('stream');
    if (streamIdx < 0) continue;
    const dict = body.slice(0, streamIdx);
    const endStreamIdx = body.lastIndexOf('endstream');
    if (endStreamIdx <= streamIdx) continue;
    let dataStart = streamIdx + 'stream'.length;
    if (body[dataStart] === '\r' && body[dataStart + 1] === '\n') dataStart += 2;
    else if (body[dataStart] === '\n') dataStart += 1;

    const absObjStart = objMatch.index + objMatch[0].indexOf(body);
    const rawStream = pdfBuffer.subarray(absObjStart + dataStart, absObjStart + endStreamIdx);
    let decoded: Buffer | null = rawStream;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        decoded = zlib.inflateSync(rawStream);
      } catch {
        try {
          decoded = zlib.inflateSync(
            rawStream.subarray(
              0,
              rawStream.length - (rawStream[rawStream.length - 1] === 0x0a ? 1 : 0)
            )
          );
        } catch {
          decoded = null;
        }
      }
    }
    if (!decoded) continue;
    const text = decoded.toString('latin1');
    if (text.includes('BT') || text.includes('re') || text.includes('Tf')) {
      streams.push(text);
    }
  }
  return streams.join('\n');
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_B_ID = '22222222-2222-4222-8222-222222222222';

const adminActor: AuthUser = {
  id: 'user-adm-1',
  userId: 'user-adm-1',
  companyId: COMPANY_A_ID,
  email: 'admin@tenant-a.test',
  fullName: 'Tenant A Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const companyProfileA: CompanyProfile = {
  id: COMPANY_A_ID,
  name: 'Tenant A Studios Pvt Ltd',
  legalName: 'Tenant A Studios Private Limited',
  code: 'TENANTA',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
  email: 'billing@tenant-a.test',
  phone: '+1 555 010 2020',
  addressLine1: '100 Main Plaza',
  city: 'Austin',
  state: 'TX',
  postalCode: '78701',
  country: 'USA',
  logoUrl: null,
  defaultDocumentLanguage: 'EN',
  printSettings: createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' }),
};

function buildPersistedReceiptRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rct-persisted-001',
    companyId: COMPANY_A_ID,
    receiptNumber: 'RCT-2026-0042',
    receiptDate: new Date('2026-05-14T00:00:00.000Z'),
    customerId: 'cust-real-001',
    amount: new Decimal('1250.0000'),
    allocatedTotal: new Decimal('900.0000'),
    unallocatedAmount: new Decimal('350.0000'),
    paymentMethod: 'BANK_TRANSFER' as const,
    referenceNumber: 'UTR-PERSISTED-9911',
    receivingLedgerId: 'ldr-bank-real-1',
    receivableLedgerId: 'ldr-ar-real-1',
    journalEntryId: 'je-real-001',
    status: 'POSTED' as const,
    notes: 'Persisted DB narration for May milestone',
    voidedAt: null,
    voidReason: null,
    createdAt: new Date('2026-05-14T10:00:00.000Z'),
    company: { currency: 'USD' },
    customer: { name: 'Persisted Horizon Client LLC' },
    receivingLedger: { name: 'Persisted HDFC Operating Account' },
    receivableLedger: { name: 'Accounts Receivable - Horizon' },
    createdByUser: { fullName: 'Tenant A Admin' },
    voidedByUser: null,
    journalEntry: { voucherNumber: 'JV-2026-0042' },
    allocations: [
      {
        id: 'alloc-real-1',
        receiptId: 'rct-persisted-001',
        invoiceId: 'inv-real-101',
        allocatedAmount: new Decimal('900.0000'),
        invoice: {
          invoiceNumber: 'INV-2026-0101',
          total: new Decimal('1000.0000'),
        },
      },
    ],
    ...overrides,
  };
}

function buildTamperedClientReceiptPayload(overrides: Partial<CustomerReceiptItem> = {}): CustomerReceiptItem {
  return {
    id: 'rct-persisted-001',
    companyId: COMPANY_A_ID,
    receiptNumber: 'RCT-FORGED-9999',
    receiptDate: '2099-01-01',
    customerId: 'cust-forged-999',
    customerName: 'FORGED FAKE CUSTOMER INC',
    currency: 'EUR',
    amount: '999999.0000',
    allocatedTotal: '888888.0000',
    unallocatedAmount: '111111.0000',
    paymentMethod: 'CASH',
    referenceNumber: 'FORGED-REF-0000',
    receivingLedgerId: 'ldr-forged-bank',
    receivingLedgerName: 'FORGED OFFSHORE BANK',
    receivableLedgerId: 'ldr-forged-ar',
    receivableLedgerName: 'FORGED AR',
    journalEntryId: 'je-forged',
    journalVoucherNumber: 'JV-FORGED',
    status: 'VOID',
    notes: 'FORGED CLIENT NOTES SHOULD NEVER APPEAR',
    voidedAt: null,
    voidedByUserName: null,
    voidReason: null,
    createdByUserName: 'Attacker',
    createdAt: '2099-01-01T00:00:00.000Z',
    allocations: [
      {
        id: 'alloc-forged-1',
        receiptId: 'rct-persisted-001',
        invoiceId: 'inv-forged-1',
        invoiceNumber: 'INV-FORGED-7777',
        invoiceTotal: '888888.0000',
        allocatedAmount: '888888.0000',
      },
    ],
    ...overrides,
  };
}

describe('Phase 1 Task B — Authoritative Server-Side Receipt Export Integrity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetDocumentFontAssetsCache();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(companyProfileA);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
    vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockResolvedValue(null);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDocumentFontAssetsCache();
  });

  it('rebuilds RECEIPT PDF strictly from persisted DB data, ignoring tampered client amount, customer, date, reference, notes, number, and method', async () => {
    const persisted = buildPersistedReceiptRecord();
    const findUniqueSpy = vi
      .spyOn(prisma.customerReceipt, 'findUnique')
      .mockResolvedValue(persisted as never);
    const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

    const tamperedClientReceipt = buildTamperedClientReceiptPayload();

    const result = await DocumentExportService.exportDocument(
      adminActor,
      {
        document: { type: 'RECEIPT', data: tamperedClientReceipt },
        isDraftPreview: true, // Forged preview flag must also be ignored for persisted receipts
      },
      'pdf'
    );

    expect(findUniqueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rct-persisted-001' },
      })
    );
    expect(result.mimeType).toBe('application/pdf');
    expect(result.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(result.fileName).toContain('RCT-2026-0042');
    expect(result.fileName).not.toContain('RCT-FORGED-9999');

    const extractedPdfText = extractPdfUnicodeText(result.buffer);

    // Persisted DB values MUST appear in the rendered PDF (including ledger & allocations)
    expect(extractedPdfText).toContain('RCT-2026-0042');
    expect(extractedPdfText).toContain('Persisted Horizon Client LLC');
    expect(extractedPdfText).toContain('Persisted HDFC Operating Account');
    expect(extractedPdfText).toContain('INV-2026-0101');
    expect(extractedPdfText).toContain('$1,000.00');
    expect(extractedPdfText).toContain('2026-05-14');
    expect(extractedPdfText).toContain('BANK TRANSFER');
    expect(extractedPdfText).toContain('UTR-PERSISTED-9911');
    expect(extractedPdfText).toContain('POSTED');
    expect(extractedPdfText).toContain('$1,250.00');
    expect(extractedPdfText).toContain('$900.00');
    expect(extractedPdfText).toContain('$350.00');
    expect(extractedPdfText).toContain('Persisted DB narration for May milestone');

    // Tampered client values MUST NEVER appear in the rendered PDF
    expect(extractedPdfText).not.toContain('RCT-FORGED-9999');
    expect(extractedPdfText).not.toContain('FORGED FAKE CUSTOMER INC');
    expect(extractedPdfText).not.toContain('FORGED OFFSHORE BANK');
    expect(extractedPdfText).not.toContain('INV-FORGED-7777');
    expect(extractedPdfText).not.toContain('2099-01-01');
    expect(extractedPdfText).not.toContain('999,999');
    expect(extractedPdfText).not.toContain('888,888');
    expect(extractedPdfText).not.toContain('111,111');
    expect(extractedPdfText).not.toContain('FORGED-REF-0000');
    expect(extractedPdfText).not.toContain('FORGED CLIENT NOTES SHOULD NEVER APPEAR');

    // Audit log must record the authoritative persisted receipt number
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: 'RECEIPT',
        entityId: 'rct-persisted-001',
        details: expect.objectContaining({
          documentNumber: 'RCT-2026-0042',
        }),
      })
    );
  });

  it('rebuilds RECEIPT DOCX strictly from persisted DB allocations, ledger name, and financials (tampered client allocations cannot override)', async () => {
    const persisted = buildPersistedReceiptRecord();
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(persisted as never);

    const tamperedClientReceipt = buildTamperedClientReceiptPayload();
    const result = await DocumentExportService.exportDocument(
      adminActor,
      {
        document: { type: 'RECEIPT', data: tamperedClientReceipt },
      },
      'docx'
    );

    expect(result.fileName).toContain('RCT-2026-0042');
    expect(result.fileName).not.toContain('RCT-FORGED-9999');

    const docXml = readZipEntryText(new Uint8Array(result.buffer), 'word/document.xml');

    // Persisted DB receipt, referenceNumber & allocation values MUST appear
    expect(docXml).toContain('RCT-2026-0042');
    expect(docXml).toContain('Persisted Horizon Client LLC');
    expect(docXml).toContain('Persisted HDFC Operating Account');
    expect(docXml).toContain('UTR-PERSISTED-9911');
    expect(docXml).toContain('INV-2026-0101');
    expect(docXml).toContain('$1,000.00');
    expect(docXml).toContain('$1,250.00');
    expect(docXml).toContain('$900.00');
    expect(docXml).toContain('$350.00');
    expect(docXml).toContain('Persisted DB narration for May milestone');

    // Tampered client values & allocations MUST NOT appear
    expect(docXml).not.toContain('INV-FORGED-7777');
    expect(docXml).not.toContain('FORGED OFFSHORE BANK');
    expect(docXml).not.toContain('FORGED-REF-0000');
    expect(docXml).not.toContain('FORGED FAKE CUSTOMER INC');
    expect(docXml).not.toContain('888,888');
    expect(docXml).not.toContain('999,999');
  });

  it('restricts layoutOverride on persisted RECEIPT exports to safe presentation settings and blocks forged titles/headers/footers/terms/signatory/visibility (F-04)', async () => {
    const persisted = buildPersistedReceiptRecord();
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(persisted as never);

    const baseReceiptLayout = companyProfileA.printSettings!.layouts.RECEIPT;
    const maliciousOverride = {
      ...baseReceiptLayout,
      paperSize: 'Letter' as const,
      orientation: 'landscape' as const,
      language: 'EN' as const,
      customDocumentTitle: 'FORGED PAID IN FULL CERTIFICATE',
      headerText: 'FORGED HEADER SPOOF',
      footerText: 'FORGED FOOTER SPOOF',
      defaultTermsText: 'FORGED TERMS SPOOF',
      signatoryName: 'FORGED SIGNATORY SPOOF',
      signatoryTitle: 'FORGED TITLE SPOOF',
      showTotalsSummary: false,
      elements: {
        ...baseReceiptLayout.elements,
        customerDetails: { ...baseReceiptLayout.elements.customerDetails, visible: false },
        dates: { ...baseReceiptLayout.elements.dates, visible: false },
        tableHeadings: { ...baseReceiptLayout.elements.tableHeadings, visible: false },
        financialTotals: { ...baseReceiptLayout.elements.financialTotals, visible: false },
      },
    };

    const pdfRes = await DocumentExportService.exportDocument(
      adminActor,
      {
        document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
        layoutOverride: maliciousOverride,
      },
      'pdf'
    );
    const docxRes = await DocumentExportService.exportDocument(
      adminActor,
      {
        document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
        layoutOverride: maliciousOverride,
      },
      'docx'
    );

    const pdfText = extractPdfUnicodeText(pdfRes.buffer);
    const docxXml = readZipEntryText(new Uint8Array(docxRes.buffer), 'word/document.xml');

    for (const content of [pdfText, docxXml]) {
      expect(content).toContain('RCT-2026-0042');
      expect(content).toContain('Persisted Horizon Client LLC');
      expect(content).toContain('Persisted HDFC Operating Account');
      expect(content).toContain('INV-2026-0101');
      expect(content).toContain('$1,250.00');
      expect(content).toContain('$900.00');
      expect(content).toContain('$350.00');

      expect(content).not.toContain('FORGED PAID IN FULL CERTIFICATE');
      expect(content).not.toContain('FORGED HEADER SPOOF');
      expect(content).not.toContain('FORGED FOOTER SPOOF');
      expect(content).not.toContain('FORGED TERMS SPOOF');
      expect(content).not.toContain('FORGED SIGNATORY SPOOF');
      expect(content).not.toContain('FORGED TITLE SPOOF');
    }
    // Safe presentation override (landscape LETTER) still takes effect in DOCX section properties
    expect(docxXml).toContain('w:orient="landscape"');
  });

  it('renders VOID RECEIPT prominently with -VOID filename suffix and persisted void metadata in PDF and DOCX, without inventing missing fields (F-05)', async () => {
    const voidedWithDetails = buildPersistedReceiptRecord({
      status: 'VOID',
      voidReason: 'Duplicate bank transfer recorded',
      voidedAt: new Date('2026-05-15T14:30:00.000Z'),
      voidedByUser: { fullName: 'Chief Audit Officer' },
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(voidedWithDetails as never);

    const pdfVoid = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload({ status: 'POSTED' }) } },
      'pdf'
    );
    const docxVoid = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload({ status: 'POSTED' }) } },
      'docx'
    );

    expect(pdfVoid.fileName).toBe('RCT-2026-0042-VOID.pdf');
    expect(docxVoid.fileName).toBe('RCT-2026-0042-VOID.docx');

    const pdfVoidText = extractPdfUnicodeText(pdfVoid.buffer);
    const docxVoidXml = readZipEntryText(new Uint8Array(docxVoid.buffer), 'word/document.xml');

    for (const content of [pdfVoidText, docxVoidXml]) {
      expect(content).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
      expect(content).toContain('Duplicate bank transfer recorded');
      expect(content).toContain('Chief Audit Officer');
      expect(content).toContain('Voided On:');
      expect(content).toContain('VOID');
    }

    // VOID receipt with missing optional void metadata must NOT invent values
    const voidedMinimal = buildPersistedReceiptRecord({
      status: 'VOID',
      voidReason: null,
      voidedAt: null,
      voidedByUser: null,
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(voidedMinimal as never);

    const pdfMinVoid = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'pdf'
    );
    const docxMinVoid = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'docx'
    );

    const pdfMinText = extractPdfUnicodeText(pdfMinVoid.buffer);
    const docxMinXml = readZipEntryText(new Uint8Array(docxMinVoid.buffer), 'word/document.xml');
    for (const content of [pdfMinText, docxMinXml]) {
      expect(content).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
      expect(content).not.toContain('Void Reason:');
      expect(content).not.toContain('Voided On:');
      expect(content).not.toContain('Voided By:');
    }
  });

  it('preserves 4-decimal persisted receipt financial precision in PDF and DOCX output without rounding away sub-cent digits (F-07)', async () => {
    const fourDecimalReceipt = buildPersistedReceiptRecord({
      amount: new Decimal('1250.3456'),
      allocatedTotal: new Decimal('900.1234'),
      unallocatedAmount: new Decimal('350.2222'),
      allocations: [
        {
          id: 'alloc-4dec-1',
          receiptId: 'rct-persisted-001',
          invoiceId: 'inv-4dec-1',
          allocatedAmount: new Decimal('900.1234'),
          invoice: {
            invoiceNumber: 'INV-2026-4DEC',
            total: new Decimal('1000.5555'),
          },
        },
      ],
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(fourDecimalReceipt as never);

    const pdfRes = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'pdf'
    );
    const docxRes = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'docx'
    );

    const pdfText = extractPdfUnicodeText(pdfRes.buffer);
    const docxXml = readZipEntryText(new Uint8Array(docxRes.buffer), 'word/document.xml');

    for (const content of [pdfText, docxXml]) {
      expect(content).toContain('$1,250.3456');
      expect(content).toContain('$900.1234');
      expect(content).toContain('$350.2222');
      expect(content).toContain('$1,000.5555');
    }
  });

  it('fails closed with HTTP 500 on missing customer name, financial totals, allocation fields, or missing currency, and falls back to companyProfile currency instead of hardcoded USD (F-07)', async () => {
    const incompleteCases = [
      buildPersistedReceiptRecord({ customer: { name: '' } }),
      buildPersistedReceiptRecord({ customer: null }),
      buildPersistedReceiptRecord({ allocatedTotal: null }),
      buildPersistedReceiptRecord({ unallocatedAmount: undefined }),
      buildPersistedReceiptRecord({
        allocations: [
          {
            id: 'alloc-bad-1',
            receiptId: 'rct-persisted-001',
            invoiceId: 'inv-bad-1',
            allocatedAmount: null,
            invoice: { invoiceNumber: 'INV-BAD', total: new Decimal('100.0000') },
          },
        ],
      }),
      buildPersistedReceiptRecord({
        allocations: [
          {
            id: 'alloc-bad-2',
            receiptId: 'rct-persisted-001',
            invoiceId: 'inv-bad-2',
            allocatedAmount: new Decimal('50.0000'),
            invoice: { invoiceNumber: '', total: new Decimal('100.0000') },
          },
        ],
      }),
    ];

    for (const brokenRecord of incompleteCases) {
      vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValueOnce(brokenRecord as never);
      await expect(
        DocumentExportService.exportDocument(
          adminActor,
          { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 500 });
    }

    // Missing record.company.currency must fall back to server companyProfile.currency (EUR), NOT hardcoded USD
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValueOnce({
      ...companyProfileA,
      currency: 'EUR',
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValueOnce(
      buildPersistedReceiptRecord({ company: null }) as never
    );

    const eurDocx = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'docx'
    );
    const eurXml = readZipEntryText(new Uint8Array(eurDocx.buffer), 'word/document.xml');
    expect(eurXml).toContain('EUR');
    expect(eurXml).not.toContain('Currency: USD');

    // Missing BOTH record.company.currency and companyProfile.currency must fail closed with HTTP 500
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValueOnce({
      ...companyProfileA,
      currency: '',
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValueOnce(
      buildPersistedReceiptRecord({ company: null }) as never
    );
    await expect(
      DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 500 });
  });

  it('rejects cross-tenant RECEIPT export with 403 and leaks zero fields from the other company receipt', async () => {
    const otherTenantReceipt = buildPersistedReceiptRecord({
      id: 'rct-tenant-b-secret',
      companyId: COMPANY_B_ID,
      receiptNumber: 'RCT-SECRET-B-777',
      customer: { name: 'Confidential Tenant B Customer' },
      notes: 'Top secret settlement terms',
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(otherTenantReceipt as never);

    // Client spoofs actor.companyId in request body to attempt IDOR against Tenant B receipt ID
    const spoofedPayload = buildTamperedClientReceiptPayload({
      id: 'rct-tenant-b-secret',
      companyId: COMPANY_A_ID,
    });

    let caughtError: (Error & { statusCode?: number }) | null = null;
    try {
      await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: spoofedPayload } },
        'pdf'
      );
    } catch (err) {
      caughtError = err as Error & { statusCode?: number };
    }

    expect(caughtError).not.toBeNull();
    expect(caughtError?.statusCode).toBe(403);
    expect(caughtError?.message).toMatch(/another company/i);
    expect(caughtError?.message).not.toContain('RCT-SECRET-B-777');
    expect(caughtError?.message).not.toContain('Confidential Tenant B Customer');
    expect(caughtError?.message).not.toContain('Top secret settlement terms');
  });

  it('rejects nonexistent RECEIPT export with 404', async () => {
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(null as never);

    await expect(
      DocumentExportService.exportDocument(
        adminActor,
        {
          document: {
            type: 'RECEIPT',
            data: buildTamperedClientReceiptPayload({ id: 'rct-does-not-exist' }),
          },
        },
        'pdf'
      )
    ).rejects.toMatchObject({
      statusCode: 404,
      message: 'RECEIPT document not found.',
    });
  });

  it('rejects RECEIPT export when persisted receipt status is not permitted (e.g. DRAFT)', async () => {
    const invalidStatusReceipt = buildPersistedReceiptRecord({ status: 'DRAFT' });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(invalidStatusReceipt as never);

    await expect(
      DocumentExportService.exportDocument(
        adminActor,
        {
          document: {
            type: 'RECEIPT',
            data: buildTamperedClientReceiptPayload(),
          },
        },
        'pdf'
      )
    ).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('keeps existing QUOTATION and INVOICE PDF export behavior intact', async () => {
    const quotation: QuotationItem = {
      id: 'qt-001',
      companyId: COMPANY_A_ID,
      quotationNumber: 'QT-2026-0007',
      customerId: 'cust-1',
      customerName: 'Quotation Client Corp',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      quotationDate: '2026-05-01',
      validUntilDate: '2026-05-31',
      status: 'SENT',
      currency: 'USD',
      subtotal: '500.00',
      discountTotal: '0.00',
      taxTotal: '50.00',
      total: '550.00',
      notes: 'Valid for 30 days',
      terms: 'Net 15',
      documentTitle: null,
      convertedToInvoiceId: null,
      lines: [
        {
          id: 'ql-1',
          lineNumber: 1,
          itemDescription: 'Advisory Retainer',
          quantity: '1',
          unitPrice: '500.00',
          discountAmount: '0.00',
          taxRate: '10',
          taxAmount: '50.00',
          lineTotal: '550.00',
        },
      ],
      createdAt: '2026-05-01T00:00:00.000Z',
    };

    const invoice: InvoiceItem = {
      id: 'inv-001',
      companyId: COMPANY_A_ID,
      invoiceNumber: 'INV-2026-0088',
      quotationId: null,
      customerId: 'cust-1',
      customerName: 'Invoice Client Corp',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      customerTaxId: null,
      invoiceDate: '2026-05-05',
      dueDate: '2026-05-20',
      status: 'ISSUED',
      currency: 'USD',
      subtotal: '1000.00',
      discountTotal: '0.00',
      taxTotal: '100.00',
      total: '1100.00',
      amountPaid: '100.00',
      balanceDue: '1000.00',
      notes: 'Standard invoice',
      terms: 'Net 15',
      documentTitle: null,
      journalEntryId: null,
      issuedAt: '2026-05-05T00:00:00.000Z',
      voidedAt: null,
      voidReason: null,
      lines: [
        {
          id: 'il-1',
          lineNumber: 1,
          itemDescription: 'Implementation Services',
          quantity: '1',
          unitPrice: '1000.00',
          discountAmount: '0.00',
          taxRate: '10',
          taxAmount: '100.00',
          lineTotal: '1100.00',
        },
      ],
      createdAt: '2026-05-05T00:00:00.000Z',
    };

    vi.spyOn(prisma.quotation, 'findUnique').mockResolvedValue({
      id: quotation.id,
      companyId: COMPANY_A_ID,
      status: 'SENT',
    } as never);
    vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue({
      id: invoice.id,
      companyId: COMPANY_A_ID,
      status: 'ISSUED',
      balanceDue: new Decimal('1000.0000'),
    } as never);

    const qtPdf = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'QUOTATION', data: quotation } },
      'pdf'
    );
    expect(qtPdf.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(qtPdf.fileName).toContain('QT-2026-0007');
    expect(extractPdfUnicodeText(qtPdf.buffer)).toContain('QT-2026-0007');

    const invPdf = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'INVOICE', data: invoice } },
      'pdf'
    );
    expect(invPdf.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(invPdf.fileName).toContain('INV-2026-0088');
    expect(extractPdfUnicodeText(invPdf.buffer)).toContain('INV-2026-0088');
  });

  it('renders VOID receipt with finite fallback geometry and zero NaN coordinates in PDF and DOCX when visualLayoutEnabled=true and tableHeadings is unconfigured (F-05, NEW-01)', async () => {
    const visualSettings = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' });
    visualSettings.layouts.RECEIPT.visualLayoutEnabled = true;
    // Place financialTotals close to top of body to verify fallback post-table shifting does not crash or emit NaN
    visualSettings.layouts.RECEIPT.elements.financialTotals = {
      ...visualSettings.layouts.RECEIPT.elements.financialTotals,
      visible: true,
      yMm: 90,
    };
    delete (visualSettings.layouts.RECEIPT.elements as unknown as Record<string, unknown>).tableHeadings;

    const visualUnconfiguredProfile: CompanyProfile = {
      ...companyProfileA,
      printSettings: visualSettings,
    };
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(visualUnconfiguredProfile);

    const voidCases = [
      {
        label: 'with allocations',
        record: buildPersistedReceiptRecord({
          status: 'VOID',
          voidReason: 'Reversed duplicate remittance',
          voidedAt: new Date('2026-05-16T09:15:00.000Z'),
          voidedByUser: { fullName: 'Audit Controller' },
        }),
        expectAllocation: true,
      },
      {
        label: 'without allocations',
        record: buildPersistedReceiptRecord({
          status: 'VOID',
          allocatedTotal: new Decimal('0.0000'),
          unallocatedAmount: new Decimal('1250.0000'),
          allocations: [],
          voidReason: 'Unallocated advance reversed',
          voidedAt: new Date('2026-05-16T09:20:00.000Z'),
          voidedByUser: { fullName: 'Audit Controller' },
        }),
        expectAllocation: false,
      },
    ];

    for (const testCase of voidCases) {
      vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(testCase.record as never);

      const pdfRes = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
        'pdf'
      );
      const docxRes = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
        'docx'
      );

      expect(pdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfRes.fileName).toBe('RCT-2026-0042-VOID.pdf');
      expect(docxRes.fileName).toBe('RCT-2026-0042-VOID.docx');

      const pdfStreams = extractPdfInflatedContentStreams(pdfRes.buffer);
      const pdfText = extractPdfUnicodeText(pdfRes.buffer);
      const docxXml = readZipEntryText(new Uint8Array(docxRes.buffer), 'word/document.xml');

      // Zero NaN / Infinity tokens in PDF content streams or DOCX XML
      expect(pdfStreams).not.toMatch(/\bNaN\b|\bInfinity\b/);
      expect(docxXml).not.toMatch(/\bNaN\b|\bInfinity\b/);

      for (const content of [pdfText, docxXml]) {
        expect(content).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(content).toContain(String(testCase.record.voidReason));
        expect(content).toContain('Audit Controller');
        expect(content).toContain('$1,250.00');
        if (testCase.expectAllocation) {
          expect(content).toContain('INV-2026-0101');
          expect(content).toContain('$900.00');
        }
      }
    }
  });

  it('buildVoidReceiptNotice omits Voided On when voidedAt is null, blank, or invalid instead of emitting a dash placeholder (NEW-06)', async () => {
    const validNotice = buildVoidReceiptNotice(
      {
        type: 'RECEIPT',
        data: buildTamperedClientReceiptPayload({
          status: 'VOID',
          voidReason: 'Duplicate entry',
          voidedAt: '2026-05-15T14:30:00.000Z',
          voidedByUserName: 'Finance Lead',
        }),
      },
      'UTC'
    );
    expect(validNotice).not.toBeNull();
    expect(validNotice!.details.map((d) => d.label)).toEqual([
      'Void Reason',
      'Voided On',
      'Voided By',
    ]);
    expect(validNotice!.details[1].value).toContain('UTC');

    for (const invalidVoidedAt of [null, undefined, '', '   ', 'not-a-valid-date']) {
      const notice = buildVoidReceiptNotice(
        {
          type: 'RECEIPT',
          data: buildTamperedClientReceiptPayload({
            status: 'VOID',
            voidReason: 'Manual reversal',
            voidedAt: invalidVoidedAt as unknown as string | null,
            voidedByUserName: 'Finance Lead',
          }),
        },
        'UTC'
      );
      expect(notice).not.toBeNull();
      expect(notice!.details.some((d) => d.label === 'Voided On')).toBe(false);
      expect(notice!.details.some((d) => d.value === '—')).toBe(false);
      expect(notice!.details.map((d) => d.label)).toEqual(['Void Reason', 'Voided By']);
    }

    // End-to-end persisted export with either an invalid Date or invalid string must omit Voided On
    for (const badVoidedAt of [new Date('invalid-date'), 'not-a-valid-date']) {
      const invalidDateVoidRecord = buildPersistedReceiptRecord({
        status: 'VOID',
        voidReason: 'Corrupt legacy timestamp',
        voidedAt: badVoidedAt,
        voidedByUser: { fullName: 'Audit Officer' },
      });
      vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(
        invalidDateVoidRecord as never
      );

      const pdfRes = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
        'pdf'
      );
      const docxRes = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
        'docx'
      );

      const pdfText = extractPdfUnicodeText(pdfRes.buffer);
      const docxXml = readZipEntryText(new Uint8Array(docxRes.buffer), 'word/document.xml');
      for (const content of [pdfText, docxXml]) {
        expect(content).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
        expect(content).toContain('Corrupt legacy timestamp');
        expect(content).toContain('Audit Officer');
        expect(content).not.toContain('Voided On:');
      }
    }
  });

  it('enforces server-persisted showTotalsSummary parity in PDF and DOCX across legacy and visual modes while blocking client layoutOverride tampering (NEW-08)', async () => {
    const persisted = buildPersistedReceiptRecord();
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(persisted as never);

    for (const visualMode of [false, true]) {
      // Case 1: Trusted server profile has showTotalsSummary = false; client tries to override to true
      const settingsHidden = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' });
      settingsHidden.layouts.RECEIPT.visualLayoutEnabled = visualMode;
      settingsHidden.layouts.RECEIPT.showTotalsSummary = false;
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...companyProfileA,
        printSettings: settingsHidden,
      });

      const spoofedShowOverride = {
        ...settingsHidden.layouts.RECEIPT,
        showTotalsSummary: true,
      };

      const hiddenPdf = await DocumentExportService.exportDocument(
        adminActor,
        {
          document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
          layoutOverride: spoofedShowOverride,
        },
        'pdf'
      );
      const hiddenDocx = await DocumentExportService.exportDocument(
        adminActor,
        {
          document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
          layoutOverride: spoofedShowOverride,
        },
        'docx'
      );

      const hiddenPdfText = extractPdfUnicodeText(hiddenPdf.buffer);
      const hiddenDocxXml = readZipEntryText(new Uint8Array(hiddenDocx.buffer), 'word/document.xml');
      for (const content of [hiddenPdfText, hiddenDocxXml]) {
        expect(content).toContain('$1,250.00');
        expect(content).toContain('INV-2026-0101');
        expect(content).not.toContain('Allocated to Invoices');
        expect(content).not.toContain('Unallocated Credit');
      }

      // Case 2: Trusted server profile has showTotalsSummary = true; client tries to override to false
      const settingsShown = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' });
      settingsShown.layouts.RECEIPT.visualLayoutEnabled = visualMode;
      settingsShown.layouts.RECEIPT.showTotalsSummary = true;
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...companyProfileA,
        printSettings: settingsShown,
      });

      const spoofedHideOverride = {
        ...settingsShown.layouts.RECEIPT,
        showTotalsSummary: false,
      };

      const shownPdf = await DocumentExportService.exportDocument(
        adminActor,
        {
          document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
          layoutOverride: spoofedHideOverride,
        },
        'pdf'
      );
      const shownDocx = await DocumentExportService.exportDocument(
        adminActor,
        {
          document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() },
          layoutOverride: spoofedHideOverride,
        },
        'docx'
      );

      const shownPdfText = extractPdfUnicodeText(shownPdf.buffer);
      const shownDocxXml = readZipEntryText(new Uint8Array(shownDocx.buffer), 'word/document.xml');
      for (const content of [shownPdfText, shownDocxXml]) {
        expect(content).toContain('Allocated to Invoices');
        expect(content).toContain('Unallocated Credit');
        expect(content).toContain('$350.00');
      }
    }
  });

  it('uses band-aware collision push-down for fallback VOID receipts so distant signatoryLabels stays in place while genuine overflow flags Page 2', () => {
    // Default A4 portrait layout where financialTotals collides with fallback receipt bottom (153mm),
    // termsAndConditions cascades cleanly below financialTotals, and distant signatoryLabels (262mm)
    // retains its exact saved position without falsely triggering Page-1 overflow.
    const defaultBlocks = [
      { key: 'bankDetails', xMm: 14, yMm: 90, widthMm: 91, heightMm: 28 },
      { key: 'financialTotals', xMm: 116, yMm: 90, widthMm: 80, heightMm: 31 },
      { key: 'termsAndConditions', xMm: 14, yMm: 153, widthMm: 182, heightMm: 16 },
      { key: 'seal', xMm: 124, yMm: 245, widthMm: 20, heightMm: 20 },
      { key: 'signature', xMm: 150, yMm: 245, widthMm: 46, heightMm: 16 },
      { key: 'signatoryLabels', xMm: 150, yMm: 262, widthMm: 46, heightMm: 12 },
    ];

    const fitsResult = adjustPostTableBlocksForFallbackReceipt(defaultBlocks, 153, 269);
    expect(fitsResult.overflowedPage1).toBe(false);
    const fitsByKey = new Map(fitsResult.blocks.map((b) => [b.key, b]));
    // Horizontal siblings bankDetails + financialTotals shift together to 156mm
    expect(fitsByKey.get('bankDetails')?.yMm).toBe(156);
    expect(fitsByKey.get('financialTotals')?.yMm).toBe(156);
    // termsAndConditions cascades cleanly below financialTotals (156 + 31 + 3 = 190mm)
    expect(fitsByKey.get('termsAndConditions')?.yMm).toBe(190);
    // Distant non-colliding seal, signature, and signatoryLabels keep their exact saved Y
    expect(fitsByKey.get('seal')?.yMm).toBe(245);
    expect(fitsByKey.get('signature')?.yMm).toBe(245);
    expect(fitsByKey.get('signatoryLabels')?.yMm).toBe(262);

    // Genuine overflow: tall fallback receipt body pushes shifted termsAndConditions past footerTopLimitMm
    const overflowResult = adjustPostTableBlocksForFallbackReceipt(defaultBlocks, 225, 269);
    expect(overflowResult.overflowedPage1).toBe(true);
    const overByKey = new Map(overflowResult.blocks.map((b) => [b.key, b]));
    expect(overByKey.get('financialTotals')?.yMm).toBe(228);
    expect(overByKey.get('termsAndConditions')?.yMm).toBe(262);
    expect((overByKey.get('termsAndConditions')?.yMm ?? 0) + 16).toBeGreaterThan(269.5);
  });

  it('estimateVoidReceiptBannerHeightMm accounts for wrapped voidReason text and boxWidthMm without overestimating short notices', () => {
    expect(estimateVoidReceiptBannerHeightMm(null)).toBe(0);

    const shortNotice = buildVoidReceiptNotice(
      {
        type: 'RECEIPT',
        data: buildTamperedClientReceiptPayload({
          status: 'VOID',
          voidReason: 'Bank recall',
          voidedAt: '2026-05-15T14:30:00.000Z',
          voidedByUserName: 'Finance Lead',
        }),
      },
      'UTC'
    );
    const longNotice = buildVoidReceiptNotice(
      {
        type: 'RECEIPT',
        data: buildTamperedClientReceiptPayload({
          status: 'VOID',
          voidReason:
            'Duplicate receipt posted against invoice INV-2026-0101 after automated bank feed reconciliation retry; reversed per finance controller approval and audit trail reference AUD-2026-998877 with full credit note verification across Q2 ledger closing.',
          voidedAt: '2026-05-15T14:30:00.000Z',
          voidedByUserName: 'Finance Lead',
        }),
      },
      'UTC'
    );

    const shortWideH = estimateVoidReceiptBannerHeightMm(shortNotice, 180);
    const longWideH = estimateVoidReceiptBannerHeightMm(longNotice, 180);
    const longNarrowH = estimateVoidReceiptBannerHeightMm(longNotice, 95);

    expect(Number.isFinite(shortWideH)).toBe(true);
    expect(shortWideH).toBeGreaterThanOrEqual(24);
    expect(shortWideH).toBeLessThanOrEqual(34);
    expect(longWideH).toBeGreaterThan(shortWideH + 4);
    expect(longNarrowH).toBeGreaterThan(longWideH + 4);
  });

  it('keeps default A4 portrait fallback VOID receipt single-page in PDF and DOCX when tableHeadings is unconfigured and financialTotals sits at yMm=90', async () => {
    const voidPersisted = buildPersistedReceiptRecord({
      status: 'VOID',
      voidReason: 'Duplicate payment entry',
      voidedAt: new Date('2026-05-15T14:30:00.000Z'),
      voidedByUser: { fullName: 'Finance Controller' },
    });
    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue(voidPersisted as never);

    const fallbackSettings = createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' });
    fallbackSettings.layouts.RECEIPT.visualLayoutEnabled = true;
    delete (fallbackSettings.layouts.RECEIPT.elements as unknown as Record<string, unknown>).tableHeadings;
    fallbackSettings.layouts.RECEIPT.elements.financialTotals = {
      ...fallbackSettings.layouts.RECEIPT.elements.financialTotals,
      visible: true,
      yMm: 90,
    };
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
      ...companyProfileA,
      printSettings: fallbackSettings,
    });

    const pdfRes = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'pdf'
    );
    const docxRes = await DocumentExportService.exportDocument(
      adminActor,
      { document: { type: 'RECEIPT', data: buildTamperedClientReceiptPayload() } },
      'docx'
    );

    // Verify PDF did not create a spurious Page 2
    const pdfRaw = pdfRes.buffer.toString('latin1');
    const pageMatches = pdfRaw.match(/\/Type\s*\/Page\b(?!s)/g) ?? [];
    expect(pageMatches.length).toBe(1);

    const pdfText = extractPdfUnicodeText(pdfRes.buffer);
    const docxXml = readZipEntryText(new Uint8Array(docxRes.buffer), 'word/document.xml');
    for (const content of [pdfText, docxXml]) {
      expect(content).toContain('VOID RECEIPT — CANCELLED / NOT VALID');
      expect(content).toContain('Duplicate payment entry');
      expect(content).toContain('Finance Controller');
      expect(content).toContain('$1,250.00');
      expect(content).toContain('INV-2026-0101');
    }
  });
});
