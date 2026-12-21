// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  ContraEligibleLedgerItem,
  ContraEntryItem,
  CustomerItem,
  CustomerReceiptItem,
  InvoiceItem,
  JournalEntryItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
  QuotationItem,
} from '../../src/shared/types.ts';
import { createDefaultPrintSettings } from '../../src/shared/print-settings.ts';

const apiMocks = vi.hoisted(() => ({
  getReceipts: vi.fn(),
  getReceipt: vi.fn(),
  getReceiptEligibleLedgers: vi.fn(),
  createReceipt: vi.fn(),
  voidReceipt: vi.fn(),
  getCustomers: vi.fn(),
  getInvoices: vi.fn(),
  createCustomer: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getPaymentVouchers: vi.fn(),
  getPaymentVoucher: vi.fn(),
  getPaymentVoucherEligibleLedgers: vi.fn(),
  createPaymentVoucher: vi.fn(),
  updatePaymentVoucher: vi.fn(),
  approvePaymentVoucher: vi.fn(),
  postPaymentVoucher: vi.fn(),
  reversePaymentVoucher: vi.fn(),
  returnPaymentVoucherToDraft: vi.fn(),
  cancelPaymentVoucher: vi.fn(),
  getPrintSettings: vi.fn(),
  updatePrintSettings: vi.fn(),
  getBrandingAssets: vi.fn(),
  getCompanySettingsChangeRequests: vi.fn(),
  getCompanyBankDetails: vi.fn(),
  getRolePermissions: vi.fn(),
  getQuotations: vi.fn(),
  getQuotation: vi.fn(),
  createQuotation: vi.fn(),
  updateQuotation: vi.fn(),
  getContraEntries: vi.fn(),
  getContraEntry: vi.fn(),
  getContraEligibleLedgers: vi.fn(),
  createContraEntry: vi.fn(),
  postContraEntry: vi.fn(),
  getJournals: vi.fn(),
  getJournal: vi.fn(),
  getAccountLedgers: vi.fn(),
  createJournal: vi.fn(),
  postJournal: vi.fn(),
}));

const printableViewSpy = vi.hoisted(() => vi.fn());

vi.mock('../../src/client/services/api.ts', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status = 400, code?: string) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
  },
  api: apiMocks,
}));

vi.mock('../../src/client/components/print/PrintableDocumentView.tsx', () => ({
  PrintableDocumentView: (props: { document: { type: string; data: { id: string } }; onClose: () => void }) => {
    printableViewSpy(props.document);
    return (
      <div data-testid="mock-printable-document-view" data-doc-type={props.document.type}>
        <span>Printable View: {props.document.type}</span>
        <button type="button" onClick={props.onClose}>
          Close Print View
        </button>
      </div>
    );
  },
}));

import { ApiError } from '../../src/client/services/api.ts';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { QuotationsPage } from '../../src/client/pages/QuotationsPage.tsx';
import { ContraEntriesPage } from '../../src/client/pages/ContraEntriesPage.tsx';
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { DashboardPage } from '../../src/client/pages/DashboardPage.tsx';
import { PermissionMatrixPage } from '../../src/client/pages/PermissionMatrixPage.tsx';
import { DocumentPrintSettingsSection } from '../../src/client/components/company/DocumentPrintSettingsSection.tsx';

const companyProfile: CompanyProfile = {
  id: 'comp-1',
  name: 'CoreERP Studio Pvt Ltd',
  code: 'COREERP',
  country: 'India',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  printSettings: createDefaultPrintSettings(),
};

const adminMakerUser: AuthUser = {
  id: 'user-maker',
  userId: 'user-maker',
  fullName: 'Maker Admin',
  email: 'maker@coreerp.test',
  role: 'ADMIN',
  companyId: 'comp-1',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    RECEIPT: { VIEW: true, CREATE: true, APPROVE: true },
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    QUOTATION: { VIEW: true, CREATE: true, EDIT: true },
    ACCOUNTING: { VIEW: true, CREATE: true, APPROVE: true },
  },
};

const adminCheckerUser: AuthUser = {
  ...adminMakerUser,
  id: 'user-checker',
  userId: 'user-checker',
  fullName: 'Checker Admin',
  email: 'checker@coreerp.test',
};

