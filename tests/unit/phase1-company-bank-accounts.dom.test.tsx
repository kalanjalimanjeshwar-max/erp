// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { CompanyBankAccountsSection } from '../../src/client/components/company/CompanyBankAccountsSection.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyBankAccountItem,
} from '../../src/shared/types.ts';

const adminUser: AuthUser = {
  id: 'user-1',
  userId: 'user-1',
  companyId: 'comp-1',
  email: 'admin@corecorp.local',
  fullName: 'Admin User',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const mockLedgers: AccountLedgerItem[] = [
  {
    id: 'ldr-bank-1020',
    companyId: 'comp-1',
    groupId: 'grp-assets',
    groupName: 'Cash & Bank',
    rootType: 'ASSET',
    code: '1020',
    name: 'Main Operating Bank',
    description: null,
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '0.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'ldr-ar-1200',
    companyId: 'comp-1',
    groupId: 'grp-ar',
    groupName: 'Sundry Debtors',
    rootType: 'ASSET',
    code: '1200',
    name: 'Accounts Receivable',
    description: null,
    currency: 'USD',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    currentBalance: '0.0000',
    currentBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const mockBankAccounts: CompanyBankAccountItem[] = [
  {
    id: 'bank-1',
    companyId: 'comp-1',
    bankName: 'HDFC Corporate',
    accountHolderName: 'CoreCorp Pvt Ltd',
    accountNumber: '•••• •••• 1234',
    routingCode: '•••••1234',
    branchName: 'Bengaluru Main',
    swiftBic: 'HDFCINBB',
    iban: null,
    upiId: null,
    accountType: 'CURRENT',
    currency: 'USD',
    isDefault: true,
    isActive: true,
    showOnInvoices: true,
    showOnQuotations: false,
    ledgerId: 'ldr-bank-1020',
    ledgerCode: '1020',
    ledgerName: 'Main Operating Bank',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'bank-2',
    companyId: 'comp-1',
    bankName: 'Legacy Clearing Bank',
    accountHolderName: 'CoreCorp Pvt Ltd',
    accountNumber: '•••• •••• 9876',
    routingCode: null,
    branchName: null,
    swiftBic: null,
    iban: null,
    upiId: null,
    accountType: 'SAVINGS',
    currency: 'USD',
    isDefault: false,
    isActive: true,
    showOnInvoices: false,
    showOnQuotations: false,
    ledgerId: null,
    ledgerCode: null,
    ledgerName: null,
    createdAt: '2026-01-02T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
];

describe('Phase 1 Workstream F: CompanyBankAccountsSection Admin UI', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(mockBankAccounts);
    vi.spyOn(api, 'getLedgers').mockResolvedValue(mockLedgers);
  });

  afterEach(() => {
    cleanup();
  });

  it('displays mapped and unmapped badges, masked account numbers, and unmapped active warning', async () => {
    render(<CompanyBankAccountsSection currentUser={adminUser} canEdit={true} defaultCurrency="USD" />);

    await waitFor(() => {
      expect(screen.getByText('HDFC Corporate')).toBeTruthy();
    });

    expect(screen.getByText('Legacy Clearing Bank')).toBeTruthy();
    expect(screen.getByText('1/2 Mapped')).toBeTruthy();
    expect(screen.getByText('1020 — Main Operating Bank')).toBeTruthy();
    expect(screen.getByText('Unmapped')).toBeTruthy();
    expect(
      screen.getByText(/1 active bank account is not mapped to a General Ledger account/i)
    ).toBeTruthy();
  });

  it('filters receivable/debtor ledgers out of GL selector and creates a bank account with mapped ledgerId', async () => {
    const createSpy = vi
      .spyOn(api, 'createCompanyBankAccount')
      .mockResolvedValue({ ...mockBankAccounts[0], id: 'bank-new', bankName: 'Chase Treasury' });

    render(<CompanyBankAccountsSection currentUser={adminUser} canEdit={true} defaultCurrency="USD" />);

    await waitFor(() => {
      expect(screen.getByText('Add Bank Account')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('Add Bank Account'));

    const ledgerSelect = screen.getByLabelText(/Mapped General Ledger Account/i) as HTMLSelectElement;
    const optionTexts = Array.from(ledgerSelect.options).map((o) => o.text);
    expect(optionTexts.some((t) => t.includes('1020 — Main Operating Bank'))).toBe(true);
    expect(optionTexts.some((t) => t.includes('Accounts Receivable'))).toBe(false);

    fireEvent.change(screen.getByPlaceholderText(/e\.g\. HDFC Bank/i), {
      target: { value: 'Chase Treasury' },
    });
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. CoreCorp Pvt Ltd/i), {
      target: { value: 'CoreCorp US' },
    });
    fireEvent.change(screen.getByPlaceholderText(/Enter bank account number/i), {
      target: { value: '555566667777' },
    });
    fireEvent.change(ledgerSelect, { target: { value: 'ldr-bank-1020' } });

    fireEvent.click(screen.getByRole('button', { name: /Create Bank Account/i }));

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        bankName: 'Chase Treasury',
        accountHolderName: 'CoreCorp US',
        accountNumber: '555566667777',
        ledgerId: 'ldr-bank-1020',
      })
    );
  });

  it('allows mapping an unmapped bank account to an active ASSET GL ledger via Edit modal', async () => {
    const updateSpy = vi.spyOn(api, 'updateCompanyBankAccount').mockResolvedValue({
      ...mockBankAccounts[1],
      ledgerId: 'ldr-bank-1020',
      ledgerCode: '1020',
      ledgerName: 'Main Operating Bank',
    });

    render(<CompanyBankAccountsSection currentUser={adminUser} canEdit={true} defaultCurrency="USD" />);

    await waitFor(() => {
      expect(screen.getByText('Legacy Clearing Bank')).toBeTruthy();
    });

    const editButtons = screen.getAllByRole('button', { name: /Edit/i });
    fireEvent.click(editButtons[1]); // Second row = Legacy Clearing Bank

    const ledgerSelect = screen.getByLabelText(/Mapped General Ledger Account/i) as HTMLSelectElement;
    fireEvent.change(ledgerSelect, { target: { value: 'ldr-bank-1020' } });

    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateSpy).toHaveBeenCalledWith(
      'bank-2',
      expect.objectContaining({
        bankName: 'Legacy Clearing Bank',
        ledgerId: 'ldr-bank-1020',
      })
    );
  });
});
