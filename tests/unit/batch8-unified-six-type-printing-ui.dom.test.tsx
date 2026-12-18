// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  AuthUser,
  CompanyProfile,
  ContraEntryItem,
  CustomerReceiptItem,
  InvoiceItem,
  JournalEntryItem,
  PaymentVoucherItem,
  QuotationItem,
} from '../../src/shared/types.ts';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';

const apiMocks = vi.hoisted(() => ({
  getPaymentVouchers: vi.fn(),
  getPaymentVoucher: vi.fn(),
  getPaymentVoucherEligibleLedgers: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getCompanyBankDetails: vi.fn(),
  getDocumentPrintSettings: vi.fn(),
  updateDocumentPrintSettings: vi.fn(),
  getCompanySettingsChangeRequests: vi.fn(),
  getInvoices: vi.fn(),
  getInvoice: vi.fn(),
  getCustomers: vi.fn(),
  getLedgers: vi.fn(),
  getContraEntries: vi.fn(),
  getContraEntry: vi.fn(),
  getContraEligibleLedgers: vi.fn(),
  getJournals: vi.fn(),
  getJournal: vi.fn(),
  getAccountLedgers: vi.fn(),
  exportDocumentPdf: vi.fn(),
  exportDocumentDocx: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode: number;
    code: string;
    constructor(message: string, statusCode = 500, code = 'API_ERROR') {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
    }
  },
}));

import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { InvoicesPage } from '../../src/client/pages/InvoicesPage.tsx';
import { ContraEntriesPage } from '../../src/client/pages/ContraEntriesPage.tsx';
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { DocumentPrintSettingsSection } from '../../src/client/components/company/DocumentPrintSettingsSection.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';

const companyProfile: CompanyProfile = {
  id: 'comp-b8-ui-1',
  code: 'B8UI',
  name: 'CoreERP Unified Print UI Corp',
  legalName: 'CoreERP Unified Print UI Pvt Ltd',
  address: '42 MG Road, Bengaluru',
  email: 'accounts@b8ui.test',
  phone: '+91 80 4100 2200',
  taxId: '29B8UIC1234F1Z5',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  printSettings: createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' }),
};

const superAdminUser: AuthUser = {
  id: 'user-b8-sa',
  userId: 'user-b8-sa',
  companyId: 'comp-b8-ui-1',
  email: 'sa@b8ui.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
    INVOICE: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
  },
};

const samplePvContinuousEmployee: PaymentVoucherItem = {
  id: 'pv-ui-emp-1',
  companyId: 'comp-b8-ui-1',
  voucherNumber: 'PV-2026-0101',
  voucherDate: '2026-11-18',
  category: 'SALARY_EMPLOYEE',
  paidToLedgerId: 'led-emp-1',
  paidToLedgerCode: '2201',
  paidToLedgerName: 'Asha Rao — Employee Account',
  isContinuousEmployeeLedger: true,
  advanceLedgerId: null,
  advanceLedgerName: null,
  bankAccountId: 'ba-1',
  bankAccountName: 'HDFC Corporate Bank',
  bankAccountMaskedNumber: 'XXXX-4821',
  paymentFromLedgerId: 'led-bank-1',
  paymentFromLedgerCode: '1020',
  paymentFromLedgerName: 'HDFC Corporate Bank GL',
  currency: 'INR',
  amount: '55000.0000',
  supportsOutstandingBalance: true,
  settlementAmount: '55000.0000',
  excessAdvanceAmount: '0.0000',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-EMP-101',
  narration: 'November salary paid directly to continuous employee ledger',
  status: 'POSTED',
  journalVoucherNumber: 'JV-2026-0510',
  createdByUserId: 'u-1',
  createdByUserName: 'Priya Maker',
  approvedByUserName: 'Arjun Approver',
  postedByUserName: 'Arjun Approver',
  createdAt: '2026-11-18T10:00:00.000Z',
  updatedAt: '2026-11-18T10:30:00.000Z',
};

const samplePvVendorExcess: PaymentVoucherItem = {
  ...samplePvContinuousEmployee,
  id: 'pv-ui-ven-2',
  voucherNumber: 'PV-2026-0102',
  category: 'SUPPLIER_VENDOR',
  paidToLedgerName: 'Apex Lighting Rentals',
  isContinuousEmployeeLedger: false,
  advanceLedgerId: 'led-adv-1',
  advanceLedgerName: 'Vendor Advances Asset',
  amount: '60000.0000',
  settlementAmount: '40000.0000',
  excessAdvanceAmount: '20000.0000',
  status: 'APPROVED',
};

