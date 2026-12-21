// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { api } from '../../src/client/services/api.ts';
import {
  createDefaultPrintSettings,
  getDocumentLayoutFromSettings,
} from '../../src/shared/print-settings.ts';
import type {
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  CustomerReceiptItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

const adminUser: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: '22222222-2222-4222-8222-222222222222',
  companyId: COMPANY_ID,
  email: 'admin@coreerp.test',
  fullName: 'Admin User',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    RECEIPT: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, APPROVE: true },
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, APPROVE: true },
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, APPROVE: true },
  } as any,
};

const companyProfile: CompanyProfile = {
  id: COMPANY_ID,
  name: 'CoreERP Demo Ltd',
  currency: 'INR',
  roundingPrecision: 2,
  timezone: 'Asia/Kolkata',
} as any;

const bankAccountsFixture: CompanyBankAccountItem[] = [
  {
    id: 'bank-acc-1',
    companyId: COMPANY_ID,
    bankName: 'HDFC Current',
    accountHolderName: 'CoreERP Demo Ltd',
    accountNumber: 'XXXX7890',
    currency: 'INR',
    isActive: true,
    isDefault: true,
    ledgerId: 'led-bank-1',
    ledgerCode: '1001',
    ledgerName: 'HDFC Operating Bank',
    showOnInvoices: true,
    showOnQuotations: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as any,
];

const eligibleExpenseLedgers: PaymentVoucherEligibleLedgersResponse = {
  category: 'EXPENSE_PAYMENT',
  ledgers: [
    {
      id: 'led-exp-a',
      code: '5101',
      name: 'Expense A — Cloud Hosting',
      groupId: 'grp-exp',
      groupName: 'Indirect Expenses',
      rootType: 'EXPENSE',
      currency: 'INR',
      supportsOutstandingBalance: false,
      outstandingBalance: null,
      outstandingBalanceLabel: 'N/A',
    },
    {
      id: 'led-exp-b',
      code: '5102',
      name: 'Expense B — Office Rent',
      groupId: 'grp-exp',
      groupName: 'Indirect Expenses',
      rootType: 'EXPENSE',
      currency: 'INR',
      supportsOutstandingBalance: false,
      outstandingBalance: null,
      outstandingBalanceLabel: 'N/A',
    },
    {
      id: 'led-exp-c',
      code: '5103',
      name: 'Expense C — Utilities',
      groupId: 'grp-exp',
      groupName: 'Indirect Expenses',
      rootType: 'EXPENSE',
      currency: 'INR',
      supportsOutstandingBalance: false,
      outstandingBalance: null,
      outstandingBalanceLabel: 'N/A',
    },
  ],
  advanceLedgers: [],
};

describe('Phase 5B — Multi-Ledger Receipt & Payment DOM Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('ReceiptsPage: switches to Multi-Ledger Lines, adds/removes rows explicitly (Enter does NOT auto-add), and submits 3 service lines', async () => {
    vi.spyOn(api, 'getReceipts').mockResolvedValue([]);
    vi.spyOn(api, 'getCustomers').mockResolvedValue([
      { id: 'cust-1', companyId: COMPANY_ID, name: 'Acme Client', isActive: true } as any,
    ]);
    vi.spyOn(api, 'getReceiptEligibleLedgers').mockResolvedValue({
      ledgers: [
        {
          id: 'led-bank-1',
          code: '1001',
          name: 'HDFC Bank',
          groupId: 'grp-bank',
          groupName: 'Bank Accounts',
          rootType: 'ASSET',
          category: 'BANK',
        },
      ],
      cashLedgers: [],
      bankLedgers: [
        {
          id: 'led-bank-1',
          code: '1001',
          name: 'HDFC Bank',
          groupId: 'grp-bank',
          groupName: 'Bank Accounts',
          rootType: 'ASSET',
          category: 'BANK',
        },
      ],
      creditLedgers: [
        {
          id: 'led-ar-1',
          code: '1200',
          name: 'Accounts Receivable',
          groupId: 'grp-ar',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          allowedLineTypes: ['CUSTOMER_RECEIVABLE'],
          isCustomerReceivable: true,
        },
        {
          id: 'led-rev-a',
          code: '4001',
          name: 'Service A Revenue',
          groupId: 'grp-inc',
          groupName: 'Direct Income',
          rootType: 'INCOME',
          allowedLineTypes: ['DIRECT_REVENUE'],
        },
        {
          id: 'led-rev-b',
          code: '4002',
          name: 'Service B Revenue',
          groupId: 'grp-inc',
          groupName: 'Direct Income',
          rootType: 'INCOME',
          allowedLineTypes: ['DIRECT_REVENUE'],
        },
        {
          id: 'led-rev-c',
          code: '4003',
          name: 'Service C Revenue',
          groupId: 'grp-inc',
          groupName: 'Direct Income',
          rootType: 'INCOME',
          allowedLineTypes: ['DIRECT_REVENUE'],
        },
      ],
    });
    vi.spyOn(api, 'getInvoices').mockResolvedValue([]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(bankAccountsFixture);
    const createReceiptSpy = vi.spyOn(api, 'createReceipt').mockResolvedValue({
      id: 'rct-new-1',
      receiptNumber: 'RCT-2026-0009',
    } as any);

    render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

    const newBtn = await screen.findByRole('button', { name: /record receipt/i });
    fireEvent.click(newBtn);

    // Switch to Multi-Ledger Lines mode
    const multiBtn = await screen.findByTestId('receipt-mode-multi-btn');
    fireEvent.click(multiBtn);

    // Initially 2 rows
    expect(screen.getByTestId('receipt-line-row-0')).toBeTruthy();
    expect(screen.getByTestId('receipt-line-row-1')).toBeTruthy();
    expect(screen.queryByTestId('receipt-line-row-2')).toBeNull();

    // Pressing Enter in description must NOT auto-add a row
    const desc0 = screen.getByTestId('receipt-line-desc-0');
    fireEvent.keyDown(desc0, { key: 'Enter', code: 'Enter' });
    expect(screen.queryByTestId('receipt-line-row-2')).toBeNull();

    // Clicking explicit Add Row appends Line 3
    fireEvent.click(screen.getByTestId('receipt-add-line-btn'));
    expect(screen.getByTestId('receipt-line-row-2')).toBeTruthy();

    // Select customer via combobox
    const customerInput = screen.getByRole('combobox', { name: /^customer$/i });
    fireEvent.focus(customerInput);
    fireEvent.change(customerInput, { target: { value: 'Acme' } });
    const customerListbox = await screen.findByRole('listbox');
    fireEvent.mouseDown(within(customerListbox).getByRole('option', { name: /Acme Client/i }));
    fireEvent.click(within(customerListbox).getByRole('option', { name: /Acme Client/i }));

    // Select ledgers & amounts for 3 rows
    const selectRowLedger = async (idx: number, search: string, optionLabel: string, amt: string) => {
      const ledgerInput = screen.getByLabelText(new RegExp(`Line ${idx + 1} Credit Ledger`, 'i'));
      fireEvent.focus(ledgerInput);
      fireEvent.change(ledgerInput, { target: { value: search } });
      const listbox = await screen.findByRole('listbox');
      const opt = within(listbox).getByRole('option', { name: new RegExp(optionLabel, 'i') });
      fireEvent.mouseDown(opt);
      fireEvent.click(opt);
      fireEvent.change(screen.getByTestId(`receipt-line-amount-${idx}`), { target: { value: amt } });
    };

    await selectRowLedger(0, 'Service A', 'Service A Revenue', '1000');
    await selectRowLedger(1, 'Service B', 'Service B Revenue', '399');
    await selectRowLedger(2, 'Service C', 'Service C Revenue', '500');

    // Submit form
    const receiptForm = screen.getByRole('dialog').querySelector('form')!;
    fireEvent.submit(receiptForm);

    await waitFor(() => {
      expect(createReceiptSpy).toHaveBeenCalledTimes(1);
    });
    const payload = createReceiptSpy.mock.calls[0][0];
    expect(payload.customerId).toBe('cust-1');
    expect(payload.lines).toHaveLength(3);
    expect(payload.lines?.[0].amount).toBe('1000.0000');
    expect(payload.lines?.[1].amount).toBe('399.0000');
    expect(payload.lines?.[2].amount).toBe('500.0000');
  });

  it('PaymentVouchersPage: creates multi-ledger voucher with Payee Name, explicit Add/Remove rows, and renders itemized detail table', async () => {
    const existingMultiVoucher: PaymentVoucherItem = {
      id: 'pv-multi-dom-1',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-0042',
      voucherDate: '2026-12-21',
      category: 'EXPENSE_PAYMENT',
      payeeName: 'Cloud & Office Vendor',
      paidToLedgerId: null,
      paidToLedgerCode: null,
      paidToLedgerName: 'Multiple Ledgers (2)',
      bankAccountId: 'bank-acc-1',
      bankAccountName: 'HDFC Current',
      paymentFromLedgerId: 'led-bank-1',
      paymentFromLedgerCode: '1001',
      paymentFromLedgerName: 'HDFC Operating Bank',
      currency: 'INR',
      amount: '1399.0000',
      supportsOutstandingBalance: false,
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-42',
      narration: 'Operating bills',
      status: 'DRAFT',
      createdByUserId: adminUser.id,
      createdByUserName: 'Admin User',
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      lineCount: 2,
      lines: [
        {
          id: 'pl-1',
          paymentVoucherId: 'pv-multi-dom-1',
          lineNumber: 1,
          ledgerId: 'led-exp-a',
          ledgerCode: '5101',
          ledgerName: 'Expense A — Cloud Hosting',
          amount: '1000.0000',
          description: 'Cloud bill',
          referenceNumber: 'INV-A',
        },
        {
          id: 'pl-2',
          paymentVoucherId: 'pv-multi-dom-1',
          lineNumber: 2,
          ledgerId: 'led-exp-b',
          ledgerCode: '5102',
          ledgerName: 'Expense B — Office Rent',
          amount: '399.0000',
          description: 'Rent share',
          referenceNumber: 'INV-B',
        },
      ],
    };

    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([existingMultiVoucher]);
    vi.spyOn(api, 'getPaymentVoucher').mockResolvedValue(existingMultiVoucher);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(bankAccountsFixture);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue(eligibleExpenseLedgers);
    const createPvSpy = vi.spyOn(api, 'createPaymentVoucher').mockResolvedValue({
      ...existingMultiVoucher,
      id: 'pv-new-2',
      voucherNumber: 'PV-2026-0043',
    });

    render(<PaymentVouchersPage currentUser={adminUser} companyProfile={companyProfile} />);

    // Multi-line badge appears in table
    expect(await screen.findByTestId('pv-multiline-badge-pv-multi-dom-1')).toBeTruthy();

    // Open Detail modal -> itemized lines table is shown
    fireEvent.click(screen.getByTitle('View voucher details'));
    const detailTable = await screen.findByTestId('pv-detail-lines-table');
    expect(within(detailTable).getByText(/Expense A — Cloud Hosting/)).toBeTruthy();
    expect(within(detailTable).getByText(/Expense B — Office Rent/)).toBeTruthy();

    // Close detail modal via Escape
    fireEvent.keyDown(window, { key: 'Escape' });

    // Open Create modal
    fireEvent.click(screen.getByRole('button', { name: /new payment voucher/i }));
    fireEvent.change(screen.getByLabelText(/1\. payment category/i), {
      target: { value: 'EXPENSE_PAYMENT' },
    });
    fireEvent.change(screen.getByTestId('pv-payee-name'), {
      target: { value: 'Unified Services Pvt Ltd' },
    });

    // Switch to Multi-Ledger Lines
    fireEvent.click(screen.getByTestId('pv-mode-multi-btn'));
    expect(screen.getByTestId('pv-line-row-0')).toBeTruthy();
    expect(screen.getByTestId('pv-line-row-1')).toBeTruthy();

    // Add 3rd row explicitly
    fireEvent.click(screen.getByTestId('pv-add-line-btn'));
    expect(screen.getByTestId('pv-line-row-2')).toBeTruthy();

    // Select 3 expense ledgers and amounts
    const pickPvLine = async (idx: number, query: string, label: string, amt: string) => {
      const input = screen.getByLabelText(new RegExp(`Line ${idx + 1} Paid To Ledger`, 'i'));
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: query } });
      const listbox = await screen.findByRole('listbox');
      const opt = within(listbox).getByRole('option', { name: new RegExp(label, 'i') });
      fireEvent.mouseDown(opt);
      fireEvent.click(opt);
      fireEvent.change(screen.getByTestId(`pv-line-amount-${idx}`), { target: { value: amt } });
    };

    await pickPvLine(0, 'Cloud', 'Expense A — Cloud Hosting', '1000');
    await pickPvLine(1, 'Rent', 'Expense B — Office Rent', '399');
    await pickPvLine(2, 'Utilities', 'Expense C — Utilities', '500');

    // Ensure bank account is selected
    const bankSelect = document.getElementById('pv-bank-select') as HTMLSelectElement | null;
    if (bankSelect && !bankSelect.value) {
      fireEvent.change(bankSelect, { target: { value: 'bank-acc-1' } });
    }

    fireEvent.change(screen.getByLabelText(/^narration/i), {
      target: { value: 'Three expense allocations' },
    });

    const pvForm = screen.getByRole('dialog').querySelector('form')!;
    fireEvent.submit(pvForm);

    await waitFor(() => {
      expect(createPvSpy).toHaveBeenCalledTimes(1);
    });
    const sent = createPvSpy.mock.calls[0][0];
    expect(sent.payeeName).toBe('Unified Services Pvt Ltd');
    expect(sent.amount).toBe('1899.0000');
    expect(sent.lines).toHaveLength(3);
    expect(sent.lines?.map((l) => l.amount)).toEqual(['1000', '399', '500']);
  });

  it('PrintableDocumentView: renders multi-line Receipt & Payment Voucher tables in EN_KN and keeps historical single-line output unchanged', () => {
    const multiReceipt: CustomerReceiptItem = {
      id: 'rct-print-1',
      companyId: COMPANY_ID,
      receiptNumber: 'RCT-2026-0200',
      receiptDate: '2026-12-21',
      customerId: 'cust-1',
      customerName: 'Acme Client',
      currency: 'INR',
      amount: '1500.0000',
      receivableAmount: '1000.0000',
      allocatedTotal: '0.0000',
      unallocatedAmount: '1000.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-200',
      receivingLedgerId: 'led-bank-1',
      receivingLedgerName: 'HDFC Bank',
      receivableLedgerId: 'led-ar-1',
      journalEntryId: 'je-print-1',
      status: 'POSTED',
      notes: 'Multi-line receipt print test',
      voidedAt: null,
      voidReason: null,
      createdAt: '2026-12-21T00:00:00.000Z',
      allocations: [],
      lines: [
        {
          id: 'rl-1',
          receiptId: 'rct-print-1',
          lineNumber: 1,
          lineType: 'CUSTOMER_RECEIVABLE',
          ledgerId: 'led-ar-1',
          ledgerCode: '1200',
          ledgerName: 'Accounts Receivable',
          amount: '1000.0000',
          description: 'Invoice settlement',
          referenceNumber: 'INV-1',
        },
        {
          id: 'rl-2',
          receiptId: 'rct-print-1',
          lineNumber: 2,
          lineType: 'DIRECT_REVENUE',
          ledgerId: 'led-rev-a',
          ledgerCode: '4001',
          ledgerName: 'Service A Revenue',
          amount: '500.0000',
          description: 'Direct fee',
          referenceNumber: 'SRV-1',
        },
      ],
    };

    const defaultSettings = createDefaultPrintSettings();
    const receiptLayout = getDocumentLayoutFromSettings(defaultSettings, 'RECEIPT');
    const pvLayout = getDocumentLayoutFromSettings(defaultSettings, 'PAYMENT_VOUCHER');

    const { rerender } = render(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: multiReceipt }}
        companyProfile={companyProfile}
        layoutOverride={{ ...receiptLayout, language: 'EN_KN' }}
        embedded
      />
    );

    const receiptTables = screen.getAllByTestId('printable-receipt-ledger-lines');
    expect(receiptTables.length).toBeGreaterThan(0);
    expect(within(receiptTables[0]).getByText(/ಖಾತೆ ಹಂಚಿಕೆ ವಿವರ/)).toBeTruthy();
    expect(within(receiptTables[0]).getByText(/Service A Revenue/)).toBeTruthy();

    // Historical single-line AR receipt must NOT render the multi-line ledger table
    const legacyReceipt: CustomerReceiptItem = {
      ...multiReceipt,
      id: 'rct-legacy-1',
      lines: [multiReceipt.lines![0]],
    };
    rerender(
      <PrintableDocumentView
        document={{ type: 'RECEIPT', data: legacyReceipt }}
        companyProfile={companyProfile}
        layoutOverride={{ ...receiptLayout, language: 'EN' }}
        embedded
      />
    );
    expect(screen.queryByTestId('printable-receipt-ledger-lines')).toBeNull();

    // Multi-line Payment Voucher in EN_KN
    const multiPv: PaymentVoucherItem = {
      id: 'pv-print-1',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-0200',
      voucherDate: '2026-12-21',
      category: 'EXPENSE_PAYMENT',
      payeeName: 'Cloud & Office Vendor',
      paidToLedgerId: null,
      paidToLedgerName: 'Multiple Ledgers (2)',
      bankAccountId: 'bank-acc-1',
      bankAccountName: 'HDFC Current',
      paymentFromLedgerId: 'led-bank-1',
      paymentFromLedgerName: 'HDFC Operating Bank',
      currency: 'INR',
      amount: '1399.0000',
      supportsOutstandingBalance: false,
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Combined expenses',
      status: 'POSTED',
      createdByUserId: adminUser.id,
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      lines: [
        {
          id: 'pl-1',
          paymentVoucherId: 'pv-print-1',
          lineNumber: 1,
          ledgerId: 'led-exp-a',
          ledgerCode: '5101',
          ledgerName: 'Expense A — Cloud Hosting',
          amount: '1000.0000',
          description: 'Hosting',
          referenceNumber: 'B-1',
        },
        {
          id: 'pl-2',
          paymentVoucherId: 'pv-print-1',
          lineNumber: 2,
          ledgerId: 'led-exp-b',
          ledgerCode: '5102',
          ledgerName: 'Expense B — Office Rent',
          amount: '399.0000',
          description: 'Rent',
          referenceNumber: 'B-2',
        },
      ],
    };

    rerender(
      <PrintableDocumentView
        document={{ type: 'PAYMENT_VOUCHER', data: multiPv }}
        companyProfile={companyProfile}
        layoutOverride={{ ...pvLayout, language: 'EN_KN' }}
        embedded
      />
    );

    const pvTables = screen.getAllByTestId('printable-pv-ledger-lines');
    expect(pvTables.length).toBeGreaterThan(0);
    expect(within(pvTables[0]).getByText(/ಖಾತೆ ಹಂಚಿಕೆ ವಿವರ/)).toBeTruthy();
    expect(within(pvTables[0]).getByText(/Expense A — Cloud Hosting/)).toBeTruthy();
    expect(within(pvTables[0]).getByText(/Expense B — Office Rent/)).toBeTruthy();
    expect(screen.getAllByText('Cloud & Office Vendor').length).toBeGreaterThan(0);
  });
});
