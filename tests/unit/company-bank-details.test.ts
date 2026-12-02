import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { prisma } from '../../src/server/db/client.js';
import { errorHandler } from '../../src/server/middleware/error.middleware.js';
import { AuthController } from '../../src/server/controllers/auth.controller.js';
import { CompanyController } from '../../src/server/controllers/company.controller.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import {
  COMPANY_BANK_DETAILS_SETTING_KEY,
  CompanyService,
  parseStoredCompanyBankDetails,
} from '../../src/server/services/company.service.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import {
  formatBankDetailsBlock,
  resolveBankDetailsPosition,
  resolveDocumentEffectiveBranding,
  resolvePrintableBankDetails,
} from '../../src/shared/export/document-branding.js';
import { generateDocxBuffer } from '../../src/shared/export/docx-builder.js';
import {
  buildDocumentSpreadsheetRows,
  generateXlsxBytes,
} from '../../src/shared/export/xlsx-builder.js';
import {
  createDefaultPrintSettings,
  DOCUMENT_PRINT_SETTING_KEY,
  mergeDocumentPrintSettings,
  validatePrintSettingsPayload,
} from '../../src/shared/print-settings.js';
import { DOCUMENT_BRANDING_SNAPSHOT_PREFIX } from '../../src/shared/branding.js';
import { planImageExportPages } from '../../src/client/utils/invoice-image-export.ts';
import { previewStore } from '../../src/client/services/previewStore.ts';
import {
  hasEffectiveBankPrintPermission,
  PrintableDocumentView,
} from '../../src/client/components/print/PrintableDocumentView.tsx';
import type {
  AuthUser,
  BankDetailsPosition,
  CompanyBankAccountItem,
  CompanyBankDetailsConfig,
  CompanyProfile,
  DocumentBrandingSnapshot,
  InvoiceItem,
  QuotationItem,
  CustomerReceiptItem,
} from '../../src/shared/types.ts';

function readZipEntryText(zipBytes: Uint8Array, targetEntryName: string): string {
  const buf = Buffer.from(zipBytes);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP buffer: EOCD not found');
  }
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);

  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + fileNameLen).toString('utf8');

    if (name === targetEntryName) {
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressed = buf.subarray(dataStart, dataStart + compressedSize);
      if (compressionMethod === 0) return compressed.toString('utf8');
      if (compressionMethod === 8) return zlib.inflateRawSync(compressed).toString('utf8');
      throw new Error(`Unsupported ZIP compression method ${compressionMethod}`);
    }
    ptr += 46 + fileNameLen + extraLen + commentLen;
  }
  throw new Error(`ZIP entry not found: ${targetEntryName}`);
}

function extractXmlPlainText(xml: string): string {
  return xml.replace(/<[^>]+>/g, '');
}

/**
 * Extracts decompressed readable text from a PDFKit-generated PDF buffer by:
 * 1. Parsing PDF indirect objects (`N 0 obj ... endobj`) and inflating FlateDecode streams,
 * 2. Mapping each font resource (`/F1`, `/F2`, ...) to its own `/ToUnicode` CMap stream,
 * 3. Tracking `/F<n> <size> Tf` font switches inside page content streams and decoding
 *    both Type1 literal strings and TrueType glyph-ID hex strings with the active font's CMap.
 */
function extractPdfPlainText(pdfBuffer: Buffer): { text: string; pageCount: number } {
  const latin1 = pdfBuffer.toString('latin1');
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 0;

  // 1. Parse indirect objects and inflate any stream payloads
  const objRaw = new Map<number, string>();
  const objStream = new Map<number, string>();
  const objRegex = /(\d+)\s+0\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = objRegex.exec(latin1)) !== null) {
    const objNum = parseInt(match[1], 10);
    const bodyStart = match.index + match[0].length;
    const endObjIdx = latin1.indexOf('endobj', bodyStart);
    if (endObjIdx === -1) break;
    const rawBody = latin1.slice(bodyStart, endObjIdx);
    objRaw.set(objNum, rawBody);

    const relStreamIdx = rawBody.indexOf('stream');
    if (relStreamIdx !== -1) {
      let absStart = bodyStart + relStreamIdx + 6;
      if (pdfBuffer[absStart] === 0x0d && pdfBuffer[absStart + 1] === 0x0a) absStart += 2;
      else if (pdfBuffer[absStart] === 0x0a) absStart += 1;
      const relEndStreamIdx = rawBody.indexOf('endstream', relStreamIdx + 6);
      if (relEndStreamIdx !== -1) {
        const absEnd = bodyStart + relEndStreamIdx;
        const rawSlice = pdfBuffer.subarray(absStart, absEnd);
        try {
          objStream.set(objNum, zlib.inflateSync(rawSlice).toString('latin1'));
        } catch {
          objStream.set(objNum, rawSlice.toString('latin1'));
        }
      }
    }
    objRegex.lastIndex = endObjIdx + 6;
  }

  const decodeHexUtf16 = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    }
    if (!out && hex.length === 2) {
      out = String.fromCharCode(parseInt(hex, 16));
    }
    return out;
  };

  const parseCMap = (cmapText: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const m of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of m[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        map.set(pair[1].toUpperCase(), decodeHexUtf16(pair[2]));
      }
    }
    for (const m of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      const block = m[1];
      // Form 1: <start> <end> <destStart>
      for (const line of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const startCode = parseInt(line[1], 16);
        const endCode = parseInt(line[2], 16);
        let dstCode = parseInt(line[3], 16);
        const padLen = line[1].length;
        for (let code = startCode; code <= endCode; code += 1, dstCode += 1) {
          map.set(code.toString(16).toUpperCase().padStart(padLen, '0'), String.fromCharCode(dstCode));
        }
      }
      // Form 2: <start> <end> [<u1> <u2> ...]
      for (const line of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
        const startCode = parseInt(line[1], 16);
        const padLen = line[1].length;
        const targets = [...line[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((t) => decodeHexUtf16(t[1]));
        targets.forEach((ch, idx) => {
          map.set((startCode + idx).toString(16).toUpperCase().padStart(padLen, '0'), ch);
        });
      }
    }
    return map;
  };

  // 2. Map font resource name (/F1, /F2...) -> CMap
  const fontNameToCMap = new Map<string, Map<string, string>>();
  for (const [, raw] of objRaw.entries()) {
    for (const fontRef of raw.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const fontName = fontRef[1];
      const fontObjNum = parseInt(fontRef[2], 10);
      if (fontNameToCMap.has(fontName)) continue;
      const fontBody = objRaw.get(fontObjNum) || '';
      const toUnicodeMatch = fontBody.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
      if (toUnicodeMatch) {
        const cmapObjNum = parseInt(toUnicodeMatch[1], 10);
        const cmapStream = objStream.get(cmapObjNum);
        if (cmapStream) {
          fontNameToCMap.set(fontName, parseCMap(cmapStream));
        }
      }
    }
  }

  // 3. Decode text operators in content streams using the active font's CMap
  const decodeHexWithFont = (hexRaw: string, fontName: string): string => {
    const hex = hexRaw.toUpperCase();
    const cmap = fontNameToCMap.get(fontName);
    if (cmap && cmap.size > 0) {
      const sampleKey = cmap.keys().next().value as string | undefined;
      const step = sampleKey ? sampleKey.length : 4;
      if (hex.length >= step && hex.length % step === 0) {
        let decoded = '';
        for (let i = 0; i < hex.length; i += step) {
          const ch = cmap.get(hex.slice(i, i + step));
          if (ch !== undefined) decoded += ch;
        }
        return decoded;
      }
    } else if (hex.length >= 2 && hex.length % 2 === 0) {
      let decoded = '';
      for (let i = 0; i < hex.length; i += 2) {
        const code = parseInt(hex.slice(i, i + 2), 16);
        if (code >= 32 && code <= 126) decoded += String.fromCharCode(code);
      }
      return decoded;
    }
    return '';
  };

  const textParts: string[] = [];
  for (const [, stream] of objStream.entries()) {
    if (!stream.includes('BT') || !stream.includes('ET')) continue;
    let currentFont = '';
    const tokenRegex =
      /\/(F\d+)\s+[\d.]+\s+Tf|\[([^\]]*)\]\s*TJ|\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9A-Fa-f]+)>\s*Tj/g;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRegex.exec(stream)) !== null) {
      if (tok[1]) {
        currentFont = tok[1];
      } else if (tok[2] !== undefined) {
        let combined = '';
        for (const item of tok[2].matchAll(/<([0-9A-Fa-f]+)>|\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
          if (item[1]) combined += decodeHexWithFont(item[1], currentFont);
          else if (item[2] !== undefined) combined += item[2].replace(/\\([()\\])/g, '$1');
        }
        if (combined) textParts.push(combined);
      } else if (tok[3] !== undefined) {
        textParts.push(tok[3].replace(/\\([()\\])/g, '$1'));
      } else if (tok[4]) {
        const decoded = decodeHexWithFont(tok[4], currentFont);
        if (decoded) textParts.push(decoded);
      }
    }
  }

  return { text: textParts.join(' ').replace(/\s+/g, ' '), pageCount };
}

const makeActor = (role: AuthUser['role'], companyId = 'comp-a'): AuthUser => ({
  id: `user-${role.toLowerCase()}-${companyId}`,
  userId: `user-${role.toLowerCase()}-${companyId}`,
  companyId,
  email: `${role.toLowerCase()}@${companyId}.example`,
  fullName: `${role} User`,
  role,
  isActive: true,
  tokenVersion: 1,
});

const SAMPLE_BANK_INPUT = {
  accountHolderName: 'CoreERP Technologies Pvt Ltd',
  bankName: 'HDFC Bank',
  accountNumber: '50200012345678',
  ifscCode: 'hdfc0001234',
  branchName: 'Indiranagar, Bengaluru',
  upiId: 'coreerp.payments@hdfcbank',
};

const SAMPLE_BANK_PRINT: CompanyBankDetailsConfig = {
  accountHolderName: 'CoreERP Technologies Pvt Ltd',
  bankName: 'HDFC Bank',
  accountNumber: '50200012345678',
  accountNumberMasked: '**********5678',
  hasAccountNumber: true,
  ifscCode: 'HDFC0001234',
  branchName: 'Indiranagar, Bengaluru',
  upiId: 'coreerp.payments@hdfcbank',
  upiIdMasked: 'co***@hdfcbank',
  hasUpiId: true,
  updatedAt: '2026-11-28T06:00:00.000Z',
};

const SAMPLE_COMPANY_PROFILE: CompanyProfile = {
  id: 'comp-a',
  code: 'COREERP',
  name: 'CoreERP Technologies Pvt Ltd',
  legalName: 'CoreERP Technologies Private Limited',
  taxId: '29AABCC1234D1Z5',
  taxRegistrationNumber: '29AABCC1234D1Z5',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  addressLine1: '100 Feet Road, Indiranagar',
  city: 'Bengaluru',
  state: 'Karnataka',
  postalCode: '560038',
  country: 'India',
  phone: '+91 80 4000 1100',
  email: 'billing@coreerp.example',
};

const SAMPLE_INVOICE: InvoiceItem = {
  id: 'inv-bank-1',
  companyId: 'comp-a',
  invoiceNumber: 'INV-2026-0099',
  quotationId: null,
  customerId: 'cust-1',
  customerName: 'Deccan Digital Productions Pvt Ltd',
  customerEmail: 'accounts@deccandigital.in',
  customerPhone: '+91 80 4123 9900',
  customerAddress: '42 Indiranagar, Bengaluru 560038',
  customerTaxId: '29AABCD1234E1Z5',
  invoiceDate: '2026-11-28',
  dueDate: '2026-12-28',
  status: 'ISSUED',
  currency: 'INR',
  subtotal: '50000.0000',
  discountTotal: '0.0000',
  taxTotal: '9000.0000',
  total: '59000.0000',
  amountPaid: '0.0000',
  balanceDue: '59000.0000',
  notes: 'Thank you for your business.',
  terms: 'Payment due within 30 days.',
  documentTitle: 'TAX INVOICE',
  journalEntryId: null,
  issuedAt: '2026-11-28T06:00:00.000Z',
  voidedAt: null,
  voidedByUserName: null,
  voidReason: null,
  createdAt: '2026-11-28T06:00:00.000Z',
  lines: [
    {
      lineNumber: 1,
      itemDescription: 'Enterprise ERP Licensing & Support',
      quantity: '1',
      unitPrice: '50000.0000',
      discountAmount: '0.0000',
      taxRate: '18.00',
      taxAmount: '9000.0000',
      lineTotal: '59000.0000',
    },
  ],
};

const SAMPLE_QUOTATION: QuotationItem = {
  id: 'qtn-bank-1',
  companyId: 'comp-a',
  quotationNumber: 'QTN-2026-0044',
  customerId: 'cust-1',
  customerName: 'Deccan Digital Productions Pvt Ltd',
  customerEmail: 'accounts@deccandigital.in',
  customerPhone: '+91 80 4123 9900',
  customerAddress: '42 Indiranagar, Bengaluru 560038',
  quotationDate: '2026-11-28',
  validUntilDate: '2026-12-28',
  status: 'SENT',
  currency: 'INR',
  subtotal: '50000.0000',
  discountTotal: '0.0000',
  taxTotal: '9000.0000',
  total: '59000.0000',
  notes: 'Quotation valid for 30 days.',
  terms: '50% advance on confirmation.',
  documentTitle: 'QUOTATION',
  convertedToInvoiceId: null,
  createdAt: '2026-11-28T06:00:00.000Z',
  lines: SAMPLE_INVOICE.lines,
};

const SAMPLE_RECEIPT: CustomerReceiptItem = {
  id: 'rct-bank-1',
  companyId: 'comp-a',
  receiptNumber: 'RCT-2026-0019',
  receiptDate: '2026-11-28',
  customerId: 'cust-1',
  customerName: 'Deccan Digital Productions Pvt Ltd',
  currency: 'INR',
  amount: '59000.0000',
  allocatedTotal: '59000.0000',
  unallocatedAmount: '0.0000',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-20261128991',
  receivingLedgerId: 'led-bank',
  receivingLedgerName: 'HDFC Corporate Bank',
  receivableLedgerId: 'led-ar',
  receivableLedgerName: 'Accounts Receivable',
  journalEntryId: null,
  status: 'POSTED',
  notes: 'Full payment settled via NEFT.',
  voidedAt: null,
  voidedByUserName: null,
  voidReason: null,
  createdAt: '2026-11-28T06:00:00.000Z',
  allocations: [
    {
      id: 'alloc-1',
      receiptId: 'rct-bank-1',
      invoiceId: 'inv-bank-1',
      invoiceNumber: 'INV-2026-0099',
      invoiceTotal: '59000.0000',
      allocatedAmount: '59000.0000',
    },
  ],
};