const sampleVoidInvoice: InvoiceItem = {
  id: 'inv-ui-void-1',
  companyId: 'comp-b8-ui-1',
  invoiceNumber: 'INV-2026-0777',
  quotationId: null,
  customerId: null,
  customerName: 'Zenith Media Pvt Ltd',
  customerEmail: null,
  customerPhone: null,
  customerAddress: null,
  customerTaxId: null,
  invoiceDate: '2026-11-10',
  dueDate: '2026-12-10',
  status: 'VOID',
  currency: 'INR',
  subtotal: '20000.0000',
  discountTotal: '0.0000',
  taxTotal: '3600.0000',
  total: '23600.0000',
  amountPaid: '0.0000',
  balanceDue: '0.0000',
  notes: null,
  terms: null,
  documentTitle: null,
  journalEntryId: null,
  issuedAt: '2026-11-10T10:00:00.000Z',
  voidedAt: '2026-11-12T10:00:00.000Z',
  voidedByUserName: 'Finance Controller',
  voidReason: 'Cancelled at customer request before delivery',
  createdAt: '2026-11-10T09:00:00.000Z',
  brandingSnapshot: {
    capturedAt: '2026-11-10T10:00:00.000Z',
    companyName: 'Frozen Historical Studio Name',
    legalName: 'Frozen Historical Studio Pvt Ltd',
    address: '1 Old Heritage Street, Mysuru',
    email: 'old@studio.test',
    phone: '+91 821 222 3333',
    taxId: '29OLDST1234F1Z5',
    logoUrl: null,
    sealUrl: null,
    signatureUrl: null,
    paymentQrUrl: null,
    layout: createDefaultPrintSettings({ defaultDocumentLanguage: 'EN' }).layouts.INVOICE,
  },
  lines: [
    {
      lineNumber: 1,
      itemDescription: 'Commercial Shoot Day Rate',
      quantity: '1',
      unitPrice: '20000.0000',
      discountAmount: '0.0000',
      taxRate: '18.00',
      taxAmount: '3600.0000',
      lineTotal: '23600.0000',
    },
  ],
};

const sampleContraA: ContraEntryItem = {
  id: 'cv-ui-1',
  companyId: 'comp-b8-ui-1',
  voucherNumber: 'CV-2026-0001',
  entryDate: '2026-11-12',
  contraType: 'CASH_TO_BANK',
  sourceLedgerId: 'led-cash',
  sourceLedgerName: 'Office Cash Vault',
  destinationLedgerId: 'led-bank',
  destinationLedgerName: 'HDFC Corporate Bank',
  amount: '15000.0000',
  narration: 'Contra A slow response',
  status: 'POSTED',
  createdAt: '2026-11-12T10:00:00.000Z',
  lines: [
    {
      id: 'cl-a1',
      ledgerId: 'led-bank',
      ledgerName: 'HDFC Corporate Bank',
      lineNumber: 1,
      debit: '15000.0000',
      credit: '0.0000',
    },
    {
      id: 'cl-a2',
      ledgerId: 'led-cash',
      ledgerName: 'Office Cash Vault',
      lineNumber: 2,
      debit: '0.0000',
      credit: '15000.0000',
    },
  ],
};

const sampleContraB: ContraEntryItem = {
  ...sampleContraA,
  id: 'cv-ui-2',
  voucherNumber: 'CV-2026-0002',
  narration: 'Contra B fast winning response',
  amount: '22000.0000',
};

const sampleJournalA: JournalEntryItem = {
  id: 'jv-ui-1',
  companyId: 'comp-b8-ui-1',
  voucherNumber: 'JV-2026-0001',
  entryDate: '2026-11-15',
  narration: 'Journal A slow response',
  status: 'POSTED',
  totalDebit: '10000.0000',
  totalCredit: '10000.0000',
  createdAt: '2026-11-15T10:00:00.000Z',
  lines: [
    {
      id: 'jl-a1',
      ledgerId: 'led-exp',
      ledgerName: 'Studio Rent Expense',
      lineNumber: 1,
      debit: '10000.0000',
      credit: '0.0000',
    },
    {
      id: 'jl-a2',
      ledgerId: 'led-bank',
      ledgerName: 'HDFC Corporate Bank',
      lineNumber: 2,
      debit: '0.0000',
      credit: '10000.0000',
    },
  ],
};

