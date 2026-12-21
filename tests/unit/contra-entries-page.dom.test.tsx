// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ContraEntriesPage,
  filterPreviewContraEligibleLedgers,
} from '../../src/client/pages/ContraEntriesPage.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AccountLedgerItem,
  AuthUser,
  ContraEligibleLedgerItem,
  ContraEntryItem,
} from '../../src/shared/types.ts';

vi.mock('../../src/client/services/api.ts', () => {
  class MockApiError extends Error {
    statusCode: number;
    code: string;
    constructor(message: string, statusCode = 400, code = 'BAD_REQUEST') {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
    }
  }
  return {
    ApiError: MockApiError,
    api: {
      getContraEntries: vi.fn(),
      getContraEligibleLedgers: vi.fn(),
      getAccountLedgers: vi.fn(),
      createContraEntry: vi.fn(),
      postContraEntry: vi.fn(),
      reverseContraEntry: vi.fn(),
    },
  };
});

describe('ContraEntriesPage — Live Eligible Ledgers & ACCOUNTING:APPROVE UI Controls (G5)', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';

  const eligibleLedgers: ContraEligibleLedgerItem[] = [
    {
      id: 'ledger-cash-1',
      code: '1001',
      name: 'Main Cash Box',
      groupId: 'grp-cash',
      groupName: 'Cash in Hand',
      rootType: 'ASSET',
      category: 'CASH',
    },
    {
      id: 'ledger-bank-1',
      code: '1010',
      name: 'HDFC Operating Account',
      groupId: 'grp-bank',
      groupName: 'Bank Accounts',
      rootType: 'ASSET',
      category: 'BANK',
      bankAccountId: 'cba-1',
      bankName: 'HDFC Bank',
      accountHolderName: 'Acme Corp',
      accountType: 'CURRENT',
    },
  ];

  const draftEntry: ContraEntryItem = {
    id: 'contra-draft-1',
    companyId,
    voucherNumber: 'CV-2026-0001',
    entryDate: '2026-03-15',
    contraType: 'CASH_TO_BANK',
    sourceLedgerId: 'ledger-cash-1',
    sourceLedgerCode: '1001',
    sourceLedgerName: 'Main Cash Box',
    destinationLedgerId: 'ledger-bank-1',
    destinationLedgerCode: '1010',
    destinationLedgerName: 'HDFC Operating Account',
    amount: '1500.0000',
    status: 'DRAFT',
    reference: 'DEP-001',
    narration: 'Cash deposit draft',
    postedAt: null,
    postedByUserName: null,
    reversedAt: null,
    reversedByUserName: null,
    reversalOfId: null,
    createdByUserName: 'Accounting Clerk',
    createdAt: '2026-03-15T09:00:00.000Z',
    lines: [
      {
        id: 'jl-1',
        ledgerId: 'ledger-bank-1',
        ledgerCode: '1010',
        ledgerName: 'HDFC Operating Account',
        lineNumber: 1,
        debit: '1500.0000',
        credit: '0.0000',
        description: null,
      },
      {
        id: 'jl-2',
        ledgerId: 'ledger-cash-1',
        ledgerCode: '1001',
        ledgerName: 'Main Cash Box',
        lineNumber: 2,
        debit: '0.0000',
        credit: '1500.0000',
        description: null,
      },
    ],
  };

  const creatorOnlyUser: AuthUser = {
    id: 'user-clerk-1',
    userId: 'user-clerk-1',
    companyId,
    email: 'clerk@company.com',
    fullName: 'Accounting Clerk',
    role: 'VICE_ADMIN',
    isActive: true,
    tokenVersion: 1,
    isPreview: false,
    effectivePermissions: {
      ACCOUNTING: {
        VIEW: true,
        CREATE: true,
        EDIT: false,
        DEACTIVATE: false,
        APPROVE: false,
      },
    },
  };

  const approverUser: AuthUser = {
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId,
    email: 'admin@company.com',
    fullName: 'Finance Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isPreview: false,
    effectivePermissions: {
      ACCOUNTING: {
        VIEW: true,
        CREATE: true,
        EDIT: true,
        DEACTIVATE: false,
        APPROVE: true,
      },
    },
  };

  const adminWithApproveDeniedUser: AuthUser = {
    ...approverUser,
    id: 'user-admin-denied',
    userId: 'user-admin-denied',
    effectivePermissions: {
      ACCOUNTING: {
        VIEW: true,
        CREATE: true,
        EDIT: true,
        DEACTIVATE: false,
        APPROVE: false,
      },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    (api.getContraEntries as any).mockResolvedValue([draftEntry]);
    (api.getContraEligibleLedgers as any).mockResolvedValue({
      ledgers: eligibleLedgers,
      cashLedgers: [eligibleLedgers[0]],
      bankLedgers: [eligibleLedgers[1]],
    });
    (api.postContraEntry as any).mockResolvedValue({
      ...draftEntry,
      status: 'POSTED',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('calls api.getContraEligibleLedgers() and never calls api.getAccountLedgers() in live mode', async () => {
    render(<ContraEntriesPage currentUser={approverUser} />);

    await waitFor(() => {
      expect(screen.getByText('CV-2026-0001')).toBeTruthy();
    });

    expect(api.getContraEligibleLedgers).toHaveBeenCalledTimes(1);
    expect(api.getAccountLedgers).not.toHaveBeenCalled();
  });

  it('hides row Post button and Create modal Post Immediately button when user lacks ACCOUNTING:APPROVE', async () => {
    const user = userEvent.setup();
    render(<ContraEntriesPage currentUser={creatorOnlyUser} />);

    await waitFor(() => {
      expect(screen.getByText('CV-2026-0001')).toBeTruthy();
    });

    // Row-level Post button must NOT be rendered for DRAFT entries
    expect(screen.queryByTitle('Post to General Ledger')).toBeNull();

    // Open Create Contra Modal
    await user.click(screen.getByRole('button', { name: /New Contra Entry/i }));

    // Save as Draft is rendered, Post Immediately is NOT rendered
    expect(screen.getByRole('button', { name: /Save as Draft/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Post Immediately/i })).toBeNull();

    // Dropdowns are populated strictly from api.getContraEligibleLedgers() and filtered by modality (default CASH_TO_BANK)
    const selects = screen.getAllByRole('combobox');
    expect(selects.length).toBeGreaterThanOrEqual(2);
    const getOptions = (combo: HTMLElement) => {
      fireEvent.click(combo);
      const lb = document.getElementById(combo.getAttribute('aria-controls') || '')!;
      const texts = within(lb).queryAllByRole('option').map((o) => o.textContent || '');
      fireEvent.keyDown(combo, { key: 'Escape' });
      return texts;
    };
    const sourceOptions = getOptions(selects[0]);
    const destOptions = getOptions(selects[1]);
    expect(sourceOptions.some((o) => o.includes('Main Cash Box'))).toBe(true);
    expect(sourceOptions.some((o) => o.includes('HDFC Operating Account'))).toBe(false);
    expect(destOptions.some((o) => o.includes('HDFC Operating Account'))).toBe(true);
    expect(destOptions.some((o) => o.includes('Main Cash Box'))).toBe(false);
    expect(api.getAccountLedgers).not.toHaveBeenCalled();
  });

  it('shows and enables row Post button and Create modal Post Immediately button for users with ACCOUNTING:APPROVE', async () => {
    const user = userEvent.setup();
    render(<ContraEntriesPage currentUser={approverUser} />);

    await waitFor(() => {
      expect(screen.getByText('CV-2026-0001')).toBeTruthy();
    });

    // Row-level Post button IS rendered and enabled
    const rowPostButton = screen.getByTitle('Post to General Ledger') as HTMLButtonElement;
    expect(rowPostButton).toBeTruthy();
    expect(rowPostButton.disabled).toBe(false);

    // Open Create Contra Modal and verify Post Immediately button is rendered
    await user.click(screen.getByRole('button', { name: /New Contra Entry/i }));
    expect(screen.getByRole('button', { name: /Save as Draft/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Post Immediately/i })).toBeTruthy();
  });

  it('respects explicit ACCOUNTING:APPROVE false override on ADMIN users by hiding posting controls', async () => {
    const user = userEvent.setup();
    render(<ContraEntriesPage currentUser={adminWithApproveDeniedUser} />);

    await waitFor(() => {
      expect(screen.getByText('CV-2026-0001')).toBeTruthy();
    });

    expect(screen.queryByTitle('Post to General Ledger')).toBeNull();
    await user.click(screen.getByRole('button', { name: /New Contra Entry/i }));
    expect(screen.getByRole('button', { name: /Save as Draft/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Post Immediately/i })).toBeNull();
  });

  it('excludes plural non-cash asset ledgers and payment-classified ledgers in preview mode while keeping legitimate Cash and Bank ledgers', () => {
    const makePreviewLedger = (
      id: string,
      name: string,
      groupName = 'Current Assets',
      overrides: Partial<AccountLedgerItem> = {}
    ): AccountLedgerItem => ({
      id,
      companyId,
      groupId: 'grp-asset',
      groupName,
      rootType: 'ASSET',
      code: '1000',
      name,
      currency: 'USD',
      isActive: true,
      openingBalance: '0.0000',
      openingBalanceType: 'DEBIT',
      currentBalance: '0.0000',
      currentBalanceType: 'DEBIT',
      createdAt: '2026-01-01T00:00:00.000Z',
      paymentClassification: null,
      ...overrides,
    });

    const filtered = filterPreviewContraEligibleLedgers([
      makePreviewLedger('cash-1', 'Main Cash Box', 'Cash in Hand'),
      makePreviewLedger('cash-2', 'Petty Cash', 'Current Assets'),
      makePreviewLedger('bank-1', 'Operating Bank Account', 'Bank Accounts'),
      makePreviewLedger('bad-1', 'Cash Advances', 'Current Assets'),
      makePreviewLedger('bad-2', 'Petty Cash Advances', 'Cash in Hand'),
      makePreviewLedger('bad-3', 'Cash Deposits', 'Current Assets'),
      makePreviewLedger('bad-4', 'Cash Loans', 'Current Assets'),
      makePreviewLedger('bad-5', 'Cash Taxes', 'Current Assets'),
      makePreviewLedger('bad-6', 'Cash Receivables', 'Current Assets'),
      makePreviewLedger('bad-7', 'Petty Cash Debtors', 'Cash in Hand'),
      makePreviewLedger('bad-8', 'Petty Cash', 'Cash in Hand', {
        paymentClassification: 'OPERATING_EXPENSE',
      }),
    ]);

    expect(filtered.map((l) => l.id)).toEqual(['cash-1', 'cash-2', 'bank-1']);
    expect(filtered.map((l) => l.category)).toEqual(['CASH', 'CASH', 'BANK']);
  });

  it('gates Reverse button strictly on ACCOUNTING:APPROVE and non-reversal status, wires onNavigateToLedger, and sends stable client idempotencyKey', async () => {
    const user = userEvent.setup();
    const onNavigateToLedger = vi.fn();
    const postedEntry: ContraEntryItem = {
      ...draftEntry,
      id: 'contra-posted-1',
      voucherNumber: 'CV-2026-0002',
      status: 'POSTED',
      reversalOfId: null,
    };
    const reversalEntry: ContraEntryItem = {
      ...draftEntry,
      id: 'contra-rev-1',
      voucherNumber: 'CV-2026-0003',
      status: 'POSTED',
      reversalOfId: 'contra-posted-1',
      reversalOfVoucherNumber: 'CV-2026-0002',
    };

    (api.getContraEntries as any).mockResolvedValue([postedEntry, reversalEntry]);

    // Creator without ACCOUNTING:APPROVE must not see Reverse button
    const { unmount } = render(
      <ContraEntriesPage
        currentUser={creatorOnlyUser}
        onNavigateToLedger={onNavigateToLedger}
      />
    );
    await waitFor(() => {
      expect(screen.getByText('CV-2026-0002')).toBeTruthy();
    });
    expect(screen.queryByTitle('Reverse Contra Voucher')).toBeNull();
    unmount();

    // Approver sees Reverse button ONLY on non-reversal POSTED entry and can click ledger links
    (api.createContraEntry as any).mockResolvedValue({
      ...postedEntry,
      id: 'contra-created-1',
      voucherNumber: 'CV-2026-0004',
    });

    render(
      <ContraEntriesPage
        currentUser={approverUser}
        onNavigateToLedger={onNavigateToLedger}
      />
    );
    await waitFor(() => {
      expect(screen.getByText('CV-2026-0002')).toBeTruthy();
    });

    const reverseButtons = screen.getAllByTitle('Reverse Contra Voucher');
    expect(reverseButtons).toHaveLength(1);

    // Click source ledger link in table
    const sourceLinks = screen.getAllByRole('button', { name: 'Main Cash Box' });
    await user.click(sourceLinks[0]);
    expect(onNavigateToLedger).toHaveBeenCalledWith('ledger-cash-1');

    // Submit create modal and verify client idempotencyKey is sent
    await user.click(screen.getByRole('button', { name: /New Contra Entry/i }));
    const amountInput = screen.getByPlaceholderText('0.00');
    fireEvent.change(amountInput, { target: { value: '250' } });
    const saveDraftBtn = screen.getByRole('button', { name: /Save as Draft/i });
    fireEvent.submit(saveDraftBtn.closest('form')!);

    await waitFor(() => {
      expect(api.createContraEntry).toHaveBeenCalledTimes(1);
    });
    const sentPayload = (api.createContraEntry as any).mock.calls[0][0];
    expect(typeof sentPayload.idempotencyKey).toBe('string');
    expect(sentPayload.idempotencyKey.startsWith('cv-')).toBe(true);
  });
});
