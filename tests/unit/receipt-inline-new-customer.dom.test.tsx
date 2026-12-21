// @vitest-environment happy-dom

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyProfile,
  CustomerItem,
  InvoiceItem,
} from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getReceipts: vi.fn(),
  getCustomers: vi.fn(),
  getLedgers: vi.fn(),
  getReceiptEligibleLedgers: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getInvoices: vi.fn(),
  createReceipt: vi.fn(),
  voidReceipt: vi.fn(),
  createCustomer: vi.fn(),
  checkCustomerDuplicates: vi.fn(),
  getQuotations: vi.fn(),
  createQuotation: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode: number;
    code: string;
    details?: unknown;
    constructor(message: string, statusCode = 500, code = 'API_ERROR', details?: unknown) {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
      this.details = details;
    }
  },
}));

import { ApiError } from '../../src/client/services/api.ts';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { QuotationsPage } from '../../src/client/pages/QuotationsPage.tsx';

const adminUser: AuthUser = {
  id: 'user-admin-1',
  userId: 'user-admin-1',
  companyId: 'comp-namma-1',
  email: 'admin@nammamedia.in',
  fullName: 'Finance Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const companyProfile: CompanyProfile = {
  id: 'comp-namma-1',
  code: 'NAMMA',
  name: 'Namma Media Pvt Ltd',
  legalName: 'Namma Media Pvt Ltd',
  email: 'accounts@nammamedia.in',
  phone: '+91 80 4123 9000',
  website: 'https://nammamedia.in',
  address: 'Indiranagar, Bengaluru',
  taxId: '29AABCN1234F1Z5',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const existingCustomer: CustomerItem = {
  id: 'cust-existing-1',
  companyId: 'comp-namma-1',
  code: 'CUST-0001',
  name: 'Existing Media Partner',
  customerType: 'BUSINESS',
  contactPerson: 'Ananya Rao',
  email: 'billing@existing.in',
  phone: '+91 98450 11111',
  address: 'MG Road, Bengaluru',
  taxId: '29ABCDE1234F1Z5',
  currency: 'INR',
  paymentTermsDays: 30,
  receivableLedgerId: 'ldr-ar-custom-1',
  receivableLedgerName: 'Accounts Receivable - Key Clients',
  isActive: true,
  createdAt: '2026-04-01T00:00:00.000Z',
};

const newlyCreatedCustomer: CustomerItem = {
  id: 'cust-new-2',
  companyId: 'comp-namma-1',
  code: 'CUST-0002',
  name: 'Kaveri Digital Films LLP',
  customerType: 'BUSINESS',
  contactPerson: 'Vikram Shetty',
  email: 'accounts@kaverifilms.in',
  phone: '+91 99001 22334',
  address: 'Residency Road, Bengaluru',
  taxId: '29AABCK1234F1Z2',
  currency: 'INR',
  paymentTermsDays: 15,
  receivableLedgerId: 'ldr-ar-custom-2',
  receivableLedgerName: 'Accounts Receivable - Media',
  isActive: true,
  createdAt: '2026-04-20T00:00:00.000Z',
};

const secondExistingCustomer: CustomerItem = {
  id: 'cust-existing-2',
  companyId: 'comp-namma-1',
  code: 'CUST-0003',
  name: 'Deccan Broadcast Network',
  customerType: 'BUSINESS',
  contactPerson: 'Meera Nair',
  email: 'ap@deccanbroadcast.in',
  phone: '+91 98450 22222',
  address: 'Lavelle Road, Bengaluru',
  taxId: '29AABCD1234F1Z9',
  currency: 'INR',
  paymentTermsDays: 45,
  receivableLedgerId: 'ldr-ar-custom-3',
  receivableLedgerName: 'Accounts Receivable - Broadcast',
  isActive: true,
  createdAt: '2026-04-02T00:00:00.000Z',
};

const newlyCreatedCustomerNullLedger: CustomerItem = {
  id: 'cust-new-null-ledger',
  companyId: 'comp-namma-1',
  code: 'CUST-0004',
  name: 'Malnad Acoustic Labs',
  customerType: 'BUSINESS',
  contactPerson: 'Rohan Hegde',
  email: 'billing@malnadlabs.in',
  phone: '+91 99002 33445',
  address: 'Jayanagar, Bengaluru',
  taxId: '29AABCM1234F1Z7',
  currency: 'INR',
  paymentTermsDays: 30,
  receivableLedgerId: null,
  receivableLedgerName: null,
  isActive: true,
  createdAt: '2026-04-21T00:00:00.000Z',
};

const bankLedger: AccountLedgerItem = {
  id: 'ldr-bank-1',
  companyId: 'comp-namma-1',
  code: '1010',
  name: 'HDFC Operating Bank Account',
  rootType: 'ASSET',
  groupId: 'grp-asset-1',
  groupName: 'Cash & Bank',
  currency: 'INR',
  isActive: true,
  openingBalance: '0.00',
  openingBalanceType: 'DEBIT',
  createdAt: '2026-04-01T00:00:00.000Z',
};

const cashLedger: AccountLedgerItem = {
  id: 'ldr-cash-2',
  companyId: 'comp-namma-1',
  code: '1020',
  name: 'Petty Cash Drawer',
  rootType: 'ASSET',
  groupId: 'grp-asset-1',
  groupName: 'Cash & Bank',
  currency: 'INR',
  isActive: true,
  openingBalance: '0.00',
  openingBalanceType: 'DEBIT',
  createdAt: '2026-04-01T00:00:00.000Z',
};

const existingCustomerInvoice: InvoiceItem = {
  id: 'inv-existing-1',
  companyId: 'comp-namma-1',
  invoiceNumber: 'INV-2026-0101',
  quotationId: null,
  customerId: existingCustomer.id,
  customerName: existingCustomer.name,
  customerEmail: existingCustomer.email,
  customerPhone: existingCustomer.phone,
  customerAddress: existingCustomer.address,
  customerTaxId: existingCustomer.taxId,
  invoiceDate: '2026-04-10',
  dueDate: '2026-05-10',
  status: 'ISSUED',
  currency: 'INR',
  subtotal: '10000.00',
  discountTotal: '0.00',
  taxTotal: '1800.00',
  total: '11800.00',
  amountPaid: '0.00',
  balanceDue: '11800.00',
  notes: null,
  terms: null,
  documentTitle: 'Tax Invoice',
  journalEntryId: 'je-1',
  journalVoucherNumber: 'JV-2026-0101',
  issuedAt: '2026-04-10T06:00:00.000Z',
  issuedByUserName: 'Finance Admin',
  voidedAt: null,
  voidedByUserName: null,
  voidReason: null,
  createdByUserName: 'Finance Admin',
  createdAt: '2026-04-10T06:00:00.000Z',
  lines: [],
};

const secondCustomerInvoice: InvoiceItem = {
  ...existingCustomerInvoice,
  id: 'inv-existing-2',
  invoiceNumber: 'INV-2026-0202',
  customerId: secondExistingCustomer.id,
  customerName: secondExistingCustomer.name,
  customerEmail: secondExistingCustomer.email,
  customerPhone: secondExistingCustomer.phone,
  customerAddress: secondExistingCustomer.address,
  customerTaxId: secondExistingCustomer.taxId,
  total: '5900.00',
  balanceDue: '5900.00',
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function openRecordReceiptModal() {
  render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

  await waitFor(() => {
    expect(apiMocks.getCustomers).toHaveBeenCalledWith({ isActive: true });
    expect(screen.queryByText(/Loading receipt vouchers/i)).toBeNull();
  });

  fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));
  expect(screen.getByText('New Receipt Voucher')).toBeTruthy();
}

