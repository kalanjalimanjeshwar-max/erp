import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import {
  DocumentExportService,
  resolveSafeLocalImagePath,
} from '../../src/server/services/document-export.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { DocumentExportController } from '../../src/server/controllers/document-export.controller.js';
import {
  ALL_DOCUMENT_PRINT_TYPES,
  createDefaultPrintSettings,
  getDocumentLayoutFromSettings,
  mergeDocumentPrintSettings,
  validatePrintSettingsPayload,
} from '../../src/shared/print-settings.js';
import {
  buildDocumentStatusBanner,
  buildUnifiedExportFileName,
  buildVoidInvoiceNotice,
} from '../../src/shared/export/document-branding.js';
import {
  AuthUser,
  CompanyProfile,
  ContraEntryItem,
  CustomerReceiptItem,
  InvoiceItem,
  JournalEntryItem,
  PaymentVoucherItem,
  QuotationItem,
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
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    if (name === targetEntryName) {
      const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const slice = buf.subarray(dataStart, dataStart + compressedSize);
      if (compressionMethod === 0) return slice.toString('utf8');
      if (compressionMethod === 8) return zlib.inflateRawSync(slice).toString('utf8');
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`ZIP entry not found: ${targetEntryName}`);
}

function extractDocxPlainText(zipBuf: Buffer): string {
  const xml = readZipEntryText(zipBuf, 'word/document.xml');
  return xml
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function countPdfPages(pdfBuf: Buffer): number {
  const raw = pdfBuf.toString('latin1');
  const matches = raw.match(/\/Type\s*\/Page\b/g);
  return matches ? matches.length : 0;
}

const COMPANY_ID = 'comp-b8-server-1';
const OTHER_COMPANY_ID = 'comp-b8-other-2';

const adminUser: AuthUser = {
  id: 'user-b8-admin',
  userId: 'user-b8-admin',
  companyId: COMPANY_ID,
  email: 'admin@b8.test',
  fullName: 'Batch 8 Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const restrictedUser: AuthUser = {
  id: 'user-b8-emp',
  userId: 'user-b8-emp',
  companyId: COMPANY_ID,
  email: 'emp@b8.test',
  fullName: 'Restricted Employee',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

const liveCompanyProfile: CompanyProfile = {
  id: COMPANY_ID,
  code: 'B8CORP',
  name: 'CoreERP Unified Print Co',
  legalName: 'CoreERP Unified Print Pvt Ltd',
  address: '88 Residency Road, Bengaluru',
  email: 'finance@b8corp.in',
  phone: '+91 80 4400 8800',
  taxId: '29AABCU9988F1Z2',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  printSettings: createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' }),
};

describe('Batch 8 — Unified Six-Type Printing (Server, Settings, Export & Security)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(liveCompanyProfile);
    vi.spyOn(CompanyService, 'getCompanyBankDetailsForExport').mockResolvedValue(null);
    vi.spyOn(CompanyBankAccountService, 'listBankAccounts').mockResolvedValue([]);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_ID,
      defaultDocumentLanguage: 'EN',
    } as never);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.companyBankAccount, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.journalEntry, 'findFirst').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Legacy 3-type DocumentPrintSettings merges cleanly to 6 types with safe voucher defaults', () => {
    const legacy3Type = {
      version: 1,
      layouts: {
        QUOTATION: { paperSize: 'A4', orientation: 'portrait', language: 'EN' },
        INVOICE: { paperSize: 'Letter', orientation: 'portrait', language: 'EN_KN' },
        RECEIPT: { paperSize: 'A5', orientation: 'landscape', language: 'KN' },
      },
    };

    const merged = mergeDocumentPrintSettings(legacy3Type, liveCompanyProfile);
    expect(ALL_DOCUMENT_PRINT_TYPES).toEqual([
      'QUOTATION',
      'INVOICE',
      'RECEIPT',
      'PAYMENT_VOUCHER',
      'CONTRA',
      'JOURNAL',
    ]);
    expect(merged.layouts.INVOICE.paperSize).toBe('Letter');
    expect(merged.layouts.INVOICE.language).toBe('EN_KN');
    expect(merged.layouts.RECEIPT.paperSize).toBe('A5');

    for (const vType of ['PAYMENT_VOUCHER', 'CONTRA', 'JOURNAL'] as const) {
      const layout = getDocumentLayoutFromSettings(merged, vType, liveCompanyProfile);
      expect(layout.paperSize).toBe('A4');
      expect(layout.orientation).toBe('portrait');
      expect(layout.language).toBe('EN');
      expect(layout.visualLayoutEnabled).toBe(false);
      expect(layout.showBankDetails).toBe(false);
      expect(layout.showPaymentQr).toBe(false);
    }

    const validation = validatePrintSettingsPayload({
      layouts: {
        PAYMENT_VOUCHER: { paperSize: 'TABLOID' },
      },
    });
    expect(validation.valid).toBe(false);
    expect(validation.error).toMatch(/PAYMENT_VOUCHER/i);
  });

  it('2. CompanyService.updatePrintSettings preserves all 6 layouts and includes voucher types in audit log', async () => {
    const baseSettings = createDefaultPrintSettings(liveCompanyProfile);
    baseSettings.layouts.PAYMENT_VOUCHER = {
      ...getDocumentLayoutFromSettings(baseSettings, 'PAYMENT_VOUCHER', liveCompanyProfile),
      paperSize: 'Letter',
      language: 'EN_KN',
      signatoryName: 'CFO Signatory',
    };
    baseSettings.layouts.CONTRA = {
      ...getDocumentLayoutFromSettings(baseSettings, 'CONTRA', liveCompanyProfile),
      orientation: 'landscape',
      language: 'KN',
    };
    baseSettings.layouts.JOURNAL = {
      ...getDocumentLayoutFromSettings(baseSettings, 'JOURNAL', liveCompanyProfile),
      paperSize: 'A5',
      customDocumentTitle: 'GENERAL JOURNAL VOUCHER',
    };

    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    const upsertSpy = vi.spyOn(prisma.companySetting, 'upsert').mockResolvedValue({
      id: 'cs-1',
      companyId: COMPANY_ID,
      key: 'DOCUMENT_PRINT_SETTINGS_V1',
      value: JSON.stringify(baseSettings),
    } as never);
    const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

    const res = await CompanyService.updatePrintSettings(adminUser, baseSettings);

    expect(res.pendingApproval).toBe(false);
    expect(res.printSettings.layouts.PAYMENT_VOUCHER?.paperSize).toBe('Letter');
    expect(res.printSettings.layouts.PAYMENT_VOUCHER?.signatoryName).toBe('CFO Signatory');
    expect(res.printSettings.layouts.CONTRA?.orientation).toBe('landscape');
    expect(res.printSettings.layouts.JOURNAL?.paperSize).toBe('A5');
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const auditMeta = auditSpy.mock.calls[0]?.[0]?.metadata as {
      paperSizes?: Record<string, unknown>;
      languages?: Record<string, unknown>;
    };
    expect(auditMeta?.paperSizes).toMatchObject({
      PAYMENT_VOUCHER: 'Letter',
      CONTRA: 'A4',
      JOURNAL: 'A5',
    });
    expect(auditMeta?.languages).toMatchObject({
      PAYMENT_VOUCHER: 'EN_KN',
      CONTRA: 'KN',
      JOURNAL: 'EN',
    });
  });

  it('3. BrandingAssetService syncs seal/signature URLs across all 6 document types without snapshots', async () => {
    const existingSettings = createDefaultPrintSettings(liveCompanyProfile);
    const upsertedByKey = new Map<string, string>();
    const mockTx = {
      companySetting: {
        findUnique: vi.fn(async ({ where }: { where: { companyId_key: { key: string } } }) => {
          if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
            return {
              id: 'cs-print-1',
              companyId: COMPANY_ID,
              key: 'DOCUMENT_PRINT_SETTINGS_V1',
              value: upsertedByKey.get('DOCUMENT_PRINT_SETTINGS_V1') ?? JSON.stringify(existingSettings),
            };
          }
          return null;
        }),
        upsert: vi.fn(
          async ({
            where,
            update,
          }: {
            where: { companyId_key: { key: string } };
            update: { value: string };
          }) => {
            upsertedByKey.set(where.companyId_key.key, update.value);
            return {};
          }
        ),
      },
      company: {
        update: vi.fn(async () => ({})),
      },
      $executeRawUnsafe: vi.fn(async () => 0),
    };

    await BrandingAssetService.applyBrandingAssetMutation(mockTx, COMPANY_ID, {
      operation: 'UPLOAD',
      assetType: 'SIGNATURE',
      asset: {
        id: 'sig-123',
        companyId: COMPANY_ID,
        assetType: 'SIGNATURE',
        fileName: 'sig.png',
        mimeType: 'image/png',
        fileSizeBytes: 1024,
        widthPx: 250,
        heightPx: 100,
        aspectRatio: 2.5,
        sha256Hash: 'a'.repeat(64),
        url: '/api/company/branding-assets/sig-123/file',
        status: 'ACTIVE',
        createdAt: '2026-11-10T10:00:00.000Z',
      },
    });

    const savedPrintRaw = upsertedByKey.get('DOCUMENT_PRINT_SETTINGS_V1');
    expect(savedPrintRaw).toBeTruthy();
    const savedValue = JSON.parse(savedPrintRaw!) as ReturnType<typeof createDefaultPrintSettings>;

    expect(savedValue.layouts.QUOTATION.signatureUrl).toBe('/api/company/branding-assets/sig-123/file');
    expect(savedValue.layouts.INVOICE.signatureUrl).toBe('/api/company/branding-assets/sig-123/file');
    expect(savedValue.layouts.RECEIPT.signatureUrl).toBe('/api/company/branding-assets/sig-123/file');
    expect(savedValue.layouts.PAYMENT_VOUCHER?.signatureUrl).toBe(
      '/api/company/branding-assets/sig-123/file'
    );
    expect(savedValue.layouts.CONTRA?.signatureUrl).toBe('/api/company/branding-assets/sig-123/file');
    expect(savedValue.layouts.JOURNAL?.signatureUrl).toBe('/api/company/branding-assets/sig-123/file');
  });

  it('4. Sales Invoice export hydrates authoritatively from DB (anti-tampering) and renders VOID invoice banner', async () => {
    const dbInvoiceRecord = {
      id: 'inv-db-void-1',
      companyId: COMPANY_ID,
      invoiceNumber: 'INV-2026-0099',
      quotationId: null,
      customerId: 'cust-1',
      customerName: 'Authoritative Customer Ltd',
      customerEmail: 'real@customer.in',
      customerPhone: '+91 98450 11111',
      customerAddress: '12 MG Road, Bengaluru',
      customerTaxId: '29REALC1234F1Z5',
      invoiceDate: new Date('2026-11-10T00:00:00.000Z'),
      dueDate: new Date('2026-12-10T00:00:00.000Z'),
      status: 'VOID',
      currency: 'INR',
      subtotal: '50000.0000',
      discountTotal: '0.0000',
      taxTotal: '9000.0000',
      total: '59000.0000',
      amountPaid: '0.0000',
      balanceDue: '0.0000',
      notes: 'Authoritative DB note',
      terms: 'Net 30',
      documentTitle: 'Tax Invoice',
      journalEntryId: 'je-inv-1',
      issuedAt: new Date('2026-11-10T10:00:00.000Z'),
      voidedAt: new Date('2026-11-12T12:00:00.000Z'),
      voidReason: 'Duplicate invoice cancelled by finance controller',
      createdAt: new Date('2026-11-10T09:00:00.000Z'),
      brandingSnapshot: null,
      journalEntry: { voucherNumber: 'JV-2026-0201' },
      issuedBy: { fullName: 'Finance Manager' },
      voidedBy: { fullName: 'Chief Controller' },
      createdBy: { fullName: 'Billing Clerk' },
      lines: [
        {
          id: 'il-1',
          lineNumber: 1,
          itemDescription: 'Authoritative Studio Retainer Service',
          quantity: '1.0000',
          unitPrice: '50000.0000',
          discountAmount: '0.0000',
          taxRate: '18.0000',
          taxAmount: '9000.0000',
          lineTotal: '59000.0000',
          revenueLedgerId: null,
          revenueLedger: null,
        },
      ],
    };

    vi.spyOn(prisma.invoice, 'findUnique').mockResolvedValue(dbInvoiceRecord as never);

    // Forged client payload attempting to tamper status, customer, lines, and totals
    const tamperedClientInvoice: InvoiceItem = {
      id: 'inv-db-void-1',
      companyId: COMPANY_ID,
      invoiceNumber: 'INV-FORGED-9999',
      quotationId: null,
      customerId: null,
      customerName: 'FORGED ATTACKER CORP',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      customerTaxId: null,
      invoiceDate: '2026-11-10',
      dueDate: '2026-12-10',
      status: 'PAID',
      currency: 'INR',
      subtotal: '1.0000',
      discountTotal: '0.0000',
      taxTotal: '0.0000',
      total: '1.0000',
      amountPaid: '1.0000',
      balanceDue: '0.0000',
      notes: null,
      terms: null,
      documentTitle: null,
      journalEntryId: null,
      issuedAt: null,
      voidedAt: null,
      voidedByUserName: null,
      voidReason: null,
      createdAt: '2026-11-10T09:00:00.000Z',
      lines: [
        {
          lineNumber: 1,
          itemDescription: 'TAMPERED FAKE ITEM',
          quantity: '1',
          unitPrice: '1.0000',
          discountAmount: '0',
          taxRate: '0',
          taxAmount: '0',
          lineTotal: '1.0000',
        },
      ],
    };

    const pdfRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'INVOICE', data: tamperedClientInvoice } },
      'pdf'
    );
    expect(pdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfRes.fileName).toBe('INV-2026-0099-VOID.pdf');

    const docxRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'INVOICE', data: tamperedClientInvoice } },
      'docx'
    );
    expect(docxRes.fileName).toBe('INV-2026-0099-VOID.docx');
    const docText = extractDocxPlainText(docxRes.buffer);
    expect(docText).toContain('Authoritative Customer Ltd');
    expect(docText).toContain('Authoritative Studio Retainer Service');
    expect(docText).toContain('VOID INVOICE — CANCELLED / NOT VALID');
    expect(docText).toContain('Duplicate invoice cancelled by finance controller');
    expect(docText).not.toContain('FORGED ATTACKER CORP');
    expect(docText).not.toContain('TAMPERED FAKE ITEM');

    expect(buildVoidInvoiceNotice({ type: 'INVOICE', data: tamperedClientInvoice })).toBeNull();
    expect(
      buildVoidInvoiceNotice({
        type: 'INVOICE',
        data: { ...tamperedClientInvoice, status: 'VOID' },
      })?.bannerTitle
    ).toBe('VOID INVOICE — CANCELLED / NOT VALID');
  });

  it('5. Payment Voucher PDF & DOCX export enforces RBAC, masks bank account numbers, and respects Batch 5B employee ledger semantics', async () => {
    const encryptedAcct = EncryptionService.encrypt('9876543210984821');

    // A) Standard vendor PV with settlement + excess advance split
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockResolvedValueOnce({
      id: 'pv-vendor-1',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-0041',
      voucherDate: new Date('2026-11-14T00:00:00.000Z'),
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: 'led-v-1',
      advanceLedgerId: 'led-adv-1',
      bankAccountId: 'ba-1',
      paymentFromLedgerId: 'led-bank-1',
      currency: 'INR',
      amount: '60000.0000',
      outstandingBalanceSnapshot: '40000.0000',
      settlementAmount: '40000.0000',
      excessAdvanceAmount: '20000.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-VENDOR-9921',
      narration: 'Vendor equipment settlement plus advance deposit',
      status: 'POSTED',
      journalEntryId: 'je-pv-1',
      reversalJournalEntryId: null,
      createdByUserId: 'u-1',
      approvedByUserId: 'u-2',
      approvedAt: new Date('2026-11-14T10:10:00.000Z'),
      postedByUserId: 'u-2',
      postedAt: new Date('2026-11-14T10:20:00.000Z'),
      reversedByUserId: null,
      reversedAt: null,
      reversalReason: null,
      createdAt: new Date('2026-11-14T10:00:00.000Z'),
      updatedAt: new Date('2026-11-14T10:20:00.000Z'),
      paidToLedger: {
        id: 'led-v-1',
        code: '2100',
        name: 'Apex Equipment Vendors',
        paymentClassification: 'SUPPLIER_VENDOR',
        employeeId: null,
        group: { name: 'Sundry Creditors', rootType: 'LIABILITY' },
        employee: null,
      },
      advanceLedger: {
        id: 'led-adv-1',
        code: '1250',
        name: 'Vendor Advances Asset',
        group: { name: 'Advances', rootType: 'ASSET' },
      },
      bankAccount: {
        id: 'ba-1',
        bankName: 'HDFC Corporate Bank',
        accountHolderName: 'CoreERP Unified Print Pvt Ltd',
        accountNumber: encryptedAcct,
        currency: 'INR',
        isActive: true,
        ledgerId: 'led-bank-1',
      },
      paymentFromLedger: { id: 'led-bank-1', code: '1020', name: 'HDFC Bank GL', isActive: true },
      journalEntry: { id: 'je-pv-1', voucherNumber: 'JV-2026-0301', status: 'POSTED' },
      reversalJournalEntry: null,
      createdByUser: { fullName: 'Maker Priya' },
      approvedByUser: { fullName: 'Checker Arjun' },
      postedByUser: { fullName: 'Checker Arjun' },
      reversedByUser: null,
    } as never);

    const stubPvPayload: PaymentVoucherItem = {
      id: 'pv-vendor-1',
      companyId: COMPANY_ID,
      voucherNumber: 'FORGED-PV',
      voucherDate: '2026-11-14',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: 'x',
      paidToLedgerName: 'FORGED',
      bankAccountId: 'x',
      bankAccountName: 'FORGED',
      paymentFromLedgerId: 'x',
      paymentFromLedgerName: 'FORGED',
      currency: 'INR',
      amount: '1.0000',
      supportsOutstandingBalance: true,
      paymentMethod: 'CASH',
      narration: 'FORGED',
      status: 'DRAFT',
      createdByUserId: 'x',
      createdAt: '2026-11-14T00:00:00.000Z',
      updatedAt: '2026-11-14T00:00:00.000Z',
    };

    const vendorDocx = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'PAYMENT_VOUCHER', data: stubPvPayload } },
      'docx'
    );
    expect(vendorDocx.fileName).toBe('PV-2026-0041.docx');
    const vendorText = extractDocxPlainText(vendorDocx.buffer);
    expect(vendorText).toContain('Apex Equipment Vendors');
    expect(vendorText).toContain('Vendor Advances Asset');
    expect(vendorText).toContain('4821');
    expect(vendorText).not.toContain('9876543210984821');
    expect(vendorText).not.toContain('FORGED');

    // B) Batch 5B continuous Employee Main Ledger PV
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockResolvedValueOnce({
      id: 'pv-emp-1',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-0042',
      voucherDate: new Date('2026-11-15T00:00:00.000Z'),
      category: 'SALARY_EMPLOYEE',
      paidToLedgerId: 'led-emp-1',
      advanceLedgerId: null,
      bankAccountId: 'ba-1',
      paymentFromLedgerId: 'led-bank-1',
      currency: 'INR',
      amount: '55000.0000',
      outstandingBalanceSnapshot: '50000.0000',
      settlementAmount: '55000.0000',
      excessAdvanceAmount: '0.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'SAL-NOV-2026',
      narration: 'Monthly salary disbursement to employee main ledger',
      status: 'POSTED',
      journalEntryId: 'je-pv-2',
      reversalJournalEntryId: null,
      createdByUserId: 'u-1',
      approvedByUserId: 'u-2',
      approvedAt: new Date('2026-11-15T10:10:00.000Z'),
      postedByUserId: 'u-2',
      postedAt: new Date('2026-11-15T10:20:00.000Z'),
      reversedByUserId: null,
      reversedAt: null,
      reversalReason: null,
      createdAt: new Date('2026-11-15T10:00:00.000Z'),
      updatedAt: new Date('2026-11-15T10:20:00.000Z'),
      paidToLedger: {
        id: 'led-emp-1',
        code: '2201',
        name: 'Asha Rao — Employee Account',
        paymentClassification: 'EMPLOYEE_PAYABLE',
        employeeId: 'emp-101',
        group: { name: 'Employee Payables', rootType: 'LIABILITY' },
        employee: { id: 'emp-101', companyId: COMPANY_ID, ledgerId: 'led-emp-1' },
      },
      advanceLedger: null,
      bankAccount: {
        id: 'ba-1',
        bankName: 'HDFC Corporate Bank',
        accountHolderName: 'CoreERP Unified Print Pvt Ltd',
        accountNumber: encryptedAcct,
        currency: 'INR',
        isActive: true,
        ledgerId: 'led-bank-1',
      },
      paymentFromLedger: { id: 'led-bank-1', code: '1020', name: 'HDFC Bank GL', isActive: true },
      journalEntry: { id: 'je-pv-2', voucherNumber: 'JV-2026-0302', status: 'POSTED' },
      reversalJournalEntry: null,
      createdByUser: { fullName: 'HR Maker' },
      approvedByUser: { fullName: 'Finance Approver' },
      postedByUser: { fullName: 'Finance Approver' },
      reversedByUser: null,
    } as never);

    const empDocx = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'PAYMENT_VOUCHER', data: { ...stubPvPayload, id: 'pv-emp-1' } } },
      'docx'
    );
    const empText = extractDocxPlainText(empDocx.buffer);
    expect(empText).toContain('Asha Rao');
    expect(empText).toContain('Posted directly to Employee Main Ledger');
    expect(empText).not.toContain('9876543210984821');

    // C) RBAC denial for PAYMENT_VOUCHER:VIEW
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(false);
    await expect(
      DocumentExportService.exportDocument(
        restrictedUser,
        { document: { type: 'PAYMENT_VOUCHER', data: stubPvPayload } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // D) Cross-tenant rejection (403)
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockResolvedValueOnce({
      id: 'pv-other',
      companyId: OTHER_COMPANY_ID,
      voucherNumber: 'PV-OTHER-001',
    } as never);
    await expect(
      DocumentExportService.exportDocument(
        adminUser,
        { document: { type: 'PAYMENT_VOUCHER', data: { ...stubPvPayload, id: 'pv-other' } } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // E) Missing PV (404)
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockResolvedValueOnce(null);
    await expect(
      DocumentExportService.exportDocument(
        adminUser,
        { document: { type: 'PAYMENT_VOUCHER', data: { ...stubPvPayload, id: 'pv-missing' } } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('6. Contra Voucher PDF & DOCX export validates CV- prefix, resolves reversal lineage, and enforces RBAC & tenant isolation', async () => {
    const dbContraRecord = {
      id: 'cv-db-1',
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0012',
      entryDate: new Date('2026-11-16T00:00:00.000Z'),
      fiscalPeriodId: null,
      narration: 'Cash deposit into HDFC corporate account',
      reference: 'SLIP-8841',
      status: 'REVERSED',
      totalDebit: '35000.0000',
      totalCredit: '35000.0000',
      postedAt: new Date('2026-11-16T10:00:00.000Z'),
      reversedAt: new Date('2026-11-16T15:00:00.000Z'),
      reversalOfId: null,
      createdAt: new Date('2026-11-16T09:50:00.000Z'),
      createdBy: { fullName: 'Cashier Dev' },
      postedBy: { fullName: 'Controller Meera' },
      reversedBy: { fullName: 'Controller Meera' },
      reversalOf: null,
      reversedByEntries: [{ voucherNumber: 'CV-2026-0013' }],
      lines: [
        {
          id: 'cl-1',
          ledgerId: 'led-bank-1',
          lineNumber: 1,
          debit: '35000.0000',
          credit: '0.0000',
          description: 'Bank deposit inflow',
          ledger: { code: '1020', name: 'HDFC Corporate Bank', rootType: 'ASSET' },
        },
        {
          id: 'cl-2',
          ledgerId: 'led-cash-1',
          lineNumber: 2,
          debit: '0.0000',
          credit: '35000.0000',
          description: 'Vault cash outflow',
          ledger: { code: '1001', name: 'Office Cash Vault', rootType: 'ASSET' },
        },
      ],
    };

    const stubContra: ContraEntryItem = {
      id: 'cv-db-1',
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0012',
      entryDate: '2026-11-16',
      contraType: 'CASH_TO_BANK',
      sourceLedgerId: 'led-cash-1',
      sourceLedgerName: 'Office Cash Vault',
      destinationLedgerId: 'led-bank-1',
      destinationLedgerName: 'HDFC Corporate Bank',
      amount: '35000.0000',
      narration: 'Cash deposit',
      status: 'POSTED',
      createdAt: '2026-11-16T09:50:00.000Z',
      lines: [],
    };

    vi.spyOn(prisma.journalEntry, 'findUnique')
      .mockResolvedValueOnce(dbContraRecord as never)
      .mockResolvedValueOnce(dbContraRecord as never);
    vi.spyOn(prisma.journalEntry, 'findFirst').mockResolvedValue({
      voucherNumber: 'CV-2026-0013',
    } as never);

    const pdfRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'CONTRA', data: stubContra } },
      'pdf'
    );
    expect(pdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfRes.fileName).toBe('CV-2026-0012-REVERSED.pdf');

    const docxRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'CONTRA', data: stubContra } },
      'docx'
    );
    expect(docxRes.fileName).toBe('CV-2026-0012-REVERSED.docx');
    const contraText = extractDocxPlainText(docxRes.buffer);
    expect(contraText).toContain('REVERSED VOUCHER');
    expect(contraText).toContain('CV-2026-0013');
    expect(contraText).toContain('HDFC Corporate Bank');
    expect(contraText).toContain('Office Cash Vault');

    // Reject non-CV journal ID passed as CONTRA (400)
    vi.spyOn(prisma.journalEntry, 'findUnique').mockResolvedValueOnce({
      ...dbContraRecord,
      id: 'jv-not-contra',
      voucherNumber: 'JV-2026-0500',
    } as never);
    await expect(
      DocumentExportService.exportDocument(
        adminUser,
        { document: { type: 'CONTRA', data: { ...stubContra, id: 'jv-not-contra' } } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    // ACCOUNTING:VIEW RBAC denial (403)
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(false);
    await expect(
      DocumentExportService.exportDocument(
        restrictedUser,
        { document: { type: 'CONTRA', data: stubContra } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('7. Journal Voucher multi-page PDF pagination (40 lines) and DOCX repeating table headers', async () => {
    const manyLines = Array.from({ length: 40 }, (_, i) => {
      const isDebit = i < 20;
      return {
        id: `jl-mp-${i + 1}`,
        ledgerId: `led-${i + 1}`,
        lineNumber: i + 1,
        debit: isDebit ? '1000.0000' : '0.0000',
        credit: isDebit ? '0.0000' : '1000.0000',
        description: `Department allocation batch line #${i + 1} for November closing`,
        ledger: {
          code: String(5000 + i),
          name: `Department Cost Center Ledger #${i + 1}`,
          rootType: isDebit ? 'EXPENSE' : 'LIABILITY',
        },
      };
    });

    const dbJournalRecord = {
      id: 'jv-multipage-1',
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0999',
      entryDate: new Date('2026-11-30T00:00:00.000Z'),
      fiscalPeriodId: null,
      narration: 'Month-end multi-department expense accrual allocation',
      reference: 'ACCRUAL-2026-11',
      status: 'DRAFT',
      totalDebit: '20000.0000',
      totalCredit: '20000.0000',
      postedAt: null,
      reversedAt: null,
      reversalOfId: null,
      createdAt: new Date('2026-11-30T10:00:00.000Z'),
      createdBy: { fullName: 'Senior Accountant' },
      postedBy: null,
      reversedBy: null,
      reversalOf: null,
      reversedByEntries: [],
      lines: manyLines,
    };

    const stubJournal: JournalEntryItem = {
      id: 'jv-multipage-1',
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0999',
      entryDate: '2026-11-30',
      narration: 'Month-end accrual',
      status: 'DRAFT',
      totalDebit: '20000.0000',
      totalCredit: '20000.0000',
      createdAt: '2026-11-30T10:00:00.000Z',
      lines: [],
    };

    vi.spyOn(prisma.journalEntry, 'findUnique')
      .mockResolvedValueOnce(dbJournalRecord as never)
      .mockResolvedValueOnce(dbJournalRecord as never);

    const pdfRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'JOURNAL', data: stubJournal } },
      'pdf'
    );
    expect(pdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfRes.fileName).toBe('JV-2026-0999-DRAFT.pdf');
    expect(countPdfPages(pdfRes.buffer)).toBeGreaterThanOrEqual(2);

    const docxRes = await DocumentExportService.exportDocument(
      adminUser,
      { document: { type: 'JOURNAL', data: stubJournal } },
      'docx'
    );
    expect(docxRes.fileName).toBe('JV-2026-0999-DRAFT.docx');
    const xml = readZipEntryText(docxRes.buffer, 'word/document.xml');
    const text = extractDocxPlainText(docxRes.buffer);
    expect(text).toContain('DRAFT VOUCHER');
    expect(xml).toContain('w:tblHeader');
    expect(text).toContain('Department Cost Center Ledger #40');
  });

  it('8. Soft-deleted Quotation export is rejected with 404 and accounting tables remain strictly read-only', async () => {
    const invoiceCreateSpy = vi.spyOn(prisma.invoice, 'create');
    const journalCreateSpy = vi.spyOn(prisma.journalEntry, 'create');
    const journalLineCreateSpy = vi.spyOn(prisma.journalLine, 'create');
    const pvUpdateSpy = vi.spyOn(prisma.paymentVoucher, 'update');

    vi.spyOn(prisma.quotation, 'findUnique').mockResolvedValueOnce({
      id: 'qtn-deleted-1',
      companyId: COMPANY_ID,
      deletedAt: new Date('2026-11-10T00:00:00.000Z'),
    } as never);

    const stubQuotation: QuotationItem = {
      id: 'qtn-deleted-1',
      companyId: COMPANY_ID,
      quotationNumber: 'QTN-2026-0001',
      customerId: null,
      customerName: 'Soft Deleted Client',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      quotationDate: '2026-11-01',
      validUntilDate: '2026-12-01',
      status: 'DRAFT',
      currency: 'INR',
      subtotal: '1000.0000',
      discountTotal: '0.0000',
      taxTotal: '0.0000',
      total: '1000.0000',
      notes: null,
      terms: null,
      documentTitle: null,
      convertedToInvoiceId: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      lines: [],
    };

    await expect(
      DocumentExportService.exportDocument(
        adminUser,
        { document: { type: 'QUOTATION', data: stubQuotation } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(invoiceCreateSpy).not.toHaveBeenCalled();
    expect(journalCreateSpy).not.toHaveBeenCalled();
    expect(journalLineCreateSpy).not.toHaveBeenCalled();
    expect(pvUpdateSpy).not.toHaveBeenCalled();
  });

  it('9. Status banner and Content-Disposition filename sanitization work cleanly across all statuses', async () => {
    const basePv = {
      voucherNumber: 'PV-2026-0009',
      status: 'DRAFT',
    } as PaymentVoucherItem;

    expect(
      buildDocumentStatusBanner({ type: 'PAYMENT_VOUCHER', data: { ...basePv, status: 'DRAFT' } })
        ?.title
    ).toContain('DRAFT');
    expect(
      buildDocumentStatusBanner({
        type: 'PAYMENT_VOUCHER',
        data: { ...basePv, status: 'APPROVED' },
      })?.title
    ).toContain('APPROVED');
    expect(
      buildDocumentStatusBanner({
        type: 'PAYMENT_VOUCHER',
        data: { ...basePv, status: 'CANCELLED' },
      })?.title
    ).toContain('CANCELLED');
    expect(
      buildDocumentStatusBanner({
        type: 'PAYMENT_VOUCHER',
        data: { ...basePv, status: 'REVERSED' },
      })?.title
    ).toContain('REVERSED');
    expect(
      buildDocumentStatusBanner({
        type: 'INVOICE',
        data: { status: 'VOID' } as InvoiceItem,
      })?.title
    ).toBe('VOID INVOICE — CANCELLED / NOT VALID');
    expect(
      buildDocumentStatusBanner({
        type: 'RECEIPT',
        data: { status: 'VOID' } as CustomerReceiptItem,
      })?.title
    ).toBe('VOID RECEIPT — CANCELLED / NOT VALID');
    expect(
      buildDocumentStatusBanner({
        type: 'QUOTATION',
        data: { status: 'DRAFT' } as QuotationItem,
      })?.title
    ).toContain('DRAFT');
    expect(
      buildDocumentStatusBanner({
        type: 'JOURNAL',
        data: { status: 'POSTED' } as JournalEntryItem,
      })
    ).toBeNull();

    expect(
      buildUnifiedExportFileName(
        {
          type: 'PAYMENT_VOUCHER',
          data: { ...basePv, status: 'CANCELLED' },
        },
        'pdf'
      )
    ).toBe('PV-2026-0009-CANCELLED.pdf');

    // Controller Content-Disposition header sanitization test
    vi.spyOn(DocumentExportService, 'exportDocument').mockResolvedValueOnce({
      buffer: Buffer.from('%PDF-1.4\n'),
      fileName: '../evil"\r\nX-Injected: 1.pdf',
      mimeType: 'application/pdf',
    });

    const headers: Record<string, string> = {};
    const res = {
      setHeader: vi.fn((k: string, v: string) => {
        headers[k] = v;
      }),
      status: vi.fn().mockReturnThis(),
      send: vi.fn(),
    };
    const req = {
      companyId: COMPANY_ID,
      user: adminUser,
      headers: {},
      body: { document: { type: 'JOURNAL', data: { id: 'j-1' } } },
    };

    await DocumentExportController.exportPdf(req as never, res as never);
    expect(headers['Content-Disposition']).not.toContain('\r');
    expect(headers['Content-Disposition']).not.toContain('\n');
    expect(headers['Content-Disposition']).not.toContain('..');
    expect(headers['Content-Disposition']).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"$/);
  });

  it('10. MEDIUM-1 & LOW-2: resolveSafeLocalImagePath confines strictly to public/, Designer Sample strips client seal/signature overrides, and DOCX honors isDraftPreview', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-b8-med1-'));
    try {
      const publicDir = path.join(tmpRoot, 'public');
      const siblingPublicDir = path.join(tmpRoot, 'public-evil');
      const otherTenantStorageDir = path.join(tmpRoot, 'storage', 'branding', OTHER_COMPANY_ID);

      fs.mkdirSync(publicDir, { recursive: true });
      fs.mkdirSync(siblingPublicDir, { recursive: true });
      fs.mkdirSync(otherTenantStorageDir, { recursive: true });

      const validPublicLogo = path.join(publicDir, 'logo.png');
      const siblingSecret = path.join(siblingPublicDir, 'stolen.png');
      const otherTenantSeal = path.join(otherTenantStorageDir, 'seal.png');
      const rootSecret = path.join(tmpRoot, 'secret.env');

      fs.writeFileSync(validPublicLogo, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      fs.writeFileSync(siblingSecret, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      fs.writeFileSync(otherTenantSeal, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      fs.writeFileSync(rootSecret, 'SECRET=1');

      const escapeLink = path.join(publicDir, 'escape-link.png');
      try {
        fs.symlinkSync(rootSecret, escapeLink);
      } catch {
        // Ignore on environments restricting symlinks
      }

      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpRoot);
      try {
        // Legitimate public asset resolves strictly inside canonical public/
        const resolvedValid = resolveSafeLocalImagePath('/logo.png');
        expect(resolvedValid).toBe(fs.realpathSync(validPublicLogo));
        expect(resolveSafeLocalImagePath('logo.png')).toBe(fs.realpathSync(validPublicLogo));

        // Arbitrary cwd paths, sibling prefix bypasses, traversal, symlinks, and external URLs are rejected
        expect(resolveSafeLocalImagePath(`storage/branding/${OTHER_COMPANY_ID}/seal.png`)).toBeNull();
        expect(resolveSafeLocalImagePath(`/storage/branding/${OTHER_COMPANY_ID}/seal.png`)).toBeNull();
        expect(resolveSafeLocalImagePath('secret.env')).toBeNull();
        expect(resolveSafeLocalImagePath('/secret.env')).toBeNull();
        expect(resolveSafeLocalImagePath('../public-evil/stolen.png')).toBeNull();
        expect(resolveSafeLocalImagePath('public-evil/stolen.png')).toBeNull();
        expect(resolveSafeLocalImagePath('/public-evil/stolen.png')).toBeNull();
        expect(resolveSafeLocalImagePath('..\\secret.env')).toBeNull();
        expect(resolveSafeLocalImagePath('logo.png\0.png')).toBeNull();
        expect(resolveSafeLocalImagePath('https://attacker.test/logo.png')).toBeNull();
        expect(resolveSafeLocalImagePath('data:image/png;base64,AAAA')).toBeNull();
        if (fs.existsSync(escapeLink)) {
          expect(resolveSafeLocalImagePath('/escape-link.png')).toBeNull();
        }
      } finally {
        cwdSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Designer Sample mode must NEVER trust client-supplied layoutOverride.sealUrl / signatureUrl
    const tenantPrintSettings = createDefaultPrintSettings(liveCompanyProfile);
    tenantPrintSettings.layouts.PAYMENT_VOUCHER = {
      ...getDocumentLayoutFromSettings(tenantPrintSettings, 'PAYMENT_VOUCHER', liveCompanyProfile),
      sealUrl: '/api/company/branding/assets/tenant-a-seal-id/file',
      signatureUrl: '/api/company/branding/assets/tenant-a-sig-id/file',
    };
    const tenantProfile: CompanyProfile = {
      ...liveCompanyProfile,
      logoUrl: '/api/company/branding/assets/tenant-a-logo-id/file',
      printSettings: tenantPrintSettings,
    };
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue(tenantProfile);

    const resolveAssetSpy = vi
      .spyOn(BrandingAssetService, 'resolveExportImageBuffer')
      .mockResolvedValue(null);

    const samplePv: PaymentVoucherItem = {
      id: '',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-SAMPLE-001',
      voucherDate: '2026-11-20',
      category: 'EXPENSE_PAYMENT',
      paidToLedgerId: 'led-sample-1',
      paidToLedgerName: 'Office Supplies Expense',
      bankAccountId: 'ba-sample-1',
      bankAccountName: 'HDFC Corporate',
      paymentFromLedgerId: 'led-bank-sample',
      paymentFromLedgerName: 'HDFC Bank GL',
      currency: 'INR',
      amount: '5000.0000',
      supportsOutstandingBalance: false,
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Designer sample preview voucher',
      status: 'DRAFT',
      createdByUserId: adminUser.id,
      createdAt: '2026-11-20T00:00:00.000Z',
      updatedAt: '2026-11-20T00:00:00.000Z',
    };

    const sampleRequest = {
      document: { type: 'PAYMENT_VOUCHER' as const, data: samplePv },
      isDesignerSample: true,
      isDraftPreview: true,
      layoutOverride: {
        ...tenantPrintSettings.layouts.PAYMENT_VOUCHER!,
        sealUrl: '/api/company/branding/assets/other-tenant-seal-id/file',
        signatureUrl: `storage/branding/${OTHER_COMPANY_ID}/sig.png`,
        customDocumentTitle: 'SAMPLE PAYMENT VOUCHER',
      },
    };

    const sampleDocxRes = await DocumentExportService.exportDocument(adminUser, sampleRequest, 'docx');
    const samplePdfRes = await DocumentExportService.exportDocument(adminUser, sampleRequest, 'pdf');

    expect(samplePdfRes.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(sampleDocxRes.fileName).toBe('PV-SAMPLE-001-DRAFT.docx');
    expect(samplePdfRes.fileName).toBe('PV-SAMPLE-001-DRAFT.pdf');

    expect(resolveAssetSpy).toHaveBeenCalledTimes(6);
    for (const call of resolveAssetSpy.mock.calls) {
      expect(call[0]).toBe(COMPANY_ID);
      expect(String(call[1] || '')).not.toContain('other-tenant-seal-id');
      expect(String(call[1] || '')).not.toContain('storage/branding');
    }
    expect(resolveAssetSpy).toHaveBeenCalledWith(
      COMPANY_ID,
      '/api/company/branding/assets/tenant-a-logo-id/file',
      { allowedAssetTypes: ['LOGO'] }
    );
    expect(resolveAssetSpy).toHaveBeenCalledWith(
      COMPANY_ID,
      '/api/company/branding/assets/tenant-a-seal-id/file',
      { allowedAssetTypes: ['SEAL'] }
    );
    expect(resolveAssetSpy).toHaveBeenCalledWith(
      COMPANY_ID,
      '/api/company/branding/assets/tenant-a-sig-id/file',
      { allowedAssetTypes: ['SIGNATURE'] }
    );

    const sampleDocxText = extractDocxPlainText(sampleDocxRes.buffer);
    expect(sampleDocxText).toContain('DRAFT PAYMENT VOUCHER');

    // Also verify BrandingAssetService.resolveExportImageBuffer fails closed across tenants
    resolveAssetSpy.mockRestore();
    vi.spyOn(BrandingAssetService, 'getCompanyAssetFile').mockRejectedValueOnce(
      Object.assign(new Error('Branding asset not found in this company.'), { statusCode: 404 })
    );
    const crossTenantBuf = await BrandingAssetService.resolveExportImageBuffer(
      COMPANY_ID,
      '/api/company/branding/assets/other-tenant-seal-id/file',
      { allowedAssetTypes: ['SEAL'] }
    );
    expect(crossTenantBuf).toBeNull();
  });

  it('11. BrandingAssetService REMOVE operation clears sealUrl and signatureUrl across all 6 document layouts', async () => {
    const populatedSettings = createDefaultPrintSettings(liveCompanyProfile);
    for (const docType of ALL_DOCUMENT_PRINT_TYPES) {
      const existingLayout = getDocumentLayoutFromSettings(
        populatedSettings,
        docType,
        liveCompanyProfile
      );
      populatedSettings.layouts[docType] = {
        ...existingLayout,
        sealUrl: '/api/company/branding/assets/seal-active-1/file',
        signatureUrl: '/api/company/branding/assets/sig-active-1/file',
      };
    }

    const upsertedByKey = new Map<string, string>([
      ['DOCUMENT_PRINT_SETTINGS_V1', JSON.stringify(populatedSettings)],
    ]);
    const mockTx = {
      companySetting: {
        findUnique: vi.fn(async ({ where }: { where: { companyId_key: { key: string } } }) => {
          const val = upsertedByKey.get(where.companyId_key.key);
          if (!val) return null;
          return {
            id: `cs-${where.companyId_key.key}`,
            companyId: COMPANY_ID,
            key: where.companyId_key.key,
            value: val,
          };
        }),
        upsert: vi.fn(
          async ({
            where,
            update,
          }: {
            where: { companyId_key: { key: string } };
            update: { value: string };
          }) => {
            upsertedByKey.set(where.companyId_key.key, update.value);
            return {};
          }
        ),
      },
      company: {
        update: vi.fn(async () => ({})),
      },
      $executeRawUnsafe: vi.fn(async () => 0),
    };

    await BrandingAssetService.applyBrandingAssetMutation(mockTx, COMPANY_ID, {
      operation: 'REMOVE',
      assetType: 'SEAL',
    });

    const afterSealRemove = JSON.parse(
      upsertedByKey.get('DOCUMENT_PRINT_SETTINGS_V1')!
    ) as ReturnType<typeof createDefaultPrintSettings>;
    for (const docType of ALL_DOCUMENT_PRINT_TYPES) {
      expect(afterSealRemove.layouts[docType]?.sealUrl).toBe('');
      expect(afterSealRemove.layouts[docType]?.signatureUrl).toBe(
        '/api/company/branding/assets/sig-active-1/file'
      );
    }

    await BrandingAssetService.applyBrandingAssetMutation(mockTx, COMPANY_ID, {
      operation: 'REMOVE',
      assetType: 'SIGNATURE',
    });

    const afterSigRemove = JSON.parse(
      upsertedByKey.get('DOCUMENT_PRINT_SETTINGS_V1')!
    ) as ReturnType<typeof createDefaultPrintSettings>;
    for (const docType of ALL_DOCUMENT_PRINT_TYPES) {
      expect(afterSigRemove.layouts[docType]?.sealUrl).toBe('');
      expect(afterSigRemove.layouts[docType]?.signatureUrl).toBe('');
    }
  });

  it('12. ADMIN maker-checker print settings approval preserves PAYMENT_VOUCHER, CONTRA, and JOURNAL layouts', async () => {
    const makerAdmin: AuthUser = {
      id: 'user-b8-maker-admin',
      userId: 'user-b8-maker-admin',
      companyId: COMPANY_ID,
      email: 'maker-admin@b8.test',
      fullName: 'Maker Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const proposedSettings = createDefaultPrintSettings(liveCompanyProfile);
    proposedSettings.layouts.PAYMENT_VOUCHER = {
      ...getDocumentLayoutFromSettings(proposedSettings, 'PAYMENT_VOUCHER', liveCompanyProfile),
      paperSize: 'Letter',
      language: 'EN_KN',
      signatoryName: 'VP Finance',
    };
    proposedSettings.layouts.CONTRA = {
      ...getDocumentLayoutFromSettings(proposedSettings, 'CONTRA', liveCompanyProfile),
      orientation: 'landscape',
      language: 'KN',
    };
    proposedSettings.layouts.JOURNAL = {
      ...getDocumentLayoutFromSettings(proposedSettings, 'JOURNAL', liveCompanyProfile),
      paperSize: 'A5',
      customDocumentTitle: 'ADJUSTMENT JOURNAL VOUCHER',
    };

    let storedChangeRequest: Record<string, unknown> | null = null;
    vi.spyOn(prisma.companySettingsChangeRequest, 'create').mockImplementation(
      (async ({ data }: { data: Record<string, unknown> }) => {
        storedChangeRequest = {
          id: 'cr-print-b8-1',
          companyId: data.companyId,
          requestedById: data.requestedById,
          status: 'PENDING',
          payload: data.payload,
          reviewedById: null,
          reviewedAt: null,
          appliedAt: null,
          rejectionReason: null,
          createdAt: new Date('2026-11-20T09:00:00.000Z'),
          updatedAt: new Date('2026-11-20T09:00:00.000Z'),
          requestedBy: { fullName: makerAdmin.fullName, email: makerAdmin.email },
          reviewedBy: null,
        };
        return storedChangeRequest;
      }) as never
    );

    const submitResult = await CompanyService.updatePrintSettings(
      makerAdmin,
      proposedSettings,
      'Configure six-type voucher layouts'
    );

    expect(submitResult.pendingApproval).toBe(true);
    expect(submitResult.changeRequest?.id).toBe('cr-print-b8-1');
    expect(storedChangeRequest).not.toBeNull();

    // Now SUPER_ADMIN approves the pending change request
    let approvedPersistedPrintSettingsJson: string | null = null;
    vi.spyOn(prisma, '$transaction').mockImplementation(
      (async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          companySettingsChangeRequest: {
            findUnique: vi.fn(async () => storedChangeRequest),
            update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
              ...storedChangeRequest,
              ...data,
              reviewedBy: { fullName: adminUser.fullName },
            })),
          },
          companySetting: {
            upsert: vi.fn(
              async ({
                where,
                update,
              }: {
                where: { companyId_key: { key: string } };
                update: { value: string };
              }) => {
                if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
                  approvedPersistedPrintSettingsJson = update.value;
                }
                return {};
              }
            ),
          },
          company: {
            update: vi.fn(async () => ({})),
          },
        };
        return fn(tx);
      }) as never
    );

    const approvalResult = await CompanyService.approveChangeRequest(adminUser, 'cr-print-b8-1');

    expect(approvalResult.request.status).toBe('APPROVED');
    expect(approvedPersistedPrintSettingsJson).toBeTruthy();

    const persisted = JSON.parse(approvedPersistedPrintSettingsJson!) as ReturnType<
      typeof createDefaultPrintSettings
    >;
    expect(persisted.layouts.PAYMENT_VOUCHER?.paperSize).toBe('Letter');
    expect(persisted.layouts.PAYMENT_VOUCHER?.language).toBe('EN_KN');
    expect(persisted.layouts.PAYMENT_VOUCHER?.signatoryName).toBe('VP Finance');
    expect(persisted.layouts.CONTRA?.orientation).toBe('landscape');
    expect(persisted.layouts.CONTRA?.language).toBe('KN');
    expect(persisted.layouts.JOURNAL?.paperSize).toBe('A5');
    expect(persisted.layouts.JOURNAL?.customDocumentTitle).toBe('ADJUSTMENT JOURNAL VOUCHER');
    expect(persisted.layouts.QUOTATION).toBeDefined();
    expect(persisted.layouts.INVOICE).toBeDefined();
    expect(persisted.layouts.RECEIPT).toBeDefined();
  });
});
