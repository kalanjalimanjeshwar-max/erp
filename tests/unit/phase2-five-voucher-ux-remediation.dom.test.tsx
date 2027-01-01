// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { QuotationsPage } from '../../src/client/pages/QuotationsPage.tsx';
import { ContraEntriesPage } from '../../src/client/pages/ContraEntriesPage.tsx';
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { api, ApiError } from '../../src/client/services/api.ts';
import { previewStore } from '../../src/client/services/previewStore.ts';
import type {
  AuthUser,
  CompanyProfile,
  AccountLedgerItem,
  CustomerItem,
  CompanyBankAccountItem,
  PaymentVoucherItem,
  ContraEligibleLedgerItem,
  ContraEntryItem,
  JournalEntryItem,
  QuotationItem,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

const adminUser: AuthUser = {
  id: '22222222-2222-4222-8222-222222222201',
  userId: '22222222-2222-4222-8222-222222222201',
  email: 'admin@coreerp.test',
  fullName: 'Core Admin',
  role: 'SUPER_ADMIN',
  companyId: COMPANY_ID,
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    RECEIPT: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, APPROVE: true },
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, DELETE: true, APPROVE: true },
    QUOTATION: { VIEW: true, CREATE: true, EDIT: true, DELETE: true },
    CUSTOMER: { VIEW: true, CREATE: true, EDIT: true, DELETE: true },
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
  },
};

const companyProfile: CompanyProfile = {
  id: COMPANY_ID,
  code: 'COREERP',
  name: 'CoreERP Test Corp',
  currency: 'USD',
  roundingPrecision: 2,
  country: 'US',
  timezone: 'UTC',
  salesInvoiceEnabled: true,
};