function getComboboxOptionTexts(combo: HTMLElement): string[] {
  if (combo.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(combo);
  }
  const lb = document.getElementById(combo.getAttribute('aria-controls') || '');
  const texts = lb ? within(lb).queryAllByRole('option').map((o) => o.textContent || '') : [];
  fireEvent.keyDown(combo, { key: 'Escape' });
  return texts;
}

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

describe('Record Customer Receipt — Inline + New Customer Creation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getReceipts.mockResolvedValue([]);
    apiMocks.getCustomers.mockResolvedValue([existingCustomer, secondExistingCustomer]);
    apiMocks.getLedgers.mockResolvedValue([bankLedger, cashLedger]);
    apiMocks.getReceiptEligibleLedgers.mockResolvedValue({
      ledgers: [
        {
          id: bankLedger.id,
          code: bankLedger.code,
          name: bankLedger.name,
          groupId: bankLedger.groupId,
          groupName: bankLedger.groupName || 'Cash & Bank',
          rootType: 'ASSET',
          category: 'BANK',
          bankAccountId: 'cba-hdfc-1',
          bankName: 'HDFC Bank',
        },
        {
          id: cashLedger.id,
          code: cashLedger.code,
          name: cashLedger.name,
          groupId: cashLedger.groupId,
          groupName: cashLedger.groupName || 'Cash & Bank',
          rootType: 'ASSET',
          category: 'CASH',
        },
      ],
      cashLedgers: [
        {
          id: cashLedger.id,
          code: cashLedger.code,
          name: cashLedger.name,
          groupId: cashLedger.groupId,
          groupName: cashLedger.groupName || 'Cash & Bank',
          rootType: 'ASSET',
          category: 'CASH',
        },
      ],
      bankLedgers: [
        {
          id: bankLedger.id,
          code: bankLedger.code,
          name: bankLedger.name,
          groupId: bankLedger.groupId,
          groupName: bankLedger.groupName || 'Cash & Bank',
          rootType: 'ASSET',
          category: 'BANK',
          bankAccountId: 'cba-hdfc-1',
          bankName: 'HDFC Bank',
        },
      ],
    });
    apiMocks.getCompanyBankAccounts.mockResolvedValue([]);
    apiMocks.getInvoices.mockImplementation(async (params?: { customerId?: string }) => {
      if (params?.customerId === existingCustomer.id) {
        return [existingCustomerInvoice];
      }
      if (params?.customerId === secondExistingCustomer.id) {
        return [secondCustomerInvoice];
      }
      return [];
    });
    apiMocks.checkCustomerDuplicates.mockResolvedValue({ duplicates: [] });
    apiMocks.createCustomer.mockResolvedValue(newlyCreatedCustomer);
    apiMocks.createReceipt.mockResolvedValue({
      id: 'rct-1',
      receiptNumber: 'RCT-2026-0001',
      journalVoucherNumber: 'JV-2026-0999',
    });
    apiMocks.getQuotations.mockResolvedValue([]);
    apiMocks.createQuotation.mockResolvedValue({ id: 'qt-1', quotationNumber: 'QT-2026-0001' });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('shows the + New Customer button beside the Customer dropdown and preserves existing dropdown selection', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    const newCustomerBtn = screen.getByRole('button', { name: /New Customer/i });

    expect(customerSelect).toBeTruthy();
    expect(newCustomerBtn).toBeTruthy();
    expect(customerSelect.getAttribute('data-selected-value')).toBe('');

    // Selecting an existing customer via the combobox keeps existing invoice-loading behavior intact
    selectComboboxOption(customerSelect, existingCustomer.name);

    await waitFor(() => {
      expect(apiMocks.getInvoices).toHaveBeenCalledWith({ customerId: existingCustomer.id });
    });
    expect(screen.getByText('INV-2026-0101')).toBeTruthy();
  });

  it('opens the existing InlineCustomerModal when clicking + New Customer and displays validation errors before calling API', async () => {
    await openRecordReceiptModal();

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));

    const dialog = screen.getByRole('dialog', { name: /New Customer/i });
    expect(dialog).toBeTruthy();
    expect(
      within(dialog).getByText('Create a customer record without leaving your current document')
    ).toBeTruthy();

    // Submit empty required name + invalid email + invalid phone
    fireEvent.change(within(dialog).getByLabelText(/^Email$/i), {
      target: { value: 'not-a-valid-email' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Phone$/i), {
      target: { value: '123' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    expect(await within(dialog).findByText('Customer / Business name is required.')).toBeTruthy();
    expect(
      within(dialog).getByText('Please enter a valid email address (e.g. billing@company.com).')
    ).toBeTruthy();
    expect(
      within(dialog).getByText('Phone number must contain between 7 and 15 digits.')
    ).toBeTruthy();
    expect(apiMocks.createCustomer).not.toHaveBeenCalled();
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();
  });

  it('creates a customer, refreshes the list, auto-selects it, keeps the Receipt modal open, refreshes Outstanding Invoices, and never auto-creates a receipt or journal entry', async () => {
    await openRecordReceiptModal();

    // Pre-select existing customer so we can verify Outstanding Invoices refreshes away from existingCustomer's invoice
    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    selectComboboxOption(customerSelect, existingCustomer.name);
    await waitFor(() => {
      expect(screen.getByText('INV-2026-0101')).toBeTruthy();
    });

    // Enter receipt details prior to creating a new customer
    fireEvent.change(screen.getByLabelText(/Amount Received/i), { target: { value: '25000.00' } });
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Wire Ref/i), {
      target: { value: 'UTR-998877' },
    });

    // Backend returns updated customer list containing the newly created customer
    apiMocks.getCustomers.mockResolvedValueOnce([existingCustomer, newlyCreatedCustomer]);

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomer.name },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Email$/i), {
      target: { value: newlyCreatedCustomer.email || '' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Phone$/i), {
      target: { value: newlyCreatedCustomer.phone || '' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    // 1. Customer API called with expected payload
    await waitFor(() => {
      expect(apiMocks.createCustomer).toHaveBeenCalledTimes(1);
      expect(apiMocks.createCustomer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: newlyCreatedCustomer.name,
          email: newlyCreatedCustomer.email,
          phone: newlyCreatedCustomer.phone,
          customerType: 'BUSINESS',
          currency: 'INR',
        })
      );
    });

    // 2. Only the New Customer modal closes; New Receipt Voucher modal remains open
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
    });
    expect(screen.getByText('New Receipt Voucher')).toBeTruthy();

    // 3. Customer dropdown list refreshed & newly created customer automatically selected
    await waitFor(() => {
      expect(apiMocks.getCustomers).toHaveBeenCalledTimes(2);
      expect(customerSelect.getAttribute('data-selected-value')).toBe(newlyCreatedCustomer.id);
    });
    expect(
      getComboboxOptionTexts(customerSelect).some(
        (t) => t.includes('Kaveri Digital Films LLP') && t.includes('CUST-0002')
      )
    ).toBe(true);

    // Selected customer details updated inside Receipt modal + clear success feedback
    expect(screen.getByText(/Customer "Kaveri Digital Films LLP" \(CUST-0002\) created and selected\./i)).toBeTruthy();
    expect(screen.getByText(/accounts@kaverifilms\.in/i)).toBeTruthy();

    // 4. Outstanding Invoices to Settle refreshed for newly created customer (no longer showing old customer's invoice)
    await waitFor(() => {
      expect(apiMocks.getInvoices).toHaveBeenCalledWith({ customerId: newlyCreatedCustomer.id });
    });
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
    expect(
      screen.getByText(/No outstanding open invoices for this customer\. Payment can still be recorded on account\./i)
    ).toBeTruthy();

    // 5. Previously entered receipt values preserved
    expect((screen.getByLabelText(/Amount Received/i) as HTMLInputElement).value).toBe('25000.00');
    expect((screen.getByPlaceholderText(/e\.g\. Wire Ref/i) as HTMLInputElement).value).toBe(
      'UTR-998877'
    );

    // 6. Creating customer MUST NOT auto-create a receipt or journal entry
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();

    // 7. Receipt is only recorded when user explicitly submits Record Payment & Post
    const recordBtn = screen.getByRole('button', { name: /Record Payment & Post/i });
    const receiptForm = recordBtn.closest('form');
    expect(receiptForm).toBeTruthy();
    fireEvent.submit(receiptForm!);

    await waitFor(() => {
      expect(apiMocks.createReceipt).toHaveBeenCalledTimes(1);
      expect(apiMocks.createReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: newlyCreatedCustomer.id,
          amount: '25000.0000',
          referenceNumber: 'UTR-998877',
          receivingLedgerId: bankLedger.id,
          receivableLedgerId: newlyCreatedCustomer.receivableLedgerId,
        })
      );
    });
  });

  it('preserves entered Receipt form state (including payment method, ledger, and customer options) and recovers submit button when customer creation fails', async () => {
    await openRecordReceiptModal();

    // Populate all receipt modal fields including payment method and receiving ledger
    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    const dateInput = screen.getByLabelText(/Receipt Date/i) as HTMLInputElement;
    const amountInput = screen.getByLabelText(/Amount Received/i) as HTMLInputElement;
    const refInput = screen.getByPlaceholderText(/e\.g\. Wire Ref/i) as HTMLInputElement;
    const notesInput = screen.getByPlaceholderText(
      /Optional internal remarks or receipt narration/i
    ) as HTMLTextAreaElement;
    const paymentMethodSelect = screen.getByLabelText(/Payment Method/i) as HTMLSelectElement;
    const receivingLedgerSelect = screen.getByLabelText(/Deposited To/i) as HTMLInputElement;

    selectComboboxOption(customerSelect, existingCustomer.name);
    fireEvent.change(dateInput, { target: { value: '2026-04-18' } });
    fireEvent.change(amountInput, { target: { value: '7500.50' } });
    fireEvent.change(paymentMethodSelect, { target: { value: 'CHEQUE' } });
    fireEvent.change(refInput, { target: { value: 'NEFT-5544' } });
    selectComboboxOption(receivingLedgerSelect, cashLedger.name);
    fireEvent.change(notesInput, { target: { value: 'Retainer installment' } });

    const optionTextsBefore = getComboboxOptionTexts(customerSelect);

    // Defer failure so we can verify in-flight state and submit button recovery
    const deferredCreate = createDeferred<CustomerItem>();
    apiMocks.createCustomer.mockImplementationOnce(() => deferredCreate.promise);

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: 'Failing Customer Co' },
    });

    const submitBtn = within(dialog).getByRole('button', { name: /Create & Select Customer/i }) as HTMLButtonElement;
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    expect(apiMocks.createCustomer).toHaveBeenCalledTimes(1);
    const creatingBtn = within(dialog).getByRole('button', { name: /Creating\.\.\./i }) as HTMLButtonElement;
    expect(creatingBtn.disabled).toBe(true);

    // Trigger backend API failure
    await act(async () => {
      deferredCreate.reject(
        new ApiError('Customer service unavailable. Please retry.', 500, 'SERVER_ERROR')
      );
      await Promise.resolve();
    });

    expect(
      await within(dialog).findByText('Customer service unavailable. Please retry.')
    ).toBeTruthy();

    // Submit button recovers back to enabled state after failure
    const recoveredSubmitBtn = within(dialog).getByRole('button', {
      name: /Create & Select Customer/i,
    }) as HTMLButtonElement;
    expect(recoveredSubmitBtn.disabled).toBe(false);

    // Close New Customer modal after failure
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();

    // New Receipt Voucher modal remains open with all entered values and customer options intact
    expect(screen.getByText('New Receipt Voucher')).toBeTruthy();
    expect(customerSelect.getAttribute('data-selected-value')).toBe(existingCustomer.id);
    expect(dateInput.value).toBe('2026-04-18');
    expect(amountInput.value).toBe('7500.50');
    expect(paymentMethodSelect.value).toBe('CHEQUE');
    expect(refInput.value).toBe('NEFT-5544');
    expect(receivingLedgerSelect.getAttribute('data-selected-value')).toBe(cashLedger.id);
    expect(notesInput.value).toBe('Retainer installment');
    expect(getComboboxOptionTexts(customerSelect)).toEqual(optionTextsBefore);
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();
  });

  it('keeps existing Create Sales Quotation inline customer creation working unchanged', async () => {
    render(<QuotationsPage currentUser={adminUser} companyProfile={companyProfile} />);

    await waitFor(() => {
      expect(apiMocks.getQuotations).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole('button', { name: /New Quotation/i }));
    expect(screen.getByText('Create Sales Quotation')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomer.name },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Email$/i), {
      target: { value: newlyCreatedCustomer.email || '' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    await waitFor(() => {
      expect(apiMocks.createCustomer).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
    });

    // Create Sales Quotation modal stays open and populates the newly created customer
    expect(screen.getByText('Create Sales Quotation')).toBeTruthy();
    expect(
      (screen.getByPlaceholderText('Customer / Business Name') as HTMLInputElement).value
    ).toBe(newlyCreatedCustomer.name);
    expect(apiMocks.createQuotation).not.toHaveBeenCalled();
  });

  // =========================================================================
  // C-1: Outstanding Invoice Stale Data & Out-of-Order Race Protection
  // =========================================================================

  it('C-1: immediately clears Customer A invoices when switching to Customer B, shows an in-modal error on Customer B failure without leaking Customer A invoices, and recovers on retry', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;

    // 1. Select Customer A -> Customer A invoices appear
    selectComboboxOption(customerSelect, existingCustomer.name);
    expect(await screen.findByText('INV-2026-0101')).toBeTruthy();

    // 2. Switch to Customer B with a pending fetch -> Customer A invoices disappear immediately
    const custBFirstFetch = createDeferred<InvoiceItem[]>();
    apiMocks.getInvoices.mockImplementationOnce(() => custBFirstFetch.promise);

    selectComboboxOption(customerSelect, secondExistingCustomer.name);
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
    expect(screen.getByText('Loading customer invoices...')).toBeTruthy();

    // 3. Customer B invoice fetch fails -> no Customer A invoices appear, clear in-modal error is shown
    await act(async () => {
      custBFirstFetch.reject(new ApiError('Unable to load Customer B invoices.', 503, 'INVOICE_ERR'));
      await Promise.resolve();
    });

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Unable to load Customer B invoices.')).toBeTruthy();
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
    expect(screen.queryByText(/No outstanding open invoices/i)).toBeNull();

    // 4. Subsequent successful retry clears invoice error and renders Customer B's invoices
    apiMocks.getInvoices.mockResolvedValueOnce([secondCustomerInvoice]);
    fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }));

    expect(await screen.findByText('INV-2026-0202')).toBeTruthy();
    expect(screen.queryByText('Unable to load Customer B invoices.')).toBeNull();
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
  });

  it('C-1: ignores stale late Customer A success response and keeps loading state tied only to the current Customer B request', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    const custADeferred = createDeferred<InvoiceItem[]>();
    const custBDeferred = createDeferred<InvoiceItem[]>();

    apiMocks.getInvoices
      .mockImplementationOnce(() => custADeferred.promise)
      .mockImplementationOnce(() => custBDeferred.promise);

    // Start slow fetch for Customer A, then switch to Customer B before A settles
    selectComboboxOption(customerSelect, existingCustomer.name);
    expect(screen.getByText('Loading customer invoices...')).toBeTruthy();

    selectComboboxOption(customerSelect, secondExistingCustomer.name);
    expect(screen.getByText('Loading customer invoices...')).toBeTruthy();

    // Stale Customer A resolves FIRST while Customer B is still loading:
    // - Must NOT render Customer A invoices
    // - Must NOT clear Customer B's loading indicator
    await act(async () => {
      custADeferred.resolve([existingCustomerInvoice]);
      await Promise.resolve();
    });

    expect(screen.queryByText('INV-2026-0101')).toBeNull();
    expect(screen.getByText('Loading customer invoices...')).toBeTruthy();

    // Now current Customer B resolves -> displays Customer B invoices and clears loading
    await act(async () => {
      custBDeferred.resolve([secondCustomerInvoice]);
      await Promise.resolve();
    });

    expect(await screen.findByText('INV-2026-0202')).toBeTruthy();
    expect(screen.queryByText('Loading customer invoices...')).toBeNull();
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
  });

  it('C-1: ignores stale Customer A failure settling after Customer B has already succeeded', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    const custADeferred = createDeferred<InvoiceItem[]>();
    const custBDeferred = createDeferred<InvoiceItem[]>();

    apiMocks.getInvoices
      .mockImplementationOnce(() => custADeferred.promise)
      .mockImplementationOnce(() => custBDeferred.promise);

    selectComboboxOption(customerSelect, existingCustomer.name);
    selectComboboxOption(customerSelect, secondExistingCustomer.name);

    // Customer B succeeds first
    await act(async () => {
      custBDeferred.resolve([secondCustomerInvoice]);
      await Promise.resolve();
    });
    expect(await screen.findByText('INV-2026-0202')).toBeTruthy();

    // Late Customer A rejects afterward -> must NOT clear Customer B's rows or show an error
    await act(async () => {
      custADeferred.reject(new ApiError('Stale Customer A timeout', 504, 'TIMEOUT'));
      await Promise.resolve();
    });

    expect(screen.getByText('INV-2026-0202')).toBeTruthy();
    expect(screen.queryByText('Stale Customer A timeout')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // =========================================================================
  // B-1: Synchronous Duplicate Submission Lock, Failure Release & Validation Non-Stickiness
  // =========================================================================

  it('B-1: blocks same-tick concurrent form submissions via synchronous ref lock so api.createCustomer is called only once', async () => {
    await openRecordReceiptModal();

    const deferredCreate = createDeferred<CustomerItem>();
    apiMocks.createCustomer.mockImplementationOnce(() => deferredCreate.promise);
    apiMocks.getCustomers.mockResolvedValueOnce([
      existingCustomer,
      secondExistingCustomer,
      newlyCreatedCustomer,
    ]);

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomer.name },
    });

    const modalForm = dialog.querySelector('form') as HTMLFormElement;
    expect(modalForm).toBeTruthy();

    // Dispatch TWO submit events synchronously inside a SINGLE act() tick before React re-renders
    await act(async () => {
      modalForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      modalForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(apiMocks.createCustomer).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferredCreate.resolve(newlyCreatedCustomer);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
    });
    expect(apiMocks.createCustomer).toHaveBeenCalledTimes(1);
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();
  });

  it('B-1: releases synchronous lock after API failure to allow a legitimate retry, and validation failures never stick the lock', async () => {
    await openRecordReceiptModal();

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    // Step 1: Validation failure (empty name) must not stick the lock
    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));
    expect(await within(dialog).findByText('Customer / Business name is required.')).toBeTruthy();
    expect(apiMocks.createCustomer).not.toHaveBeenCalled();

    // Step 2: Fill valid name, fail first API attempt
    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomer.name },
    });

    apiMocks.createCustomer
      .mockRejectedValueOnce(new ApiError('Transient DB error', 500, 'DB_TEMP'))
      .mockResolvedValueOnce(newlyCreatedCustomer);
    apiMocks.getCustomers.mockResolvedValueOnce([
      existingCustomer,
      secondExistingCustomer,
      newlyCreatedCustomer,
    ]);

    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));
    expect(await within(dialog).findByText('Transient DB error')).toBeTruthy();

    // Submit button must be re-enabled and synchronous lock released for legitimate retry
    const retryBtn = within(dialog).getByRole('button', {
      name: /Create & Select Customer/i,
    }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(apiMocks.createCustomer).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
    });
    expect(
      (screen.getByLabelText(/^Customer/i) as HTMLInputElement).getAttribute('data-selected-value')
    ).toBe(newlyCreatedCustomer.id);
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();
  });

  // =========================================================================
  // C-2 & Regression Checks: Feedback Clearing, Null Ledger Clearing & 409 Select Existing
  // =========================================================================

  it('C-2: clears stale customer-creation success feedback when manually switching customers while keeping ledger, invoices, and unrelated receipt fields accurate', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;
    const amountInput = screen.getByLabelText(/Amount Received/i) as HTMLInputElement;
    const refInput = screen.getByPlaceholderText(/e\.g\. Wire Ref/i) as HTMLInputElement;

    fireEvent.change(amountInput, { target: { value: '15000.00' } });
    fireEvent.change(refInput, { target: { value: 'IMPS-4411' } });

    apiMocks.getCustomers.mockResolvedValueOnce([
      existingCustomer,
      secondExistingCustomer,
      newlyCreatedCustomer,
    ]);

    // Create a new customer -> success banner appears
    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });
    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomer.name },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    expect(
      await screen.findByText(
        /Customer "Kaveri Digital Films LLP" \(CUST-0002\) created and selected\./i
      )
    ).toBeTruthy();

    // Manually select Customer B -> stale success banner clears, invoices & ledger synchronize, receipt fields intact
    selectComboboxOption(customerSelect, secondExistingCustomer.name);

    expect(
      screen.queryByText(/Customer "Kaveri Digital Films LLP" \(CUST-0002\) created and selected\./i)
    ).toBeNull();
    expect(await screen.findByText('INV-2026-0202')).toBeTruthy();
    expect(amountInput.value).toBe('15000.00');
    expect(refInput.value).toBe('IMPS-4411');

    // Explicitly submit to verify secondExistingCustomer's receivableLedgerId is used
    const receiptForm = screen.getByRole('button', { name: /Record Payment & Post/i }).closest('form')!;
    fireEvent.submit(receiptForm);

    await waitFor(() => {
      expect(apiMocks.createReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          customerId: secondExistingCustomer.id,
          receivableLedgerId: secondExistingCustomer.receivableLedgerId,
          amount: '15000.0000',
          referenceNumber: 'IMPS-4411',
        })
      );
    });
  });

  it('clears previously selected customer receivableLedgerId when a newly created customer has receivableLedgerId: null', async () => {
    await openRecordReceiptModal();

    const customerSelect = screen.getByLabelText(/^Customer/i) as HTMLInputElement;

    // First select existingCustomer which has receivableLedgerId: 'ldr-ar-custom-1'
    selectComboboxOption(customerSelect, existingCustomer.name);
    expect(await screen.findByText('INV-2026-0101')).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Amount Received/i), { target: { value: '5000.00' } });

    // Create a new customer with receivableLedgerId: null
    apiMocks.createCustomer.mockResolvedValueOnce(newlyCreatedCustomerNullLedger);
    apiMocks.getCustomers.mockResolvedValueOnce([
      existingCustomer,
      secondExistingCustomer,
      newlyCreatedCustomerNullLedger,
    ]);

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });
    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: newlyCreatedCustomerNullLedger.name },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
      expect(customerSelect.getAttribute('data-selected-value')).toBe(
        newlyCreatedCustomerNullLedger.id
      );
    });
    expect(screen.queryByText('INV-2026-0101')).toBeNull();
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();

    // Explicitly submit -> receivableLedgerId MUST be undefined (NOT stale 'ldr-ar-custom-1')
    const receiptForm = screen.getByRole('button', { name: /Record Payment & Post/i }).closest('form')!;
    fireEvent.submit(receiptForm);

    await waitFor(() => {
      expect(apiMocks.createReceipt).toHaveBeenCalledTimes(1);
    });
    const sentPayload = apiMocks.createReceipt.mock.calls[0][0];
    expect(sentPayload.customerId).toBe(newlyCreatedCustomerNullLedger.id);
    expect(sentPayload.receivableLedgerId).toBeUndefined();
  });

  it('handles HTTP 409 duplicate customer response and allows selecting the existing customer cleanly', async () => {
    await openRecordReceiptModal();

    apiMocks.createCustomer.mockRejectedValueOnce(
      new ApiError('Possible duplicate customer detected.', 409, 'CUSTOMER_DUPLICATE', {
        duplicates: [
          {
            id: existingCustomer.id,
            code: existingCustomer.code,
            name: existingCustomer.name,
            email: existingCustomer.email,
            phone: existingCustomer.phone,
            taxId: existingCustomer.taxId,
            matchedOn: ['email'],
          },
        ],
      })
    );

    fireEvent.click(screen.getByRole('button', { name: /New Customer/i }));
    const dialog = screen.getByRole('dialog', { name: /New Customer/i });

    // Use a distinct name so local duplicate check passes and backend returns 409
    fireEvent.change(within(dialog).getByLabelText(/Customer \/ Business Name/i), {
      target: { value: 'Brand New Alias Name' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Create & Select Customer/i }));

    expect(await within(dialog).findByText('Possible duplicate customer detected.')).toBeTruthy();
    expect(within(dialog).getByText('Possible Duplicate Customer Found')).toBeTruthy();

    // Click Select Existing -> closes New Customer modal, selects existingCustomer, refreshes its invoices
    fireEvent.click(within(dialog).getByRole('button', { name: /Select Existing/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /New Customer/i })).toBeNull();
    });
    expect(screen.getByText('New Receipt Voucher')).toBeTruthy();
    expect(
      (screen.getByLabelText(/^Customer/i) as HTMLInputElement).getAttribute('data-selected-value')
    ).toBe(existingCustomer.id);
    expect(
      screen.getByText(/Selected existing customer "Existing Media Partner" \(CUST-0001\)\./i)
    ).toBeTruthy();
    expect(await screen.findByText('INV-2026-0101')).toBeTruthy();
    expect(apiMocks.createReceipt).not.toHaveBeenCalled();
  });
});
