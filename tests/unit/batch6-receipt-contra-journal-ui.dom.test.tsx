// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyProfile,
  ContraEntryItem,
  CustomerItem,
  CustomerReceiptItem,
  JournalEntryItem,
} from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getReceipts: vi.fn(),
  getReceipt: vi.fn(),
  getReceiptEligibleLedgers: vi.fn(),
  getCustomers: vi.fn(),
  getLedgers: vi.fn(),
  getCompanyBankAccounts: vi.fn(),
  getInvoices: vi.fn(),
  createReceipt: vi.fn(),
  voidReceipt: vi.fn(),
  getJournals: vi.fn(),
  getAccountLedgers: vi.fn(),
  createJournal: vi.fn(),
  postJournal: vi.fn(),
  reverseJournal: vi.fn(),
  getContraEntries: vi.fn(),
  getContraEligibleLedgers: vi.fn(),
  createContraEntry: vi.fn(),
  postContraEntry: vi.fn(),
  reverseContraEntry: vi.fn(),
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
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';

const companyProfile: CompanyProfile = {
  id: 'comp-b6-1',
  code: 'CORE',
  name: 'CoreERP Batch 6 Corp',
  legalName: 'CoreERP Batch 6 Pvt Ltd',
  address: '100 Finance Tower, Bengaluru',
  taxId: '29AABCC1234F1Z5',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
};

const approverUser: AuthUser = {
  id: 'user-approver-1',
  userId: 'user-approver-1',
  companyId: 'comp-b6-1',
  email: 'approver@coreerp.test',
  fullName: 'Chief Accountant',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  isPreview: false,
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
    RECEIPT: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false, APPROVE: true },
  },
};

const creatorOnlyUser: AuthUser = {
  ...approverUser,
  id: 'user-creator-1',
  userId: 'user-creator-1',
  role: 'VICE_ADMIN',
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: false, DEACTIVATE: false, APPROVE: false },
    RECEIPT: { VIEW: true, CREATE: true, EDIT: false, DEACTIVATE: false, APPROVE: false },
  },
};

const viewOnlyUser: AuthUser = {
  ...approverUser,
  id: 'user-viewer-1',
  userId: 'user-viewer-1',
  role: 'EMPLOYEE',
  effectivePermissions: {
    ACCOUNTING: { VIEW: true, CREATE: false, EDIT: false, DEACTIVATE: false, APPROVE: false },
    RECEIPT: { VIEW: true, CREATE: false, EDIT: false, DEACTIVATE: false, APPROVE: false },
  },
};