const sampleCustomers: CustomerItem[] = [
  {
    id: 'cust-1',
    companyId: COMPANY_ID,
    code: 'CUST-001',
    name: 'Acme Enterprise Ltd',
    email: 'billing@acme.test',
    phone: '+1-555-0100',
    address: '100 Market St',
    taxId: 'GST-ACME-1',
    currency: 'USD',
    paymentTermsDays: 30,
    receivableLedgerId: 'led-ar-1',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'cust-2',
    companyId: COMPANY_ID,
    code: 'CUST-002',
    name: 'Beacon Robotics Inc',
    email: 'ap@beacon.test',
    phone: '+1-555-0200',
    address: '200 Tech Way',
    taxId: 'GST-BEACON-2',
    currency: 'USD',
    paymentTermsDays: 30,
    receivableLedgerId: 'led-ar-2',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'cust-3',
    companyId: COMPANY_ID,
    code: 'CUST-003',
    name: 'Crest Logistics LLC',
    email: 'ap@crest.test',
    phone: '+1-555-0300',
    address: '300 Harbor Rd',
    taxId: 'GST-CREST-3',
    currency: 'USD',
    paymentTermsDays: 15,
    receivableLedgerId: 'led-ar-3',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'cust-4',
    companyId: COMPANY_ID,
    code: 'CUST-004',
    name: 'Delta Cloud Systems',
    email: 'finance@delta.test',
    phone: '+1-555-0400',
    address: '400 Cloud Ave',
    taxId: 'GST-DELTA-4',
    currency: 'USD',
    paymentTermsDays: 45,
    receivableLedgerId: 'led-ar-4',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const sampleLedgers: AccountLedgerItem[] = [
  {
    id: 'led-cash-main',
    companyId: COMPANY_ID,
    groupId: 'grp-cash',
    groupName: 'Cash & Bank',
    rootType: 'ASSET',
    code: '1001',
    name: 'Main Cash Box',
    currency: 'USD',
    openingBalance: '10000.0000',
    openingBalanceType: 'DEBIT',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'led-bank-hdfc',
    companyId: COMPANY_ID,
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    code: '1010',
    name: 'HDFC Operating Bank',
    currency: 'USD',
    openingBalance: '50000.0000',
    openingBalanceType: 'DEBIT',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'led-exp-rent',
    companyId: COMPANY_ID,
    groupId: 'grp-exp',
    groupName: 'Operating Expenses',
    rootType: 'EXPENSE',
    code: '5100',
    name: 'Office Rent Expense',
    currency: 'USD',
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'led-liab-ap',
    companyId: COMPANY_ID,
    groupId: 'grp-liab',
    groupName: 'Current Liabilities',
    rootType: 'LIABILITY',
    code: '2100',
    name: 'Vendor Payables Control',
    currency: 'USD',
    openingBalance: '0.0000',
    openingBalanceType: 'CREDIT',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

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

describe('Phase 2 Five Voucher Frontend UX & Defect Remediation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    previewStore.reset();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
  });

  // =========================================================================
  // 1. RECEIPT VOUCHER
  // =========================================================================
  describe('1. Receipt Voucher UX & Error Feedback Remediation', () => {
    it('displays validation and API errors visibly inside TallyVoucherEntryModal feedbackRegion and supports customer/ledger quick filtering', async () => {
      vi.spyOn(api, 'getReceipts').mockResolvedValue([]);
      vi.spyOn(api, 'getCustomers').mockResolvedValue(sampleCustomers);
      vi.spyOn(api, 'getReceiptEligibleLedgers').mockResolvedValue({
        ledgers: [
          {
            id: 'led-cash-main',
            code: '1001',
            name: 'Main Cash Box',
            groupId: 'grp-cash',
            groupName: 'Cash & Bank',
            rootType: 'ASSET',
            category: 'CASH',
          },
          {
            id: 'led-bank-hdfc',
            code: '1010',
            name: 'HDFC Operating Bank',
            groupId: 'grp-bank',
            groupName: 'Bank Accounts',
            rootType: 'ASSET',
            category: 'BANK',
            bankName: 'HDFC Bank',
          },
        ],
        cashLedgers: [],
        bankLedgers: [],
      });
      vi.spyOn(api, 'getInvoices').mockResolvedValue([]);
      vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([]);
      vi.spyOn(api, 'createReceipt').mockRejectedValue(
        new ApiError('Ledger period is locked for posting.', 409, 'FISCAL_PERIOD_LOCKED')
      );

      render(<ReceiptsPage currentUser={adminUser} companyProfile={companyProfile} />);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Record Receipt/i })).toBeTruthy();
      });

      fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));

      const dialog = await screen.findByRole('dialog');
      const form = dialog.querySelector('form')!;

      // Trigger client-side validation error (missing customer / amount)
      fireEvent.submit(form);
      const feedback = await within(dialog).findByTestId('tally-voucher-feedback');
      expect(feedback.textContent).toContain('Please select a customer');

      // Searchable customer combobox filters immediately without losing selection capability
      const custCombo = within(dialog).getByRole('combobox', {
        name: /^Customer$/i,
      }) as HTMLInputElement;
      fireEvent.change(custCombo, { target: { value: 'Beacon' } });
      const custOptionTexts = getComboboxOptionTexts(custCombo);
      expect(custOptionTexts.some((t) => t.includes('Beacon Robotics Inc'))).toBe(true);
      expect(custOptionTexts.some((t) => t.includes('Acme Enterprise Ltd'))).toBe(false);

      selectComboboxOption(custCombo, 'Beacon Robotics Inc');
      const receivingCombo = dialog.querySelector('#receipt-receiving-ledger') as HTMLInputElement;
      selectComboboxOption(receivingCombo, 'HDFC Operating Bank');
      const amountInput = dialog.querySelector('#receipt-amount-input') as HTMLInputElement;
      fireEvent.change(amountInput, { target: { value: '500' } });

      // Submit to trigger API error and verify it renders INSIDE the modal feedbackRegion
      fireEvent.submit(form);
      await waitFor(() => {
        const modalFeedback = within(dialog).getByTestId('tally-voucher-feedback');
        expect(modalFeedback.textContent).toContain('Ledger period is locked for posting.');
      });
    });
  });

  // =========================================================================
  // 2. PAYMENT VOUCHER
  // =========================================================================
  describe('2. Payment Voucher Field Order, Multiline Narration, Edit Race Guard & Preview Parity', () => {
    const banks: CompanyBankAccountItem[] = [
      {
        id: '33333333-3333-4333-8333-333333333301',
        companyId: COMPANY_ID,
        bankName: 'HDFC Bank',
        accountHolderName: 'CoreERP Test Corp',
        accountNumber: '•••• •••• 7890',
        routingCode: null,
        branchName: 'Main Branch',
        swiftBic: null,
        iban: null,
        upiId: null,
        accountType: 'CHECKING',
        currency: 'USD',
        isDefault: true,
        isActive: true,
        showOnInvoices: true,
        showOnQuotations: true,
        ledgerId: 'led-bank-hdfc',
        ledgerCode: '1010',
        ledgerName: 'HDFC Operating Bank',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    const draftVendorVoucher: PaymentVoucherItem = {
      id: 'pv-edit-1',
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-00077',
      voucherDate: '2026-03-10',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: 'led-vendor-1',
      paidToLedgerName: 'Acme Supplies Payable',
      paidToLedgerCode: '2105',
      bankAccountId: banks[0].id,
      bankAccountName: 'HDFC Bank',
      paymentFromLedgerId: 'led-bank-hdfc',
      paymentFromLedgerCode: '1010',
      paymentFromLedgerName: 'HDFC Operating Bank',
      currency: 'USD',
      amount: '750.0000',
      supportsOutstandingBalance: true,
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Initial draft narration\nLine 2 memo',
      status: 'DRAFT',
      createdByUserId: adminUser.id,
      createdByUserName: adminUser.fullName,
      createdAt: '2026-03-10T10:00:00.000Z',
      updatedAt: '2026-03-10T10:00:00.000Z',
    };

    it('renders fields in strict visual order (1. Category -> 2. Paid To Ledger -> 3. Bank/Cash Account) and uses a multiline textarea for narration', async () => {
      vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([]);
      vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(banks);
      vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
        category: 'SALARY_EMPLOYEE',
        ledgers: [
          {
            id: 'led-emp-1',
            code: '2101',
            name: 'Alice Employee Payable',
            groupId: 'grp-liab',
            groupName: 'Employee Payables',
            rootType: 'LIABILITY',
            currency: 'USD',
            paymentClassification: 'EMPLOYEE_PAYABLE',
            supportsOutstandingBalance: true,
            outstandingBalance: '2000.0000',
            outstandingBalanceLabel: '2000.0000',
          },
        ],
        advanceLedgers: [],
      });

      render(<PaymentVouchersPage currentUser={adminUser} companyProfile={companyProfile} />);

      const newBtn = await screen.findByRole('button', { name: /New Payment Voucher/i });
      fireEvent.click(newBtn);

      const categoryEl = await screen.findByLabelText(/1\. Payment Category/i);
      const paidToEl = screen.getByLabelText(/2\. Paid To Ledger/i);
      const bankEl = screen.getByLabelText(/3\. Payment From Bank \/ Cash Account/i);
      const narrationEl = screen.getByLabelText(/Narration/i);

      // Verify exact DOM order: 1 -> 2 -> 3
      expect(
        categoryEl.compareDocumentPosition(paidToEl) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        paidToEl.compareDocumentPosition(bankEl) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();

      // Narration must be a multiline textarea
      expect(narrationEl.tagName).toBe('TEXTAREA');
    });

    it('prevents async edit-modal ledger race conditions and preserves the saved paidToLedgerId while loading', async () => {
      vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([draftVendorVoucher]);
      vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(banks);

      let resolveSlowFirstRequest!: (value: any) => void;
      const slowFirstPromise = new Promise((resolve) => {
        resolveSlowFirstRequest = resolve;
      });

      const eligibleSpy = vi.spyOn(api, 'getPaymentVoucherEligibleLedgers');
      eligibleSpy.mockImplementationOnce(() => slowFirstPromise as any);
      eligibleSpy.mockResolvedValueOnce({
        category: 'EXPENSE_PAYMENT',
        ledgers: [
          {
            id: 'led-exp-travel',
            code: '5200',
            name: 'Travel Expense',
            groupId: 'grp-exp',
            groupName: 'Expenses',
            rootType: 'EXPENSE',
            currency: 'USD',
            paymentClassification: null,
            supportsOutstandingBalance: false,
            outstandingBalance: null,
            outstandingBalanceLabel: 'Not Applicable',
          },
        ],
        advanceLedgers: [],
      });

      render(<PaymentVouchersPage currentUser={adminUser} companyProfile={companyProfile} />);

      await screen.findByText('PV-2026-00077');
      fireEvent.click(screen.getByTitle('Edit draft voucher'));

      // While first eligible-ledger fetch is still pending, saved ledger value is preserved via fallback label
      const paidToCombo = (await screen.findByLabelText(
        /2\. Paid To Ledger/i
      )) as HTMLInputElement;
      expect(paidToCombo.getAttribute('data-selected-value')).toBe('led-vendor-1');
      expect(paidToCombo.value).toContain('Acme Supplies Payable');

      // User switches category to EXPENSE_PAYMENT before the first request finishes
      const categorySelect = screen.getByLabelText(/1\. Payment Category/i);
      fireEvent.change(categorySelect, { target: { value: 'EXPENSE_PAYMENT' } });

      await waitFor(() => {
        expect(paidToCombo.disabled).toBe(false);
        expect(getComboboxOptionTexts(paidToCombo).some((t) => t.includes('Travel Expense'))).toBe(
          true
        );
      });

      // Now the stale SUPPLIER_VENDOR request resolves late — it MUST NOT overwrite EXPENSE_PAYMENT ledgers
      resolveSlowFirstRequest({
        category: 'SUPPLIER_VENDOR',
        ledgers: [
          {
            id: 'led-vendor-1',
            code: '2105',
            name: 'Acme Supplies Payable',
            groupId: 'grp-liab',
            groupName: 'Payables',
            rootType: 'LIABILITY',
            currency: 'USD',
            paymentClassification: 'VENDOR_PAYABLE',
            supportsOutstandingBalance: true,
            outstandingBalance: '750.0000',
            outstandingBalanceLabel: '750.0000',
          },
        ],
        advanceLedgers: [],
      });

      await waitFor(() => {
        const opts = getComboboxOptionTexts(paidToCombo);
        expect(opts.some((t) => t.includes('Travel Expense'))).toBe(true);
        expect(opts.some((t) => t.includes('Acme Supplies Payable'))).toBe(false);
      });
    });

    it('supports in-memory Preview Mode creation and four-eyes enforcement without live API calls', async () => {
      const liveCreateSpy = vi.spyOn(api, 'createPaymentVoucher');
      const liveGetSpy = vi.spyOn(api, 'getPaymentVouchers');

      const previewAdmin: AuthUser = {
        ...adminUser,
        id: 'preview-checker-1',
        userId: 'preview-checker-1',
        isPreview: true,
      };

      render(<PaymentVouchersPage currentUser={previewAdmin} companyProfile={companyProfile} />);

      // Seeded draft voucher PV-2026-00001 (created by preview-demo-maker) appears immediately
      await screen.findByText('PV-2026-00001');
      expect(liveGetSpy).not.toHaveBeenCalled();

      // Independent checker can approve the seeded preview draft
      const approveBtn = screen.getByRole('button', { name: /^Approve$/i }) as HTMLButtonElement;
      expect(approveBtn.disabled).toBe(false);

      // Create a new draft voucher in Preview Mode
      fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));
      const paidToCombo = (await screen.findByLabelText(
        /2\. Paid To Ledger/i
      )) as HTMLInputElement;
      await waitFor(() => {
        expect(paidToCombo.disabled).toBe(false);
      });
      fireEvent.click(paidToCombo);
      const lb = document.getElementById(paidToCombo.getAttribute('aria-controls') || '')!;
      const firstLedgerOption = within(lb).getAllByRole('option')[0];
      expect(firstLedgerOption).toBeTruthy();
      fireEvent.click(firstLedgerOption);
      fireEvent.change(screen.getByLabelText(/Voucher Date/i), {
        target: { value: '2026-06-15' },
      });
      fireEvent.change(screen.getByLabelText(/Payment Amount/i), { target: { value: '420' } });
      fireEvent.change(screen.getByLabelText(/Narration/i), {
        target: { value: 'Preview sandbox salary run' },
      });

      const pvForm = screen.getByRole('dialog').querySelector('form')!;
      fireEvent.submit(pvForm);

      await waitFor(() => {
        expect(screen.getByText('PV-2026-00002')).toBeTruthy();
      });
      expect(liveCreateSpy).not.toHaveBeenCalled();

      // Newly created voucher by previewAdmin must enforce four-eyes (Approve disabled for own voucher)
      const pv2Row = screen.getByText('PV-2026-00002').closest('tr')!;
      const selfApproveBtn = within(pv2Row).getByRole('button', {
        name: /^Approve$/i,
      }) as HTMLButtonElement;
      expect(selfApproveBtn.disabled).toBe(true);
    });
  });

  // =========================================================================
  // 3. QUOTATION
  // =========================================================================
  describe('3. Quotation Portal Form Fix, Inline Line Total, Multiline Description & Stable Keys', () => {
    it('renders InlineCustomerModal via portal with ZERO nested HTML <form>, calculates inline Line Totals, supports multiline item remarks, and preserves row state on middle-row deletion', async () => {
      vi.spyOn(api, 'getQuotations').mockResolvedValue([] as QuotationItem[]);
      vi.spyOn(api, 'getCustomers').mockResolvedValue(sampleCustomers);
      vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([]);

      const user = userEvent.setup();
      render(<QuotationsPage currentUser={adminUser} companyProfile={companyProfile} />);

      await user.click(await screen.findByRole('button', { name: /New Quotation/i }));

      // Open Inline + New Customer modal from inside TallyVoucherEntryModal
      await user.click(screen.getByRole('button', { name: /New Customer/i }));

      const inlineCreateBtn = await screen.findByRole('button', {
        name: /Create & Select Customer/i,
      });
      const inlineForm = inlineCreateBtn.closest('form');
      expect(inlineForm).toBeTruthy();
      // CRITICAL: Inline customer <form> must NOT be nested inside any ancestor <form>!
      expect(inlineForm!.parentElement?.closest('form')).toBeNull();
      expect(document.querySelectorAll('form form').length).toBe(0);

      // Escape closes ONLY the InlineCustomerModal, keeping the parent Quotation modal open
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByText(/Create & Select Customer/i)).toBeNull();
      });
      expect(screen.getByText(/Create Sales Quotation/i)).toBeTruthy();

      // Verify multiline textarea for description & inline calculated Line Total
      const particulars = screen.getByTestId('tally-voucher-particulars');
      const descInputs = within(particulars).getAllByPlaceholderText(
        'Service or product description'
      );
      expect(descInputs[0].tagName).toBe('TEXTAREA');

      fireEvent.change(descInputs[0], {
        target: { value: 'ERP Implementation\nIncludes data migration remarks' },
      });
      const firstRowSpins = within(particulars).getAllByRole('spinbutton');
      fireEvent.change(firstRowSpins[0], { target: { value: '2' } }); // Qty
      fireEvent.change(firstRowSpins[1], { target: { value: '500' } }); // Unit price => 1000
      fireEvent.change(firstRowSpins[2], { target: { value: '100' } }); // Discount => 900
      fireEvent.change(firstRowSpins[3], { target: { value: '10' } }); // Tax 10% => 990

      const lineTotal0 = screen.getByTestId('quotation-line-total-0');
      expect(lineTotal0.textContent).toContain('$990.00');
      expect(lineTotal0.textContent).toContain('Sub: $900.00');

      // Add 2 more rows, populate row 2 & row 3, delete middle row (row 2), verify row 3 survives cleanly
      await user.click(screen.getByRole('button', { name: /Add Item/i }));
      await user.click(screen.getByRole('button', { name: /Add Item/i }));

      const threeDescs = within(particulars).getAllByPlaceholderText(
        'Service or product description'
      ) as HTMLTextAreaElement[];
      expect(threeDescs.length).toBe(3);
      fireEvent.change(threeDescs[1], { target: { value: 'Middle Row To Remove' } });
      fireEvent.change(threeDescs[2], { target: { value: 'Third Row Preserved' } });

      await user.click(screen.getByRole('button', { name: /Remove line 2/i }));

      const remainingDescs = within(particulars).getAllByPlaceholderText(
        'Service or product description'
      ) as HTMLTextAreaElement[];
      expect(remainingDescs.length).toBe(2);
      expect(remainingDescs[0].value).toContain('ERP Implementation');
      expect(remainingDescs[1].value).toBe('Third Row Preserved');
    });
  });

  // =========================================================================
  // 4. CONTRA VOUCHER
  // =========================================================================
  describe('4. Contra Voucher Modality Filtering, Fresh View Fetch & Escape Dismissal', () => {
    const eligibleContraLedgers: ContraEligibleLedgerItem[] = [
      { id: 'c1', code: '1001', name: 'Main Cash Box', groupId: 'g1', groupName: 'Cash', rootType: 'ASSET', category: 'CASH' },
      { id: 'c2', code: '1002', name: 'Petty Cash Drawer', groupId: 'g1', groupName: 'Cash', rootType: 'ASSET', category: 'CASH' },
      { id: 'b1', code: '1010', name: 'HDFC Operating Bank', groupId: 'g2', groupName: 'Bank', rootType: 'ASSET', category: 'BANK', bankName: 'HDFC' },
      { id: 'b2', code: '1011', name: 'ICICI Reserve Bank', groupId: 'g2', groupName: 'Bank', rootType: 'ASSET', category: 'BANK', bankName: 'ICICI' },
    ];

    const listContraItem: ContraEntryItem = {
      id: 'cv-1',
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0001',
      entryDate: '2026-03-10',
      contraType: 'CASH_TO_BANK',
      sourceLedgerId: 'c1',
      sourceLedgerName: 'Main Cash Box',
      sourceLedgerCode: '1001',
      destinationLedgerId: 'b1',
      destinationLedgerName: 'HDFC Operating Bank',
      destinationLedgerCode: '1010',
      amount: '1500.0000',
      reference: 'DEP-01',
      narration: 'Stale list narration',
      status: 'POSTED',
      createdByUserName: 'Core Admin',
      createdAt: '2026-03-10T08:00:00.000Z',
      lines: [],
    };

    it('filters Source & Destination ledgers accurately across all four modalities and fetches fresh details on View with Escape dismissal', async () => {
      vi.spyOn(api, 'getContraEntries').mockResolvedValue([listContraItem]);
      vi.spyOn(api, 'getContraEligibleLedgers').mockResolvedValue({
        ledgers: eligibleContraLedgers,
        cashLedgers: eligibleContraLedgers.filter((l) => l.category === 'CASH'),
        bankLedgers: eligibleContraLedgers.filter((l) => l.category === 'BANK'),
      });
      const getContraEntrySpy = vi.spyOn(api, 'getContraEntry').mockResolvedValue({
        ...listContraItem,
        narration: 'Fresh authoritative contra narration from API',
        lines: [
          { id: 'l1', lineNumber: 1, ledgerId: 'b1', ledgerName: 'HDFC Operating Bank', ledgerCode: '1010', debit: '1500.0000', credit: '0.0000' },
          { id: 'l2', lineNumber: 2, ledgerId: 'c1', ledgerName: 'Main Cash Box', ledgerCode: '1001', debit: '0.0000', credit: '1500.0000' },
        ],
      });

      const user = userEvent.setup();
      render(<ContraEntriesPage currentUser={adminUser} companyProfile={companyProfile} />);

      await screen.findByText('CV-2026-0001');

      // 1. View modal calls api.getContraEntry and dismisses on Escape
      await user.click(screen.getByRole('button', { name: /View Contra Voucher CV-2026-0001/i }));
      await waitFor(() => {
        expect(getContraEntrySpy).toHaveBeenCalledWith('cv-1');
        expect(screen.getByText('Fresh authoritative contra narration from API')).toBeTruthy();
      });

      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByText('Fresh authoritative contra narration from API')).toBeNull();
      });

      // 2. Open Create modal and test all 4 modalities
      await user.click(screen.getByRole('button', { name: /New Contra Entry/i }));
      const sourceCombo = screen.getByLabelText(/Source Account/i) as HTMLInputElement;
      const destCombo = screen.getByLabelText(/Destination Account/i) as HTMLInputElement;
      const narrationEl = screen.getByLabelText(/Narration \/ Notes/i);
      expect(narrationEl.tagName).toBe('TEXTAREA');

      // Default: CASH_TO_BANK => Source=CASH only, Dest=BANK only
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('Main Cash Box'))).toBe(true);
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('HDFC Operating Bank'))).toBe(false);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('HDFC Operating Bank'))).toBe(true);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('Main Cash Box'))).toBe(false);

      // BANK_TO_CASH => Source=BANK only, Dest=CASH only
      const dialog = screen.getByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: /Bank to Cash/i }));
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('HDFC Operating Bank'))).toBe(true);
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('Main Cash Box'))).toBe(false);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('Petty Cash Drawer'))).toBe(true);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('ICICI Reserve Bank'))).toBe(false);

      // BANK_TO_BANK => Source=BANK only, Dest=BANK only
      await user.click(within(dialog).getByRole('button', { name: /Bank to Bank/i }));
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('HDFC Operating Bank'))).toBe(true);
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('Main Cash Box'))).toBe(false);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('ICICI Reserve Bank'))).toBe(true);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('Petty Cash Drawer'))).toBe(false);

      // CASH_TO_CASH => Source=CASH only, Dest=CASH only
      await user.click(within(dialog).getByRole('button', { name: /Cash to Cash/i }));
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('Main Cash Box'))).toBe(true);
      expect(getComboboxOptionTexts(sourceCombo).some((t) => t.includes('HDFC Operating Bank'))).toBe(false);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('Petty Cash Drawer'))).toBe(true);
      expect(getComboboxOptionTexts(destCombo).some((t) => t.includes('ICICI Reserve Bank'))).toBe(false);
    });
  });

  // =========================================================================
  // 5. JOURNAL VOUCHER
  // =========================================================================
  describe('5. Journal Voucher Single Table Preview, COA Quick Filter, Click-Only Auto-Balance, Multiline Narration & Fresh View', () => {
    const listJournalItem: JournalEntryItem = {
      id: 'jv-1',
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0001',
      entryDate: '2026-03-11',
      reference: 'BILL-90',
      narration: 'Stale list journal narration',
      status: 'POSTED',
      sourceModule: 'MANUAL',
      totalDebit: '1200.0000',
      totalCredit: '1200.0000',
      createdByUserName: 'Core Admin',
      createdAt: '2026-03-11T09:00:00.000Z',
      lines: [],
    };

    it('removes duplicated Dr/Cr preview table, supports COA filter + optgroups, explicit click-only balancing helper, multiline narration, and fresh View fetch with Escape', async () => {
      vi.spyOn(api, 'getJournals').mockResolvedValue([listJournalItem]);
      vi.spyOn(api, 'getAccountLedgers').mockResolvedValue(sampleLedgers);
      const getJournalSpy = vi.spyOn(api, 'getJournal').mockResolvedValue({
        ...listJournalItem,
        narration: 'Fresh authoritative journal narration from API',
        lines: [
          { id: 'jl-1', lineNumber: 1, ledgerId: 'led-exp-rent', ledgerName: 'Office Rent Expense', ledgerCode: '5100', debit: '1200.0000', credit: '0.0000' },
          { id: 'jl-2', lineNumber: 2, ledgerId: 'led-bank-hdfc', ledgerName: 'HDFC Operating Bank', ledgerCode: '1010', debit: '0.0000', credit: '1200.0000' },
        ],
      });
      const createJournalSpy = vi.spyOn(api, 'createJournal');

      const user = userEvent.setup();
      render(<JournalEntriesPage currentUser={adminUser} companyProfile={companyProfile} />);

      await screen.findByText('JV-2026-0001');

      // 1. View modal calls api.getJournal and closes on Escape
      await user.click(screen.getByRole('button', { name: /View Journal Voucher JV-2026-0001/i }));
      await waitFor(() => {
        expect(getJournalSpy).toHaveBeenCalledWith('jv-1');
        expect(screen.getByText(/Fresh authoritative journal narration from API/i)).toBeTruthy();
      });

      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => {
        expect(screen.queryByText(/Fresh authoritative journal narration from API/i)).toBeNull();
      });

      // 2. Open Create Journal modal
      await user.click(screen.getByRole('button', { name: /New Journal Voucher/i }));
      const dialog = screen.getByRole('dialog');

      // CRITICAL: Only ONE <table> inside the modal (no duplicated Dr/Cr preview table)
      expect(dialog.querySelectorAll('table').length).toBe(1);
      expect(within(dialog).getByTestId('tally-voucher-drcr-compact')).toBeTruthy();

      // Narration is multiline textarea
      const narrationEl = within(dialog).getByLabelText(/Narration \/ Description/i);
      expect(narrationEl.tagName).toBe('TEXTAREA');

      // Select line 1 ledger, then search inside line 2 combobox and verify line 1 selection is preserved
      const line1Combo = within(dialog).getByTestId('journal-line-ledger-0') as HTMLInputElement;
      const line2Combo = within(dialog).getByTestId('journal-line-ledger-1') as HTMLInputElement;
      const line1AllOpts = getComboboxOptionTexts(line1Combo);
      expect(line1AllOpts.some((t) => t.includes('Operating Expenses'))).toBe(true);
      expect(line1AllOpts.some((t) => t.includes('Bank Accounts'))).toBe(true);

      selectComboboxOption(line1Combo, 'Office Rent Expense');

      fireEvent.change(line2Combo, { target: { value: 'HDFC' } });
      expect(line1Combo.getAttribute('data-selected-value')).toBe('led-exp-rent');
      const filteredLine2Opts = getComboboxOptionTexts(line2Combo);
      expect(filteredLine2Opts.some((t) => t.includes('HDFC Operating Bank'))).toBe(true);
      expect(filteredLine2Opts.some((t) => t.includes('Office Rent Expense'))).toBe(false);

      selectComboboxOption(line2Combo, 'HDFC Operating Bank');

      // Enter debit on line 1 only — line 2 must NOT auto-mutate, and explicit balancing button appears
      const numInputs = within(dialog).getAllByPlaceholderText('0.0000') as HTMLInputElement[];
      fireEvent.change(numInputs[0], { target: { value: '1250' } });
      expect(numInputs[3].value).toBe(''); // Line 2 credit stays empty until explicit click

      const balanceBtn = within(dialog).getByTestId('journal-auto-balance-btn');
      expect(balanceBtn.textContent).toContain('Fill Balancing Credit');
      expect(balanceBtn.textContent).toContain('$1,250.0000');

      // Explicit click fills balancing credit on line 2 WITHOUT submitting or auto-posting
      await user.click(balanceBtn);
      expect(numInputs[3].value).toBe('1250.0000');
      expect(createJournalSpy).not.toHaveBeenCalled();

      // Preview reflects balanced state and compact Dr/Cr chips
      const preview = within(dialog).getByTestId('tally-voucher-drcr-preview');
      expect(preview.textContent).toContain('Balanced');
      expect(within(preview).getAllByTestId('tally-preview-line-dr').length).toBe(1);
      expect(within(preview).getAllByTestId('tally-preview-line-cr').length).toBe(1);
      // Still strictly ONE <table> inside the entire dialog
      expect(dialog.querySelectorAll('table').length).toBe(1);
    });
  });
});
