// @vitest-environment happy-dom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  VoucherComboboxOption,
  VoucherLedgerCombobox,
} from '../../src/client/components/vouchers/VoucherLedgerCombobox.tsx';
import { TallyVoucherEntryModal } from '../../src/client/components/vouchers/TallyVoucherEntryModal.tsx';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { QuotationsPage } from '../../src/client/pages/QuotationsPage.tsx';
import { ContraEntriesPage } from '../../src/client/pages/ContraEntriesPage.tsx';
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyBankAccountItem,
  CompanyProfile,
  ContraEligibleLedgerItem,
  CustomerItem,
  PaymentVoucherEligibleLedgersResponse,
} from '../../src/shared/types.ts';

const ADMIN_USER: AuthUser = {
  id: 'u-admin',
  userId: 'u-admin',
  companyId: 'comp-1',
  email: 'admin@coreerp.test',
  fullName: 'Finance Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
};

const COMPANY_PROFILE: CompanyProfile = {
  id: 'comp-1',
  code: 'CORE',
  name: 'CoreERP Industries',
  currency: 'USD',
  roundingPrecision: 2,
  timezone: 'UTC',
  salesInvoiceEnabled: true,
};

const SAMPLE_OPTIONS: VoucherComboboxOption[] = [
  {
    id: 'led-cash',
    code: '1001',
    label: 'Petty Cash Vault',
    group: 'Cash-in-Hand',
    badge: 'CASH',
    badgeTone: 'positive',
  },
  {
    id: 'led-hdfc',
    code: '1020',
    label: 'HDFC Operating Bank',
    group: 'Bank Accounts',
    badge: 'BANK',
    badgeTone: 'info',
  },
  {
    id: 'led-disabled',
    code: '1099',
    label: 'Archived Clearing Account',
    group: 'Suspended Accounts',
    disabled: true,
  },
  {
    id: 'led-rent',
    code: '5100',
    label: 'Office Rent Expense',
    group: 'Indirect Expenses',
    badge: 'EXPENSE',
    badgeTone: 'warning',
  },
];