const sampleCustomer: CustomerItem = {
  id: 'cust-1',
  companyId: 'comp-1',
  code: 'CUST-0001',
  name: 'Acme Broadcasting Ltd',
  email: 'ap@acmebroadcast.test',
  phone: '+91-9876543210',
  address: null,
  taxId: '29ABCDE1234F1Z5',
  currency: 'INR',
  paymentTermsDays: 30,
  receivableLedgerId: 'led-ar-1',
  receivableLedgerName: 'Accounts Receivable — Trade',
  isActive: true,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const eligibleReceivingLedgers: ContraEligibleLedgerItem[] = [
  {
    id: 'led-bank-1',
    code: '1010',
    name: 'HDFC Operating Bank',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    category: 'BANK',
    bankName: 'HDFC Bank',
  },
  {
    id: 'led-cash-1',
    code: '1001',
    name: 'Petty Cash',
    groupId: 'grp-cash',
    groupName: 'Cash in Hand',
    rootType: 'ASSET',
    category: 'CASH',
  },
];

const openInvoice: InvoiceItem = {
  id: 'inv-1',
  companyId: 'comp-1',
  invoiceNumber: 'INV-2026-0001',
  quotationId: null,
  invoiceDate: '2026-04-05',
  dueDate: '2026-05-05',
  customerId: sampleCustomer.id,
  customerName: sampleCustomer.name,
  customerEmail: sampleCustomer.email,
  customerPhone: sampleCustomer.phone,
  customerAddress: null,
  customerTaxId: sampleCustomer.taxId,
  currency: 'INR',
  subtotal: '1000.0000',
  discountTotal: '0.0000',
  taxTotal: '0.0000',
  total: '1000.0000',
  amountPaid: '400.0000',
  balanceDue: '600.0000',
  status: 'PARTIALLY_PAID',
  documentTitle: null,
  notes: null,
  terms: null,
  journalEntryId: 'je-inv-1',
  journalVoucherNumber: 'JV-2026-0001',
  issuedAt: '2026-04-05T00:00:00.000Z',
  voidedAt: null,
  voidReason: null,
  lines: [],
  createdAt: '2026-04-05T00:00:00.000Z',
};

const existingReceipt: CustomerReceiptItem = {
  id: 'rct-1',
  companyId: 'comp-1',
  receiptNumber: 'REC-2026-0001',
  receiptDate: '2026-04-10',
  customerId: sampleCustomer.id,
  customerName: sampleCustomer.name,
  amount: '600.0000',
  allocatedTotal: '600.0000',
  unallocatedAmount: '0.0000',
  currency: 'INR',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-1001',
  receivingLedgerId: 'led-bank-1',
  receivingLedgerName: 'HDFC Operating Bank',
  receivableLedgerId: 'led-ar-1',
  receivableLedgerName: 'Accounts Receivable — Trade',
  journalEntryId: 'je-rct-1',
  journalVoucherNumber: 'JV-2026-0002',
  notes: null,
  voidedAt: null,
  voidReason: null,
  status: 'POSTED',
  allocations: [
    {
      id: 'alloc-1',
      receiptId: 'rct-1',
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-2026-0001',
      invoiceTotal: '1000.0000',
      allocatedAmount: '600.0000',
    },
  ],
  createdAt: '2026-04-10T00:00:00.000Z',
};

const sampleBankAccount: CompanyBankAccountItem = {
  id: 'bank-1',
  companyId: 'comp-1',
  bankName: 'HDFC Operating Bank',
  accountHolderName: 'CoreERP Studio Pvt Ltd',
  accountNumber: '50200012345678',
  routingCode: null,
  branchName: null,
  swiftBic: null,
  iban: null,
  upiId: null,
  accountType: 'CURRENT',
  currency: 'INR',
  showOnInvoices: true,
  showOnQuotations: false,
  ledgerId: 'led-bank-1',
  ledgerCode: '1010',
  ledgerName: 'HDFC Operating Bank',
  isDefault: true,
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const supplierEligibleResponse: PaymentVoucherEligibleLedgersResponse = {
  category: 'SUPPLIER_VENDOR',
  ledgers: [
    {
      id: 'led-vendor-1',
      code: '2100',
      name: 'Apex Equipment Vendors',
      groupId: 'grp-creditors',
      groupName: 'Sundry Creditors',
      rootType: 'LIABILITY',
      paymentClassification: 'SUPPLIER_PAYABLE',
      currency: 'INR',
      supportsOutstandingBalance: true,
      outstandingBalance: '1000.0000',
      outstandingBalanceLabel: 'Available Payable',
      reservedExpenseClaimAmount: '250.0000',
    },
  ],
  advanceLedgers: [
    {
      id: 'led-adv-1',
      code: '1310',
      name: 'Supplier Advances',
      groupName: 'Current Assets',
      paymentClassification: 'VENDOR_ADVANCE',
    },
  ],
};

const salaryEligibleResponse: PaymentVoucherEligibleLedgersResponse = {
  category: 'SALARY_EMPLOYEE',
  ledgers: [
    {
      id: 'led-emp-1',
      code: '2201',
      name: 'Asha Rao — Employee Ledger',
      groupId: 'grp-emp-pay',
      groupName: 'Employee Payables',
      rootType: 'LIABILITY',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      currency: 'INR',
      supportsOutstandingBalance: true,
      allowsContinuousDebit: true,
      outstandingBalance: '5000.0000',
      outstandingBalanceLabel: 'Employee Main Ledger',
      netPayableBalance: '5000.0000',
      currentBalanceType: 'CREDIT',
    },
    {
      id: 'led-pool-1',
      code: '2200',
      name: 'Payroll Payable Control',
      groupId: 'grp-emp-pay',
      groupName: 'Employee Payables',
      rootType: 'LIABILITY',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      currency: 'INR',
      supportsOutstandingBalance: true,
      allowsContinuousDebit: false,
      outstandingBalance: '2000.0000',
      outstandingBalanceLabel: 'Available Payable',
    },
  ],
  advanceLedgers: [],
};

const draftPaymentVoucher: PaymentVoucherItem = {
  id: 'pv-1',
  companyId: 'comp-1',
  voucherNumber: 'PV-2026-0001',
  voucherDate: '2026-04-12',
  category: 'SUPPLIER_VENDOR',
  paidToLedgerId: 'led-vendor-1',
  paidToLedgerCode: '2100',
  paidToLedgerName: 'Apex Equipment Vendors',
  bankAccountId: 'bank-1',
  bankAccountName: 'HDFC Operating Bank',
  paymentFromLedgerId: 'led-bank-1',
  paymentFromLedgerCode: '1010',
  paymentFromLedgerName: 'HDFC Operating Bank',
  amount: '1000.0000',
  currency: 'INR',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-2001',
  narration: 'Vendor invoice settlement',
  supportsOutstandingBalance: true,
  status: 'DRAFT',
  createdByUserId: 'user-maker',
  createdByUserName: 'Maker Admin',
  createdAt: '2026-04-12T00:00:00.000Z',
  updatedAt: '2026-04-12T00:00:00.000Z',
};

const sampleQuotation: QuotationItem = {
  id: 'qt-1',
  companyId: 'comp-1',
  quotationNumber: 'QT-2026-0001',
  customerId: sampleCustomer.id,
  customerName: sampleCustomer.name,
  customerEmail: sampleCustomer.email,
  customerPhone: sampleCustomer.phone,
  customerAddress: null,
  customerTaxId: sampleCustomer.taxId,
  quotationDate: '2026-04-14',
  validUntilDate: '2026-05-14',
  status: 'DRAFT',
  currency: 'INR',
  subtotal: '2000.0000',
  discountTotal: '0.0000',
  taxTotal: '360.0000',
  total: '2360.0000',
  notes: 'Delivery within 7 working days',
  terms: '50% advance with PO',
  documentTitle: null,
  convertedToInvoiceId: null,
  createdAt: '2026-04-14T00:00:00.000Z',
  lines: [
    {
      id: 'qtl-1',
      lineNumber: 1,
      itemDescription: 'Broadcast Switcher Installation',
      quantity: '2',
      unitPrice: '1000.0000',
      discountAmount: '0.0000',
      taxRate: '18',
      taxAmount: '360.0000',
      lineTotal: '2360.0000',
    },
  ],
};

const sampleContraEntry: ContraEntryItem = {
  id: 'ce-1',
  companyId: 'comp-1',
  voucherNumber: 'CV-2026-0001',
  entryDate: '2026-04-15',
  contraType: 'CASH_TO_BANK',
  sourceLedgerId: 'led-cash-1',
  sourceLedgerName: 'Petty Cash',
  sourceLedgerCode: '1001',
  destinationLedgerId: 'led-bank-1',
  destinationLedgerName: 'HDFC Operating Bank',
  destinationLedgerCode: '1010',
  amount: '1500.0000',
  totalDebit: '1500.0000',
  totalCredit: '1500.0000',
  reference: 'DEP-4501',
  narration: 'Cash deposit into operating bank',
  status: 'POSTED',
  createdAt: '2026-04-15T00:00:00.000Z',
  lines: [
    {
      id: 'cel-1',
      ledgerId: 'led-bank-1',
      ledgerCode: '1010',
      ledgerName: 'HDFC Operating Bank',
      lineNumber: 1,
      debit: '1500.0000',
      credit: '0.0000',
      description: 'Cash deposit',
    },
    {
      id: 'cel-2',
      ledgerId: 'led-cash-1',
      ledgerCode: '1001',
      ledgerName: 'Petty Cash',
      lineNumber: 2,
      debit: '0.0000',
      credit: '1500.0000',
      description: 'Cash deposit',
    },
  ],
};

const sampleJournalLedgers: AccountLedgerItem[] = [
  {
    id: 'led-rent-1',
    companyId: 'comp-1',
    groupId: 'grp-exp',
    groupName: 'Operating Expenses',
    rootType: 'EXPENSE',
    code: '5100',
    name: 'Office Rent Expense',
    currency: 'INR',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'led-bank-1',
    companyId: 'comp-1',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    code: '1010',
    name: 'HDFC Operating Bank',
    currency: 'INR',
    isActive: true,
    openingBalance: '10000.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const sampleJournalEntry: JournalEntryItem = {
  id: 'jv-1',
  companyId: 'comp-1',
  voucherNumber: 'JV-2026-0010',
  entryDate: '2026-04-16',
  narration: 'Monthly office rent accrual',
  reference: 'RENT-APR',
  status: 'POSTED',
  totalDebit: '2500.0000',
  totalCredit: '2500.0000',
  sourceModule: 'MANUAL',
  createdAt: '2026-04-16T00:00:00.000Z',
  lines: [
    {
      id: 'jvl-1',
      ledgerId: 'led-rent-1',
      ledgerCode: '5100',
      ledgerName: 'Office Rent Expense',
      lineNumber: 1,
      debit: '2500.0000',
      credit: '0.0000',
      description: 'April rent',
    },
    {
      id: 'jvl-2',
      ledgerId: 'led-bank-1',
      ledgerCode: '1010',
      ledgerName: 'HDFC Operating Bank',
      lineNumber: 2,
      debit: '0.0000',
      credit: '2500.0000',
      description: 'Bank payment',
    },
  ],
};

function selectComboboxOption(combo: HTMLElement, textMatch: string | RegExp): void {
  if (combo.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(combo);
  }
  const lb = document.getElementById(combo.getAttribute('aria-controls') || '');
  if (!lb) throw new Error(`Listbox not open for combobox ${combo.id}`);
  const opt = within(lb)
    .getAllByRole('option')
    .find((o) =>
      typeof textMatch === 'string'
        ? (o.textContent || '').includes(textMatch)
        : textMatch.test(o.textContent || '')
    );
  if (!opt) throw new Error(`Combobox option matching ${String(textMatch)} not found`);
  fireEvent.click(opt);
}

describe('Shared Tally-Style Five-Voucher Integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getReceipts.mockResolvedValue([existingReceipt]);
    apiMocks.getReceipt.mockResolvedValue(existingReceipt);
    apiMocks.getReceiptEligibleLedgers.mockResolvedValue({ ledgers: eligibleReceivingLedgers });
    apiMocks.getCustomers.mockResolvedValue([sampleCustomer]);
    apiMocks.getInvoices.mockResolvedValue([openInvoice]);
    apiMocks.getCompanyBankAccounts.mockResolvedValue([sampleBankAccount]);
    apiMocks.getPaymentVouchers.mockResolvedValue([draftPaymentVoucher]);
    apiMocks.getPaymentVoucher.mockResolvedValue(draftPaymentVoucher);
    apiMocks.getPaymentVoucherEligibleLedgers.mockImplementation((cat: string) =>
      Promise.resolve(cat === 'SUPPLIER_VENDOR' ? supplierEligibleResponse : salaryEligibleResponse)
    );
    apiMocks.getQuotations.mockResolvedValue([sampleQuotation]);
    apiMocks.getQuotation.mockResolvedValue(sampleQuotation);
    apiMocks.getContraEntries.mockResolvedValue([sampleContraEntry]);
    apiMocks.getContraEntry.mockResolvedValue(sampleContraEntry);
    apiMocks.getContraEligibleLedgers.mockResolvedValue({ ledgers: eligibleReceivingLedgers });
    apiMocks.getJournals.mockResolvedValue([sampleJournalEntry]);
    apiMocks.getJournal.mockResolvedValue(sampleJournalEntry);
    apiMocks.getAccountLedgers.mockResolvedValue(sampleJournalLedgers);
    apiMocks.getPrintSettings.mockResolvedValue({
      settings: createDefaultPrintSettings(),
      bankDetails: null,
    });
    apiMocks.getBrandingAssets.mockResolvedValue([]);
    apiMocks.getCompanySettingsChangeRequests.mockResolvedValue([]);
    apiMocks.getRolePermissions.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
  });

  it('renders ReceiptsPage inside the shared TallyVoucherEntryModal with accurate allocation, on-account, live Dr/Cr preview, and InlineCustomerModal outside the form', async () => {
    render(<ReceiptsPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('REC-2026-0001')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Receipt Vouchers/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));

    const modal = screen.getByTestId('tally-voucher-entry-modal');
    expect(modal.getAttribute('data-voucher-mode')).toBe('RECEIPT');
    expect(screen.getByText('New Receipt Voucher')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-date-area')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-account-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-particulars')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-drcr-preview')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-narration')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-footer')).toBeTruthy();

    // Existing input IDs preserved
    const customerSelect = document.getElementById('receipt-customer-select') as HTMLInputElement;
    const dateInput = document.getElementById('receipt-date-input') as HTMLInputElement;
    const amountInput = document.getElementById('receipt-amount-input') as HTMLInputElement;
    expect(customerSelect).toBeTruthy();
    expect(dateInput).toBeTruthy();
    expect(amountInput).toBeTruthy();

    // Select customer and enter amount higher than open invoice (600) -> 600 allocated, 400 on account
    selectComboboxOption(customerSelect, sampleCustomer.name);
    expect(await screen.findByText('INV-2026-0001')).toBeTruthy();

    fireEvent.change(amountInput, { target: { value: '1000' } });
    fireEvent.click(screen.getByRole('button', { name: /Pay Full/i }));

    const preview = screen.getByTestId('tally-voucher-drcr-preview');
    expect(preview.textContent).toContain('[1010] HDFC Operating Bank');
    expect(preview.textContent).toContain('Accounts Receivable — Trade (Acme Broadcasting Ltd)');
    expect(preview.textContent).toContain('600.00');
    expect(preview.textContent).toContain('400.00');
    expect(preview.textContent).toContain('1,000.00');
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();

    // Verify InlineCustomerModal remains OUTSIDE the shared modal's HTML <form>
    const receiptForm = modal.querySelector('form');
    expect(receiptForm).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const inlineDialog = screen.getByRole('dialog', { name: /New Customer/i });
    expect(inlineDialog.closest('form')).toBeNull();
    expect(receiptForm!.contains(inlineDialog)).toBe(false);
  });

  it('retains stable rct-* client idempotency key across transient retries inside TallyVoucherEntryModal', async () => {
    apiMocks.createReceipt
      .mockRejectedValueOnce(new ApiError('Transient timeout', 503, 'TIMEOUT'))
      .mockResolvedValueOnce({
        ...existingReceipt,
        id: 'rct-retry-1',
        receiptNumber: 'REC-2026-0002',
      });

    render(<ReceiptsPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('REC-2026-0001')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));
    selectComboboxOption(document.getElementById('receipt-customer-select')!, sampleCustomer.name);
    fireEvent.change(document.getElementById('receipt-amount-input')!, {
      target: { value: '500' },
    });

    const form = screen.getByTestId('tally-voucher-entry-modal').querySelector('form')!;
    fireEvent.submit(form);
    expect(await screen.findByText('Transient timeout')).toBeTruthy();

    fireEvent.submit(form);
    await waitFor(() => {
      expect(apiMocks.createReceipt).toHaveBeenCalledTimes(2);
    });

    const firstKey = apiMocks.createReceipt.mock.calls[0][0].idempotencyKey;
    const secondKey = apiMocks.createReceipt.mock.calls[1][0].idempotencyKey;
    expect(firstKey.startsWith('rct-')).toBe(true);
    expect(secondKey).toBe(firstKey);
  });

  it('renders PaymentVouchersPage inside the same TallyVoucherEntryModal with two-line and three-line Dr/Cr preview and preserves all #pv-* IDs and pv-* data-testids', async () => {
    render(<PaymentVouchersPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('PV-2026-0001')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));

    const modal = screen.getByTestId('tally-voucher-entry-modal');
    expect(modal.getAttribute('data-voucher-mode')).toBe('PAYMENT');
    expect(screen.getByTestId('tally-voucher-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-date-area')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-account-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-particulars')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-drcr-preview')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-narration')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-footer')).toBeTruthy();

    // Verify all core #pv-* IDs exist
    for (const id of [
      'pv-category',
      'pv-date',
      'pv-paid-to-ledger',
      'pv-amount',
      'pv-method',
      'pv-bank-account',
      'pv-reference',
      'pv-narration',
    ]) {
      expect(document.getElementById(id), `Expected #${id} to exist`).toBeTruthy();
    }

    // 1) Continuous employee ledger & pooled salary warning data-testids preserved
    const paidToCombo = document.getElementById('pv-paid-to-ledger') as HTMLInputElement;
    await waitFor(() => {
      expect(apiMocks.getPaymentVoucherEligibleLedgers).toHaveBeenCalledWith('SALARY_EMPLOYEE');
      expect(paidToCombo.disabled).toBe(false);
    });
    selectComboboxOption(paidToCombo, 'Asha Rao');
    fireEvent.change(document.getElementById('pv-amount')!, {
      target: { value: '6000' },
    });
    expect(screen.getByTestId('pv-outstanding-panel')).toBeTruthy();
    expect(screen.getByTestId('pv-continuous-settlement-panel')).toBeTruthy();

    selectComboboxOption(paidToCombo, 'Payroll Payable Control');
    expect(screen.getByTestId('pv-pooled-salary-warning')).toBeTruthy();

    // 2) Switch to SUPPLIER_VENDOR -> test 2-line preview (within payable) and 3-line preview (excess + advance)
    fireEvent.change(document.getElementById('pv-category')!, {
      target: { value: 'SUPPLIER_VENDOR' },
    });
    await waitFor(() => {
      expect(apiMocks.getPaymentVoucherEligibleLedgers).toHaveBeenCalledWith('SUPPLIER_VENDOR');
      expect(paidToCombo.disabled).toBe(false);
    });

    selectComboboxOption(paidToCombo, 'Apex Equipment Vendors');
    expect(screen.getByTestId('pv-reserved-claim-notice')).toBeTruthy();

    // Two-line entry (amount 800 <= 1000 outstanding)
    fireEvent.change(document.getElementById('pv-amount')!, { target: { value: '800' } });
    const preview = screen.getByTestId('tally-voucher-drcr-preview');
    expect(within(preview).getAllByTestId('tally-preview-line-dr')).toHaveLength(1);
    expect(within(preview).getAllByTestId('tally-preview-line-cr')).toHaveLength(1);
    expect(preview.textContent).toContain('[2100] Apex Equipment Vendors');
    expect(preview.textContent).toContain('[1010] HDFC Operating Bank');

    // Three-line entry (amount 1400 > 1000 outstanding -> 1000 settlement + 400 advance)
    fireEvent.change(document.getElementById('pv-amount')!, { target: { value: '1400' } });
    expect(screen.getByTestId('pv-excess-panel')).toBeTruthy();
    const advanceSelect = document.getElementById('pv-advance-ledger') as HTMLInputElement;
    expect(advanceSelect).toBeTruthy();
    selectComboboxOption(advanceSelect, 'Supplier Advances');

    expect(within(preview).getAllByTestId('tally-preview-line-dr')).toHaveLength(2);
    expect(within(preview).getAllByTestId('tally-preview-line-cr')).toHaveLength(1);
    expect(preview.textContent).toContain('[1310] Supplier Advances');
    expect(preview.textContent).toContain('1,000.00');
    expect(preview.textContent).toContain('400.00');
    expect(preview.textContent).toContain('1,400.00');

    // Informational preview must not call create/post endpoints
    expect(apiMocks.createPaymentVoucher).not.toHaveBeenCalled();
    expect(apiMocks.postPaymentVoucher).not.toHaveBeenCalled();
  });

  it('preserves Payment Voucher maker-checker four-eyes controls and existing Print Preview integration without mutating Print Settings', async () => {
    const { rerender } = render(
      <PaymentVouchersPage currentUser={adminMakerUser} companyProfile={companyProfile} />
    );
    expect(await screen.findByText('PV-2026-0001')).toBeTruthy();

    // Maker cannot self-approve
    const makerApproveBtn = screen.getByTitle(
      /Four-eyes control: You cannot approve your own voucher/i
    ) as HTMLButtonElement;
    expect(makerApproveBtn.disabled).toBe(true);

    // Checker can approve
    rerender(<PaymentVouchersPage currentUser={adminCheckerUser} companyProfile={companyProfile} />);
    await waitFor(() => {
      const checkerApproveBtn = screen.getByTitle('Approve Payment Voucher') as HTMLButtonElement;
      expect(checkerApproveBtn.disabled).toBe(false);
    });

    // Payment Voucher print preview uses existing PrintableDocumentView without calling updatePrintSettings
    fireEvent.click(screen.getByTitle('Print / Export Payment Voucher'));
    const pvPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(pvPrintView.getAttribute('data-doc-type')).toBe('PAYMENT_VOUCHER');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Close Print View/i }));
    cleanup();

    // Receipt Voucher print preview uses existing PrintableDocumentView without calling updatePrintSettings
    render(<ReceiptsPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('REC-2026-0001')).toBeTruthy();
    fireEvent.click(screen.getByTitle('View / Print Voucher'));
    const receiptPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(receiptPrintView.getAttribute('data-doc-type')).toBe('RECEIPT');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
  });

  it('displays Receipt Vouchers in Sidebar, Dashboard, Permission Matrix, and Document Print Settings RECEIPT tab while keeping internal keys intact', async () => {
    const onTabChange = vi.fn();
    render(
      <Sidebar
        currentTab="receipts"
        onTabChange={onTabChange}
        currentUser={adminMakerUser}
        companyProfile={companyProfile}
        isSetupRequired={false}
      />
    );
    const receiptNavBtn = screen.getByRole('button', { name: 'Receipt Vouchers' });
    expect(receiptNavBtn).toBeTruthy();
    fireEvent.click(receiptNavBtn);
    expect(onTabChange).toHaveBeenCalledWith('receipts');
    cleanup();

    const onNavigate = vi.fn();
    render(
      <DashboardPage
        setupStatus={{
          isSetupRequired: false,
          hasCompany: true,
          hasSuperAdmin: true,
          databaseConnected: true,
        }}
        readiness={{
          status: 'connected',
          database: 'PostgreSQL',
        }}
        currentUser={adminMakerUser}
        onNavigate={onNavigate}
      />
    );
    const dashboardCardTitle = screen.getByText('Receipt Vouchers');
    expect(dashboardCardTitle).toBeTruthy();
    fireEvent.click(dashboardCardTitle);
    expect(onNavigate).toHaveBeenCalledWith('receipts');
    cleanup();

    render(<PermissionMatrixPage currentUser={adminMakerUser} />);
    expect(await screen.findByText('Receipt Vouchers')).toBeTruthy();
    cleanup();

    render(
      <DocumentPrintSettingsSection
        companyProfile={companyProfile}
        currentUser={{ ...adminMakerUser, role: 'SUPER_ADMIN' }}
      />
    );
    expect(await screen.findByRole('button', { name: 'Receipt Vouchers' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Customer Receipts' })).toBeNull();
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
  });

  it('renders QuotationsPage inside the shared TallyVoucherEntryModal as strictly non-accounting (no Dr/Cr preview) and preserves draft preview & print settings', async () => {
    render(<QuotationsPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('QT-2026-0001')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /New Quotation/i }));

    const modal = screen.getByTestId('tally-voucher-entry-modal');
    expect(modal.getAttribute('data-voucher-mode')).toBe('QUOTATION');
    expect(screen.getByText('Create Sales Quotation')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-date-area')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-account-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-particulars')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-summary')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-narration')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-footer')).toBeTruthy();

    // Quotation MUST remain strictly non-accounting: zero Dr/Cr preview
    expect(screen.queryByTestId('tally-voucher-drcr-preview')).toBeNull();
    const summary = screen.getByTestId('tally-voucher-summary');
    expect(summary.textContent).toContain('Non-Accounting Document');

    // Fill commercial fields & verify totals update without triggering accounting APIs
    fireEvent.change(screen.getByPlaceholderText('Customer / Business Name'), {
      target: { value: 'Acme Broadcasting Ltd' },
    });
    fireEvent.change(screen.getByPlaceholderText('Service or product description'), {
      target: { value: 'Studio Audio Console' },
    });
    const numberInputs = within(screen.getByTestId('tally-voucher-particulars')).getAllByRole('spinbutton');
    // Line 1 inputs: Qty, Unit Price, Discount, Tax %
    fireEvent.change(numberInputs[0], { target: { value: '2' } });
    fireEvent.change(numberInputs[1], { target: { value: '1500' } });
    fireEvent.change(numberInputs[3], { target: { value: '10' } });

    expect(summary.textContent).toContain('3,000.00');
    expect(summary.textContent).toContain('3,300.00');
    expect(apiMocks.createQuotation).not.toHaveBeenCalled();
    expect(apiMocks.createJournal).not.toHaveBeenCalled();

    // Left-side Draft Preview opens PrintableDocumentView without mutating Print Settings
    fireEvent.click(
      within(screen.getByTestId('tally-voucher-footer')).getByRole('button', { name: /^Preview$/i })
    );
    const draftPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(draftPrintView.getAttribute('data-doc-type')).toBe('QUOTATION');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Close Print View/i }));
    fireEvent.click(
      within(screen.getByTestId('tally-voucher-footer')).getByRole('button', { name: /^Cancel$/i })
    );

    // Existing row Print Preview uses PrintableDocumentView without mutating Print Settings
    fireEvent.click(screen.getByTitle('View, Print & Export'));
    const rowPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(rowPrintView.getAttribute('data-doc-type')).toBe('QUOTATION');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
  });

  it('renders ContraEntriesPage inside the shared TallyVoucherEntryModal with live Dr/Cr preview, approval gating, and print preview integration', async () => {
    const makerNoApproveUser: AuthUser = {
      ...adminMakerUser,
      role: 'ADMIN',
      effectivePermissions: {
        ACCOUNTING: { VIEW: true, CREATE: true, APPROVE: false },
      },
    };

    const { rerender } = render(
      <ContraEntriesPage currentUser={makerNoApproveUser} companyProfile={companyProfile} />
    );
    expect(await screen.findByText('CV-2026-0001')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /New Contra Entry/i }));

    const modal = screen.getByTestId('tally-voucher-entry-modal');
    expect(modal.getAttribute('data-voucher-mode')).toBe('CONTRA');
    expect(screen.getByTestId('tally-voucher-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-date-area')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-account-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-particulars')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-drcr-preview')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-narration')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-footer')).toBeTruthy();

    // Without ACCOUNTING:APPROVE, Post Immediately must be hidden
    expect(screen.getByRole('button', { name: /Save as Draft/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Post Immediately/i })).toBeNull();

    // Source (combobox[0]) = Petty Cash (CR), Destination (combobox[1]) = HDFC Operating Bank (DR)
    const selects = within(modal).getAllByRole('combobox');
    selectComboboxOption(selects[0], 'Petty Cash');
    selectComboboxOption(selects[1], 'HDFC Operating Bank');
    fireEvent.change(within(modal).getByPlaceholderText('0.00'), { target: { value: '2500' } });

    const preview = screen.getByTestId('tally-voucher-drcr-preview');
    expect(within(preview).getAllByTestId('tally-preview-line-dr')).toHaveLength(1);
    expect(within(preview).getAllByTestId('tally-preview-line-cr')).toHaveLength(1);
    expect(preview.textContent).toContain('[1010] HDFC Operating Bank');
    expect(preview.textContent).toContain('[1001] Petty Cash');
    expect(preview.textContent).toContain('2,500.00');
    expect(apiMocks.createContraEntry).not.toHaveBeenCalled();

    // With ACCOUNTING:APPROVE, Post Immediately is shown
    rerender(<ContraEntriesPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(screen.getByRole('button', { name: /Post Immediately/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));

    // Existing row Print Preview uses PrintableDocumentView without mutating Print Settings
    fireEvent.click(screen.getByTitle('Print Contra Voucher'));
    const contraPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(contraPrintView.getAttribute('data-doc-type')).toBe('CONTRA');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
  });

  it('renders JournalEntriesPage inside the shared TallyVoucherEntryModal with live multi-line Dr/Cr preview, balance checks, approval gating, and print preview', async () => {
    const makerNoApproveUser: AuthUser = {
      ...adminMakerUser,
      role: 'ADMIN',
      effectivePermissions: {
        ACCOUNTING: { VIEW: true, CREATE: true, APPROVE: false },
      },
    };

    const { rerender } = render(
      <JournalEntriesPage currentUser={makerNoApproveUser} companyProfile={companyProfile} />
    );
    expect(await screen.findByText('JV-2026-0010')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /New Journal Voucher/i }));

    const modal = screen.getByTestId('tally-voucher-entry-modal');
    expect(modal.getAttribute('data-voucher-mode')).toBe('JOURNAL');
    expect(screen.getByTestId('tally-voucher-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-date-area')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-account-header')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-particulars')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-drcr-preview')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-narration')).toBeTruthy();
    expect(screen.getByTestId('tally-voucher-footer')).toBeTruthy();

    // Without ACCOUNTING:APPROVE, Save & Post Immediately must be hidden
    expect(screen.getByRole('button', { name: /Save as Draft Voucher/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save & Post Immediately/i })).toBeNull();

    // Populate two balanced lines
    const particulars = screen.getByTestId('tally-voucher-particulars');
    const ledgerSelects = within(particulars).getAllByRole('combobox');
    const amountInputs = within(particulars).getAllByPlaceholderText('0.0000');

    selectComboboxOption(ledgerSelects[0], 'Office Rent Expense');
    fireEvent.change(amountInputs[0], { target: { value: '1200' } }); // Line 1 Debit
    selectComboboxOption(ledgerSelects[1], 'HDFC Operating Bank');
    fireEvent.change(amountInputs[3], { target: { value: '1200' } }); // Line 2 Credit

    const preview = screen.getByTestId('tally-voucher-drcr-preview');
    expect(within(preview).getAllByTestId('tally-preview-line-dr')).toHaveLength(1);
    expect(within(preview).getAllByTestId('tally-preview-line-cr')).toHaveLength(1);
    expect(preview.textContent).toContain('[5100] Office Rent Expense');
    expect(preview.textContent).toContain('[1010] HDFC Operating Bank');
    expect(preview.textContent).toContain('1,200.00');
    expect(preview.textContent).toContain('Balanced');
    expect(apiMocks.createJournal).not.toHaveBeenCalled();

    // With ACCOUNTING:APPROVE, Save & Post Immediately is visible
    rerender(<JournalEntriesPage currentUser={adminMakerUser} companyProfile={companyProfile} />);
    expect(screen.getByRole('button', { name: /Save & Post Immediately/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));

    // Existing row Print Preview uses PrintableDocumentView without mutating Print Settings
    fireEvent.click(screen.getByTitle('Print Journal Voucher'));
    const journalPrintView = await screen.findByTestId('mock-printable-document-view');
    expect(journalPrintView.getAttribute('data-doc-type')).toBe('JOURNAL');
    expect(apiMocks.updatePrintSettings).not.toHaveBeenCalled();
  });
});

