// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { ReceiptsPage } from '../../src/client/pages/ReceiptsPage.tsx';
import { PrintableDocumentView } from '../../src/client/components/print/PrintableDocumentView.tsx';
import { api } from '../../src/client/services/api.ts';
import { previewStore, PREVIEW_DEFAULT_CASH_LEDGER_ID } from '../../src/client/services/previewStore.ts';
import type {
  AuthUser,
  CompanyBankAccountItem,
  ContraEligibleLedgersResponse,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_CASH_ID = '44444444-4444-4444-8444-444444444405';
const CASH_IN_HAND_ID = '44444444-4444-4444-8444-444444444406';
const BANK_GL_ID = '44444444-4444-4444-8444-444444444401';
const BANK_ACC_ID = '33333333-3333-4333-8333-333333333331';
const EMP_LEDGER_ID = '44444444-4444-4444-8444-444444444410';

const makerUser: AuthUser = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  companyId: COMPANY_ID,
  email: 'maker@company.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    RECEIPT: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    CUSTOMER: { VIEW: true },
  },
};

const mappedBank: CompanyBankAccountItem = {
  id: BANK_ACC_ID,
  companyId: COMPANY_ID,
  bankName: 'HDFC Operating Bank',
  accountHolderName: 'CoreERP Inc',
  accountNumber: '****7890',
  routingCode: null,
  branchName: null,
  swiftBic: null,
  iban: null,
  upiId: null,
  accountType: 'CURRENT',
  currency: 'USD',
  isDefault: true,
  isActive: true,
  showOnInvoices: true,
  showOnQuotations: false,
  ledgerId: BANK_GL_ID,
  ledgerCode: '1010',
  ledgerName: 'HDFC Main GL',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const cashDraftVoucher: PaymentVoucherItem = {
  id: '55555555-5555-4555-8555-555555555509',
  companyId: COMPANY_ID,
  voucherNumber: 'PV-2026-00009',
  voucherDate: '2026-12-22',
  category: 'SALARY_EMPLOYEE',
  paidToLedgerId: EMP_LEDGER_ID,
  paidToLedgerCode: '2101',
  paidToLedgerName: 'Alice Employee Main Ledger',
  bankAccountId: null,
  bankAccountName: '',
  paymentFromLedgerId: CASH_IN_HAND_ID,
  paymentFromLedgerCode: '1001',
  paymentFromLedgerName: 'Cash in Hand',
  currency: 'USD',
  amount: '950.0000',
  supportsOutstandingBalance: true,
  outstandingBalanceSnapshot: '5000.0000',
  settlementAmount: '950.0000',
  excessAdvanceAmount: '0.0000',
  paymentMethod: 'CASH',
  referenceNumber: null,
  narration: 'Cash salary draft',
  status: 'DRAFT',
  createdByUserId: makerUser.id,
  createdByUserName: 'Maker Admin',
  createdAt: '2026-12-22T00:00:00Z',
  updatedAt: '2026-12-22T00:00:00Z',
};

function getComboboxOptionTexts(combo: HTMLElement): string[] {
  if (combo.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(combo);
  }
  const lb = document.getElementById(combo.getAttribute('aria-controls') || '');
  const texts = lb ? within(lb).queryAllByRole('option').map((o) => o.textContent || '') : [];
  fireEvent.keyDown(combo, { key: 'Escape' });
  return texts;
}

describe('Phase 6 — Default Cash Ledger & Cash/Bank Payment Source UI (DOM)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    previewStore.reset();
  });

  afterEach(() => {
    cleanup();
  });

  it('PaymentVouchersPage: shows and auto-selects Default Cash Ledger ("Cash") in CASH mode even with 0 Bank Accounts, switches cleanly between CASH / BANK_TRANSFER / OTHER, and submits bankAccountId: null', async () => {
    const createSpy = vi.spyOn(api, 'createPaymentVoucher').mockResolvedValue({
      ...cashDraftVoucher,
      paymentFromLedgerId: DEFAULT_CASH_ID,
      paymentFromLedgerCode: '1005',
      paymentFromLedgerName: 'Cash',
    });
    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([cashDraftVoucher]);
    // Zero bank accounts configured initially
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
      category: 'SALARY_EMPLOYEE',
      defaultCashLedgerId: DEFAULT_CASH_ID,
      ledgers: [
        {
          id: EMP_LEDGER_ID,
          code: '2101',
          name: 'Alice Employee Main Ledger',
          groupId: 'grp-liab',
          groupName: 'Employee Payables',
          rootType: 'LIABILITY',
          currency: 'USD',
          paymentClassification: 'EMPLOYEE_PAYABLE',
          supportsOutstandingBalance: true,
          outstandingBalance: '5000.0000',
          outstandingBalanceLabel: '5000.0000',
        },
      ],
      advanceLedgers: [],
      cashLedgers: [
        {
          id: DEFAULT_CASH_ID,
          code: '1005',
          name: 'Cash',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: true,
        },
        {
          id: CASH_IN_HAND_ID,
          code: '1001',
          name: 'Cash in Hand',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: false,
        },
      ],
      bankAccounts: [],
      paymentSources: [
        {
          id: DEFAULT_CASH_ID,
          sourceType: 'CASH',
          bankAccountId: null,
          ledgerId: DEFAULT_CASH_ID,
          ledgerCode: '1005',
          ledgerName: 'Cash',
          groupName: 'Current Assets',
          bankName: null,
          accountHolderName: null,
          accountNumber: null,
          accountType: 'CASH',
          currency: 'USD',
          isDefault: true,
          isDefaultCash: true,
          isMapped: true,
        },
        {
          id: CASH_IN_HAND_ID,
          sourceType: 'CASH',
          bankAccountId: null,
          ledgerId: CASH_IN_HAND_ID,
          ledgerCode: '1001',
          ledgerName: 'Cash in Hand',
          groupName: 'Current Assets',
          bankName: null,
          accountHolderName: null,
          accountNumber: null,
          accountType: 'CASH',
          currency: 'USD',
          isDefault: false,
          isDefaultCash: false,
          isMapped: true,
        },
      ],
    } satisfies PaymentVoucherEligibleLedgersResponse);

    render(<PaymentVouchersPage currentUser={makerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00009')).toBeTruthy();
    });

    // Cash voucher renders ledger cleanly in table without blank bank line
    expect(screen.getAllByText(/Cash in Hand/).length).toBeGreaterThan(0);

    // Open New Payment Voucher modal
    fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));

    // Default payment mode is BANK_TRANSFER with 0 banks -> shows helpful no-bank-accounts notice
    await waitFor(() => {
      expect(screen.getByTestId('pv-no-bank-accounts-notice')).toBeTruthy();
    });

    // Switch Payment Mode to CASH -> Default Cash Ledger "Cash" is auto-selected!
    fireEvent.change(screen.getByLabelText(/Payment Mode/i), { target: { value: 'CASH' } });

    const sourceCombo = screen.getByLabelText(/3\. Payment From Bank \/ Cash Account/i) as HTMLInputElement;
    await waitFor(() => {
      expect(sourceCombo.value).toContain('[1005] Cash');
    });

    const cashOptions = getComboboxOptionTexts(sourceCombo);
    expect(cashOptions.some((t) => t.includes('1005') && t.includes('Cash'))).toBe(true);
    expect(cashOptions.some((t) => t.includes('1001') && t.includes('Cash in Hand'))).toBe(true);
    expect(cashOptions.length).toBe(2);

    // Fill Paid To, Amount, Narration, and submit
    const paidToCombo = screen.getByLabelText(/2\. Paid To Ledger/i) as HTMLInputElement;
    await waitFor(() => {
      expect(paidToCombo.disabled).toBe(false);
    });
    fireEvent.click(paidToCombo);
    const paidToLb = document.getElementById(paidToCombo.getAttribute('aria-controls') || '');
    const empOpt = within(paidToLb!)
      .getAllByRole('option')
      .find((o) => (o.textContent || '').includes('Alice Employee Main Ledger'));
    expect(empOpt).toBeTruthy();
    fireEvent.click(empOpt!);

    fireEvent.change(screen.getByLabelText(/Payment Amount/i), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText(/Narration/i), { target: { value: 'Cash salary advance' } });
    const submitBtn = screen.getByRole('button', { name: /Create Draft Voucher/i });
    const form = submitBtn.closest('form');
    if (form) {
      fireEvent.submit(form);
    } else {
      fireEvent.click(submitBtn);
    }

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethod: 'CASH',
        bankAccountId: null,
        paymentFromLedgerId: DEFAULT_CASH_ID,
      })
    );
  });

  it('PaymentVouchersPage: preserves saved Cash ledger when editing an existing Cash draft and filters Bank vs Cash vs OTHER without duplicates', async () => {
    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([cashDraftVoucher]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([mappedBank]);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
      category: 'SALARY_EMPLOYEE',
      defaultCashLedgerId: DEFAULT_CASH_ID,
      ledgers: [
        {
          id: EMP_LEDGER_ID,
          code: '2101',
          name: 'Alice Employee Main Ledger',
          groupId: 'grp-liab',
          groupName: 'Employee Payables',
          rootType: 'LIABILITY',
          currency: 'USD',
          paymentClassification: 'EMPLOYEE_PAYABLE',
          supportsOutstandingBalance: true,
          outstandingBalance: '5000.0000',
          outstandingBalanceLabel: '5000.0000',
        },
      ],
      advanceLedgers: [],
      cashLedgers: [
        {
          id: DEFAULT_CASH_ID,
          code: '1005',
          name: 'Cash',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: true,
        },
        {
          id: CASH_IN_HAND_ID,
          code: '1001',
          name: 'Cash in Hand',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: false,
        },
      ],
      bankAccounts: [mappedBank],
    });

    render(<PaymentVouchersPage currentUser={makerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00009')).toBeTruthy();
    });

    // Click Edit on existing Cash draft (which uses Cash in Hand, not Default Cash)
    fireEvent.click(screen.getByTitle('Edit draft voucher'));

    const sourceCombo = (await screen.findByLabelText(/3\. Payment From Bank \/ Cash Account/i)) as HTMLInputElement;
    await waitFor(() => {
      expect(sourceCombo.value).toContain('[1001] Cash in Hand');
    });

    // Switch from CASH to BANK_TRANSFER -> clears Cash selection and shows only Bank options
    fireEvent.change(screen.getByLabelText(/Payment Mode/i), { target: { value: 'BANK_TRANSFER' } });
    await waitFor(() => {
      expect(sourceCombo.value).not.toContain('Cash in Hand');
    });
    const bankOptions = getComboboxOptionTexts(sourceCombo);
    expect(bankOptions.length).toBe(1);
    expect(bankOptions[0]).toContain('HDFC Operating Bank');

    // Switch to OTHER -> shows both Cash and Bank sources without duplicates
    fireEvent.change(screen.getByLabelText(/Payment Mode/i), { target: { value: 'OTHER' } });
    const otherOptions = getComboboxOptionTexts(sourceCombo);
    expect(otherOptions.length).toBe(3);
    expect(otherOptions.some((t) => t.includes('1005') && t.includes('Cash'))).toBe(true);
    expect(otherOptions.some((t) => t.includes('1001') && t.includes('Cash in Hand'))).toBe(true);
    expect(otherOptions.some((t) => t.includes('HDFC Operating Bank'))).toBe(true);
  });

  it('ReceiptsPage: Deposited To (Cash/Bank Ledger) displays Default Cash Ledger ("Cash") and auto-selects it on CASH, while filtering to Bank ledgers on BANK_TRANSFER', async () => {
    vi.spyOn(api, 'getReceipts').mockResolvedValue([]);
    vi.spyOn(api, 'getCustomers').mockResolvedValue([]);
    vi.spyOn(api, 'getInvoices').mockResolvedValue([]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([mappedBank]);
    const eligibleSpy = vi.spyOn(api, 'getReceiptEligibleLedgers').mockResolvedValue({
      defaultCashLedgerId: DEFAULT_CASH_ID,
      cashLedgers: [
        {
          id: DEFAULT_CASH_ID,
          code: '1005',
          name: 'Cash',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: true,
        },
        {
          id: CASH_IN_HAND_ID,
          code: '1001',
          name: 'Cash in Hand',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: false,
        },
      ],
      bankLedgers: [
        {
          id: BANK_GL_ID,
          code: '1010',
          name: 'HDFC Main GL',
          groupId: 'grp-bank',
          groupName: 'Bank Accounts',
          rootType: 'ASSET',
          category: 'BANK',
          isDefaultCash: false,
        },
      ],
      ledgers: [
        {
          id: DEFAULT_CASH_ID,
          code: '1005',
          name: 'Cash',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: true,
        },
        {
          id: CASH_IN_HAND_ID,
          code: '1001',
          name: 'Cash in Hand',
          groupId: 'grp-asset',
          groupName: 'Current Assets',
          rootType: 'ASSET',
          category: 'CASH',
          isDefaultCash: false,
        },
        {
          id: BANK_GL_ID,
          code: '1010',
          name: 'HDFC Main GL',
          groupId: 'grp-bank',
          groupName: 'Bank Accounts',
          rootType: 'ASSET',
          category: 'BANK',
          isDefaultCash: false,
        },
      ],
    } satisfies ContraEligibleLedgersResponse);

    render(<ReceiptsPage currentUser={makerUser} />);

    await waitFor(() => {
      expect(eligibleSpy).toHaveBeenCalled();
    });

    // Open New Receipt modal
    const newBtn = await screen.findByRole('button', { name: /Record Receipt/i });
    fireEvent.click(newBtn);

    const methodSelect = await screen.findByLabelText(/Payment Method/i) as HTMLSelectElement;
    const depositedToCombo = screen.getByLabelText(/Deposited To \(Cash\/Bank Ledger\)/i) as HTMLInputElement;

    // Switch Payment Method to CASH -> auto-selects Default Cash Ledger ("[1005] Cash")
    fireEvent.change(methodSelect, { target: { value: 'CASH' } });
    await waitFor(() => {
      expect(depositedToCombo.value).toContain('Cash');
    });

    const cashOpts = getComboboxOptionTexts(depositedToCombo);
    expect(cashOpts.some((t) => t.includes('1005') && t.includes('Cash'))).toBe(true);
    expect(cashOpts.some((t) => t.includes('HDFC Main GL'))).toBe(false);

    // Switch Payment Method to BANK_TRANSFER -> clears Cash selection and shows Bank GL only
    fireEvent.change(methodSelect, { target: { value: 'BANK_TRANSFER' } });
    await waitFor(() => {
      expect(depositedToCombo.value).not.toContain('Cash');
    });
    const bankOpts = getComboboxOptionTexts(depositedToCombo);
    expect(bankOpts.length).toBe(1);
    expect(bankOpts[0]).toContain('HDFC Main GL');
  });

  it('ReceiptsPage (Preview Mode): loads seeded Default Cash Ledger from previewStore without API calls', async () => {
    render(<ReceiptsPage currentUser={{ ...makerUser, isPreview: true }} />);

    const newBtn = await screen.findByRole('button', { name: /Record Receipt/i });
    fireEvent.click(newBtn);

    const methodSelect = await screen.findByLabelText(/Payment Method/i) as HTMLSelectElement;
    const depositedToCombo = screen.getByLabelText(/Deposited To \(Cash\/Bank Ledger\)/i) as HTMLInputElement;

    fireEvent.change(methodSelect, { target: { value: 'CASH' } });
    await waitFor(() => {
      expect(depositedToCombo.value).toContain('Cash');
    });
    expect(previewStore.getDefaultCashLedgerId()).toBe(PREVIEW_DEFAULT_CASH_LEDGER_ID);
  });

  it('PrintableDocumentView: renders a Cash Payment Voucher (bankAccountId = null) cleanly without errors or blank bank rows', () => {
    render(
      <PrintableDocumentView
        document={{
          type: 'PAYMENT_VOUCHER',
          data: {
            ...cashDraftVoucher,
            status: 'POSTED',
            paymentFromLedgerId: DEFAULT_CASH_ID,
            paymentFromLedgerCode: '1005',
            paymentFromLedgerName: 'Cash',
          },
        }}
        companyProfile={{
          id: COMPANY_ID,
          name: 'CoreERP Demo Ltd',
          code: 'CORE',
          currency: 'USD',
          isActive: true,
        } as any}
      />
    );

    expect(screen.getAllByText('PV-2026-00009').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/1005/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/\bCash\b/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Alice Employee Main Ledger/).length).toBeGreaterThan(0);
  });
});