describe('Single Company Bank Details — End-to-End Unit Verification', () => {
  let settingsStore: Map<string, { companyId: string; key: string; value: string; updatedAt: Date }>;
  let changeRequestsStore: Map<string, any>;
  let auditCalls: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.restoreAllMocks();
    previewStore.reset();
    settingsStore = new Map();
    changeRequestsStore = new Map();
    auditCalls = [];

    const makeKey = (companyId: string, key: string) => `${companyId}::${key}`;

    vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async (args: any) => {
      const k = args?.where?.companyId_key;
      if (!k) return null;
      return settingsStore.get(makeKey(k.companyId, k.key)) || null;
    }) as any);

    vi.spyOn(prisma.companySetting, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      const cid = where.companyId as string | undefined;
      const keyFilter = where.key as string | { in?: string[] } | undefined;
      const results: Array<{ companyId: string; key: string; value: string; updatedAt: Date }> = [];
      for (const rec of settingsStore.values()) {
        if (cid && rec.companyId !== cid) continue;
        if (typeof keyFilter === 'string' && rec.key !== keyFilter) continue;
        if (keyFilter && typeof keyFilter === 'object' && Array.isArray(keyFilter.in) && !keyFilter.in.includes(rec.key)) {
          continue;
        }
        results.push(rec);
      }
      return results;
    }) as any);

    vi.spyOn(prisma.companySetting, 'upsert').mockImplementation((async (args: any) => {
      const k = args?.where?.companyId_key;
      const rec = {
        companyId: k.companyId,
        key: k.key,
        value: args.create?.value ?? args.update?.value,
        updatedAt: new Date(),
      };
      settingsStore.set(makeKey(k.companyId, k.key), rec);
      return rec;
    }) as any);

    vi.spyOn(prisma.companySetting, 'deleteMany').mockImplementation((async (args: any) => {
      const cid = args?.where?.companyId;
      const key = args?.where?.key;
      const existed = settingsStore.delete(makeKey(cid, key));
      return { count: existed ? 1 : 0 };
    }) as any);

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async (args: any) => {
      const cid = args?.where?.id;
      if (cid !== 'comp-a' && cid !== 'comp-b') return null;
      return {
        ...SAMPLE_COMPANY_PROFILE,
        id: cid,
        code: cid === 'comp-b' ? 'COMP-B' : SAMPLE_COMPANY_PROFILE.code,
        defaultDocumentLanguage: 'EN',
      };
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'create').mockImplementation((async (args: any) => {
      const id = `cr-${changeRequestsStore.size + 1}`;
      const rec = {
        id,
        companyId: args.data.companyId,
        requestedById: args.data.requestedById,
        payload: args.data.payload,
        status: args.data.status || 'PENDING',
        reviewedById: null,
        reviewedAt: null,
        appliedAt: null,
        reviewNotes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        requestedBy: { fullName: 'Admin Maker', email: 'admin@comp-a.example' },
        reviewedBy: null,
      };
      changeRequestsStore.set(id, rec);
      return rec;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findUnique').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      return id ? changeRequestsStore.get(id) || null : null;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findFirst').mockImplementation((async (args: any) => {
      const { id, companyId, status } = args?.where || {};
      const items = Array.from(changeRequestsStore.values()).filter((r) => {
        if (id && r.id !== id) return false;
        if (companyId && r.companyId !== companyId) return false;
        if (status && r.status !== status) return false;
        return true;
      });
      return items[0] || null;
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'findMany').mockImplementation((async (args: any) => {
      const { companyId, status } = args?.where || {};
      return Array.from(changeRequestsStore.values()).filter((r) => {
        if (companyId && r.companyId !== companyId) return false;
        if (status && r.status !== status) return false;
        return true;
      });
    }) as any);

    vi.spyOn(prisma.companySettingsChangeRequest, 'update').mockImplementation((async (args: any) => {
      const existing = changeRequestsStore.get(args.where.id);
      if (!existing) throw new Error('Change request not found');
      const updated = {
        ...existing,
        ...args.data,
        reviewedBy: args.data.reviewedByUserId
          ? { fullName: 'Super Admin', email: 'super_admin@comp-a.example' }
          : existing.reviewedBy,
        updatedAt: new Date(),
      };
      changeRequestsStore.set(existing.id, updated);
      return updated;
    }) as any);

    vi.spyOn(prisma, '$transaction').mockImplementation((async (cb: any) => {
      return cb(prisma);
    }) as any);

    vi.spyOn(AuditService, 'log').mockImplementation((async (payload: any) => {
      auditCalls.push(payload);
    }) as any);
  });

  // =========================================================================
  // 1. IFSC Validation, Encryption at Rest & Masking
  // =========================================================================
  describe('1. IFSC Validation, Encryption at Rest, and Masking', () => {
    it('validates Indian 11-character IFSC strictly and auto-uppercases valid codes', async () => {
      const superAdmin = makeActor('SUPER_ADMIN');

      const saved = await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      expect(saved.pendingApproval).toBe(false);
      expect(saved.bankDetails?.ifscCode).toBe('HDFC0001234');

      const invalidIfscs = [
        'HDFC1001234', // 5th char must be 0
        '12340001234', // first 4 must be A-Z
        'HDFC000123',  // 10 chars (too short)
        'HDFC00012345', // 12 chars (too long)
        'HDFC000-234', // invalid symbol
        '',            // empty
      ];
      for (const badIfsc of invalidIfscs) {
        await expect(
          CompanyService.upsertCompanyBankDetails(superAdmin, {
            ...SAMPLE_BANK_INPUT,
            ifscCode: badIfsc,
          })
        ).rejects.toThrow(/IFSC/i);
      }
    });

    it('encrypts Account Number and UPI ID at rest under COMPANY_BANK_DETAILS_V1 and masks Admin/Audit outputs', async () => {
      const superAdmin = makeActor('SUPER_ADMIN');
      const res = await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Verify encrypted storage in CompanySetting
      const rawSetting = settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`);
      expect(rawSetting).toBeDefined();
      expect(rawSetting!.value).not.toContain(SAMPLE_BANK_INPUT.accountNumber);
      expect(rawSetting!.value).not.toContain(SAMPLE_BANK_INPUT.upiId);
      const parsed = JSON.parse(rawSetting!.value);
      expect(typeof parsed.accountNumberEnc).toBe('string');
      expect(parsed.accountNumberEnc.startsWith('enc:v1:')).toBe(true);
      expect(parsed.accountNumberEnc.split(':').length).toBeGreaterThanOrEqual(4);
      expect(typeof parsed.upiIdEnc).toBe('string');
      expect(parsed.upiIdEnc.startsWith('enc:v1:')).toBe(true);
      expect(parsed.upiIdEnc.split(':').length).toBeGreaterThanOrEqual(4);
      expect(EncryptionService.decrypt(parsed.accountNumberEnc)).toBe(SAMPLE_BANK_INPUT.accountNumber);
      expect(EncryptionService.decrypt(parsed.upiIdEnc)).toBe(SAMPLE_BANK_INPUT.upiId);

      // Verify Admin response returns masked values only (never plaintext)
      const expectedMaskedAccount = EncryptionService.maskAccountNumber(SAMPLE_BANK_INPUT.accountNumber);
      const expectedMaskedUpi = EncryptionService.maskUpiId(SAMPLE_BANK_INPUT.upiId);
      expect(res.bankDetails?.accountNumber).toBeUndefined();
      expect(res.bankDetails?.upiId).toBeUndefined();
      expect(res.bankDetails?.accountNumberMasked).toBe(expectedMaskedAccount);
      expect(res.bankDetails?.upiIdMasked).toBe(expectedMaskedUpi);

      const adminGet = await CompanyService.getCompanyBankDetails(superAdmin, { mode: 'admin' });
      expect(adminGet.bankDetails?.accountNumber).toBeUndefined();
      expect(adminGet.bankDetails?.upiId).toBeUndefined();
      expect(adminGet.bankDetails?.accountNumberMasked).toBe(expectedMaskedAccount);

      // Verify print mode returns full payable values for authorized designer preview (no-ID requires previewEnabled: true + COMPANY:EDIT)
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });
      const printGet = await CompanyService.getCompanyBankDetails(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        previewEnabled: true,
      });
      expect(printGet.bankDetails?.accountNumber).toBe('50200012345678');
      expect(printGet.bankDetails?.upiId).toBe('coreerp.payments@hdfcbank');

      // Verify audit logs never contain plaintext account number or UPI ID
      const auditSerialized = JSON.stringify(auditCalls);
      expect(auditSerialized).not.toContain(SAMPLE_BANK_INPUT.accountNumber);
      expect(auditSerialized).not.toContain(SAMPLE_BANK_INPUT.upiId);
      expect(auditSerialized).toContain(expectedMaskedAccount);
    });

    it('preserves existing encrypted Account Number and UPI ID when omitted on metadata-only update', async () => {
      const superAdmin = makeActor('SUPER_ADMIN');
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      const updated = await CompanyService.upsertCompanyBankDetails(superAdmin, {
        accountHolderName: 'CoreERP Technologies Renamed',
        bankName: 'HDFC Bank',
        ifscCode: 'HDFC0001234',
        branchName: 'Koramangala, Bengaluru',
      });
      expect(updated.bankDetails?.accountHolderName).toBe('CoreERP Technologies Renamed');
      expect(updated.bankDetails?.branchName).toBe('Koramangala, Bengaluru');

      const exportData = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(exportData?.accountNumber).toBe('50200012345678');
      expect(exportData?.upiId).toBe('coreerp.payments@hdfcbank');
    });
  });

  // =========================================================================
  // 2. RBAC, Tenant Isolation & Maker-Checker Governance
  // =========================================================================
  describe('2. RBAC, Tenant Isolation, and Maker-Checker Governance', () => {
    it('enforces RBAC: blocks EMPLOYEE on read/write and restricts VICE_ADMIN to read-only', async () => {
      const superAdmin = makeActor('SUPER_ADMIN');
      const employee = makeActor('EMPLOYEE');
      const viceAdmin = makeActor('VICE_ADMIN');

      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, mod, act) => {
        if (role === 'SUPER_ADMIN') return true;
        if (role === 'ADMIN') return true;
        if (role === 'VICE_ADMIN') return mod === 'INVOICE' && act === 'VIEW';
        return false;
      });

      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      await expect(
        CompanyService.getCompanyBankDetails(employee, { mode: 'admin' })
      ).rejects.toThrow(/Access denied/i);
      await expect(
        CompanyService.getCompanyBankDetails(employee, { mode: 'print', docType: 'INVOICE' })
      ).rejects.toThrow(/Access denied/i);
      await expect(
        CompanyService.upsertCompanyBankDetails(employee, SAMPLE_BANK_INPUT)
      ).rejects.toThrow(/Insufficient permissions/i);
      await expect(
        CompanyService.upsertCompanyBankDetails(viceAdmin, SAMPLE_BANK_INPUT)
      ).rejects.toThrow(/Insufficient permissions/i);
      await expect(
        CompanyService.deleteCompanyBankDetails(viceAdmin)
      ).rejects.toThrow(/Insufficient permissions/i);

      // Round 7 M2: VICE_ADMIN (VIEW-only, no COMPANY:EDIT) is denied no-ID print calls (403)
      await expect(
        CompanyService.getCompanyBankDetails(viceAdmin, {
          mode: 'print',
          docType: 'INVOICE',
        })
      ).rejects.toMatchObject({ statusCode: 403 });

      // VICE_ADMIN can read print details for an authorized same-tenant persisted billing document when ON
      vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValueOnce({
        id: 'inv-vice-print-1',
        companyId: 'comp-a',
        status: 'ISSUED',
        balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
      } as any);
      const viceAdminPrint = await CompanyService.getCompanyBankDetails(viceAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-vice-print-1',
      });
      expect(viceAdminPrint.bankDetails?.accountNumber).toBe('50200012345678');
    });

    it('enforces strict tenant isolation across companies', async () => {
      const superAdminA = makeActor('SUPER_ADMIN', 'comp-a');
      const superAdminB = makeActor('SUPER_ADMIN', 'comp-b');

      await CompanyService.upsertCompanyBankDetails(superAdminA, SAMPLE_BANK_INPUT);
      const onSettingsB = createDefaultPrintSettings();
      onSettingsB.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-b::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-b',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettingsB),
        updatedAt: new Date(),
      });

      const companyBView = await CompanyService.getCompanyBankDetails(superAdminB, {
        mode: 'print',
        docType: 'INVOICE',
        previewEnabled: true,
      });
      expect(companyBView.bankDetails).toBeNull();
      const companyBExport = await CompanyService.getCompanyBankDetailsForExport('comp-b');
      expect(companyBExport).toBeNull();
    });

    it('routes ADMIN writes through maker-checker, strips ciphertext from change-request API, and blocks pending/rejected bank details from exports', async () => {
      const admin = makeActor('ADMIN', 'comp-a');
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');

      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(SAMPLE_COMPANY_PROFILE);

      // ADMIN submits update -> PENDING approval, NOT active
      const submitRes = await CompanyService.upsertCompanyBankDetails(admin, SAMPLE_BANK_INPUT);
      expect(submitRes.pendingApproval).toBe(true);
      expect(submitRes.bankDetails).toBeNull();
      expect(submitRes.changeRequest?.status).toBe('PENDING');

      // Sanitized change-request API must never expose ciphertext or plaintext
      const pendingList = await CompanyService.listChangeRequests('comp-a', 'PENDING');
      expect(pendingList).toHaveLength(1);
      const serialized = JSON.stringify(pendingList);
      expect(serialized).not.toContain(SAMPLE_BANK_INPUT.accountNumber);
      expect(serialized).not.toContain(SAMPLE_BANK_INPUT.upiId);
      expect(serialized).not.toContain('accountNumberEnc');
      expect(serialized).not.toContain('upiIdEnc');
      expect(serialized).toContain(EncryptionService.maskAccountNumber(SAMPLE_BANK_INPUT.accountNumber));

      // Pending bank details MUST NOT be usable for export
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-a')).toBeNull();

      // Rejecting keeps bank details inactive
      await CompanyService.rejectChangeRequest(superAdmin, submitRes.changeRequest!.id, 'Wrong branch');
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-a')).toBeNull();

      // Resubmit by ADMIN and approve by SUPER_ADMIN -> becomes active
      const resubmit = await CompanyService.upsertCompanyBankDetails(admin, SAMPLE_BANK_INPUT);
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-a')).toBeNull();

      await CompanyService.approveChangeRequest(superAdmin, resubmit.changeRequest!.id);
      const activeAfterApproval = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(activeAfterApproval?.accountNumber).toBe('50200012345678');
      expect(activeAfterApproval?.ifscCode).toBe('HDFC0001234');

      // ADMIN delete also goes through maker-checker; existing active remains until approved
      const delReq = await CompanyService.deleteCompanyBankDetails(admin);
      expect(delReq.pendingApproval).toBe(true);
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-a')).not.toBeNull();

      await CompanyService.approveChangeRequest(superAdmin, delReq.changeRequest!.id);
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-a')).toBeNull();
    });
  });

  // =========================================================================
  // 3. Print Settings: Explicit ON/OFF, Default OFF & Independent Doc Types
  // =========================================================================
  describe('3. Print Settings Explicit ON/OFF and Independent Document-Type Persistence', () => {
    it('defaults showBankDetails to OFF for INVOICE, QUOTATION, and RECEIPT for new/unconfigured companies', () => {
      const defaults = createDefaultPrintSettings();
      expect(defaults.layouts.INVOICE.showBankDetails).toBe(false);
      expect(defaults.layouts.QUOTATION.showBankDetails).toBe(false);
      expect(defaults.layouts.RECEIPT.showBankDetails).toBe(false);
      expect(defaults.layouts.INVOICE.bankDetailsPosition).toBe('bottom-left');
    });

    it('preserves explicitly saved showBankDetails true and false values during migration-free merge', () => {
      const merged = mergeDocumentPrintSettings({
        version: 1,
        layouts: {
          INVOICE: { showBankDetails: true, bankDetailsLabel: 'Remit To', bankDetailsPosition: 'above-terms' } as any,
          QUOTATION: { showBankDetails: false } as any,
          RECEIPT: { showBankDetails: true, bankDetailsPosition: 'below-terms' } as any,
        },
      });
      expect(merged.layouts.INVOICE.showBankDetails).toBe(true);
      expect(merged.layouts.INVOICE.bankDetailsLabel).toBe('Remit To');
      expect(merged.layouts.INVOICE.bankDetailsPosition).toBe('above-terms');
      expect(merged.layouts.QUOTATION.showBankDetails).toBe(false);
      expect(merged.layouts.RECEIPT.showBankDetails).toBe(true);
      expect(merged.layouts.RECEIPT.bankDetailsPosition).toBe('below-terms');
    });

    it('supports OFF -> ON -> OFF transitions independently per document type and validates position/label', () => {
      const step1 = createDefaultPrintSettings();
      expect(step1.layouts.INVOICE.showBankDetails).toBe(false);

      // Toggle ON for INVOICE only
      step1.layouts.INVOICE.showBankDetails = true;
      step1.layouts.INVOICE.bankDetailsLabel = 'Wire Transfer Details';
      step1.layouts.INVOICE.bankDetailsPosition = 'bottom-right';
      expect(validatePrintSettingsPayload(step1).valid).toBe(true);

      const mergedOn = mergeDocumentPrintSettings(step1);
      expect(mergedOn.layouts.INVOICE.showBankDetails).toBe(true);
      expect(mergedOn.layouts.QUOTATION.showBankDetails).toBe(false);
      expect(mergedOn.layouts.RECEIPT.showBankDetails).toBe(false);

      // Toggle back OFF for INVOICE
      mergedOn.layouts.INVOICE.showBankDetails = false;
      const mergedOff = mergeDocumentPrintSettings(mergedOn);
      expect(mergedOff.layouts.INVOICE.showBankDetails).toBe(false);

      // Rejects invalid bankDetailsPosition or overly long bankDetailsLabel
      expect(
        validatePrintSettingsPayload({
          layouts: { INVOICE: { bankDetailsPosition: 'top-center' } },
        }).valid
      ).toBe(false);
      expect(
        validatePrintSettingsPayload({
          layouts: { INVOICE: { bankDetailsLabel: 'A'.repeat(81) } },
        }).valid
      ).toBe(false);
    });
  });

  // =========================================================================
  // 4. Historical Snapshot Immutability & Tri-State Semantics
  // =========================================================================
  describe('4. Historical Snapshot Freezing & Tri-State Semantics', () => {
    it('freezes encrypted bank details at issuance when ON, stores explicit null when OFF, and preserves legacy undefined semantics', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Capture snapshot with showBankDetails = true
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });

      const snapshotOn = await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-on');
      const storedOn = settingsStore.get(`comp-a::${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:inv-on`);
      expect(storedOn).toBeDefined();
      // Ciphertext stored in CompanySetting, never plaintext
      expect(storedOn!.value).not.toContain(SAMPLE_BANK_INPUT.accountNumber);
      expect(storedOn!.value).not.toContain(SAMPLE_BANK_INPUT.upiId);
      const parsedStoredOn = JSON.parse(storedOn!.value);
      expect(typeof parsedStoredOn.bankDetails?.accountNumberEnc).toBe('string');
      expect(typeof parsedStoredOn.bankDetails?.upiIdEnc).toBe('string');
      // B2: captureDocumentSnapshot and default getDocumentSnapshot return sanitized masked bank details ONLY
      // (no plaintext accountNumber/upiId and no *Enc ciphertext).
      expect(snapshotOn?.bankDetails?.accountNumber).toBeUndefined();
      expect(snapshotOn?.bankDetails?.upiId).toBeUndefined();
      expect(snapshotOn?.bankDetails?.accountNumberEnc).toBeUndefined();
      expect(snapshotOn?.bankDetails?.upiIdEnc).toBeUndefined();
      expect(snapshotOn?.bankDetails?.accountNumberMasked).toBe('•••• •••• 5678');
      expect(snapshotOn?.bankDetails?.upiIdMasked).toBe('co•••@hdfcbank');

      // Hydrated snapshot decrypts frozen historical values ONLY when explicitly authorized
      // (`includeDecryptedBankDetails: true`), even after live bank details change or delete
      await CompanyService.upsertCompanyBankDetails(superAdmin, {
        ...SAMPLE_BANK_INPUT,
        accountNumber: '99998888777766',
        ifscCode: 'ICIC0004321',
        bankName: 'ICICI Bank',
      });
      const defaultSnapshot = await BrandingAssetService.getDocumentSnapshot('comp-a', 'INVOICE', 'inv-on');
      expect(defaultSnapshot?.bankDetails?.accountNumber).toBeUndefined();
      expect(defaultSnapshot?.bankDetails?.upiId).toBeUndefined();
      expect(defaultSnapshot?.bankDetails?.accountNumberMasked).toBe('•••• •••• 5678');

      const hydrated = await BrandingAssetService.getDocumentSnapshot('comp-a', 'INVOICE', 'inv-on', {
        includeDecryptedBankDetails: true,
      });
      expect(hydrated?.bankDetails?.accountNumber).toBe('50200012345678');
      expect(hydrated?.bankDetails?.ifscCode).toBe('HDFC0001234');
      expect(hydrated?.bankDetails?.bankName).toBe('HDFC Bank');
      expect(hydrated?.bankDetails?.upiId).toBe('coreerp.payments@hdfcbank');
      expect(hydrated?.bankDetails?.accountNumberEnc).toBeUndefined();
      expect(hydrated?.bankDetails?.upiIdEnc).toBeUndefined();

      // Capture snapshot with showBankDetails = false -> explicit null
      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      const snapshotOff = await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-off');
      expect(snapshotOff?.bankDetails).toBeNull();

      // Tri-state resolution checks:
      // (a) legacy snapshot (bankDetails === undefined) NEVER injects live COMPANY_BANK_DETAILS_V1
      const legacySnapshot: DocumentBrandingSnapshot = {
        capturedAt: '2025-01-01T00:00:00.000Z',
        companyName: 'Legacy Co',
      };
      const showOnLayout = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        showBankDetails: true,
      };
      expect(
        resolvePrintableBankDetails({
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, brandingSnapshot: legacySnapshot },
          },
          layout: showOnLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        })
      ).toBeNull();

      // (b) explicitly hidden snapshot (bankDetails === null) stays hidden forever
      expect(
        resolvePrintableBankDetails({
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, brandingSnapshot: { ...legacySnapshot, bankDetails: null } },
          },
          layout: showOnLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        })
      ).toBeNull();

      // (c) frozen snapshot object overrides live bank details
      const resolvedFrozen = resolvePrintableBankDetails({
        document: {
          type: 'INVOICE',
          data: { ...SAMPLE_INVOICE, brandingSnapshot: hydrated },
        },
        layout: showOnLayout,
        companyBankDetails: {
          ...SAMPLE_BANK_PRINT,
          bankName: 'Changed Live Bank',
          accountNumber: '11112222333344',
        },
      });
      expect(resolvedFrozen?.bankName).toBe('HDFC Bank');
      expect(resolvedFrozen?.accountNumber).toBe('50200012345678');
    });
  });

  // =========================================================================
  // 5. All 6 Formats (Browser Print, PDF, DOCX, XLSX, JPG, PNG) + QR Independence
  // =========================================================================
  describe('5. Consistent Rendering Across All 6 Formats & QR Independence', () => {
    const positions: BankDetailsPosition[] = [
      'bottom-left',
      'bottom-right',
      'above-terms',
      'below-terms',
    ];

    it('renders formatted bank block cleanly for Browser Print helper when ON and returns null when OFF', () => {
      const offLayout = { ...createDefaultPrintSettings().layouts.INVOICE, showBankDetails: false };
      expect(
        resolvePrintableBankDetails({
          document: { type: 'INVOICE', data: SAMPLE_INVOICE },
          layout: offLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        })
      ).toBeNull();

      const onLayout = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        showBankDetails: true,
        bankDetailsLabel: 'Company Remittance Details',
        bankDetailsPosition: 'above-terms' as BankDetailsPosition,
      };
      const resolved = resolvePrintableBankDetails({
        document: { type: 'INVOICE', data: SAMPLE_INVOICE },
        layout: onLayout,
        companyBankDetails: SAMPLE_BANK_PRINT,
      });
      const block = formatBankDetailsBlock(resolved, onLayout);
      expect(block).not.toBeNull();
      expect(block!.heading).toBe('Company Remittance Details');
      expect(resolveBankDetailsPosition(onLayout.bankDetailsPosition)).toBe('above-terms');
      expect(block!.rows.map((r) => r.value)).toEqual([
        'CoreERP Technologies Pvt Ltd',
        'HDFC Bank',
        '50200012345678',
        'HDFC0001234',
        'Indiranagar, Bengaluru',
        'coreerp.payments@hdfcbank',
      ]);
    });

    it('renders DOCX with full bank details across all 4 positions when ON and omits completely when OFF', async () => {
      // OFF -> must not include bank details or heading
      const offLayout = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        showBankDetails: false,
        bankDetailsLabel: 'SHOULD_NOT_APPEAR_BANK_HEADING',
      };
      const docxOff = await generateDocxBuffer({
        document: { type: 'INVOICE', data: SAMPLE_INVOICE },
        companyProfile: SAMPLE_COMPANY_PROFILE,
        layoutOverride: offLayout,
        companyBankDetails: SAMPLE_BANK_PRINT,
      });
      const textOff = extractXmlPlainText(readZipEntryText(docxOff, 'word/document.xml'));
      expect(textOff).not.toContain('SHOULD_NOT_APPEAR_BANK_HEADING');
      expect(textOff).not.toContain('50200012345678');
      expect(textOff).not.toContain('HDFC0001234');

      // ON -> all 4 positions render heading & all 6 fields
      for (const pos of positions) {
        const onLayout = {
          ...createDefaultPrintSettings().layouts.INVOICE,
          showBankDetails: true,
          bankDetailsLabel: `Remittance (${pos})`,
          bankDetailsPosition: pos,
        };
        const docxOn = await generateDocxBuffer({
          document: { type: 'INVOICE', data: SAMPLE_INVOICE },
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: onLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        });
        const textOn = extractXmlPlainText(readZipEntryText(docxOn, 'word/document.xml'));
        expect(textOn).toContain(`REMITTANCE (${pos.toUpperCase()})`);
        expect(textOn).toContain('CoreERP Technologies Pvt Ltd');
        expect(textOn).toContain('HDFC Bank');
        expect(textOn).toContain('50200012345678');
        expect(textOn).toContain('HDFC0001234');
        expect(textOn).toContain('Indiranagar, Bengaluru');
        expect(textOn).toContain('coreerp.payments@hdfcbank');
      }
    });

    it('renders XLSX bank rows when ON and omits all bank rows when OFF across Invoice, Quotation, and Receipt', () => {
      const docCases = [
        { type: 'INVOICE' as const, data: SAMPLE_INVOICE },
        { type: 'QUOTATION' as const, data: SAMPLE_QUOTATION },
        { type: 'RECEIPT' as const, data: SAMPLE_RECEIPT },
      ];

      for (const docPayload of docCases) {
        const offLayout = {
          ...createDefaultPrintSettings().layouts[docPayload.type],
          showBankDetails: false,
          bankDetailsLabel: 'Custom Bank Heading',
        };
        const rowsOff = buildDocumentSpreadsheetRows({
          document: docPayload,
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: offLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        });
        const flatOff = JSON.stringify(rowsOff);
        expect(flatOff).not.toContain('Custom Bank Heading');
        expect(flatOff).not.toContain('50200012345678');
        expect(flatOff).not.toContain('HDFC0001234');

        const onLayout = {
          ...createDefaultPrintSettings().layouts[docPayload.type],
          showBankDetails: true,
          bankDetailsLabel: 'Custom Bank Heading',
        };
        const rowsOn = buildDocumentSpreadsheetRows({
          document: docPayload,
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: onLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        });
        const flatOn = JSON.stringify(rowsOn);
        expect(flatOn).toContain('Custom Bank Heading');
        expect(flatOn).toContain('50200012345678');
        expect(flatOn).toContain('HDFC0001234');
        expect(flatOn).toContain('Indiranagar, Bengaluru');
        expect(flatOn).toContain('coreerp.payments@hdfcbank');

        // Valid XLSX zip bytes produced
        const xlsxBytes = generateXlsxBytes({
          document: docPayload,
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: onLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
        });
        const sheetXml = readZipEntryText(xlsxBytes, 'xl/worksheets/sheet1.xml');
        expect(sheetXml).toContain('50200012345678');
        expect(sheetXml).toContain('HDFC0001234');
      }
    });

    it('plans JPG/PNG pages with 0 reserved space when OFF, supports all 4 positions when ON, prevents footer overlap, and keeps Bank Details independent of Payment QR', () => {
      const dummyQrUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

      // Test all 4 Bank ON/OFF x QR ON/OFF combinations
      const combos = [
        { bankOn: false, qrOn: false },
        { bankOn: true, qrOn: false },
        { bankOn: false, qrOn: true },
        { bankOn: true, qrOn: true },
      ];

      for (const { bankOn, qrOn } of combos) {
        for (const pos of positions) {
          const layout = {
            ...createDefaultPrintSettings().layouts.INVOICE,
            showBankDetails: bankOn,
            bankDetailsPosition: pos,
            showPaymentQr: qrOn,
            paymentQrUrl: qrOn ? dummyQrUrl : '',
          };
          const plan = planImageExportPages({
            document: { type: 'INVOICE', data: SAMPLE_INVOICE },
            companyProfile: {
              ...SAMPLE_COMPANY_PROFILE,
              paymentQrUrl: qrOn ? dummyQrUrl : null,
            },
            layoutOverride: layout,
            companyBankDetails: SAMPLE_BANK_PRINT,
          });

          expect(plan.effectiveShowBankDetails).toBe(bankOn);
          expect(plan.effectiveShowQr).toBe(qrOn);
          if (!bankOn) {
            expect(plan.bankReservedPt).toBe(0);
          } else {
            expect(plan.bankReservedPt).toBeGreaterThan(0);
            expect(plan.bankDetailsPosition).toBe(pos);
          }
          expect(plan.pages.length).toBeGreaterThanOrEqual(1);
          for (const page of plan.pages) {
            expect(page.maxContentBottomPt).toBeLessThanOrEqual(page.footerTopPt + 0.01);
          }
        }
      }
    });

    it('generates server PDF and DOCX via DocumentExportService honoring active bank details, RBAC, and pending exclusion', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const admin = makeActor('ADMIN', 'comp-a');
      const employee = makeActor('EMPLOYEE', 'comp-a');

      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      onSettings.layouts.INVOICE.bankDetailsLabel = 'Server Export Bank Details';
      onSettings.layouts.INVOICE.bankDetailsPosition = 'above-terms';

      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);

      const exportReq = {
        document: { type: 'INVOICE' as const, data: SAMPLE_INVOICE },
      };

      // 1. ADMIN submits pending bank details -> server DOCX MUST NOT include pending details
      await CompanyService.upsertCompanyBankDetails(admin, SAMPLE_BANK_INPUT);
      const pendingDocx = await DocumentExportService.exportDocument(superAdmin, exportReq, 'docx');
      const pendingText = extractXmlPlainText(readZipEntryText(pendingDocx.buffer, 'word/document.xml'));
      expect(pendingText).not.toContain('50200012345678');

      // 2. SUPER_ADMIN saves active bank details -> server PDF & DOCX include bank details
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      const activeDocx = await DocumentExportService.exportDocument(superAdmin, exportReq, 'docx');
      const activeText = extractXmlPlainText(readZipEntryText(activeDocx.buffer, 'word/document.xml'));
      expect(activeText).toContain('SERVER EXPORT BANK DETAILS');
      expect(activeText).toContain('50200012345678');
      expect(activeText).toContain('HDFC0001234');

      const activePdf = await DocumentExportService.exportDocument(superAdmin, exportReq, 'pdf');
      expect(activePdf.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(activePdf.buffer.length).toBeGreaterThan(1000);

      // 3. EMPLOYEE without bank-view permission cannot export bank details
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockImplementation(
        async (a) => a.role !== 'EMPLOYEE'
      );
      const empDocx = await DocumentExportService.exportDocument(employee, exportReq, 'docx');
      const empText = extractXmlPlainText(readZipEntryText(empDocx.buffer, 'word/document.xml'));
      expect(empText).not.toContain('50200012345678');
      expect(empText).not.toContain('HDFC0001234');
    });
  });

  // =========================================================================
  // 6. PreviewStore Single Company Bank Details Parity
  // =========================================================================
  describe('6. Preview Mode Single Bank Details Store', () => {
    it('validates IFSC, masks admin mode, returns full values in print mode, and supports deletion', () => {
      expect(previewStore.getCompanyBankDetails('admin')).toBeNull();

      const adminView = previewStore.upsertCompanyBankDetails(SAMPLE_BANK_INPUT);
      expect(adminView.accountNumber).toBeUndefined();
      expect(adminView.accountNumberMasked).toBe('**********5678');
      expect(adminView.ifscCode).toBe('HDFC0001234');
      expect(adminView.upiIdMasked).toBe('co***@hdfcbank');

      const printView = previewStore.getCompanyBankDetails('print');
      expect(printView?.accountNumber).toBe('50200012345678');
      expect(printView?.upiId).toBe('coreerp.payments@hdfcbank');

      previewStore.deleteCompanyBankDetails();
      expect(previewStore.getCompanyBankDetails('print')).toBeNull();
    });

    it('W4: aligns previewStore account number minimum length to 6 characters (matching server)', () => {
      expect(() =>
        previewStore.upsertCompanyBankDetails({
          ...SAMPLE_BANK_INPUT,
          accountNumber: '12345',
        })
      ).toThrow(/6 to 34/i);

      const saved = previewStore.upsertCompanyBankDetails({
        ...SAMPLE_BANK_INPUT,
        accountNumber: '123456',
      });
      expect(saved.hasAccountNumber).toBe(true);
      expect(saved.accountNumberMasked).toBe('****3456');
    });
  });

  // =========================================================================
  // 7. Pre-Push Audit Blocker Fixes (B1, B2, B3, W1, W3, W5)
  // =========================================================================
  describe('7. Security & Audit Hardening (B1, B2, B3, W1, W3, W5)', () => {
    it('B1: rejects client-forged brandingSnapshot.bankDetails injection and forged DRAFT status on issued documents', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);

      // Save real approved bank details and capture historical snapshot for inv-issued-1
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      onSettings.layouts.INVOICE.bankDetailsLabel = 'Original Frozen Bank';
      onSettings.layouts.INVOICE.bankDetailsPosition = 'bottom-left';
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-issued-1');

      // Authoritative DB says inv-issued-1 belongs to comp-a and is ISSUED
      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'inv-issued-1') {
          return {
            id: 'inv-issued-1',
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (args?.where?.id === 'inv-other-tenant') {
          return {
            id: 'inv-other-tenant',
            companyId: 'comp-b',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        return null;
      }) as any);

      // (a) Client attempts to inject attacker bank details via brandingSnapshot.bankDetails -> 403
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: {
                ...SAMPLE_INVOICE,
                id: 'inv-issued-1',
                brandingSnapshot: {
                  capturedAt: '2026-11-28T06:00:00.000Z',
                  companyName: 'CoreERP Technologies Pvt Ltd',
                  bankDetails: {
                    accountHolderName: 'Attacker Corp',
                    bankName: 'Evil Bank',
                    accountNumber: '00009999888877',
                    ifscCode: 'EVIL0000001',
                    branchName: 'Fraud Branch',
                    upiId: 'attacker@evil',
                  },
                },
              },
            },
          },
          'docx'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (b) Live bank details change later, and client tries to forge status: 'DRAFT' + isDraftPreview: true
      await CompanyService.upsertCompanyBankDetails(superAdmin, {
        ...SAMPLE_BANK_INPUT,
        bankName: 'New Live Bank',
        accountNumber: '77776666555544',
        ifscCode: 'SBIN0007777',
      });
      const forgedDraftDocx = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-issued-1', status: 'DRAFT' },
          },
          isDraftPreview: true,
        },
        'docx'
      );
      const forgedDraftText = extractXmlPlainText(
        readZipEntryText(forgedDraftDocx.buffer, 'word/document.xml')
      );
      // Must still use authoritative frozen snapshot, NOT live changed bank details!
      expect(forgedDraftText).toContain('50200012345678');
      expect(forgedDraftText).toContain('HDFC0001234');
      expect(forgedDraftText).not.toContain('77776666555544');
      expect(forgedDraftText).not.toContain('SBIN0007777');

      // (c) Unknown document ID rejected with 404
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: { ...SAMPLE_INVOICE, id: 'inv-nonexistent' },
            },
          },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 404 });

      // (d) Cross-tenant document rejected with 403
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: { ...SAMPLE_INVOICE, id: 'inv-other-tenant', companyId: 'comp-a' },
            },
          },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (e) Missing ID on non-draft export rejected with 400
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: { ...SAMPLE_INVOICE, id: '' },
            },
          },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('W5: prevents layoutOverride from mutating frozen historical snapshot bank settings on issued documents', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Snapshot captured with showBankDetails = OFF
      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-frozen-off');

      // Attempt to override showBankDetails -> true via layoutOverride
      const forcedOnOverride = {
        ...offSettings.layouts.INVOICE,
        showBankDetails: true,
        bankDetailsLabel: 'FORCED OVERRIDE HEADING',
        bankDetailsPosition: 'above-terms' as BankDetailsPosition,
      };
      const docxRes = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: { type: 'INVOICE', data: { ...SAMPLE_INVOICE, id: 'inv-frozen-off' } },
          layoutOverride: forcedOnOverride,
        },
        'docx'
      );
      const xmlText = extractXmlPlainText(readZipEntryText(docxRes.buffer, 'word/document.xml'));
      expect(xmlText).not.toContain('FORCED OVERRIDE HEADING');
      expect(xmlText).not.toContain('50200012345678');

      // Also verify client/shared resolveDocumentEffectiveBranding locks snapshot bank fields
      const snap = await BrandingAssetService.getDocumentSnapshot('comp-a', 'INVOICE', 'inv-frozen-off');
      const resolvedBranding = resolveDocumentEffectiveBranding(
        { type: 'INVOICE', data: { ...SAMPLE_INVOICE, id: 'inv-frozen-off', brandingSnapshot: snap } },
        SAMPLE_COMPANY_PROFILE,
        forcedOnOverride,
        false
      );
      expect(resolvedBranding.layout.showBankDetails).toBe(false);
    });

    it('B2: enforces on-demand print bank authorization and verifies pages contain zero eager print fetches on mount', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const admin = makeActor('ADMIN', 'comp-a');
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Print settings have INVOICE OFF, QUOTATION ON
      const mixedSettings = createDefaultPrintSettings();
      mixedSettings.layouts.INVOICE.showBankDetails = false;
      mixedSettings.layouts.QUOTATION.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(mixedSettings),
        updatedAt: new Date(),
      });

      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'inv-b2-live') {
          return {
            id: 'inv-b2-live',
            companyId: 'comp-a',
            status: 'DRAFT',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (args?.where?.id === 'inv-snap-on') {
          return {
            id: 'inv-snap-on',
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        return null;
      }) as any);
      vi.spyOn(prisma.quotation, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'qtn-b2-live') {
          return { id: 'qtn-b2-live', companyId: 'comp-a', status: 'DRAFT' };
        }
        return null;
      }) as any);

      // INVOICE is OFF -> print mode on persisted doc returns null without decrypting live bank details
      const invPrint = await CompanyService.getCompanyBankDetails(admin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-b2-live',
      });
      expect(invPrint.bankDetails).toBeNull();

      // QUOTATION is ON -> print mode on persisted doc returns authorized payable bank details
      const qtnPrint = await CompanyService.getCompanyBankDetails(admin, {
        mode: 'print',
        docType: 'QUOTATION',
        docId: 'qtn-b2-live',
      });
      expect(qtnPrint.bankDetails?.accountNumber).toBe('50200012345678');
      expect(qtnPrint.bankDetails?.source).toBe('COMPANY_BANK_DETAILS_V1');

      // Issued document with frozen snapshot ON returns SNAPSHOT source even if live INVOICE setting is OFF
      const onInvSettings = createDefaultPrintSettings();
      onInvSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onInvSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-snap-on');

      // Turn live INVOICE OFF again
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(mixedSettings),
        updatedAt: new Date(),
      });
      const snapPrint = await CompanyService.getCompanyBankDetails(admin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-snap-on',
      });
      expect(snapPrint.bankDetails?.source).toBe('SNAPSHOT');
      expect(snapPrint.bankDetails?.accountNumber).toBe('50200012345678');

      // Verify zero eager `getCompanyBankDetails('print')` calls remain in pages or DocumentPrintSettingsSection
      const filesToAudit = [
        'src/client/pages/InvoicesPage.tsx',
        'src/client/pages/QuotationsPage.tsx',
        'src/client/pages/ReceiptsPage.tsx',
        'src/client/components/company/DocumentPrintSettingsSection.tsx',
      ];
      for (const relPath of filesToAudit) {
        const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
        expect(src, `${relPath} must not eagerly fetch print bank details`).not.toContain(
          "getCompanyBankDetails('print')"
        );
      }
    });

    it('B3: logs accurate includedBankDetails in export audit logs and handles encryption/decryption failures safely', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // 1. Audit log includedBankDetails = true when COMPANY_BANK_DETAILS_V1 renders, false when OFF
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });

      auditCalls = [];
      await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
        'docx'
      );
      const exportAuditOn = auditCalls.find((c) => c.action === 'DOCUMENT_EXPORT_DOCX');
      expect((exportAuditOn?.details as any)?.includedBankDetails).toBe(true);

      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });

      auditCalls = [];
      await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
        'pdf'
      );
      const exportAuditOff = auditCalls.find((c) => c.action === 'DOCUMENT_EXPORT_PDF');
      expect((exportAuditOff?.details as any)?.includedBankDetails).toBe(false);

      // 2. Corrupted ciphertext / auth-tag tamper / unknown key ID handling
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const validEncrypted = EncryptionService.encrypt('50200012345678');
      const parts = validEncrypted.split(':');
      const rawBuf = Buffer.from(parts[3], 'base64');
      rawBuf[rawBuf.length - 1] ^= 0xff; // Flip GCM auth tag / ciphertext byte
      const gcmTamperedEnv = `enc:v1:${parts[2]}:${rawBuf.toString('base64')}`;

      // (a-1) GCM auth-tag tamper -> sanitized 503 with zero crypto internals leaked
      settingsStore.set(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: COMPANY_BANK_DETAILS_SETTING_KEY,
        value: JSON.stringify({
          version: 1,
          accountHolderName: 'CoreERP Technologies Pvt Ltd',
          bankName: 'HDFC Bank',
          accountNumberEnc: gcmTamperedEnv,
          ifscCode: 'HDFC0001234',
          branchName: 'Indiranagar, Bengaluru',
          upiIdEnc: null,
          updatedAt: '2026-11-28T06:00:00.000Z',
        }),
        updatedAt: new Date(),
      });
      await expect(
        CompanyService.getCompanyBankDetails(superAdmin, { mode: 'admin' })
      ).rejects.toMatchObject({ statusCode: 503, code: 'BANK_DETAILS_CRYPTO_ERROR' });

      // (a-2) Unknown key ID envelope -> sanitized 503 with zero crypto internals or key ID leaked
      const tamperedRecord = {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'HDFC Bank',
        accountNumberEnc: 'enc:v1:unknown-key-id:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        ifscCode: 'HDFC0001234',
        branchName: 'Indiranagar, Bengaluru',
        upiIdEnc: 'enc:v1:unknown-key-id:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        updatedAt: '2026-11-28T06:00:00.000Z',
      };
      settingsStore.set(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: COMPANY_BANK_DETAILS_SETTING_KEY,
        value: JSON.stringify(tamperedRecord),
        updatedAt: new Date(),
      });

      // (a) getCompanyBankDetails returns sanitized 503 with zero crypto internals leaked
      let caughtGetErr: any = null;
      try {
        await CompanyService.getCompanyBankDetails(superAdmin, { mode: 'admin' });
      } catch (e) {
        caughtGetErr = e;
      }
      expect(caughtGetErr).not.toBeNull();
      expect(caughtGetErr.statusCode).toBe(503);
      expect(caughtGetErr.code).toBe('BANK_DETAILS_CRYPTO_ERROR');
      expect(caughtGetErr.message).not.toMatch(/CRYPTO_ERROR|CRYPTO_AUTH_FAILED|unknown-key-id/i);

      // (b) getCompanyBankDetailsForExport fails safely to null without throwing raw crypto error
      const exportFallback = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(exportFallback).toBeNull();

      // (c) upsertCompanyBankDetails refuses silent overwrite with 409
      await expect(
        CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT)
      ).rejects.toMatchObject({ statusCode: 409, code: 'BANK_DETAILS_CRYPTO_ERROR' });
      // Corrupted record was NOT silently overwritten
      expect(settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)?.value).toContain(
        'unknown-key-id'
      );

      // (d) SUPER_ADMIN can cleanly delete/recover corrupted record without decrypting!
      auditCalls = [];
      const deleteRes = await CompanyService.deleteCompanyBankDetails(superAdmin);
      expect(deleteRes.bankDetails).toBeNull();
      expect(deleteRes.pendingApproval).toBe(false);
      expect(settingsStore.has(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)).toBe(false);
      const delAudit = auditCalls.find((c) => c.action === 'COMPANY_BANK_DETAILS_DELETED');
      expect((delAudit?.metadata as any)?.decryptionRecovery).toBe(true);
      expect(JSON.stringify(delAudit)).not.toContain('unknown-key-id');

      // (e) Defense-in-depth errorHandler middleware sanitizes any leaked [CRYPTO_ERROR] / [CRYPTO_AUTH_FAILED]
      const mockRes = {
        statusCode: 200,
        body: null as any,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: any) {
          this.body = payload;
          return this;
        },
      };
      errorHandler(
        new Error('[CRYPTO_AUTH_FAILED] Decryption authentication failed for keyId=k_prod_99'),
        { correlationId: 'corr-crypto-1' } as any,
        mockRes as any,
        vi.fn()
      );
      expect(mockRes.statusCode).toBe(503);
      expect(mockRes.body.error.code).toBe('BANK_DETAILS_CRYPTO_ERROR');
      expect(JSON.stringify(mockRes.body)).not.toMatch(/CRYPTO_AUTH_FAILED|k_prod_99/i);

      errSpy.mockRestore();
    });

    it('W1: rejects malformed non-DELETE COMPANY_BANK_DETAILS approval missing bankDetailsRecord without marking APPROVED', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      changeRequestsStore.set('cr-malformed-1', {
        id: 'cr-malformed-1',
        companyId: 'comp-a',
        requestedById: 'user-admin-comp-a',
        status: 'PENDING',
        payload: {
          type: 'COMPANY_BANK_DETAILS',
          operation: 'UPSERT',
          settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
          // Missing bankDetailsRecord!
        },
        createdAt: new Date(),
        requestedBy: { fullName: 'Admin User', email: 'admin@comp-a.example' },
        reviewedBy: null,
      });

      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-malformed-1')
      ).rejects.toMatchObject({ statusCode: 400 });

      expect(changeRequestsStore.get('cr-malformed-1').status).toBe('PENDING');
    });

    it('W3: evaluates effectivePermissions on client print/export instead of relying solely on role !== EMPLOYEE', () => {
      const restrictedViceAdmin: AuthUser = {
        ...makeActor('VICE_ADMIN', 'comp-a'),
        effectivePermissions: {
          INVOICE: { VIEW: false },
          QUOTATION: { VIEW: false },
          RECEIPT: { VIEW: false },
          ACCOUNTING: { VIEW: false },
          COMPANY: { EDIT: false, VIEW: true },
        },
      };
      expect(hasEffectiveBankPrintPermission(restrictedViceAdmin, 'INVOICE')).toBe(false);
      expect(hasEffectiveBankPrintPermission(restrictedViceAdmin, 'QUOTATION')).toBe(false);
      expect(hasEffectiveBankPrintPermission(restrictedViceAdmin, 'RECEIPT')).toBe(false);

      const permittedViceAdmin: AuthUser = {
        ...restrictedViceAdmin,
        effectivePermissions: {
          ...restrictedViceAdmin.effectivePermissions,
          INVOICE: { VIEW: true },
        },
      };
      expect(hasEffectiveBankPrintPermission(permittedViceAdmin, 'INVOICE')).toBe(true);
      expect(hasEffectiveBankPrintPermission(permittedViceAdmin, 'QUOTATION')).toBe(false);

      expect(hasEffectiveBankPrintPermission(makeActor('SUPER_ADMIN', 'comp-a'), 'INVOICE')).toBe(true);
      expect(hasEffectiveBankPrintPermission(makeActor('EMPLOYEE', 'comp-a'), 'INVOICE')).toBe(false);
    });
  });

  // =========================================================================
  // 8. Critical Missing Tests (Cross-Tenant, Unauthorized, PDF Text, Multi-Page, Browser Print, Legacy)
  // =========================================================================
  describe('8. Cross-Tenant, PDF Text, Multi-Page, Browser Print & Legacy Regression', () => {
    const positions: BankDetailsPosition[] = [
      'bottom-left',
      'bottom-right',
      'above-terms',
      'below-terms',
    ];

    it('enforces cross-tenant isolation across approval, rejection, update, and delete', async () => {
      const adminA = makeActor('ADMIN', 'comp-a');
      const superAdminA = makeActor('SUPER_ADMIN', 'comp-a');
      const superAdminB = makeActor('SUPER_ADMIN', 'comp-b');

      // Tenant A saves active bank details and creates a pending request
      await CompanyService.upsertCompanyBankDetails(superAdminA, SAMPLE_BANK_INPUT);
      const pendingA = await CompanyService.upsertCompanyBankDetails(adminA, {
        ...SAMPLE_BANK_INPUT,
        bankName: 'Updated Bank A',
      });
      const reqIdA = pendingA.changeRequest!.id;

      // Tenant B SUPER_ADMIN cannot approve or reject Tenant A's change request
      await expect(CompanyService.approveChangeRequest(superAdminB, reqIdA)).rejects.toThrow();
      await expect(
        CompanyService.rejectChangeRequest(superAdminB, reqIdA, 'Cross-tenant reject attempt')
      ).rejects.toThrow();
      expect(changeRequestsStore.get(reqIdA).status).toBe('PENDING');

      // Tenant B update and delete only affect comp-b, leaving comp-a completely intact
      await CompanyService.upsertCompanyBankDetails(superAdminB, {
        ...SAMPLE_BANK_INPUT,
        bankName: 'Tenant B Bank',
        accountNumber: '88887777666655',
        ifscCode: 'SBIN0008888',
      });
      await CompanyService.deleteCompanyBankDetails(superAdminB);

      const tenantABank = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(tenantABank?.bankName).toBe('HDFC Bank');
      expect(tenantABank?.accountNumber).toBe('50200012345678');
      expect(await CompanyService.getCompanyBankDetailsForExport('comp-b')).toBeNull();
    });

    it('rejects unauthorized document export with 403 when PermissionService denies module VIEW', async () => {
      const employee = makeActor('EMPLOYEE', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(false);

      await expect(
        DocumentExportService.exportDocument(
          employee,
          { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      await expect(
        DocumentExportService.exportDocument(
          employee,
          { document: { type: 'QUOTATION', data: SAMPLE_QUOTATION } },
          'docx'
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('verifies actual PDF text content contains bank details when ON across all 4 positions and omits when OFF', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // OFF -> PDF content streams MUST NOT contain bank account number, IFSC, or custom heading
      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      offSettings.layouts.INVOICE.bankDetailsLabel = 'NEVER_APPEAR_PDF_HEADING';
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });

      const pdfOff = await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
        'pdf'
      );
      const extractedOff = extractPdfPlainText(pdfOff.buffer);
      expect(extractedOff.text).not.toContain('NEVER_APPEAR_PDF_HEADING');
      expect(extractedOff.text).not.toContain('50200012345678');
      expect(extractedOff.text).not.toContain('HDFC0001234');
      expect(extractedOff.text).not.toContain('coreerp.payments@hdfcbank');

      // ON -> all 4 positions render heading & bank fields in extracted PDF text
      for (const pos of positions) {
        const onSettings = createDefaultPrintSettings();
        onSettings.layouts.INVOICE.showBankDetails = true;
        onSettings.layouts.INVOICE.bankDetailsLabel = `PDF Bank (${pos})`;
        onSettings.layouts.INVOICE.bankDetailsPosition = pos;
        vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
          ...SAMPLE_COMPANY_PROFILE,
          printSettings: onSettings,
        });

        const pdfOn = await DocumentExportService.exportDocument(
          superAdmin,
          { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
          'pdf'
        );
        const extractedOn = extractPdfPlainText(pdfOn.buffer);
        expect(extractedOn.pageCount).toBeGreaterThanOrEqual(1);
        expect(extractedOn.text).toContain(`PDF BANK (${pos.toUpperCase()})`);
        expect(extractedOn.text).toContain('CoreERP Technologies Pvt Ltd');
        expect(extractedOn.text).toContain('HDFC Bank');
        expect(extractedOn.text).toContain('50200012345678');
        expect(extractedOn.text).toContain('HDFC0001234');
        expect(extractedOn.text).toContain('Indiranagar, Bengaluru');
        expect(extractedOn.text).toContain('coreerp.payments@hdfcbank');
      }
    });

    it('renders multi-page invoice (30 line items) with Bank Details ON + Payment QR ON across PDF, DOCX, and JPG/PNG planner', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // 1x1 valid PNG QR fixture
      const pngQrBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      );
      const dummyQrDataUri = `data:image/png;base64,${pngQrBytes.toString('base64')}`;

      const multiLineInvoice: InvoiceItem = {
        ...SAMPLE_INVOICE,
        id: 'inv-multipage-30',
        invoiceNumber: 'INV-2026-0300',
        lines: Array.from({ length: 30 }, (_, idx) => ({
          lineNumber: idx + 1,
          itemDescription: `Enterprise Cloud ERP Module Line Item #${idx + 1} — Annual Subscription`,
          quantity: '1',
          unitPrice: '1000.0000',
          discountAmount: '0.0000',
          taxRate: '18.00',
          taxAmount: '180.0000',
          lineTotal: '1180.0000',
        })),
        subtotal: '30000.0000',
        taxTotal: '5400.0000',
        total: '35400.0000',
        balanceDue: '35400.0000',
      };

      const multiSettings = createDefaultPrintSettings();
      multiSettings.layouts.INVOICE.showBankDetails = true;
      multiSettings.layouts.INVOICE.bankDetailsLabel = 'Multi-Page Remittance';
      multiSettings.layouts.INVOICE.bankDetailsPosition = 'bottom-left';
      multiSettings.layouts.INVOICE.showPaymentQr = true;
      multiSettings.layouts.INVOICE.paymentQrUrl = '/api/company/branding/assets/qr-1/file';

      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        paymentQrUrl: '/api/company/branding/assets/qr-1/file',
        printSettings: multiSettings,
      });
      vi.spyOn(BrandingAssetService, 'resolveExportImageBuffer').mockImplementation(
        async (_cid, url) => (url === '/api/company/branding/assets/qr-1/file' ? pngQrBytes : null)
      );

      // 1. PDF multi-page check
      const pdfRes = await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: multiLineInvoice } },
        'pdf'
      );
      const pdfExtracted = extractPdfPlainText(pdfRes.buffer);
      expect(pdfExtracted.pageCount).toBeGreaterThanOrEqual(2);
      expect(pdfExtracted.text).toContain('Line Item #1');
      expect(pdfExtracted.text).toContain('Line Item #30');
      expect(pdfExtracted.text).toContain('50200012345678');
      expect(pdfExtracted.text).toContain('HDFC0001234');

      // 2. DOCX multi-line + bank + QR media check
      const docxRes = await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: multiLineInvoice } },
        'docx'
      );
      const docxXml = readZipEntryText(docxRes.buffer, 'word/document.xml');
      const docxText = extractXmlPlainText(docxXml);
      expect(docxText).toContain('Line Item #1');
      expect(docxText).toContain('Line Item #30');
      expect(docxText).toContain('MULTI-PAGE REMITTANCE');
      expect(docxText).toContain('50200012345678');
      expect(docxXml).toContain('w:drawing');

      // 3. JPG/PNG multi-page planner check (both Bank ON + QR ON, zero footer overlap)
      const imgPlan = planImageExportPages({
        document: { type: 'INVOICE', data: multiLineInvoice },
        companyProfile: {
          ...SAMPLE_COMPANY_PROFILE,
          paymentQrUrl: dummyQrDataUri,
        },
        layoutOverride: {
          ...multiSettings.layouts.INVOICE,
          paymentQrUrl: dummyQrDataUri,
        },
        companyBankDetails: SAMPLE_BANK_PRINT,
      });
      expect(imgPlan.pages.length).toBeGreaterThanOrEqual(2);
      expect(imgPlan.effectiveShowBankDetails).toBe(true);
      expect(imgPlan.effectiveShowQr).toBe(true);
      expect(imgPlan.bankReservedPt).toBeGreaterThan(0);
      for (const page of imgPlan.pages) {
        expect(page.maxContentBottomPt).toBeLessThanOrEqual(page.footerTopPt + 0.01);
      }
    });

    it('renders Browser Print PrintableDocumentView markup with Bank ON (all 4 positions), OFF, and enforces W3 effectivePermissions', () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');

      // 1. OFF -> zero bank details markup
      const offLayout = {
        ...createDefaultPrintSettings().layouts.INVOICE,
        showBankDetails: false,
        bankDetailsLabel: 'BROWSER_PRINT_HIDDEN_BANK',
      };
      const htmlOff = renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: SAMPLE_INVOICE },
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: offLayout,
          companyBankDetails: SAMPLE_BANK_PRINT,
          currentUser: superAdmin,
          embedded: true,
        })
      );
      expect(htmlOff).not.toContain('BROWSER_PRINT_HIDDEN_BANK');
      expect(htmlOff).not.toContain('50200012345678');
      expect(htmlOff).not.toContain('HDFC0001234');

      // 2. ON across all 4 positions -> renders heading + all 6 fields
      for (const pos of positions) {
        const onLayout = {
          ...createDefaultPrintSettings().layouts.INVOICE,
          showBankDetails: true,
          bankDetailsLabel: `Browser Print Bank (${pos})`,
          bankDetailsPosition: pos,
        };
        const htmlOn = renderToStaticMarkup(
          React.createElement(PrintableDocumentView, {
            document: { type: 'INVOICE', data: SAMPLE_INVOICE },
            companyProfile: SAMPLE_COMPANY_PROFILE,
            layoutOverride: onLayout,
            companyBankDetails: SAMPLE_BANK_PRINT,
            currentUser: superAdmin,
            embedded: true,
          })
        );
        expect(htmlOn).toContain(`Browser Print Bank (${pos})`);
        expect(htmlOn).toContain('CoreERP Technologies Pvt Ltd');
        expect(htmlOn).toContain('HDFC Bank');
        expect(htmlOn).toContain('50200012345678');
        expect(htmlOn).toContain('HDFC0001234');
        expect(htmlOn).toContain('Indiranagar, Bengaluru');
        expect(htmlOn).toContain('coreerp.payments@hdfcbank');
      }

      // 3. W3: VICE_ADMIN with revoked effectivePermissions sees zero bank details markup
      const restrictedViceAdmin: AuthUser = {
        ...makeActor('VICE_ADMIN', 'comp-a'),
        effectivePermissions: {
          INVOICE: { VIEW: false },
          ACCOUNTING: { VIEW: false },
          COMPANY: { EDIT: false },
        },
      };
      const htmlDenied = renderToStaticMarkup(
        React.createElement(PrintableDocumentView, {
          document: { type: 'INVOICE', data: SAMPLE_INVOICE },
          companyProfile: SAMPLE_COMPANY_PROFILE,
          layoutOverride: {
            ...createDefaultPrintSettings().layouts.INVOICE,
            showBankDetails: true,
            bankDetailsLabel: 'Authorized Bank Only',
          },
          companyBankDetails: SAMPLE_BANK_PRINT,
          currentUser: restrictedViceAdmin,
          embedded: true,
        })
      );
      expect(htmlDenied).not.toContain('Authorized Bank Only');
      expect(htmlDenied).not.toContain('50200012345678');
    });

    it('preserves legacy CompanyBankAccount and ExpenseClaim workflows without interference from single bank details', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const legacyDeleteSpy = vi.spyOn(prisma.companyBankAccount, 'deleteMany');

      // Deleting single COMPANY_BANK_DETAILS_V1 must never touch legacy CompanyBankAccount table
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      await CompanyService.deleteCompanyBankDetails(superAdmin);
      expect(legacyDeleteSpy).not.toHaveBeenCalled();

      // Legacy CompanyBankAccount masking continues working independently
      const encryptedLegacyRecord = {
        id: 'legacy-ba-1',
        companyId: 'comp-a',
        bankName: 'ICICI Legacy Corporate',
        accountHolderName: 'CoreERP Legacy Holdings',
        accountNumber: EncryptionService.encrypt('40001122334455'),
        routingCode: EncryptionService.encrypt('ICIC0009999'),
        branchName: 'MG Road',
        swiftBic: null,
        iban: null,
        upiId: EncryptionService.encrypt('legacy@icici'),
        accountType: 'CURRENT',
        currency: 'INR',
        isDefault: true,
        isActive: true,
        showOnInvoices: true,
        showOnQuotations: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      const maskedLegacy: CompanyBankAccountItem =
        CompanyBankAccountService.mapToMaskedItem(encryptedLegacyRecord);
      expect(maskedLegacy.accountNumber).toBe('•••• •••• 4455');
      expect(maskedLegacy.upiId).toBe('le•••@icici');

      // When COMPANY_BANK_DETAILS_V1 is absent, DocumentExportService still supports legacy CompanyBankAccount fallback
      // and accurately sets includedBankDetails = true in the export audit log
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([maskedLegacy]);
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null);

      auditCalls = [];
      const legacyDocx = await DocumentExportService.exportDocument(
        superAdmin,
        { document: { type: 'INVOICE', data: SAMPLE_INVOICE } },
        'docx'
      );
      const legacyText = extractXmlPlainText(readZipEntryText(legacyDocx.buffer, 'word/document.xml'));
      expect(legacyText).toContain('ICICI Legacy Corporate');
      const legacyAudit = auditCalls.find((c) => c.action === 'DOCUMENT_EXPORT_DOCX');
      expect((legacyAudit?.details as any)?.includedBankDetails).toBe(true);
    });
  });

  // =========================================================================
  // 9. Audit Round 3 Blocker Fixes (docType, docId/isDraftPreview, Designer Samples, effectivePermissions)
  // =========================================================================
  describe('9. Audit Round 3 Pre-Push Blocker Fixes', () => {
    it('Fix 1: requires explicit valid docType for mode=print (400 on missing/invalid) and enforces OFF settings & unauthorized roles', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const viceAdmin = makeActor('VICE_ADMIN', 'comp-a');
      const employee = makeActor('EMPLOYEE', 'comp-a');

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Configure INVOICE = OFF, QUOTATION = ON, RECEIPT = OFF
      const mixedSettings = createDefaultPrintSettings();
      mixedSettings.layouts.INVOICE.showBankDetails = false;
      mixedSettings.layouts.QUOTATION.showBankDetails = true;
      mixedSettings.layouts.RECEIPT.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(mixedSettings),
        updatedAt: new Date(),
      });

      // (a) Service: missing docType -> 400 (never falls through to plaintext)
      await expect(
        CompanyService.getCompanyBankDetails(superAdmin, { mode: 'print' })
      ).rejects.toMatchObject({ statusCode: 400 });

      // (b) Service: invalid/unrecognized docType -> 400
      await expect(
        CompanyService.getCompanyBankDetails(superAdmin, {
          mode: 'print',
          docType: 'UNKNOWN_TYPE',
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      // (c) Controller: missing docType and invalid docType -> next(err) with 400
      const runControllerGet = async (actor: AuthUser, query: Record<string, string>) => {
        let forwardedErr: any = null;
        let jsonBody: any = null;
        let statusCode = 0;
        const req = { user: actor, query } as any;
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(body: any) {
            jsonBody = body;
            return this;
          },
        } as any;
        await CompanyController.getBankDetails(req, res, (err?: unknown) => {
          forwardedErr = err ?? null;
        });
        return { statusCode, jsonBody, forwardedErr };
      };

      const missingCtrl = await runControllerGet(superAdmin, { mode: 'print' });
      expect(missingCtrl.forwardedErr).toMatchObject({ statusCode: 400 });
      expect(missingCtrl.jsonBody).toBeNull();

      const invalidCtrl = await runControllerGet(superAdmin, {
        mode: 'print',
        docType: 'PAYSLIP',
      });
      expect(invalidCtrl.forwardedErr).toMatchObject({ statusCode: 400 });
      expect(invalidCtrl.jsonBody).toBeNull();

      const invalidModeCtrl = await runControllerGet(superAdmin, { mode: 'raw' });
      expect(invalidModeCtrl.forwardedErr).toMatchObject({ statusCode: 400 });

      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'inv-fix1-off') {
          return {
            id: 'inv-fix1-off',
            companyId: 'comp-a',
            status: 'DRAFT',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        }
        return null;
      }) as any);
      vi.spyOn(prisma.quotation, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'qtn-fix1-on') {
          return { id: 'qtn-fix1-on', companyId: 'comp-a', status: 'DRAFT' };
        }
        return null;
      }) as any);

      // (d) Valid docType + persisted docId with OFF setting -> returns null (never plaintext)
      const invOff = await runControllerGet(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-fix1-off',
      });
      expect(invOff.forwardedErr).toBeNull();
      expect(invOff.statusCode).toBe(200);
      expect(invOff.jsonBody.bankDetails).toBeNull();

      // (e) Valid docType + persisted docId with ON setting -> returns full plaintext for authorized actor
      const qtnOn = await runControllerGet(superAdmin, {
        mode: 'print',
        docType: 'QUOTATION',
        docId: 'qtn-fix1-on',
      });
      expect(qtnOn.forwardedErr).toBeNull();
      expect(qtnOn.statusCode).toBe(200);
      expect(qtnOn.jsonBody.bankDetails?.accountNumber).toBe('50200012345678');

      // (f) Unauthorized roles rejected with 403 (EMPLOYEE + VICE_ADMIN lacking QUOTATION:VIEW & COMPANY:EDIT)
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, mod, act) => {
        if (role === 'SUPER_ADMIN') return true;
        if (role === 'VICE_ADMIN') return mod === 'ACCOUNTING' && act === 'VIEW';
        return false;
      });
      await expect(
        CompanyService.getCompanyBankDetails(employee, { mode: 'print', docType: 'QUOTATION' })
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        CompanyService.getCompanyBankDetails(viceAdmin, { mode: 'print', docType: 'QUOTATION' })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('Fix 2: always resolves persisted docId from DB first and ignores forged isDraftPreview=true across issued, draft, missing, and cross-tenant docs', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);

      // Save initial bank details (HDFC) and capture frozen snapshots for two issued invoices:
      // - inv-issued-snap-on: captured with showBankDetails = ON (HDFC)
      // - inv-issued-snap-off: captured with showBankDetails = OFF (bankDetails = null)
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-issued-snap-on');

      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-issued-snap-off');

      // Now update live company bank details to ICICI and turn live INVOICE setting ON
      await CompanyService.upsertCompanyBankDetails(superAdmin, {
        ...SAMPLE_BANK_INPUT,
        bankName: 'ICICI Live Bank',
        accountNumber: '99998888777766',
        ifscCode: 'ICIC0009999',
        upiId: 'live@icici',
      });
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });

      // Mock authoritative DB invoice records
      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        const id = args?.where?.id;
        if (id === 'inv-issued-snap-on') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-issued-snap-off') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-draft-1') {
          return {
            id,
            companyId: 'comp-a',
            status: 'DRAFT',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-other-tenant') {
          return {
            id,
            companyId: 'comp-b',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        return null;
      }) as any);

      // (a) Unknown docId with forged isDraftPreview=true -> 404
      await expect(
        CompanyService.getCompanyBankDetails(superAdmin, {
          mode: 'print',
          docType: 'INVOICE',
          docId: 'inv-does-not-exist',
          isDraftPreview: true,
          previewEnabled: true,
        })
      ).rejects.toMatchObject({ statusCode: 404 });

      // (b) Cross-tenant docId with forged isDraftPreview=true -> 403
      await expect(
        CompanyService.getCompanyBankDetails(superAdmin, {
          mode: 'print',
          docType: 'INVOICE',
          docId: 'inv-other-tenant',
          isDraftPreview: true,
          previewEnabled: true,
        })
      ).rejects.toMatchObject({ statusCode: 403 });

      // (c) Issued docId with frozen snapshot ON + forged isDraftPreview=true -> MUST return frozen HDFC snapshot, NOT live ICICI
      const snapOnRes = await CompanyService.getCompanyBankDetails(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-issued-snap-on',
        isDraftPreview: true,
        previewEnabled: true,
      });
      expect(snapOnRes.bankDetails?.source).toBe('SNAPSHOT');
      expect(snapOnRes.bankDetails?.accountNumber).toBe('50200012345678');
      expect(snapOnRes.bankDetails?.ifscCode).toBe('HDFC0001234');
      expect(snapOnRes.bankDetails?.accountNumber).not.toBe('99998888777766');

      // (d) Issued docId with frozen snapshot OFF (bankDetails: null) + forged isDraftPreview=true -> MUST return null, NEVER fall through to live ICICI!
      const snapOffRes = await CompanyService.getCompanyBankDetails(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-issued-snap-off',
        isDraftPreview: true,
        previewEnabled: true,
      });
      expect(snapOffRes.bankDetails).toBeNull();

      // (e) Real DRAFT docId in DB -> uses live settings & live approved bank details
      const draftOnRes = await CompanyService.getCompanyBankDetails(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-draft-1',
        isDraftPreview: true,
      });
      expect(draftOnRes.bankDetails?.source).toBe('COMPANY_BANK_DETAILS_V1');
      expect(draftOnRes.bankDetails?.accountNumber).toBe('99998888777766');

      // When live INVOICE setting is turned OFF, DRAFT docId without previewEnabled returns null
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      const draftOffRes = await CompanyService.getCompanyBankDetails(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-draft-1',
        isDraftPreview: true,
      });
      expect(draftOffRes.bankDetails).toBeNull();
    });

    it('Fix 3: supports Print Settings designer sample previews without DB records (PDF, DOCX, bank fetch) and blocks abuse on persisted docs', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const admin = makeActor('ADMIN', 'comp-a');
      const viceAdmin = makeActor('VICE_ADMIN', 'comp-a');

      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, mod, act) => {
        if (role === 'SUPER_ADMIN') return true;
        if (role === 'ADMIN') return (mod === 'COMPANY' && act === 'EDIT') || act === 'VIEW';
        if (role === 'VICE_ADMIN') return mod === 'INVOICE' && act === 'VIEW';
        return false;
      });
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Live DB has NO matching sample document (returns null for any unknown ID)
      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === 'inv-real-issued-1') {
          return {
            id: 'inv-real-issued-1',
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        return null;
      }) as any);

      // Saved print settings are currently OFF, while admin is toggling ON in Print Settings Designer
      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });

      // (a) Designer bank-details preview fetch (no docId, previewEnabled=true) succeeds with NO DB record
      const designerBank = await CompanyService.getCompanyBankDetails(admin, {
        mode: 'print',
        docType: 'INVOICE',
        isDraftPreview: true,
        previewEnabled: true,
      });
      expect(designerBank.bankDetails?.accountNumber).toBe('50200012345678');
      expect(designerBank.bankDetails?.source).toBe('COMPANY_BANK_DETAILS_V1');

      // (b) Designer PDF & DOCX sample export (empty id, isDesignerSample=true) succeeds with NO DB record
      const designerLayout = {
        ...offSettings.layouts.INVOICE,
        showBankDetails: true,
        bankDetailsLabel: 'Designer Sample Bank',
        bankDetailsPosition: 'bottom-left' as BankDetailsPosition,
      };
      const samplePayload = {
        type: 'INVOICE' as const,
        data: {
          ...SAMPLE_INVOICE,
          id: '',
          status: 'ISSUED' as const,
        },
      };

      const samplePdf = await DocumentExportService.exportDocument(
        admin,
        {
          document: samplePayload,
          layoutOverride: designerLayout,
          isDraftPreview: true,
          isDesignerSample: true,
        },
        'pdf'
      );
      const samplePdfText = extractPdfPlainText(samplePdf.buffer);
      expect(samplePdfText.text).toContain('DESIGNER SAMPLE BANK');
      expect(samplePdfText.text).toContain('50200012345678');
      expect(samplePdfText.text).toContain('HDFC0001234');

      const sampleDocx = await DocumentExportService.exportDocument(
        admin,
        {
          document: samplePayload,
          layoutOverride: designerLayout,
          isDraftPreview: true,
          isDesignerSample: true,
        },
        'docx'
      );
      const sampleDocxText = extractXmlPlainText(
        readZipEntryText(sampleDocx.buffer, 'word/document.xml')
      );
      expect(sampleDocxText).toContain('DESIGNER SAMPLE BANK');
      expect(sampleDocxText).toContain('50200012345678');

      // (c) Negative: isDesignerSample=true CANNOT target a real persisted document ID -> 403
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: { ...SAMPLE_INVOICE, id: 'inv-real-issued-1' },
            },
            layoutOverride: designerLayout,
            isDraftPreview: true,
            isDesignerSample: true,
          },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (d) Negative: user without COMPANY:EDIT cannot use isDesignerSample=true -> 403
      await expect(
        DocumentExportService.exportDocument(
          viceAdmin,
          {
            document: samplePayload,
            layoutOverride: designerLayout,
            isDraftPreview: true,
            isDesignerSample: true,
          },
          'docx'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (e) Negative: isDesignerSample=true rejects client-forged brandingSnapshot.bankDetails -> 403
      await expect(
        DocumentExportService.exportDocument(
          superAdmin,
          {
            document: {
              type: 'INVOICE',
              data: {
                ...SAMPLE_INVOICE,
                id: '',
                brandingSnapshot: {
                  capturedAt: '2026-11-29T00:00:00.000Z',
                  companyName: 'CoreERP Technologies Pvt Ltd',
                  bankDetails: {
                    accountHolderName: 'Fake Account',
                    bankName: 'Evil Bank',
                    accountNumber: '11112222333344',
                    ifscCode: 'EVIL0001234',
                    branchName: 'Fake Branch',
                  },
                },
              },
            },
            layoutOverride: designerLayout,
            isDraftPreview: true,
            isDesignerSample: true,
          },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (f) Source verification: DocumentPrintSettingsSection no longer assigns synthetic sample-inv/qtn/rct IDs
      const designerSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/client/components/company/DocumentPrintSettingsSection.tsx'),
        'utf8'
      );
      expect(designerSrc).not.toContain("id: 'sample-inv'");
      expect(designerSrc).not.toContain("id: 'sample-qtn'");
      expect(designerSrc).not.toContain("id: 'sample-rct'");
      expect(designerSrc).toContain('isDesignerSample');
    });

    it('Fix 4: populates AuthUser.effectivePermissions from PermissionService on login, session validation, /me refresh, and fails closed on DB errors', async () => {
      // 1. Direct PermissionService.getEffectivePermissionsForRole honors DB overrides & fails closed
      const rolePermSpy = vi.spyOn(prisma.rolePermission, 'findMany');
      rolePermSpy.mockResolvedValueOnce([
        {
          id: 'rp-1',
          companyId: 'comp-a',
          role: 'VICE_ADMIN',
          module: 'INVOICE',
          action: 'VIEW',
          isGranted: false,
        },
        {
          id: 'rp-2',
          companyId: 'comp-a',
          role: 'VICE_ADMIN',
          module: 'COMPANY',
          action: 'EDIT',
          isGranted: false,
        },
      ] as any);

      const vicePerms = await PermissionService.getEffectivePermissionsForRole('comp-a', 'VICE_ADMIN');
      expect(Object.isFrozen(vicePerms)).toBe(true);
      expect(vicePerms.INVOICE.VIEW).toBe(false); // explicit DENY override
      expect(vicePerms.QUOTATION.VIEW).toBe(true); // baseline default preserved
      expect(vicePerms.COMPANY.EDIT).toBe(false);

      // Fail-closed on DB error for non-SUPER_ADMIN roles
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      rolePermSpy.mockRejectedValueOnce(new Error('P1001 DB unreachable'));
      const failClosedPerms = await PermissionService.getEffectivePermissionsForRole(
        'comp-a',
        'ADMIN'
      );
      expect(failClosedPerms.INVOICE.VIEW).toBe(false);
      expect(failClosedPerms.COMPANY.EDIT).toBe(false);
      expect(failClosedPerms.ACCOUNTING.VIEW).toBe(false);
      errSpy.mockRestore();

      // 2. AuthService.login populates AuthUser.effectivePermissions respecting DB overrides
      const pwHash = await bcrypt.hash('ValidPass_2026!', 4);
      const mockDbViceAdmin = {
        id: 'user-va-1',
        companyId: 'comp-a',
        email: 'va@comp-a.example',
        fullName: 'Vice Admin User',
        passwordHash: pwHash,
        role: 'VICE_ADMIN' as const,
        isActive: true,
        tokenVersion: 3,
        lastLoginAt: null,
        company: {
          id: 'comp-a',
          code: 'COMP-A',
          name: 'CoreERP Technologies Pvt Ltd',
          legalName: 'CoreERP Technologies Pvt Ltd',
          taxId: '29AABCC1234F1Z5',
          currency: 'INR',
          timezone: 'Asia/Kolkata',
          logoUrl: null,
          address: null,
          phone: null,
          email: null,
          website: null,
          appHeaderTitle: null,
        },
      };

      vi.spyOn(prisma.user, 'findMany').mockResolvedValueOnce([mockDbViceAdmin] as any);
      vi.spyOn(prisma.user, 'update').mockResolvedValueOnce(mockDbViceAdmin as any);
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(SAMPLE_COMPANY_PROFILE);
      rolePermSpy.mockResolvedValueOnce([
        {
          id: 'rp-deny-inv',
          companyId: 'comp-a',
          role: 'VICE_ADMIN',
          module: 'INVOICE',
          action: 'VIEW',
          isGranted: false,
        },
      ] as any);

      const loginResult = await AuthService.login('va@comp-a.example', 'ValidPass_2026!', {
        ipAddress: '127.0.0.1',
      });
      expect(loginResult.response.user.effectivePermissions).toBeDefined();
      expect(loginResult.response.user.effectivePermissions?.INVOICE?.VIEW).toBe(false);
      expect(loginResult.response.user.effectivePermissions?.QUOTATION?.VIEW).toBe(true);
      expect(hasEffectiveBankPrintPermission(loginResult.response.user, 'INVOICE')).toBe(false);
      expect(hasEffectiveBankPrintPermission(loginResult.response.user, 'QUOTATION')).toBe(true);

      // 3. AuthService.validateSessionUser + AuthController.getMe populate effectivePermissions on refresh/restore
      const verifiedPayload = AuthService.verifySessionToken(loginResult.sessionToken)!;
      vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(mockDbViceAdmin as any);
      rolePermSpy.mockResolvedValueOnce([
        {
          id: 'rp-deny-inv',
          companyId: 'comp-a',
          role: 'VICE_ADMIN',
          module: 'INVOICE',
          action: 'VIEW',
          isGranted: false,
        },
      ] as any);

      const validatedUser = await AuthService.validateSessionUser(verifiedPayload);
      expect(validatedUser).not.toBeNull();
      expect(Object.isFrozen(validatedUser)).toBe(true);
      expect(validatedUser?.effectivePermissions?.INVOICE?.VIEW).toBe(false);
      expect(validatedUser?.effectivePermissions?.QUOTATION?.VIEW).toBe(true);
      expect(hasEffectiveBankPrintPermission(validatedUser, 'INVOICE')).toBe(false);
      expect(hasEffectiveBankPrintPermission(validatedUser, 'QUOTATION')).toBe(true);

      // Verify GET /api/auth/me returns the hydrated user with effectivePermissions
      let meBody: any = null;
      let meStatus = 0;
      await AuthController.getMe(
        { user: validatedUser } as any,
        {
          status(code: number) {
            meStatus = code;
            return this;
          },
          json(body: any) {
            meBody = body;
            return this;
          },
        } as any,
        vi.fn()
      );
      expect(meStatus).toBe(200);
      expect(meBody.user.effectivePermissions?.INVOICE?.VIEW).toBe(false);
      expect(meBody.user.effectivePermissions?.QUOTATION?.VIEW).toBe(true);
    });
  });

  // =========================================================================
  // 10. Audit Round 4 Final Three Findings Fixes
  // =========================================================================
  describe('10. Audit Round 4 Final Three Findings Fixes', () => {
    it('Finding 1: blocks layoutOverride from enabling bank details on legacy issued docs & persisted drafts when settings are OFF, while preserving legacy ON, designer samples, and frozen snapshots', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const admin = makeActor('ADMIN', 'comp-a');
      const viceAdmin = makeActor('VICE_ADMIN', 'comp-a');

      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(async (_cid, role, mod, act) => {
        if (role === 'SUPER_ADMIN') return true;
        if (role === 'ADMIN') return (mod === 'COMPANY' && act === 'EDIT') || act === 'VIEW';
        if (role === 'VICE_ADMIN') return mod === 'INVOICE' && act === 'VIEW';
        return false;
      });
      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockResolvedValue(true);
      vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);

      // Active approved bank details exist for comp-a
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Authoritative DB records:
      // - inv-legacy-issued-1: ISSUED, no historical snapshot
      // - inv-persisted-draft-1: DRAFT, no historical snapshot
      // - inv-snap-frozen-off: ISSUED, frozen snapshot with showBankDetails = false
      // - inv-snap-frozen-on: ISSUED, frozen snapshot with showBankDetails = true (initial HDFC)
      vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        const id = args?.where?.id;
        if (id === 'inv-legacy-issued-1') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-persisted-draft-1') {
          return {
            id,
            companyId: 'comp-a',
            status: 'DRAFT',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-snap-frozen-off') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        if (id === 'inv-snap-frozen-on') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '59000.0000', toNumber: () => 59000 },
          };
        }
        return null;
      }) as any);

      // Capture two snapshots (one frozen OFF, one frozen ON with initial HDFC details)
      const offSettings = createDefaultPrintSettings();
      offSettings.layouts.INVOICE.showBankDetails = false;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-snap-frozen-off');

      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      onSettings.layouts.INVOICE.bankDetailsLabel = 'Authoritative Server Bank';
      onSettings.layouts.INVOICE.bankDetailsPosition = 'bottom-left';
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-snap-frozen-on');

      // Set current company authoritative print setting to OFF
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(offSettings),
        updatedAt: new Date(),
      });
      const getProfileSpy = vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });

      const forcedOnOverride = {
        ...offSettings.layouts.INVOICE,
        showBankDetails: true,
        bankDetailsLabel: 'FORCED CLIENT OVERRIDE BANK',
        bankDetailsPosition: 'above-terms' as BankDetailsPosition,
      };

      // (1) Legacy issued document, no snapshot, company setting OFF, layoutOverride ON -> MUST remain hidden (PDF & DOCX)
      auditCalls = [];
      const legacyOffDocx = await DocumentExportService.exportDocument(
        viceAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-legacy-issued-1', status: 'ISSUED' },
          },
          layoutOverride: forcedOnOverride,
        },
        'docx'
      );
      const legacyOffDocxText = extractXmlPlainText(
        readZipEntryText(legacyOffDocx.buffer, 'word/document.xml')
      );
      expect(legacyOffDocxText).not.toContain('FORCED CLIENT OVERRIDE BANK');
      expect(legacyOffDocxText).not.toContain('50200012345678');
      expect(legacyOffDocxText).not.toContain('HDFC0001234');
      expect(
        (auditCalls.find((c) => c.action === 'DOCUMENT_EXPORT_DOCX')?.details as any)
          ?.includedBankDetails
      ).toBe(false);

      const legacyOffPdf = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-legacy-issued-1', status: 'ISSUED' },
          },
          layoutOverride: forcedOnOverride,
        },
        'pdf'
      );
      const legacyOffPdfText = extractPdfPlainText(legacyOffPdf.buffer);
      expect(legacyOffPdfText.text).not.toContain('FORCED CLIENT OVERRIDE BANK');
      expect(legacyOffPdfText.text).not.toContain('50200012345678');

      // (2) Persisted draft, no snapshot, company setting OFF, layoutOverride ON -> MUST remain hidden
      const draftOffDocx = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-persisted-draft-1', status: 'DRAFT' },
          },
          layoutOverride: forcedOnOverride,
          isDraftPreview: true,
        },
        'docx'
      );
      const draftOffText = extractXmlPlainText(
        readZipEntryText(draftOffDocx.buffer, 'word/document.xml')
      );
      expect(draftOffText).not.toContain('FORCED CLIENT OVERRIDE BANK');
      expect(draftOffText).not.toContain('50200012345678');
      expect(draftOffText).not.toContain('HDFC0001234');

      // (3) Legacy issued document with authoritative company setting ON -> legitimate authorized export works
      getProfileSpy.mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });
      const legacyOnDocx = await DocumentExportService.exportDocument(
        viceAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-legacy-issued-1', status: 'ISSUED' },
          },
          layoutOverride: {
            ...onSettings.layouts.INVOICE,
            paperSize: 'A4',
            bankDetailsLabel: 'CLIENT TAMPERED LABEL',
          },
        },
        'docx'
      );
      const legacyOnText = extractXmlPlainText(
        readZipEntryText(legacyOnDocx.buffer, 'word/document.xml')
      );
      expect(legacyOnText).toContain('AUTHORITATIVE SERVER BANK');
      expect(legacyOnText).not.toContain('CLIENT TAMPERED LABEL');
      expect(legacyOnText).toContain('50200012345678');
      expect(legacyOnText).toContain('HDFC0001234');

      // (4) Designer sample with authorized COMPANY:EDIT and explicit preview override -> works even when saved setting is OFF
      getProfileSpy.mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: offSettings,
      });
      const designerRes = await DocumentExportService.exportDocument(
        admin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: '', status: 'ISSUED' },
          },
          layoutOverride: {
            ...offSettings.layouts.INVOICE,
            showBankDetails: true,
            bankDetailsLabel: 'Authorized Designer Preview',
            bankDetailsPosition: 'bottom-left',
          },
          isDraftPreview: true,
          isDesignerSample: true,
        },
        'docx'
      );
      const designerText = extractXmlPlainText(
        readZipEntryText(designerRes.buffer, 'word/document.xml')
      );
      expect(designerText).toContain('AUTHORIZED DESIGNER PREVIEW');
      expect(designerText).toContain('50200012345678');

      // (5) Designer sample without COMPANY:EDIT authorization -> rejected with 403
      await expect(
        DocumentExportService.exportDocument(
          viceAdmin,
          {
            document: {
              type: 'INVOICE',
              data: { ...SAMPLE_INVOICE, id: '', status: 'ISSUED' },
            },
            layoutOverride: forcedOnOverride,
            isDraftPreview: true,
            isDesignerSample: true,
          },
          'docx'
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // (6) Snapshot-backed issued documents remain immutable (frozen OFF stays OFF, frozen ON keeps historical HDFC even after live bank changes)
      await CompanyService.upsertCompanyBankDetails(superAdmin, {
        ...SAMPLE_BANK_INPUT,
        bankName: 'Updated Live Bank',
        accountNumber: '88887777666655',
        ifscCode: 'ICIC0008888',
      });
      getProfileSpy.mockResolvedValue({
        ...SAMPLE_COMPANY_PROFILE,
        printSettings: onSettings,
      });

      const frozenOffDocx = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-snap-frozen-off', status: 'ISSUED' },
          },
          layoutOverride: forcedOnOverride,
        },
        'docx'
      );
      const frozenOffText = extractXmlPlainText(
        readZipEntryText(frozenOffDocx.buffer, 'word/document.xml')
      );
      expect(frozenOffText).not.toContain('50200012345678');
      expect(frozenOffText).not.toContain('88887777666655');

      const frozenOnDocx = await DocumentExportService.exportDocument(
        superAdmin,
        {
          document: {
            type: 'INVOICE',
            data: { ...SAMPLE_INVOICE, id: 'inv-snap-frozen-on', status: 'ISSUED' },
          },
          layoutOverride: {
            ...onSettings.layouts.INVOICE,
            showBankDetails: false,
          },
        },
        'docx'
      );
      const frozenOnText = extractXmlPlainText(
        readZipEntryText(frozenOnDocx.buffer, 'word/document.xml')
      );
      expect(frozenOnText).toContain('50200012345678');
      expect(frozenOnText).not.toContain('88887777666655');
    });

    it('Finding 2: revalidates encrypted envelopes, GCM integrity, IFSC, and required fields on maker-checker approval and keeps invalid requests PENDING', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const otherTenantSuperAdmin = makeActor('SUPER_ADMIN', 'comp-b');
      vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(SAMPLE_COMPANY_PROFILE);

      // Seed an existing valid active bank details record to confirm failed approvals never overwrite it
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      const initialRawActive = settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)?.value;
      expect(initialRawActive).toBeTruthy();

      const validAccEnc = EncryptionService.encrypt('60998877665544')!;
      const validUpiEnc = EncryptionService.encrypt('approved@icicibank')!;
      // Tamper the last base64 character to break AES-256-GCM authentication tag
      const tamperedAccEnc =
        validAccEnc.slice(0, -1) + (validAccEnc.endsWith('A') ? 'B' : 'A');

      const seedPendingRequest = (id: string, bankDetailsRecord: Record<string, unknown>) => {
        changeRequestsStore.set(id, {
          id,
          companyId: 'comp-a',
          requestedById: 'user-admin-comp-a',
          status: 'PENDING',
          payload: {
            type: 'COMPANY_BANK_DETAILS',
            operation: 'UPSERT',
            settingKey: COMPANY_BANK_DETAILS_SETTING_KEY,
            bankDetailsRecord,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      };

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // (a) Plaintext instead of encrypted accountNumberEnc -> 400, remains PENDING, active untouched
      seedPendingRequest('cr-plaintext-acc', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: '60998877665544',
        ifscCode: 'ICIC0001234',
        branchName: 'MG Road',
        upiIdEnc: validUpiEnc,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-plaintext-acc')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-plaintext-acc')?.status).toBe('PENDING');
      expect(settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)?.value).toBe(
        initialRawActive
      );

      // (b) Malformed encryption envelope -> 400, remains PENDING
      seedPendingRequest('cr-malformed-env', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: 'enc:v1:broken-envelope',
        ifscCode: 'ICIC0001234',
        branchName: 'MG Road',
        upiIdEnc: null,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-malformed-env')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-malformed-env')?.status).toBe('PENDING');

      // (c) Tampered AES-256-GCM envelope -> 400, remains PENDING
      seedPendingRequest('cr-tampered-env', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: tamperedAccEnc,
        ifscCode: 'ICIC0001234',
        branchName: 'MG Road',
        upiIdEnc: null,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-tampered-env')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-tampered-env')?.status).toBe('PENDING');
      expect(settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)?.value).toBe(
        initialRawActive
      );

      // (d) Invalid/plaintext upiIdEnc envelope -> 400, remains PENDING
      seedPendingRequest('cr-invalid-upi', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: validAccEnc,
        ifscCode: 'ICIC0001234',
        branchName: 'MG Road',
        upiIdEnc: 'plaintext@upi',
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-invalid-upi')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-invalid-upi')?.status).toBe('PENDING');

      // (e) Invalid IFSC code -> 400, remains PENDING
      seedPendingRequest('cr-invalid-ifsc', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: validAccEnc,
        ifscCode: 'BADIFSC999',
        branchName: 'MG Road',
        upiIdEnc: validUpiEnc,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-invalid-ifsc')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-invalid-ifsc')?.status).toBe('PENDING');

      // (f) Invalid/too-short required field -> 400, remains PENDING
      seedPendingRequest('cr-missing-field', {
        version: 1,
        accountHolderName: 'A',
        bankName: 'ICICI Bank',
        accountNumberEnc: validAccEnc,
        ifscCode: 'ICIC0001234',
        branchName: 'MG Road',
        upiIdEnc: null,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(superAdmin, 'cr-missing-field')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(changeRequestsStore.get('cr-missing-field')?.status).toBe('PENDING');

      // Also verify parseStoredCompanyBankDetails({ strict: true }) rejects plaintext & bad IFSC directly
      expect(
        parseStoredCompanyBankDetails(
          JSON.stringify({
            version: 1,
            accountHolderName: 'CoreERP',
            bankName: 'ICICI Bank',
            accountNumberEnc: '60998877665544',
            ifscCode: 'ICIC0001234',
            branchName: 'MG Road',
          }),
          { strict: true }
        )
      ).toBeNull();
      expect(
        parseStoredCompanyBankDetails(
          JSON.stringify({
            version: 1,
            accountHolderName: 'CoreERP',
            bankName: 'ICICI Bank',
            accountNumberEnc: validAccEnc,
            ifscCode: 'INVALID',
            branchName: 'MG Road',
          }),
          { strict: true }
        )
      ).toBeNull();

      // (g) Valid encrypted payload -> cross-tenant approval still denied, same-tenant SUPER_ADMIN approves & updates active setting
      seedPendingRequest('cr-valid-bank', {
        version: 1,
        accountHolderName: 'CoreERP Technologies Pvt Ltd',
        bankName: 'ICICI Bank',
        accountNumberEnc: validAccEnc,
        ifscCode: 'icic0001234',
        branchName: 'MG Road',
        upiIdEnc: validUpiEnc,
        updatedAt: new Date().toISOString(),
      });
      await expect(
        CompanyService.approveChangeRequest(otherTenantSuperAdmin, 'cr-valid-bank')
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(changeRequestsStore.get('cr-valid-bank')?.status).toBe('PENDING');

      const approved = await CompanyService.approveChangeRequest(superAdmin, 'cr-valid-bank');
      expect(approved.request.status).toBe('APPROVED');
      expect(changeRequestsStore.get('cr-valid-bank')?.status).toBe('APPROVED');

      const exportedAfter = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(exportedAfter?.bankName).toBe('ICICI Bank');
      expect(exportedAfter?.accountNumber).toBe('60998877665544');
      expect(exportedAfter?.ifscCode).toBe('ICIC0001234');
      expect(exportedAfter?.upiId).toBe('approved@icicibank');

      errSpy.mockRestore();
    });

    it('Finding 3: separates Prisma DB/storage errors from CRYPTO_FAILURE in getCompanyBankDetailsForExport without logging sensitive values', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      // (a) Prisma lookup failure -> logged as DB/storage failure, NEVER CRYPTO_FAILURE
      const dbErr = Object.assign(
        new Error("Can't reach database server at localhost:5432 (ECONNREFUSED)"),
        { code: 'P1001' }
      );
      vi.spyOn(prisma.companySetting, 'findUnique').mockRejectedValueOnce(dbErr);

      const dbFailResult = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(dbFailResult).toBeNull();
      expect(errSpy).toHaveBeenCalledTimes(1);
      const [dbTag, dbMeta] = errSpy.mock.calls[0];
      expect(dbTag).toBe('[BankDetailsStorageError]');
      expect(dbMeta).toMatchObject({
        operation: 'getCompanyBankDetailsForExport',
        companyId: 'comp-a',
        errorClass: 'DB_STORAGE_FAILURE',
        category: 'DATABASE_UNAVAILABLE',
      });
      expect(JSON.stringify(errSpy.mock.calls[0])).not.toContain('CRYPTO_FAILURE');
      expect(JSON.stringify(errSpy.mock.calls[0])).not.toContain('localhost:5432');

      errSpy.mockClear();

      // (b) Genuine decryption failure -> logged as CRYPTO_FAILURE without leaking plaintext/ciphertext/key/keyId
      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);
      const saved = JSON.parse(
        settingsStore.get(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`)!.value
      );
      const tamperedCipher =
        saved.accountNumberEnc.slice(0, -1) + (saved.accountNumberEnc.endsWith('A') ? 'B' : 'A');
      settingsStore.set(`comp-a::${COMPANY_BANK_DETAILS_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: COMPANY_BANK_DETAILS_SETTING_KEY,
        value: JSON.stringify({
          ...saved,
          accountNumberEnc: tamperedCipher,
        }),
        updatedAt: new Date(),
      });

      const cryptoFailResult = await CompanyService.getCompanyBankDetailsForExport('comp-a');
      expect(cryptoFailResult).toBeNull();
      expect(errSpy).toHaveBeenCalledTimes(1);
      const [cryptoTag, cryptoMeta] = errSpy.mock.calls[0];
      expect(cryptoTag).toBe('[BankDetailsCryptoError]');
      expect(cryptoMeta).toMatchObject({
        operation: 'getCompanyBankDetailsForExport',
        companyId: 'comp-a',
        errorClass: 'CRYPTO_FAILURE',
        category: 'AUTH_TAG_FAILURE',
      });

      const serializedCryptoLog = JSON.stringify(errSpy.mock.calls[0]);
      expect(serializedCryptoLog).not.toContain('50200012345678');
      expect(serializedCryptoLog).not.toContain('coreerp.payments@hdfcbank');
      expect(serializedCryptoLog).not.toContain('enc:v1:');
      expect(serializedCryptoLog).not.toContain('0123456789abcdef');
      expect(serializedCryptoLog).not.toContain(':k1:');

      errSpy.mockRestore();
    });
  });

  // =========================================================================
  // 11. Round 7 Targeted Security Remediation (M2 & M3-B)
  // =========================================================================
  describe('11. Round 7 Targeted Security Remediation (M2 & M3-B)', () => {
    it('M2 + M3-B: enforces strict persisted-vs-designer-sample bank authorization, rejects malformed docId/booleans with 400, and guarantees zero protected fetches on denied paths', async () => {
      const superAdmin = makeActor('SUPER_ADMIN', 'comp-a');
      const companyEditOnlyAdmin: AuthUser = {
        ...makeActor('ADMIN', 'comp-a'),
        id: 'user-company-edit-only',
        userId: 'user-company-edit-only',
        email: 'company-edit@comp-a.example',
      };
      const viceAdminViewOnly = makeActor('VICE_ADMIN', 'comp-a');
      const employee = makeActor('EMPLOYEE', 'comp-a');

      await CompanyService.upsertCompanyBankDetails(superAdmin, SAMPLE_BANK_INPUT);

      // Enable INVOICE bank details so any leak would expose plaintext if auth were bypassed
      const onSettings = createDefaultPrintSettings();
      onSettings.layouts.INVOICE.showBankDetails = true;
      settingsStore.set(`comp-a::${DOCUMENT_PRINT_SETTING_KEY}`, {
        companyId: 'comp-a',
        key: DOCUMENT_PRINT_SETTING_KEY,
        value: JSON.stringify(onSettings),
        updatedAt: new Date(),
      });
      await BrandingAssetService.captureDocumentSnapshot('comp-a', 'INVOICE', 'inv-m2-snap-on');

      vi.spyOn(CompanyBankAccountService, 'canViewBankDetails').mockImplementation(
        async (actor: AuthUser) => actor.role !== 'EMPLOYEE'
      );
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_cid, role, mod, act) => {
          if (role === 'SUPER_ADMIN') return true;
          if (role === 'ADMIN') {
            // COMPANY:EDIT-only actor: has COMPANY:EDIT, does NOT have INVOICE:VIEW
            return mod === 'COMPANY' && act === 'EDIT';
          }
          if (role === 'VICE_ADMIN') {
            // Read-only billing viewer: has INVOICE:VIEW, does NOT have COMPANY:EDIT
            return mod === 'INVOICE' && act === 'VIEW';
          }
          return false;
        }
      );

      const invoiceFindSpy = vi.spyOn(prisma.invoice, 'findUnique').mockImplementation((async (args: any) => {
        const id = args?.where?.id;
        if (id === 'inv-m2-snap-on') {
          return {
            id,
            companyId: 'comp-a',
            status: 'ISSUED',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        }
        if (id === 'inv-m2-tenant-b') {
          return {
            id,
            companyId: 'comp-b',
            status: 'ISSUED',
            balanceDue: { toString: () => '5000.0000', toNumber: () => 5000 },
          };
        }
        return null;
      }) as any);

      const snapshotSpy = vi.spyOn(BrandingAssetService, 'getDocumentSnapshot');
      const decryptSpy = vi.spyOn(EncryptionService, 'decrypt');
      const settingFindSpy = vi.spyOn(prisma.companySetting, 'findUnique');

      const resetProtectedCounters = () => {
        invoiceFindSpy.mockClear();
        snapshotSpy.mockClear();
        decryptSpy.mockClear();
        settingFindSpy.mockClear();
      };

      const runController = async (user: AuthUser, query: Record<string, unknown>) => {
        let statusCode = 0;
        let jsonBody: any = null;
        let forwardedErr: any = null;
        const req = { user, query } as any;
        const res = {
          status(code: number) {
            statusCode = code;
            return this;
          },
          json(body: any) {
            jsonBody = body;
            return this;
          },
        } as any;
        await CompanyController.getBankDetails(req, res, (err?: unknown) => {
          forwardedErr = err ?? null;
        });
        return { statusCode, jsonBody, forwardedErr };
      };

      // 1. VICE_ADMIN (VIEW-only) + no docId -> 403, 0 protected fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(viceAdminViewOnly, { mode: 'print', docType: 'INVOICE' })
      ).rejects.toMatchObject({ statusCode: 403 });
      const vaNoIdCtrl = await runController(viceAdminViewOnly, { mode: 'print', docType: 'INVOICE' });
      expect(vaNoIdCtrl.forwardedErr).toMatchObject({ statusCode: 403 });
      expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);

      // 2. VICE_ADMIN (VIEW-only) + isDraftPreview: true only (no previewEnabled, no docId) -> 403, 0 fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(viceAdminViewOnly, {
          mode: 'print',
          docType: 'INVOICE',
          isDraftPreview: true,
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      const vaDraftOnlyCtrl = await runController(viceAdminViewOnly, {
        mode: 'print',
        docType: 'INVOICE',
        isDraftPreview: 'true',
      });
      expect(vaDraftOnlyCtrl.forwardedErr).toMatchObject({ statusCode: 403 });
      expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);

      // 3. VICE_ADMIN (VIEW-only) + previewEnabled: true (no docId, lacks COMPANY:EDIT) -> 403, 0 fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(viceAdminViewOnly, {
          mode: 'print',
          docType: 'INVOICE',
          previewEnabled: true,
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);

      // 4. Whitespace / empty / non-string docId -> 400 BEFORE any DB, snapshot, or decryption access
      for (const badDocId of [' ', '   ', '', 123 as any, ['inv-1'] as any, null as any]) {
        resetProtectedCounters();
        await expect(
          CompanyService.getCompanyBankDetails(viceAdminViewOnly, {
            mode: 'print',
            docType: 'INVOICE',
            docId: badDocId,
          })
        ).rejects.toMatchObject({ statusCode: 400 });
        const ctrlBadId = await runController(viceAdminViewOnly, {
          mode: 'print',
          docType: 'INVOICE',
          docId: badDocId,
        });
        expect(ctrlBadId.forwardedErr).toMatchObject({ statusCode: 400 });
        expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
        expect(snapshotSpy).toHaveBeenCalledTimes(0);
        expect(decryptSpy).toHaveBeenCalledTimes(0);
        expect(settingFindSpy).toHaveBeenCalledTimes(0);
      }

      // 5. Non-boolean previewEnabled / isDraftPreview -> 400 BEFORE any DB, snapshot, or decryption access
      for (const badBool of ['true', 'false', '1', 1, {}, [], null]) {
        resetProtectedCounters();
        await expect(
          CompanyService.getCompanyBankDetails(superAdmin, {
            mode: 'print',
            docType: 'INVOICE',
            previewEnabled: badBool as any,
          })
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          CompanyService.getCompanyBankDetails(superAdmin, {
            mode: 'print',
            docType: 'INVOICE',
            isDraftPreview: badBool as any,
          })
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
        expect(snapshotSpy).toHaveBeenCalledTimes(0);
        expect(decryptSpy).toHaveBeenCalledTimes(0);
        expect(settingFindSpy).toHaveBeenCalledTimes(0);
      }
      for (const badQueryBool of ['1', '0', 'yes', 'TRUE', ['true']]) {
        resetProtectedCounters();
        const ctrlBadPrev = await runController(superAdmin, {
          mode: 'print',
          docType: 'INVOICE',
          previewEnabled: badQueryBool,
        });
        expect(ctrlBadPrev.forwardedErr).toMatchObject({ statusCode: 400 });
        const ctrlBadDraft = await runController(superAdmin, {
          mode: 'print',
          docType: 'INVOICE',
          isDraftPreview: badQueryBool,
        });
        expect(ctrlBadDraft.forwardedErr).toMatchObject({ statusCode: 400 });
        expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
        expect(snapshotSpy).toHaveBeenCalledTimes(0);
        expect(decryptSpy).toHaveBeenCalledTimes(0);
      }

      // 6. COMPANY:EDIT-only actor + persisted docId (lacks INVOICE:VIEW) -> 403, 0 DB/snapshot/decryption fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(companyEditOnlyAdmin, {
          mode: 'print',
          docType: 'INVOICE',
          docId: 'inv-m2-snap-on',
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      const editOnlyPersistedCtrl = await runController(companyEditOnlyAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-m2-snap-on',
      });
      expect(editOnlyPersistedCtrl.forwardedErr).toMatchObject({ statusCode: 403 });
      expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);

      // 7. EMPLOYEE -> 403 across both persisted and sample paths, 0 protected fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(employee, {
          mode: 'print',
          docType: 'INVOICE',
          docId: 'inv-m2-snap-on',
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(
        CompanyService.getCompanyBankDetails(employee, {
          mode: 'print',
          docType: 'INVOICE',
          previewEnabled: true,
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(invoiceFindSpy).toHaveBeenCalledTimes(0);
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);

      // 8. Cross-tenant persisted docId -> 403, 0 snapshot/decryption fetches
      resetProtectedCounters();
      await expect(
        CompanyService.getCompanyBankDetails(viceAdminViewOnly, {
          mode: 'print',
          docType: 'INVOICE',
          docId: 'inv-m2-tenant-b',
        })
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(invoiceFindSpy).toHaveBeenCalledTimes(1);
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);

      // 9. VICE_ADMIN (VIEW-only) + valid same-tenant persisted docId -> 200 (honors snapshot)
      resetProtectedCounters();
      const vaValidCtrl = await runController(viceAdminViewOnly, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-m2-snap-on',
      });
      expect(vaValidCtrl.forwardedErr).toBeNull();
      expect(vaValidCtrl.statusCode).toBe(200);
      expect(vaValidCtrl.jsonBody.bankDetails?.source).toBe('SNAPSHOT');
      expect(vaValidCtrl.jsonBody.bankDetails?.accountNumber).toBe('50200012345678');

      // 10. SUPER_ADMIN + valid persisted docId -> 200
      const saValidCtrl = await runController(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        docId: 'inv-m2-snap-on',
      });
      expect(saValidCtrl.forwardedErr).toBeNull();
      expect(saValidCtrl.statusCode).toBe(200);
      expect(saValidCtrl.jsonBody.bankDetails?.accountNumber).toBe('50200012345678');

      // 11. SUPER_ADMIN + explicit no-ID designer sample (previewEnabled=true) -> 200
      const saSampleCtrl = await runController(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        previewEnabled: 'true',
      });
      expect(saSampleCtrl.forwardedErr).toBeNull();
      expect(saSampleCtrl.statusCode).toBe(200);
      expect(saSampleCtrl.jsonBody.bankDetails?.accountNumber).toBe('50200012345678');

      // 12. COMPANY:EDIT-only + explicit no-ID designer sample (previewEnabled=true) -> 200
      const editOnlySampleCtrl = await runController(companyEditOnlyAdmin, {
        mode: 'print',
        docType: 'INVOICE',
        previewEnabled: 'true',
      });
      expect(editOnlySampleCtrl.forwardedErr).toBeNull();
      expect(editOnlySampleCtrl.statusCode).toBe(200);
      expect(editOnlySampleCtrl.jsonBody.bankDetails?.accountNumber).toBe('50200012345678');

      // 13. SUPER_ADMIN + no-ID without previewEnabled -> 403, 0 protected fetches
      resetProtectedCounters();
      const saNoFlagCtrl = await runController(superAdmin, {
        mode: 'print',
        docType: 'INVOICE',
      });
      expect(saNoFlagCtrl.forwardedErr).toMatchObject({ statusCode: 403 });
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
      expect(decryptSpy).toHaveBeenCalledTimes(0);
      expect(settingFindSpy).toHaveBeenCalledTimes(0);
    });
  });
});