const CUSTOMERS: CustomerItem[] = [
  {
    id: 'cust-1',
    companyId: 'comp-1',
    code: 'CUST-001',
    name: 'Acme Global Corp',
    email: 'ap@acme.test',
    phone: '+1-555-0100',
    address: '100 Market St',
    taxId: 'GSTIN-ACME-01',
    currency: 'USD',
    paymentTermsDays: 30,
    receivableLedgerId: 'led-ar-1',
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'cust-2',
    companyId: 'comp-1',
    code: 'CUST-002',
    name: 'Beacon Logistics LLC',
    email: 'finance@beacon.test',
    phone: '+1-555-0200',
    address: '200 Harbor Ave',
    taxId: 'GSTIN-BEAC-02',
    currency: 'USD',
    paymentTermsDays: 30,
    receivableLedgerId: 'led-ar-2',
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
];

const CONTRA_LEDGERS: ContraEligibleLedgerItem[] = [
  {
    id: 'led-cash-1',
    code: '1001',
    name: 'Main Cash Register',
    groupId: 'grp-cash',
    groupName: 'Cash-in-Hand',
    rootType: 'ASSET',
    category: 'CASH',
  },
  {
    id: 'led-cash-2',
    code: '1002',
    name: 'Branch Petty Cash',
    groupId: 'grp-cash',
    groupName: 'Cash-in-Hand',
    rootType: 'ASSET',
    category: 'CASH',
  },
  {
    id: 'led-bank-1',
    code: '1010',
    name: 'HDFC Operating Account',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    category: 'BANK',
    bankName: 'HDFC Bank',
  },
  {
    id: 'led-bank-2',
    code: '1011',
    name: 'ICICI Treasury Account',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    category: 'BANK',
    bankName: 'ICICI Bank',
  },
];

const COA_LEDGERS: AccountLedgerItem[] = [
  {
    id: 'led-cash-1',
    companyId: 'comp-1',
    code: '1001',
    name: 'Main Cash Register',
    groupId: 'grp-cash',
    groupName: 'Cash-in-Hand',
    rootType: 'ASSET',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'led-rent',
    companyId: 'comp-1',
    code: '5100',
    name: 'Office Rent Expense',
    groupId: 'grp-exp',
    groupName: 'Indirect Expenses',
    rootType: 'EXPENSE',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'led-sales',
    companyId: 'comp-1',
    code: '4001',
    name: 'Product Sales Revenue',
    groupId: 'grp-inc',
    groupName: 'Direct Income',
    rootType: 'INCOME',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'CREDIT',
    createdAt: '2026-01-01T00:00:00Z',
  },
];

const BANK_ACCOUNTS: CompanyBankAccountItem[] = [
  {
    id: 'bank-1',
    companyId: 'comp-1',
    bankName: 'HDFC Corporate Bank',
    accountHolderName: 'CoreERP Ops',
    accountNumber: 'XXXX-9001',
    accountType: 'CHECKING',
    routingCode: null,
    branchName: 'Main Branch',
    swiftBic: null,
    iban: null,
    currency: 'USD',
    upiId: null,
    isDefault: true,
    isActive: true,
    showOnInvoices: true,
    showOnQuotations: true,
    ledgerId: 'led-bank-1',
    ledgerCode: '1010',
    ledgerName: 'HDFC Operating Account',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

const PV_ELIGIBLE_RESPONSE: PaymentVoucherEligibleLedgersResponse = {
  category: 'SALARY_EMPLOYEE',
  ledgers: [
    {
      id: 'emp-led-1',
      code: '2101',
      name: 'Alice Johnson — Salary Ledger',
      groupId: 'grp-payroll',
      groupName: 'Employee Payables',
      rootType: 'LIABILITY',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      currency: 'USD',
      supportsOutstandingBalance: true,
      allowsContinuousDebit: true,
      outstandingBalance: '4200.0000',
      outstandingBalanceLabel: 'Payable Balance',
      netPayableBalance: '4200.0000',
      currentBalanceType: 'CREDIT',
    },
    {
      id: 'emp-led-2',
      code: '2102',
      name: 'Bob Smith — Salary Ledger',
      groupId: 'grp-payroll',
      groupName: 'Employee Payables',
      rootType: 'LIABILITY',
      paymentClassification: 'EMPLOYEE_PAYABLE',
      currency: 'USD',
      supportsOutstandingBalance: true,
      allowsContinuousDebit: true,
      outstandingBalance: '3150.0000',
      outstandingBalanceLabel: 'Payable Balance',
      netPayableBalance: '3150.0000',
      currentBalanceType: 'CREDIT',
    },
  ],
  advanceLedgers: [],
};

function ComboboxHarness({
  initialValue = '',
  options = SAMPLE_OPTIONS,
  onAsyncSearch,
  isLoading,
  error,
}: {
  initialValue?: string;
  options?: VoucherComboboxOption[];
  onAsyncSearch?: (query: string) => Promise<VoucherComboboxOption[]>;
  isLoading?: boolean;
  error?: string | null;
}) {
  const [val, setVal] = useState(initialValue);
  return (
    <div>
      <label htmlFor="harness-combo">Account Ledger</label>
      <VoucherLedgerCombobox
        id="harness-combo"
        ariaLabel="Account Ledger"
        value={val}
        options={options}
        onChange={(next) => setVal(next)}
        onAsyncSearch={onAsyncSearch}
        isLoading={isLoading}
        error={error}
        allowClear
      />
      <output data-testid="selected-id">{val}</output>
    </div>
  );
}

describe('Phase 3 — Searchable VoucherLedgerCombobox & Tally-Grade Keyboard Navigation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
  });

  // =========================================================================
  // 1 & 2. Arrow-Key Navigation, Search (Name / Code / Group), Enter Selection
  // =========================================================================
  it('supports searching by ledger name, ledger code, and account group, displays code/group, and selects with Arrow keys + Enter', () => {
    render(<ComboboxHarness />);
    const input = screen.getByRole('combobox', { name: /account ledger/i }) as HTMLInputElement;

    // Open with ArrowDown -> highlights first enabled option (index 0: Petty Cash Vault)
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-expanded')).toBe('true');

    const listbox = screen.getByRole('listbox');
    const options = within(listbox).getAllByRole('option');
    expect(options).toHaveLength(4);
    expect(options[0].textContent).toContain('1001');
    expect(options[0].textContent).toContain('Petty Cash Vault');
    expect(options[0].textContent).toContain('Cash-in-Hand');
    expect(options[0].getAttribute('data-highlighted')).toBe('true');

    // ArrowDown moves to HDFC Operating Bank (index 1)
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(within(listbox).getAllByRole('option')[1].getAttribute('data-highlighted')).toBe('true');

    // ArrowDown skips disabled index 2 and lands on Office Rent Expense (index 3)
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(within(listbox).getAllByRole('option')[3].getAttribute('data-highlighted')).toBe('true');

    // ArrowUp skips disabled index 2 back to HDFC Operating Bank (index 1)
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(within(listbox).getAllByRole('option')[1].getAttribute('data-highlighted')).toBe('true');

    // Confirm with Enter
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('selected-id').textContent).toBe('led-hdfc');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.value).toBe('[1020] HDFC Operating Bank');
    // Focus stays predictably on the combobox input
    expect(document.activeElement).toBe(input);

    // Search by ledger code ("5100")
    fireEvent.change(input, { target: { value: '5100' } });
    const codeFiltered = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(codeFiltered).toHaveLength(1);
    expect(codeFiltered[0].textContent).toContain('Office Rent Expense');

    // Search by account group ("Cash-in-Hand")
    fireEvent.change(input, { target: { value: 'Cash-in-Hand' } });
    const groupFiltered = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(groupFiltered).toHaveLength(1);
    expect(groupFiltered[0].textContent).toContain('Petty Cash Vault');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('selected-id').textContent).toBe('led-cash');

    // No-results state
    fireEvent.change(input, { target: { value: 'ZZZZ-NONEXISTENT' } });
    expect(screen.getByText(/No matching accounts found/i)).toBeTruthy();
  });

  // =========================================================================
  // 3. Escape Dropdown Dismissal (without closing parent TallyVoucherEntryModal)
  // =========================================================================
  it('dismisses an open combobox dropdown on first Escape without closing the parent voucher modal, then closes modal on second Escape', () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());

    function ModalWithCombobox() {
      const [ledgerId, setLedgerId] = useState('led-cash');
      return (
        <TallyVoucherEntryModal
          isOpen
          mode="CONTRA"
          title="Test Contra"
          voucherTypeLabel="Contra"
          voucherNumberDisplay="CV-TEST"
          onClose={onClose}
          onSubmit={onSubmit}
          dateControl={<input type="date" aria-label="Date" defaultValue="2026-04-01" />}
          accountHeader={
            <VoucherLedgerCombobox
              id="modal-combo"
              ariaLabel="Source Ledger"
              value={ledgerId}
              options={SAMPLE_OPTIONS}
              onChange={(id) => setLedgerId(id)}
            />
          }
          particularsBody={<input type="text" aria-label="Amount" defaultValue="100" />}
          narrationArea={<textarea aria-label="Narration" rows={2} />}
          submitLabel="Save Voucher"
        />
      );
    }

    render(<ModalWithCombobox />);
    const combo = screen.getByRole('combobox', { name: /source ledger/i }) as HTMLInputElement;

    // Open dropdown and type partial query
    fireEvent.focus(combo);
    fireEvent.change(combo, { target: { value: 'HDFC' } });
    expect(combo.getAttribute('aria-expanded')).toBe('true');

    // First Escape: closes dropdown & restores previous selection, does NOT close parent modal
    fireEvent.keyDown(combo, { key: 'Escape' });
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(combo.value).toBe('[1001] Petty Cash Vault');
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape: now that dropdown is closed, closes parent modal
    fireEvent.keyDown(combo, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // =========================================================================
  // 4, 5, 6, 7, 8, 9 & Ctrl+A: Modal Keyboard Navigation Suite
  // =========================================================================
  it('advances fields on Enter, preserves multiline textarea Enter, traps Tab/Shift+Tab, honors Ctrl+Enter permission & duplicate-submit lock, and does not hijack Ctrl+A', async () => {
    const onClose = vi.fn();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());

    function ModalHarness({
      canSubmit = true,
      submitDisabled = false,
      isSubmitting = false,
    }: {
      canSubmit?: boolean;
      submitDisabled?: boolean;
      isSubmitting?: boolean;
    }) {
      const [val, setVal] = useState('led-cash');
      const [rows, setRows] = useState(['Row 1', 'Row 2']);
      return (
        <TallyVoucherEntryModal
          isOpen
          mode="JOURNAL"
          title="Keyboard Nav Test Modal"
          voucherTypeLabel="Journal Voucher"
          voucherNumberDisplay="JV-TEST"
          onClose={onClose}
          onSubmit={onSubmit}
          canSubmit={canSubmit}
          submitDisabled={submitDisabled}
          isSubmitting={isSubmitting}
          dateControl={
            <input
              type="date"
              aria-label="Voucher Date"
              defaultValue="2026-04-01"
              data-voucher-autofocus="true"
            />
          }
          accountHeader={
            <VoucherLedgerCombobox
              id="nav-combo"
              ariaLabel="Primary Ledger"
              value={val}
              options={SAMPLE_OPTIONS}
              onChange={(next) => setVal(next)}
            />
          }
          particularsBody={
            <div>
              {rows.map((r, idx) => (
                <input
                  key={idx}
                  type="text"
                  aria-label={`Grid Row ${idx + 1}`}
                  data-grid-row={idx}
                  data-grid-col={0}
                  defaultValue={r}
                />
              ))}
              <button type="button" onClick={() => setRows((p) => [...p, `Row ${p.length + 1}`])}>
                Add Row
              </button>
            </div>
          }
          narrationArea={<textarea aria-label="Voucher Narration" rows={3} defaultValue="Line 1" />}
          submitLabel="Save Journal"
        />
      );
    }

    const { rerender } = render(<ModalHarness />);

    const dateInput = screen.getByLabelText('Voucher Date');
    const comboInput = screen.getByRole('combobox', { name: 'Primary Ledger' });
    const row1 = screen.getByLabelText('Grid Row 1');
    const row2 = screen.getByLabelText('Grid Row 2');
    const narration = screen.getByLabelText('Voucher Narration');

    // Initial focus moves automatically to autofocus target inside modal
    await waitFor(() => {
      expect(document.activeElement).toBe(dateInput);
    });

    // Enter advances field-to-field without submitting or auto-adding rows
    fireEvent.keyDown(dateInput, { key: 'Enter' });
    expect(document.activeElement).toBe(comboInput);
    expect(onSubmit).not.toHaveBeenCalled();

    // Enter on closed combobox advances to Grid Row 1
    fireEvent.keyDown(comboInput, { key: 'Enter' });
    expect(document.activeElement).toBe(row1);

    // ArrowDown / ArrowUp navigates between grid rows in same column
    fireEvent.keyDown(row1, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row2);
    fireEvent.keyDown(row2, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(row1);

    // Enter advances through grid rows to narration textarea (no automatic row insertion)
    fireEvent.keyDown(row1, { key: 'Enter' });
    expect(document.activeElement).toBe(row2);
    fireEvent.keyDown(row2, { key: 'Enter' });
    expect(document.activeElement).toBe(narration);
    expect(screen.queryByLabelText('Grid Row 3')).toBeNull();

    // Multiline textarea: plain Enter is NOT prevented (allows newline) and does NOT move focus away
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    narration.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(narration);

    // Ctrl+A is NOT intercepted or hijacked
    const ctrlAEvent = new KeyboardEvent('keydown', {
      key: 'a',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    narration.dispatchEvent(ctrlAEvent);
    expect(ctrlAEvent.defaultPrevented).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Tab containment: Shift+Tab on first focusable wraps to last focusable; Tab on last wraps to first
    const closeBtn = screen.getByRole('button', { name: /Close Keyboard Nav Test Modal/i });
    const submitBtn = screen.getByRole('button', { name: 'Save Journal' });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(submitBtn);
    fireEvent.keyDown(submitBtn, { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn);

    // Ctrl+Enter submits when permitted, and prevents duplicate submission on rapid repeat in same tick
    narration.focus();
    fireEvent.keyDown(narration, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(narration, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    // Blocked when isSubmitting is true
    onSubmit.mockClear();
    rerender(<ModalHarness isSubmitting />);
    fireEvent.keyDown(narration, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();

    // Blocked when canSubmit is false (lacks permission)
    rerender(<ModalHarness canSubmit={false} />);
    fireEvent.keyDown(narration, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();

    // Blocked when submitDisabled is true (form invalid / unbalanced)
    rerender(<ModalHarness canSubmit submitDisabled />);
    fireEvent.keyDown(narration, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 11. Asynchronous Search, Loading/Error States & Stale-Result Protection
  // =========================================================================
  it('protects against stale out-of-order async search results and renders loading and error states', async () => {
    let resolveFirst!: (opts: VoucherComboboxOption[]) => void;
    let resolveSecond!: (opts: VoucherComboboxOption[]) => void;

    const asyncSearch = vi.fn((query: string) => {
      if (query === 'first') {
        return new Promise<VoucherComboboxOption[]>((res) => {
          resolveFirst = res;
        });
      }
      if (query === 'second') {
        return new Promise<VoucherComboboxOption[]>((res) => {
          resolveSecond = res;
        });
      }
      if (query === 'boom') {
        return Promise.reject(new Error('Directory search unavailable'));
      }
      return Promise.resolve([]);
    });

    render(<ComboboxHarness options={[]} onAsyncSearch={asyncSearch} />);
    const input = screen.getByRole('combobox', { name: /account ledger/i });

    // Trigger first slow search
    fireEvent.change(input, { target: { value: 'first' } });
    expect(within(screen.getByRole('listbox')).getByRole('status').textContent).toContain(
      'Loading accounts'
    );

    // Trigger second newer search before first resolves
    fireEvent.change(input, { target: { value: 'second' } });

    // Resolve SECOND search first -> shows Second Result
    resolveSecond([{ id: 'new-1', code: '9002', label: 'Fresh Second Result', group: 'Assets' }]);
    await waitFor(() => {
      expect(screen.getByRole('option').textContent).toContain('Fresh Second Result');
    });

    // Now resolve FIRST stale search -> MUST be discarded!
    resolveFirst([{ id: 'stale-1', code: '9001', label: 'Stale First Result', group: 'Assets' }]);
    await new Promise((r) => setTimeout(r, 15));
    expect(screen.queryByText(/Stale First Result/i)).toBeNull();
    expect(screen.getByRole('option').textContent).toContain('Fresh Second Result');

    // Trigger error search -> renders alert error state cleanly
    fireEvent.change(input, { target: { value: 'boom' } });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Directory search unavailable');
    });
  });

  // =========================================================================
  // 10. Keyboard Interaction Across ALL FIVE Voucher Types
  // =========================================================================
  it('Receipt Voucher: supports searchable Cash/Bank & Customer comboboxes with keyboard selection and Escape dropdown dismissal', async () => {
    vi.spyOn(api, 'getReceipts').mockResolvedValue([]);
    vi.spyOn(api, 'getCustomers').mockResolvedValue(CUSTOMERS);
    vi.spyOn(api, 'getReceiptEligibleLedgers').mockResolvedValue({
      ledgers: CONTRA_LEDGERS,
      cashLedgers: CONTRA_LEDGERS.filter((l) => l.category === 'CASH'),
      bankLedgers: CONTRA_LEDGERS.filter((l) => l.category === 'BANK'),
    });
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(BANK_ACCOUNTS);
    vi.spyOn(api, 'getInvoices').mockResolvedValue([]);

    render(<ReceiptsPage currentUser={ADMIN_USER} companyProfile={COMPANY_PROFILE} />);
    const openBtn = await screen.findByRole('button', { name: /Record Receipt/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    const receivingCombo = within(dialog).getByRole('combobox', {
      name: /Deposited To \(Cash\/Bank Ledger\)/i,
    }) as HTMLInputElement;
    const customerCombo = within(dialog).getByRole('combobox', {
      name: /^Customer$/i,
    }) as HTMLInputElement;

    // Filter receiving ledger by code "1010" and select via Enter
    fireEvent.change(receivingCombo, { target: { value: '1010' } });
    fireEvent.keyDown(receivingCombo, { key: 'Enter' });
    expect(receivingCombo.getAttribute('data-selected-value')).toBe('led-bank-1');

    // Open customer dropdown, press Escape -> dropdown closes, Receipt modal stays open
    fireEvent.change(customerCombo, { target: { value: 'Beacon' } });
    expect(customerCombo.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(customerCombo, { key: 'Escape' });
    expect(customerCombo.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Filter customer by code "CUST-002" and confirm with Enter
    fireEvent.change(customerCombo, { target: { value: 'CUST-002' } });
    fireEvent.keyDown(customerCombo, { key: 'Enter' });
    expect(customerCombo.getAttribute('data-selected-value')).toBe('cust-2');
  });

  it('Payment Voucher: preserves 1->2->3 order with searchable Paid To and Bank comboboxes via keyboard', async () => {
    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(BANK_ACCOUNTS);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue(PV_ELIGIBLE_RESPONSE);

    render(<PaymentVouchersPage currentUser={ADMIN_USER} companyProfile={COMPANY_PROFILE} />);
    const openBtn = await screen.findByRole('button', { name: /New Payment Voucher/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    const paidToCombo = within(dialog).getByRole('combobox', {
      name: /2\. Paid To Ledger/i,
    }) as HTMLInputElement;
    const bankCombo = within(dialog).getByRole('combobox', {
      name: /3\. Payment From Bank \/ Cash Account/i,
    }) as HTMLInputElement;

    await waitFor(() => {
      expect(paidToCombo.disabled).toBe(false);
    });

    // Search Paid To by code "2102" and select with Enter
    fireEvent.change(paidToCombo, { target: { value: '2102' } });
    fireEvent.keyDown(paidToCombo, { key: 'Enter' });
    expect(paidToCombo.getAttribute('data-selected-value')).toBe('emp-led-2');
    expect(paidToCombo.value).toContain('Bob Smith');

    // Bank combobox already pre-selected to default mapped bank
    expect(bankCombo.getAttribute('data-selected-value')).toBe('bank-1');
  });

  it('Quotation: uses searchable Customer combobox, preserves non-accounting shell, and retains focus when adding/removing items', async () => {
    vi.spyOn(api, 'getQuotations').mockResolvedValue([]);
    vi.spyOn(api, 'getCustomers').mockResolvedValue(CUSTOMERS);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(BANK_ACCOUNTS);

    render(<QuotationsPage currentUser={ADMIN_USER} companyProfile={COMPANY_PROFILE} />);
    const openBtn = await screen.findByRole('button', { name: /New Quotation/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    // Strictly non-accounting: no Dr/Cr preview
    expect(within(dialog).queryByTestId('tally-voucher-drcr-preview')).toBeNull();

    // Select customer via keyboard in upgraded CustomerSelectorWithCreate combobox
    const customerCombo = within(dialog).getByRole('combobox', { name: /^Customer$/i });
    fireEvent.change(customerCombo, { target: { value: 'Acme' } });
    fireEvent.keyDown(customerCombo, { key: 'Enter' });
    expect(customerCombo.getAttribute('data-selected-value')).toBe('cust-1');

    // Add Item -> focus moves to Line 2 description textarea
    const addItemBtn = within(dialog).getByRole('button', { name: /Add Item/i });
    fireEvent.click(addItemBtn);
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(dialog).getByLabelText('Line 2 description and remarks')
      );
    });

    // ArrowDown / ArrowUp between Qty cells across rows
    const qtyRow0 = dialog.querySelector<HTMLInputElement>('[data-grid-row="0"][data-grid-col="1"]')!;
    const qtyRow1 = dialog.querySelector<HTMLInputElement>('[data-grid-row="1"][data-grid-col="1"]')!;
    qtyRow0.focus();
    fireEvent.keyDown(qtyRow0, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(qtyRow1);

    // Remove Line 2 -> focus moves cleanly back to Line 1 description (never lost)
    const removeBtn = within(dialog).getByRole('button', { name: /Remove line 2/i });
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(dialog).getByLabelText('Line 1 description and remarks')
      );
    });
  });

  it('Contra Voucher: filters modality accounts inside searchable Source & Destination comboboxes with keyboard selection', async () => {
    vi.spyOn(api, 'getContraEntries').mockResolvedValue([]);
    vi.spyOn(api, 'getContraEligibleLedgers').mockResolvedValue({
      ledgers: CONTRA_LEDGERS,
      cashLedgers: CONTRA_LEDGERS.filter((l) => l.category === 'CASH'),
      bankLedgers: CONTRA_LEDGERS.filter((l) => l.category === 'BANK'),
    });

    render(<ContraEntriesPage currentUser={ADMIN_USER} companyProfile={COMPANY_PROFILE} />);
    const openBtn = await screen.findByRole('button', { name: /New Contra Entry/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    const sourceCombo = within(dialog).getByRole('combobox', {
      name: /Source Account/i,
    }) as HTMLInputElement;
    const destCombo = within(dialog).getByRole('combobox', {
      name: /Destination Account/i,
    }) as HTMLInputElement;

    // Under CASH_TO_BANK, Source only lists Cash ledgers; filter by code 1002 and confirm via Enter
    fireEvent.change(sourceCombo, { target: { value: '1002' } });
    fireEvent.keyDown(sourceCombo, { key: 'Enter' });
    expect(sourceCombo.getAttribute('data-selected-value')).toBe('led-cash-2');

    // Destination only lists Bank ledgers; filter by group/name "ICICI" and confirm via Enter
    fireEvent.change(destCombo, { target: { value: 'ICICI' } });
    fireEvent.keyDown(destCombo, { key: 'Enter' });
    expect(destCombo.getAttribute('data-selected-value')).toBe('led-bank-2');
  });

  it('Journal Voucher: supports per-line searchable ledger comboboxes, grid row Arrow navigation, and focus retention on Add/Remove Line', async () => {
    vi.spyOn(api, 'getJournals').mockResolvedValue([]);
    vi.spyOn(api, 'getAccountLedgers').mockResolvedValue(COA_LEDGERS);

    render(<JournalEntriesPage currentUser={ADMIN_USER} companyProfile={COMPANY_PROFILE} />);
    const openBtn = await screen.findByRole('button', { name: /New Journal Voucher/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog');
    const line0Ledger = within(dialog).getByTestId('journal-line-ledger-0') as HTMLInputElement;
    const line1Ledger = within(dialog).getByTestId('journal-line-ledger-1') as HTMLInputElement;

    // Search Line 1 by group ("Indirect Expenses") and select with Enter
    fireEvent.change(line0Ledger, { target: { value: 'Indirect Expenses' } });
    fireEvent.keyDown(line0Ledger, { key: 'Enter' });
    expect(line0Ledger.getAttribute('data-selected-value')).toBe('led-rent');

    // Search Line 2 by code ("1001") and select with Enter
    fireEvent.change(line1Ledger, { target: { value: '1001' } });
    fireEvent.keyDown(line1Ledger, { key: 'Enter' });
    expect(line1Ledger.getAttribute('data-selected-value')).toBe('led-cash-1');

    // ArrowDown from Row 0 Debit cell moves focus to Row 1 Debit cell
    const debitRow0 = dialog.querySelector<HTMLInputElement>('[data-grid-row="0"][data-grid-col="2"]')!;
    const debitRow1 = dialog.querySelector<HTMLInputElement>('[data-grid-row="1"][data-grid-col="2"]')!;
    debitRow0.focus();
    fireEvent.keyDown(debitRow0, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(debitRow1);

    // Add Line -> focus moves to newly added Line 3 ledger combobox
    const addLineBtn = within(dialog).getByRole('button', { name: /Add Line/i });
    fireEvent.click(addLineBtn);
    await waitFor(() => {
      expect(document.activeElement).toBe(within(dialog).getByTestId('journal-line-ledger-2'));
    });

    // Remove Line 3 -> focus returns cleanly to Line 2 ledger combobox
    const removeLine3Btn = within(dialog).getByRole('button', { name: /Remove posting line 3/i });
    fireEvent.click(removeLine3Btn);
    await waitFor(() => {
      expect(document.activeElement).toBe(within(dialog).getByTestId('journal-line-ledger-1'));
    });
  });
});