const customerA: CustomerItem = {
  id: 'cust-a',
  companyId: 'comp-b6-1',
  code: 'CUST-001',
  name: 'Alpha Industries',
  customerType: 'BUSINESS',
  email: 'billing@alpha.test',
  phone: null,
  address: null,
  taxId: null,
  currency: 'USD',
  paymentTermsDays: 30,
  receivableLedgerId: 'ldr-ar',
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const activeLedgers: AccountLedgerItem[] = [
  {
    id: 'ldr-cash-1',
    companyId: 'comp-b6-1',
    code: '1010',
    name: 'Main Cash Box',
    rootType: 'ASSET',
    groupId: 'grp-1',
    groupName: 'Cash in Hand',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'ldr-exp-1',
    companyId: 'comp-b6-1',
    code: '5010',
    name: 'Office Rent Expense',
    rootType: 'EXPENSE',
    groupId: 'grp-5',
    groupName: 'Operating Expenses',
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const sampleReceipt: CustomerReceiptItem = {
  id: 'rct-b6-1',
  companyId: 'comp-b6-1',
  receiptNumber: 'REC-2026-00010',
  receiptDate: '2026-06-10',
  customerId: 'cust-a',
  customerName: 'Alpha Industries',
  currency: 'USD',
  amount: '1000.0000',
  allocatedTotal: '600.0000',
  unallocatedAmount: '400.0000',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-12345',
  receivingLedgerId: 'ldr-bank-1',
  receivingLedgerName: 'HDFC Operating Account',
  receivableLedgerId: 'ldr-ar',
  receivableLedgerName: 'Accounts Receivable',
  journalEntryId: 'je-rct-1',
  journalVoucherNumber: 'JV-2026-00010',
  status: 'POSTED',
  notes: 'Partial settlement with advance',
  voidedAt: null,
  voidedByUserName: null,
  voidReason: null,
  createdByUserName: 'Chief Accountant',
  createdAt: '2026-06-10T10:00:00.000Z',
  allocations: [],
};

const manualPostedJournal: JournalEntryItem = {
  id: 'je-manual-1',
  companyId: 'comp-b6-1',
  voucherNumber: 'JV-2026-00101',
  entryDate: '2026-06-12',
  reference: 'RENT-JUN',
  narration: 'June office rent accrual',
  status: 'POSTED',
  totalDebit: '1200.0000',
  totalCredit: '1200.0000',
  postedAt: '2026-06-12T10:00:00.000Z',
  postedByUserName: 'Chief Accountant',
  reversedAt: null,
  reversedByUserName: null,
  reversalOfId: null,
  reversalOfVoucherNumber: null,
  reversedByVoucherNumber: null,
  sourceModule: 'MANUAL',
  isReversibleDirectly: true,
  createdByUserName: 'Chief Accountant',
  createdAt: '2026-06-12T09:00:00.000Z',
  lines: [
    {
      id: 'jl-1',
      ledgerId: 'ldr-exp-1',
      ledgerCode: '5010',
      ledgerName: 'Office Rent Expense',
      lineNumber: 1,
      debit: '1200.0000',
      credit: '0.0000',
      description: 'Rent line',
    },
    {
      id: 'jl-2',
      ledgerId: 'ldr-cash-1',
      ledgerCode: '1010',
      ledgerName: 'Main Cash Box',
      lineNumber: 2,
      debit: '0.0000',
      credit: '1200.0000',
      description: 'Cash line',
    },
  ],
};

const contraDraftJournal: JournalEntryItem = {
  ...manualPostedJournal,
  id: 'je-contra-draft',
  voucherNumber: 'CV-2026-00050',
  status: 'DRAFT',
  sourceModule: 'CONTRA',
  isReversibleDirectly: false,
  narration: '[CONTRA:CASH_TO_BANK] Cash deposit',
};

const receiptPostedJournal: JournalEntryItem = {
  ...manualPostedJournal,
  id: 'je-receipt-posted',
  voucherNumber: 'JV-2026-00102',
  status: 'POSTED',
  sourceModule: 'RECEIPT',
  isReversibleDirectly: false,
  narration: 'Customer receipt posting',
};

const reversedManualJournal: JournalEntryItem = {
  ...manualPostedJournal,
  id: 'je-manual-rev',
  voucherNumber: 'JV-2026-00103',
  status: 'REVERSED',
  reversedByVoucherNumber: 'JV-2026-00104',
  reversalOfId: null,
  sourceModule: 'MANUAL',
  isReversibleDirectly: false,
};

describe('Batch 6 UI Hardening — ReceiptsPage (H1/H2/RBAC), JournalEntriesPage (H3/Filters/DeepLink/Gating), PrintableDocumentView (H5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.getReceipts.mockResolvedValue([sampleReceipt]);
    apiMocks.getCustomers.mockResolvedValue([customerA]);
    apiMocks.getReceiptEligibleLedgers.mockResolvedValue({
      ledgers: [
        {
          id: 'ldr-bank-1',
          code: '1020',
          name: 'HDFC Operating Account',
          groupId: 'grp-1',
          groupName: 'Bank Accounts',
          rootType: 'ASSET',
          category: 'BANK',
          bankAccountId: 'cba-1',
          bankName: 'HDFC Bank',
        },
        {
          id: 'ldr-cash-1',
          code: '1010',
          name: 'Main Cash Box',
          groupId: 'grp-1',
          groupName: 'Cash in Hand',
          rootType: 'ASSET',
          category: 'CASH',
        },
      ],
      cashLedgers: [],
      bankLedgers: [],
    });
    apiMocks.getCompanyBankAccounts.mockResolvedValue([]);
    apiMocks.getInvoices.mockResolvedValue([]);
    apiMocks.getAccountLedgers.mockResolvedValue(activeLedgers);
    apiMocks.getJournals.mockResolvedValue([
      manualPostedJournal,
      contraDraftJournal,
      receiptPostedJournal,
      reversedManualJournal,
    ]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('H1 + H2 + RBAC: ReceiptsPage loads eligible ledgers via getReceiptEligibleLedgers, displays Unallocated column, supports customer filter, and gates Record/Void buttons', async () => {
    const user = userEvent.setup();

    // 1. View-only user cannot see Record Receipt or Void buttons
    const { unmount } = render(
      <ReceiptsPage currentUser={viewOnlyUser} companyProfile={companyProfile} />
    );
    expect(await screen.findByText('REC-2026-00010')).toBeTruthy();
    expect(apiMocks.getReceiptEligibleLedgers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Record Receipt/i })).toBeNull();
    expect(screen.queryByTitle('Void Receipt & Reverse Accounting')).toBeNull();

    // H2: Unallocated amount ($400.00) and Unallocated column header are clearly visible in table
    expect(screen.getByText('Unallocated')).toBeTruthy();
    expect(screen.getByText('$400.00')).toBeTruthy();

    // Customer filter triggers api.getReceipts with customerId
    const customerFilterSelect = screen.getByLabelText('Filter by customer');
    await user.selectOptions(customerFilterSelect, 'cust-a');
    await waitFor(() => {
      expect(apiMocks.getReceipts).toHaveBeenLastCalledWith(
        expect.objectContaining({ customerId: 'cust-a' })
      );
    });
    unmount();

    // 2. Creator without RECEIPT:APPROVE sees Record Receipt but NOT Void
    render(<ReceiptsPage currentUser={creatorOnlyUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('REC-2026-00010')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Record Receipt/i })).toBeTruthy();
    expect(screen.queryByTitle('Void Receipt & Reverse Accounting')).toBeNull();
  });

  it('ReceiptsPage retains stable client idempotencyKey across transient submission retry', async () => {
    apiMocks.createReceipt
      .mockRejectedValueOnce(new ApiError('Transient timeout', 503, 'TIMEOUT'))
      .mockResolvedValueOnce({
        id: 'rct-created-1',
        receiptNumber: 'REC-2026-00011',
        journalVoucherNumber: 'JV-2026-00011',
      });

    render(<ReceiptsPage currentUser={approverUser} companyProfile={companyProfile} />);
    expect(await screen.findByText('REC-2026-00010')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Record Receipt/i }));
    const customerCombo = screen.getByLabelText(/^Customer/i);
    fireEvent.click(customerCombo);
    const custLb = document.getElementById(customerCombo.getAttribute('aria-controls') || '')!;
    const alphaOpt = within(custLb)
      .getAllByRole('option')
      .find((o) => (o.textContent || '').includes('Alpha Industries'))!;
    fireEvent.click(alphaOpt);
    fireEvent.change(screen.getByLabelText(/Amount Received/i), { target: { value: '500' } });

    const submitBtn = screen.getByRole('button', { name: /Record Payment & Post/i });
    const form = submitBtn.closest('form')!;

    // First attempt fails transiently
    fireEvent.submit(form);
    expect(await screen.findByText('Transient timeout')).toBeTruthy();
    expect(apiMocks.createReceipt).toHaveBeenCalledTimes(1);
    const firstKey = apiMocks.createReceipt.mock.calls[0][0].idempotencyKey;
    expect(typeof firstKey).toBe('string');
    expect(firstKey.startsWith('rct-')).toBe(true);

    // Retry reuses the exact same idempotencyKey
    fireEvent.submit(form);
    await waitFor(() => {
      expect(apiMocks.createReceipt).toHaveBeenCalledTimes(2);
    });
    const secondKey = apiMocks.createReceipt.mock.calls[1][0].idempotencyKey;
    expect(secondKey).toBe(firstKey);
  });

  it('H3 + Gating + Filters + Deep-link: JournalEntriesPage shows Save & Post Immediately only for ACCOUNTING:APPROVE, gates Contra/non-manual actions, supports filters and deep-link opening', async () => {
    const user = userEvent.setup();
    const onInitialVoucherConsumed = vi.fn();

    // 1. Creator-only user: no Save & Post Immediately, no Post/Reverse row buttons
    const { unmount } = render(
      <JournalEntriesPage currentUser={creatorOnlyUser} companyProfile={companyProfile} />
    );
    expect(await screen.findByText('JV-2026-00101')).toBeTruthy();
    expect(screen.queryByTitle('Post Journal')).toBeNull();
    expect(screen.queryByTitle('Reverse Voucher')).toBeNull();

    await user.click(screen.getByRole('button', { name: /New Journal Voucher/i }));
    expect(screen.getByRole('button', { name: /Save as Draft Voucher/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save & Post Immediately/i })).toBeNull();
    unmount();

    // 2. Approver user with deep-link initialVoucherNumber='JV-2026-00103'
    apiMocks.createJournal.mockResolvedValue({
      ...manualPostedJournal,
      id: 'je-autopost-1',
      voucherNumber: 'JV-2026-00200',
      status: 'POSTED',
    });

    render(
      <JournalEntriesPage
        currentUser={approverUser}
        companyProfile={companyProfile}
        initialVoucherNumber="JV-2026-00103"
        onInitialVoucherConsumed={onInitialVoucherConsumed}
      />
    );

    await waitFor(() => {
      expect(onInitialVoucherConsumed).toHaveBeenCalledTimes(1);
    });

    // Deep-linked voucher auto-opens its view modal showing reversal lineage
    expect(await screen.findByText('JV-2026-00104')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /^Close$/i }));

    // Contra DRAFT row must NOT show Post button; Receipt POSTED row must NOT show Reverse button; only manual POSTED row shows Reverse
    expect(screen.queryByTitle('Post Journal')).toBeNull();
    const reverseButtons = screen.getAllByTitle('Reverse Voucher');
    expect(reverseButtons).toHaveLength(1);

    // Filter by sourceModule and ledgerId
    await user.selectOptions(screen.getByLabelText('Filter by source module'), 'MANUAL');
    await user.selectOptions(screen.getByLabelText('Filter by ledger'), 'ldr-cash-1');
    await waitFor(() => {
      expect(apiMocks.getJournals).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceModule: 'MANUAL',
          ledgerId: 'ldr-cash-1',
        })
      );
    });

    // H3: Approver creates journal using Save & Post Immediately -> sends autoPost: true + idempotencyKey
    await user.click(screen.getByRole('button', { name: /New Journal Voucher/i }));
    fireEvent.change(screen.getByPlaceholderText(/Office supplies purchase/i), {
      target: { value: 'Immediate accrual' },
    });

    const selectLineLedger = (testId: string, name: string) => {
      const combo = screen.getByTestId(testId);
      fireEvent.click(combo);
      const lb = document.getElementById(combo.getAttribute('aria-controls') || '')!;
      const opt = within(lb)
        .getAllByRole('option')
        .find((o) => (o.textContent || '').includes(name))!;
      fireEvent.click(opt);
    };
    selectLineLedger('journal-line-ledger-0', 'Office Rent Expense');
    selectLineLedger('journal-line-ledger-1', 'Main Cash Box');

    const amountInputs = screen.getAllByPlaceholderText('0.0000');
    fireEvent.change(amountInputs[0], { target: { value: '250' } }); // line 1 debit
    fireEvent.change(amountInputs[3], { target: { value: '250' } }); // line 2 credit

    const autoPostBtn = screen.getByRole('button', { name: /Save & Post Immediately/i });
    await user.click(autoPostBtn);

    await waitFor(() => {
      expect(apiMocks.createJournal).toHaveBeenCalledWith(
        expect.objectContaining({
          narration: 'Immediate accrual',
          autoPost: true,
          idempotencyKey: expect.stringMatching(/^jv-/),
        })
      );
    });
  });

  it('JournalEntriesPage enables New Journal Voucher in Preview Mode', async () => {
    const previewUser: AuthUser = { ...approverUser, isPreview: true };
    render(<JournalEntriesPage currentUser={previewUser} companyProfile={companyProfile} />);

    const newBtn = (await screen.findByRole('button', {
      name: /New Journal Voucher/i,
    })) as HTMLButtonElement;
    expect(newBtn.disabled).toBe(false);
    fireEvent.click(newBtn);
    expect(screen.getByText('Create Double-Entry Journal Voucher')).toBeTruthy();
  });

  it('H5: PrintableDocumentView renders branded CONTRA and JOURNAL vouchers and invokes window.print()', async () => {
    const printSpy = vi.fn();
    Object.defineProperty(window, 'print', {
      value: printSpy,
      configurable: true,
      writable: true,
    });
    const onClose = vi.fn();

    const contraEntry: ContraEntryItem = {
      id: 'cv-print-1',
      companyId: 'comp-b6-1',
      voucherNumber: 'CV-2026-00077',
      entryDate: '2026-06-15',
      contraType: 'CASH_TO_BANK',
      sourceLedgerId: 'ldr-cash-1',
      sourceLedgerCode: '1010',
      sourceLedgerName: 'Main Cash Box',
      destinationLedgerId: 'ldr-bank-1',
      destinationLedgerCode: '1020',
      destinationLedgerName: 'HDFC Operating Account',
      amount: '500.0000',
      status: 'REVERSED',
      reference: 'SLIP-77',
      narration: 'Cash deposit to bank',
      postedAt: '2026-06-15T10:00:00.000Z',
      postedByUserName: 'Chief Accountant',
      reversedAt: '2026-06-16T10:00:00.000Z',
      reversedByUserName: 'Chief Accountant',
      reversalOfId: null,
      reversedByVoucherNumber: 'CV-2026-00078',
      createdByUserName: 'Chief Accountant',
      createdAt: '2026-06-15T09:00:00.000Z',
      lines: [
        {
          id: 'l-1',
          ledgerId: 'ldr-bank-1',
          ledgerCode: '1020',
          ledgerName: 'HDFC Operating Account',
          lineNumber: 1,
          debit: '500.0000',
          credit: '0.0000',
          description: null,
        },
        {
          id: 'l-2',
          ledgerId: 'ldr-cash-1',
          ledgerCode: '1010',
          ledgerName: 'Main Cash Box',
          lineNumber: 2,
          debit: '0.0000',
          credit: '500.0000',
          description: null,
        },
      ],
    };

    const { rerender } = render(
      <PrintableDocumentView
        document={{ type: 'CONTRA', data: contraEntry }}
        companyProfile={companyProfile}
        currentUser={approverUser}
        onClose={onClose}
      />
    );

    expect(screen.getAllByText('CONTRA VOUCHER').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('CV-2026-00077').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/CoreERP Batch 6 Corp/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/CV-2026-00078/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/REVERSED VOUCHER/i).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: /Print \/ Save as PDF/i }));
    expect(printSpy).toHaveBeenCalledTimes(1);

    // Rerender as JOURNAL voucher
    rerender(
      <PrintableDocumentView
        document={{
          type: 'JOURNAL',
          data: {
            ...manualPostedJournal,
            status: 'DRAFT',
            voucherNumber: 'JV-2026-00333',
          },
        }}
        companyProfile={companyProfile}
        currentUser={approverUser}
        onClose={onClose}
      />
    );

    expect(screen.getAllByText('JOURNAL VOUCHER').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('JV-2026-00333').length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByText(/DRAFT VOUCHER — NOT POSTED TO GENERAL LEDGER/i).length
    ).toBeGreaterThanOrEqual(1);
  });
});
