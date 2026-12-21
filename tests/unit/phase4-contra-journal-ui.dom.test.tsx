// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ContraEntriesPage } from '../../src/client/pages/ContraEntriesPage.tsx';
import { JournalEntriesPage } from '../../src/client/pages/JournalEntriesPage.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AccountLedgerItem,
  AuthUser,
  CompanyProfile,
  ContraEntryItem,
  JournalEntryItem,
} from '../../src/shared/types.ts';

const adminUser: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: '22222222-2222-4222-8222-222222222222',
  companyId: '11111111-1111-4111-8111-111111111111',
  email: 'admin@coreerp.test',
  fullName: 'Admin User',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    ACCOUNTING: {
      VIEW: true,
      CREATE: true,
      EDIT: true,
      DELETE: true,
      APPROVE: true,
    },
  } as any,
};

const companyProfile: CompanyProfile = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'CoreERP Demo Ltd',
  currency: 'INR',
  roundingPrecision: 2,
  timezone: 'Asia/Kolkata',
} as any;

const ledgersFixture: AccountLedgerItem[] = [
  {
    id: 'led-cash-1',
    companyId: adminUser.companyId,
    code: '1001',
    name: 'Cash in Hand',
    groupId: 'grp-cash',
    groupName: 'Cash-in-Hand',
    rootType: 'ASSET',
    isActive: true,
    openingBalance: '50000.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as any,
  {
    id: 'led-bank-1',
    companyId: adminUser.companyId,
    code: '1010',
    name: 'HDFC Operating Bank',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    isActive: true,
    openingBalance: '100000.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as any,
  {
    id: 'led-bank-2',
    companyId: adminUser.companyId,
    code: '1011',
    name: 'ICICI Reserve Bank',
    groupId: 'grp-bank',
    groupName: 'Bank Accounts',
    rootType: 'ASSET',
    isActive: true,
    openingBalance: '75000.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as any,
  {
    id: 'led-exp-1',
    companyId: adminUser.companyId,
    code: '5010',
    name: 'Office Supplies Expense',
    groupId: 'grp-exp',
    groupName: 'Indirect Expenses',
    rootType: 'EXPENSE',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as any,
];

const draftMultiLineContra: ContraEntryItem = {
  id: 'cv-draft-1',
  companyId: adminUser.companyId,
  voucherNumber: 'CV-2026-0041',
  entryDate: '2026-04-10',
  contraType: 'CASH_TO_BANK',
  sourceLedgerId: 'led-cash-1',
  sourceLedgerCode: '1001',
  sourceLedgerName: 'Cash in Hand',
  destinationLedgerId: 'led-bank-1',
  destinationLedgerCode: '1010',
  destinationLedgerName: 'HDFC Operating Bank',
  sourceLineCount: 1,
  destinationLineCount: 2,
  amount: '10000.0000',
  reference: 'DEP-41',
  narration: 'Split cash deposit across two banks',
  status: 'DRAFT',
  totalDebit: '10000.0000',
  totalCredit: '10000.0000',
  createdByUserName: 'Admin User',
  createdAt: '2026-04-10T09:00:00.000Z',
  lines: [
    {
      id: 'cl-1',
      ledgerId: 'led-bank-1',
      ledgerCode: '1010',
      ledgerName: 'HDFC Operating Bank',
      lineNumber: 1,
      debit: '6000.0000',
      credit: '0.0000',
      description: 'HDFC counter deposit slip',
    },
    {
      id: 'cl-2',
      ledgerId: 'led-bank-2',
      ledgerCode: '1011',
      ledgerName: 'ICICI Reserve Bank',
      lineNumber: 2,
      debit: '4000.0000',
      credit: '0.0000',
      description: 'ICICI counter deposit slip',
    },
    {
      id: 'cl-3',
      ledgerId: 'led-cash-1',
      ledgerCode: '1001',
      ledgerName: 'Cash in Hand',
      lineNumber: 3,
      debit: '0.0000',
      credit: '10000.0000',
      description: 'Main cash drawer withdrawal',
    },
  ],
};

const postedContra: ContraEntryItem = {
  ...draftMultiLineContra,
  id: 'cv-posted-1',
  voucherNumber: 'CV-2026-0042',
  status: 'POSTED',
  destinationLineCount: 1,
  amount: '5000.0000',
  totalDebit: '5000.0000',
  totalCredit: '5000.0000',
  lines: [
    {
      id: 'clp-1',
      ledgerId: 'led-bank-1',
      ledgerCode: '1010',
      ledgerName: 'HDFC Operating Bank',
      lineNumber: 1,
      debit: '5000.0000',
      credit: '0.0000',
      description: 'Posted deposit',
    },
    {
      id: 'clp-2',
      ledgerId: 'led-cash-1',
      ledgerCode: '1001',
      ledgerName: 'Cash in Hand',
      lineNumber: 2,
      debit: '0.0000',
      credit: '5000.0000',
      description: 'Posted cash out',
    },
  ],
};

describe('Phase 4 — Contra & Journal UI & Print DOM Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('1. creates a multi-line Contra Voucher via Split Transfer mode with per-line narrations and click-only balance helper', async () => {
    const eligibleLedgers = [
      { id: 'led-cash-1', code: '1001', name: 'Cash in Hand', groupId: 'grp-cash', groupName: 'Cash-in-Hand', rootType: 'ASSET' as const, category: 'CASH' as const },
      { id: 'led-bank-1', code: '1010', name: 'HDFC Operating Bank', groupId: 'grp-bank', groupName: 'Bank Accounts', rootType: 'ASSET' as const, category: 'BANK' as const },
      { id: 'led-bank-2', code: '1011', name: 'ICICI Reserve Bank', groupId: 'grp-bank', groupName: 'Bank Accounts', rootType: 'ASSET' as const, category: 'BANK' as const },
    ];
    vi.spyOn(api, 'getContraEntries').mockResolvedValue([]);
    vi.spyOn(api, 'getContraEligibleLedgers').mockResolvedValue({
      ledgers: eligibleLedgers,
      cashLedgers: [eligibleLedgers[0]],
      bankLedgers: [eligibleLedgers[1], eligibleLedgers[2]],
    });
    const createSpy = vi.spyOn(api, 'createContraEntry').mockResolvedValue(draftMultiLineContra);

    render(<ContraEntriesPage currentUser={adminUser} companyProfile={companyProfile} />);

    const newBtn = await screen.findByRole('button', { name: /New Contra Entry/i });
    fireEvent.click(newBtn);

    const dialog = await screen.findByRole('dialog');
    // Switch to Multi-Line Split Transfer mode
    fireEvent.click(within(dialog).getByTestId('contra-mode-multiline-btn'));
    expect(within(dialog).getByTestId('contra-multiline-grid')).toBeTruthy();

    // Add a second destination line (line 0 = dest, line 1 = source initially -> add dest makes 3 lines)
    fireEvent.click(within(dialog).getByTestId('contra-add-dest-line-btn'));

    // Select ledgers via VoucherLedgerCombobox using accessible labels
    const selectLedger = async (ariaLabel: string, query: string, optionLabel: string) => {
      const input = within(dialog).getByLabelText(ariaLabel);
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: query } });
      const opt = await within(dialog).findByRole('option', { name: new RegExp(optionLabel, 'i') });
      fireEvent.click(opt);
    };

    await selectLedger('Contra Line 1 Cash or Bank Ledger', 'HDFC', 'HDFC Operating Bank');
    await selectLedger('Contra Line 2 Cash or Bank Ledger', 'Cash', 'Cash in Hand');
    await selectLedger('Contra Line 3 Cash or Bank Ledger', 'ICICI', 'ICICI Reserve Bank');

    // Fill per-line amounts on lines 1 and 3 (both destinations)
    fireEvent.change(within(dialog).getByLabelText('Contra Line 1 Amount'), {
      target: { value: '6000' },
    });
    fireEvent.change(within(dialog).getByLabelText('Contra Line 3 Amount'), {
      target: { value: '4000' },
    });

    // Use the click-only balance helper to fill the credit remainder (10000) into empty line 2
    const autoBalanceBtn = await within(dialog).findByTestId('contra-auto-balance-btn');
    fireEvent.click(autoBalanceBtn);

    // Fill per-line narrations
    fireEvent.change(within(dialog).getByLabelText('Contra Line 1 Narration'), {
      target: { value: 'HDFC split line' },
    });
    fireEvent.change(within(dialog).getByLabelText('Contra Line 2 Narration'), {
      target: { value: 'Cash source line' },
    });
    fireEvent.change(within(dialog).getByLabelText('Contra Line 3 Narration'), {
      target: { value: 'ICICI split line' },
    });

    const narrationInput = dialog.querySelector('#contra-narration') as HTMLTextAreaElement;
    fireEvent.change(narrationInput, { target: { value: 'Split treasury deposit' } });

    fireEvent.submit(dialog.querySelector('form')!);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });

    const payload = createSpy.mock.calls[0][0];
    expect(payload.lines).toHaveLength(3);
    expect(payload.lines?.map((l) => l.description)).toEqual([
      'HDFC split line',
      'Cash source line',
      'ICICI split line',
    ]);
  });

  it('2. shows multi-line Contra badges, allows DRAFT edit & delete via in-app modal, and hides Edit/Delete on POSTED Contra', async () => {
    const eligibleLedgers = [
      { id: 'led-cash-1', code: '1001', name: 'Cash in Hand', groupId: 'grp-cash', groupName: 'Cash-in-Hand', rootType: 'ASSET' as const, category: 'CASH' as const },
      { id: 'led-bank-1', code: '1010', name: 'HDFC Operating Bank', groupId: 'grp-bank', groupName: 'Bank Accounts', rootType: 'ASSET' as const, category: 'BANK' as const },
      { id: 'led-bank-2', code: '1011', name: 'ICICI Reserve Bank', groupId: 'grp-bank', groupName: 'Bank Accounts', rootType: 'ASSET' as const, category: 'BANK' as const },
    ];
    vi.spyOn(api, 'getContraEntries').mockResolvedValue([draftMultiLineContra, postedContra]);
    vi.spyOn(api, 'getContraEligibleLedgers').mockResolvedValue({
      ledgers: eligibleLedgers,
      cashLedgers: [eligibleLedgers[0]],
      bankLedgers: [eligibleLedgers[1], eligibleLedgers[2]],
    });
    vi.spyOn(api, 'getContraEntry').mockResolvedValue(draftMultiLineContra);
    const updateSpy = vi.spyOn(api, 'updateContraEntry').mockResolvedValue({
      ...draftMultiLineContra,
      narration: 'Edited multi-line contra narration',
    });
    const deleteSpy = vi.spyOn(api, 'deleteContraEntry').mockResolvedValue({
      id: draftMultiLineContra.id,
      voucherNumber: draftMultiLineContra.voucherNumber,
      deleted: true,
    });

    render(<ContraEntriesPage currentUser={adminUser} companyProfile={companyProfile} />);

    await screen.findByText('CV-2026-0041');
    expect(screen.getByText('+1 more')).toBeTruthy();

    // Edit & Delete visible for DRAFT, hidden for POSTED
    const editDraftBtn = screen.getByRole('button', {
      name: /Edit Draft Contra Voucher CV-2026-0041/i,
    });
    const deleteDraftBtn = screen.getByRole('button', {
      name: /Delete Draft Contra Voucher CV-2026-0041/i,
    });
    expect(editDraftBtn).toBeTruthy();
    expect(deleteDraftBtn).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: /Edit Draft Contra Voucher CV-2026-0042/i })
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: /Delete Draft Contra Voucher CV-2026-0042/i })
    ).toBeNull();

    // Edit DRAFT Contra
    fireEvent.click(editDraftBtn);
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).getByText(/Edit Draft Contra Voucher CV-2026-0041/i)).toBeTruthy();
    const narrationInput = editDialog.querySelector('#contra-narration') as HTMLTextAreaElement;
    fireEvent.change(narrationInput, { target: { value: 'Edited multi-line contra narration' } });
    fireEvent.submit(editDialog.querySelector('form')!);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        draftMultiLineContra.id,
        expect.objectContaining({ narration: 'Edited multi-line contra narration' })
      );
    });

    // Delete DRAFT Contra via in-app modal
    fireEvent.click(
      screen.getByRole('button', { name: /Delete Draft Contra Voucher CV-2026-0041/i })
    );
    const deleteDialog = await screen.findByRole('dialog', {
      name: /Delete Draft Contra Voucher CV-2026-0041/i,
    });
    fireEvent.click(within(deleteDialog).getByRole('button', { name: /Confirm Delete Draft/i }));

    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(draftMultiLineContra.id);
    });
  });

  it('3. allows manual DRAFT Journal edit & delete while hiding Edit/Delete on POSTED and subledger-linked Journals', async () => {
    const manualDraftJournal: JournalEntryItem = {
      id: 'jv-draft-1',
      companyId: adminUser.companyId,
      voucherNumber: 'JV-2026-0011',
      entryDate: '2026-04-10',
      reference: 'BILL-11',
      narration: 'Draft office expense accrual',
      status: 'DRAFT',
      sourceModule: 'MANUAL',
      totalDebit: '2500.0000',
      totalCredit: '2500.0000',
      createdByUserName: 'Admin User',
      createdAt: '2026-04-10T09:00:00.000Z',
      lines: [
        {
          id: 'jl-1',
          ledgerId: 'led-exp-1',
          ledgerCode: '5010',
          ledgerName: 'Office Supplies Expense',
          lineNumber: 1,
          debit: '2500.0000',
          credit: '0.0000',
          description: 'Paper reams and folders',
        },
        {
          id: 'jl-2',
          ledgerId: 'led-cash-1',
          ledgerCode: '1001',
          ledgerName: 'Cash in Hand',
          lineNumber: 2,
          debit: '0.0000',
          credit: '2500.0000',
          description: 'Paid from petty cash',
        },
      ],
    };

    const postedJournal: JournalEntryItem = {
      ...manualDraftJournal,
      id: 'jv-posted-1',
      voucherNumber: 'JV-2026-0012',
      status: 'POSTED',
    };

    const invoiceLinkedDraft: JournalEntryItem = {
      ...manualDraftJournal,
      id: 'jv-inv-1',
      voucherNumber: 'JV-2026-0013',
      status: 'DRAFT',
      sourceModule: 'INVOICE',
    };

    vi.spyOn(api, 'getJournals').mockResolvedValue([
      manualDraftJournal,
      postedJournal,
      invoiceLinkedDraft,
    ]);
    vi.spyOn(api, 'getAccountLedgers').mockResolvedValue(ledgersFixture);
    vi.spyOn(api, 'getJournal').mockResolvedValue(manualDraftJournal);
    const updateSpy = vi.spyOn(api, 'updateJournal').mockResolvedValue({
      ...manualDraftJournal,
      narration: 'Updated draft accrual narration',
    });
    const deleteSpy = vi.spyOn(api, 'deleteJournal').mockResolvedValue({
      id: manualDraftJournal.id,
      voucherNumber: manualDraftJournal.voucherNumber,
      deleted: true,
    });

    render(<JournalEntriesPage currentUser={adminUser} companyProfile={companyProfile} />);

    await screen.findByText('JV-2026-0011');

    // Edit & Delete visible ONLY for manual DRAFT
    expect(screen.getByTestId('edit-journal-btn-JV-2026-0011')).toBeTruthy();
    expect(screen.getByTestId('delete-journal-btn-JV-2026-0011')).toBeTruthy();
    expect(screen.queryByTestId('edit-journal-btn-JV-2026-0012')).toBeNull();
    expect(screen.queryByTestId('delete-journal-btn-JV-2026-0012')).toBeNull();
    expect(screen.queryByTestId('edit-journal-btn-JV-2026-0013')).toBeNull();
    expect(screen.queryByTestId('delete-journal-btn-JV-2026-0013')).toBeNull();

    // Open Edit Draft modal (single table invariant preserved)
    fireEvent.click(screen.getByTestId('edit-journal-btn-JV-2026-0011'));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).getByText(/Edit Draft Journal Voucher JV-2026-0011/i)).toBeTruthy();
    expect(editDialog.querySelectorAll('table')).toHaveLength(1);
    expect(within(editDialog).getByDisplayValue('Paper reams and folders')).toBeTruthy();
    expect(within(editDialog).getByDisplayValue('Paid from petty cash')).toBeTruthy();

    fireEvent.change(within(editDialog).getByLabelText(/Narration \/ Description/i), {
      target: { value: 'Updated draft accrual narration' },
    });
    fireEvent.submit(editDialog.querySelector('form')!);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith(
        manualDraftJournal.id,
        expect.objectContaining({
          narration: 'Updated draft accrual narration',
          lines: expect.arrayContaining([
            expect.objectContaining({ description: 'Paper reams and folders' }),
            expect.objectContaining({ description: 'Paid from petty cash' }),
          ]),
        })
      );
    });

    // Delete Draft via in-app modal
    fireEvent.click(screen.getByTestId('delete-journal-btn-JV-2026-0011'));
    const confirmDeleteBtn = await screen.findByTestId('confirm-delete-journal-btn');
    fireEvent.click(confirmDeleteBtn);

    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledWith(manualDraftJournal.id);
    });
  });

  it('4. renders multi-line Contra (+1 more) summary and exact per-line narrations in PrintableDocumentView', () => {
    render(
      <PrintableDocumentView
        document={{ type: 'CONTRA', data: draftMultiLineContra }}
        companyProfile={companyProfile}
        currentUser={adminUser}
        embedded
      />
    );

    expect(screen.getAllByText(/\(\+1 more\)/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText('HDFC counter deposit slip').length).toBeGreaterThan(0);
    expect(screen.getAllByText('ICICI counter deposit slip').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Main cash drawer withdrawal').length).toBeGreaterThan(0);
  });
});