const sampleJournalB: JournalEntryItem = {
  ...sampleJournalA,
  id: 'jv-ui-2',
  voucherNumber: 'JV-2026-0002',
  narration: 'Journal B fast winning response',
};

describe('Batch 8 — Unified Six-Type Printing UI & Portal Isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.classList.remove('coreerp-has-print-portal');
    apiMocks.getCompanyBankAccounts.mockResolvedValue([]);
    apiMocks.getCompanyBankDetails.mockResolvedValue({ bankDetails: null });
    apiMocks.getDocumentPrintSettings.mockResolvedValue(companyProfile.printSettings);
    apiMocks.getCompanySettingsChangeRequests.mockResolvedValue([]);
    apiMocks.getCustomers.mockResolvedValue([]);
    apiMocks.getLedgers.mockResolvedValue([]);
    apiMocks.getAccountLedgers.mockResolvedValue([]);
    apiMocks.getContraEligibleLedgers.mockResolvedValue({ ledgers: [] });
  });

  afterEach(() => {
    cleanup();
    document.body.classList.remove('coreerp-has-print-portal');
  });

  it('1. PaymentVouchersPage prints via fresh api.getPaymentVoucher, shows Batch 5B employee ledger note & masked bank only, and omits XLSX/JPG/PNG buttons (BR-5)', async () => {
    apiMocks.getPaymentVouchers.mockResolvedValue([samplePvContinuousEmployee, samplePvVendorExcess]);
    apiMocks.getPaymentVoucher.mockResolvedValue(samplePvContinuousEmployee);

    render(
      <PaymentVouchersPage currentUser={superAdminUser} companyProfile={companyProfile} />
    );

    const printBtn = await screen.findByLabelText('Print Payment Voucher PV-2026-0101');
    fireEvent.click(printBtn);

    await waitFor(() => {
      expect(apiMocks.getPaymentVoucher).toHaveBeenCalledWith('pv-ui-emp-1');
    });

    await waitFor(() => {
      expect(document.querySelector('.coreerp-print-portal')).not.toBeNull();
      expect(document.querySelector('.print-document-sheet')).not.toBeNull();
      expect(document.querySelector('.font-print-document')).not.toBeNull();
    });

    expect(document.body.classList.contains('coreerp-has-print-portal')).toBe(true);
    const pvPortal = document.querySelector('.coreerp-print-portal')!;
    expect(
      pvPortal.querySelector('[data-testid="pv-continuous-employee-ledger-note"]')?.textContent
    ).toMatch(/Full payment posted directly as a debit to the individual employee payable ledger/i);
    expect(pvPortal.textContent).toContain('XXXX-4821');

    // BR-1 Option A: Browser Print, Server PDF, Server DOCX present
    expect(screen.getByRole('button', { name: /Print \/ Save as PDF/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Export PDF/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Export Word/i })).toBeTruthy();

    // BR-5 Option A: XLSX and JPG/PNG MUST NOT be offered on accounting vouchers
    expect(screen.queryByRole('button', { name: /Excel|XLSX/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /JPG|PNG|Image/i })).toBeNull();

    // Close preview and verify portal class cleanup
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));
    await waitFor(() => {
      expect(document.body.classList.contains('coreerp-has-print-portal')).toBe(false);
    });
  });

  it('2. InvoicesPage fetches fresh detail via api.getInvoice, preserves frozen brandingSnapshot, and renders VOID Sales Invoice banner', async () => {
    apiMocks.getInvoices.mockResolvedValue([
      { ...sampleVoidInvoice, brandingSnapshot: undefined, status: 'ISSUED' },
    ]);
    apiMocks.getInvoice.mockResolvedValue(sampleVoidInvoice);

    render(<InvoicesPage currentUser={superAdminUser} companyProfile={companyProfile} />);

    const previewBtn = await screen.findByLabelText('Preview, Print & Export Invoice INV-2026-0777');
    fireEvent.click(previewBtn);

    await waitFor(() => {
      expect(apiMocks.getInvoice).toHaveBeenCalledWith('inv-ui-void-1');
    });

    await waitFor(() => {
      const portal = document.querySelector('.coreerp-print-portal');
      expect(portal).not.toBeNull();
      expect(portal?.querySelector('[data-testid="void-invoice-top-strip"]')).not.toBeNull();
      expect(portal?.querySelector('[data-testid="void-invoice-banner"]')).not.toBeNull();
    });

    // Frozen historical branding snapshot preserved over live company name
    expect(screen.getAllByText(/Frozen Historical Studio Name/i).length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Cancelled at customer request before delivery/i).length
    ).toBeGreaterThan(0);
  });

  it('3. ContraEntriesPage and JournalEntriesPage guard against out-of-order async print fetches', async () => {
    // Contra race-condition test
    let resolveContraA!: (v: ContraEntryItem) => void;
    let resolveContraB!: (v: ContraEntryItem) => void;
    apiMocks.getContraEntries.mockResolvedValue([sampleContraA, sampleContraB]);
    apiMocks.getContraEntry
      .mockImplementationOnce(
        () => new Promise<ContraEntryItem>((resolve) => { resolveContraA = resolve; })
      )
      .mockImplementationOnce(
        () => new Promise<ContraEntryItem>((resolve) => { resolveContraB = resolve; })
      );

    render(<ContraEntriesPage currentUser={superAdminUser} companyProfile={companyProfile} />);

    const printContraA = await screen.findByLabelText('Print Contra Voucher CV-2026-0001');
    const printContraB = await screen.findByLabelText('Print Contra Voucher CV-2026-0002');

    fireEvent.click(printContraA);
    fireEvent.click(printContraB);

    // Resolve B first (latest click), then stale A
    resolveContraB(sampleContraB);
    await waitFor(() => {
      const portal = document.querySelector('.coreerp-print-portal');
      expect(portal?.textContent).toMatch(/Contra B fast winning response/i);
    });

    resolveContraA(sampleContraA);
    await new Promise((r) => setTimeout(r, 20));
    const contraPortal = document.querySelector('.coreerp-print-portal');
    expect(contraPortal?.textContent).toMatch(/Contra B fast winning response/i);
    expect(contraPortal?.textContent).not.toMatch(/Contra A slow response/i);

    cleanup();

    // Journal race-condition test
    let resolveJournalA!: (v: JournalEntryItem) => void;
    let resolveJournalB!: (v: JournalEntryItem) => void;
    apiMocks.getJournals.mockResolvedValue([sampleJournalA, sampleJournalB]);
    apiMocks.getJournal
      .mockImplementationOnce(
        () => new Promise<JournalEntryItem>((resolve) => { resolveJournalA = resolve; })
      )
      .mockImplementationOnce(
        () => new Promise<JournalEntryItem>((resolve) => { resolveJournalB = resolve; })
      );

    render(<JournalEntriesPage currentUser={superAdminUser} companyProfile={companyProfile} />);

    const printJournalA = await screen.findByLabelText('Print Journal Voucher JV-2026-0001');
    const printJournalB = await screen.findByLabelText('Print Journal Voucher JV-2026-0002');

    fireEvent.click(printJournalA);
    fireEvent.click(printJournalB);

    resolveJournalB(sampleJournalB);
    await waitFor(() => {
      const portal = document.querySelector('.coreerp-print-portal');
      expect(portal?.textContent).toMatch(/Journal B fast winning response/i);
    });

    resolveJournalA(sampleJournalA);
    await new Promise((r) => setTimeout(r, 20));
    const journalPortal = document.querySelector('.coreerp-print-portal');
    expect(journalPortal?.textContent).toMatch(/Journal B fast winning response/i);
    expect(journalPortal?.textContent).not.toMatch(/Journal A slow response/i);
  });

  it('4. All six document types render inside .coreerp-print-portal with print classes, appropriate status banners, and no overflow-hidden clipping voucher tables', async () => {
    const sampleQuotation: QuotationItem = {
      id: 'qtn-ui-1',
      companyId: 'comp-b8-ui-1',
      quotationNumber: 'QTN-2026-0011',
      customerId: null,
      customerName: 'Quotation Client',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      quotationDate: '2026-11-10',
      validUntilDate: '2026-12-10',
      status: 'DRAFT',
      currency: 'INR',
      subtotal: '10000.0000',
      discountTotal: '0.0000',
      taxTotal: '1800.0000',
      total: '11800.0000',
      notes: null,
      terms: null,
      documentTitle: null,
      convertedToInvoiceId: null,
      createdAt: '2026-11-10T09:00:00.000Z',
      lines: [
        {
          lineNumber: 1,
          itemDescription: 'Pre-production scope',
          quantity: '1',
          unitPrice: '10000.0000',
          discountAmount: '0',
          taxRate: '18',
          taxAmount: '1800.0000',
          lineTotal: '11800.0000',
        },
      ],
    };

    const sampleReceipt: CustomerReceiptItem = {
      id: 'rct-ui-1',
      companyId: 'comp-b8-ui-1',
      receiptNumber: 'RCT-2026-0019',
      receiptDate: '2026-11-11',
      customerId: 'cust-1',
      customerName: 'Receipt Client',
      currency: 'INR',
      amount: '11800.0000',
      allocatedTotal: '11800.0000',
      unallocatedAmount: '0.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: null,
      receivingLedgerId: 'led-bank',
      receivingLedgerName: 'HDFC Bank',
      receivableLedgerId: 'led-ar',
      receivableLedgerName: 'Accounts Receivable',
      journalEntryId: null,
      status: 'VOID',
      notes: null,
      voidedAt: '2026-11-12T09:00:00.000Z',
      voidedByUserName: 'Controller',
      voidReason: 'Bounced transfer',
      createdAt: '2026-11-11T09:00:00.000Z',
      allocations: [],
    };

    const cases = [
      { doc: { type: 'QUOTATION' as const, data: sampleQuotation }, expectBanner: /DRAFT/i, isVoucher: false },
      { doc: { type: 'INVOICE' as const, data: sampleVoidInvoice }, expectBanner: /VOID INVOICE/i, isVoucher: false },
      { doc: { type: 'RECEIPT' as const, data: sampleReceipt }, expectBanner: /VOID RECEIPT/i, isVoucher: false },
      { doc: { type: 'PAYMENT_VOUCHER' as const, data: { ...samplePvVendorExcess, status: 'CANCELLED' as const } }, expectBanner: /CANCELLED PAYMENT VOUCHER/i, isVoucher: true },
      { doc: { type: 'CONTRA' as const, data: { ...sampleContraA, status: 'REVERSED' as const } }, expectBanner: /REVERSED VOUCHER/i, isVoucher: true },
      { doc: { type: 'JOURNAL' as const, data: { ...sampleJournalA, status: 'DRAFT' as const } }, expectBanner: /DRAFT VOUCHER — NOT POSTED TO GENERAL LEDGER/i, isVoucher: true },
    ];

    for (const c of cases) {
      const { unmount } = render(
        <PrintableDocumentView
          document={c.doc}
          companyProfile={companyProfile}
          currentUser={superAdminUser}
          onClose={() => {}}
        />
      );

      expect(document.body.classList.contains('coreerp-has-print-portal')).toBe(true);
      const sheet = document.querySelector('.coreerp-print-portal .print-document-sheet');
      expect(sheet).not.toBeNull();
      expect(sheet?.classList.contains('font-print-document')).toBe(true);
      expect(screen.getAllByText(c.expectBanner).length).toBeGreaterThan(0);

      if (c.isVoucher) {
        const wrappers = sheet?.querySelectorAll('.print-table-wrapper') ?? [];
        wrappers.forEach((el) => {
          expect(el.classList.contains('overflow-hidden')).toBe(false);
        });
      }

      unmount();
      await waitFor(() => {
        expect(document.body.classList.contains('coreerp-has-print-portal')).toBe(false);
      });
    }
  });

  it('5. DocumentPrintSettingsSection renders all 6 document tabs and hides commercial-only controls on accounting voucher tabs', async () => {
    render(
      <DocumentPrintSettingsSection
        companyProfile={companyProfile}
        currentUser={superAdminUser}
      />
    );

    // Wait for loading to complete and check all 6 tabs exist
    expect(await screen.findByRole('button', { name: 'Quotations' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sales Invoices' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Customer Receipts' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Payment Vouchers' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Contra Vouchers' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Journal Vouchers' })).toBeTruthy();

    // Commercial tab (Sales Invoices default) shows Visual Canvas, QR, and Bank Details
    expect(screen.getByRole('button', { name: /Visual Canvas/i })).toBeTruthy();
    expect(screen.getAllByText(/UPI Payment QR Code/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Show Bank Details on Print/i).length).toBeGreaterThan(0);

    // Switch to Payment Vouchers tab
    fireEvent.click(screen.getByRole('button', { name: 'Payment Vouchers' }));

    // Commercial-only controls hidden; configurable paper/margins/language/signatory retained
    expect(screen.queryByRole('button', { name: /Visual Canvas/i })).toBeNull();
    expect(screen.queryByText(/UPI Payment QR Code/i)).toBeNull();
    expect(screen.queryByText(/Show Bank Details on Print/i)).toBeNull();
    expect(screen.getAllByText(/Page Setup & Language/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Authorized Signature & Seal/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/live company branding/i).length).toBeGreaterThan(0);
  });
});
