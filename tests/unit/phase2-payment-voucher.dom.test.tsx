// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { PaymentVouchersPage } from '../../src/client/pages/PaymentVouchersPage.tsx';
import { ChartOfAccountsPage } from '../../src/client/pages/ChartOfAccountsPage.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AuthUser,
  CompanyBankAccountItem,
  PaymentVoucherEligibleLedgersResponse,
  PaymentVoucherItem,
} from '../../src/shared/types.ts';

const makerUser: AuthUser = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  companyId: '11111111-1111-4111-8111-111111111111',
  email: 'maker@company.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
  },
};

const checkerUser: AuthUser = {
  ...makerUser,
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  email: 'checker@company.test',
  fullName: 'Checker Admin',
};

const sampleBanks: CompanyBankAccountItem[] = [
  {
    id: '33333333-3333-4333-8333-333333333331',
    companyId: makerUser.companyId,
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
    ledgerId: '44444444-4444-4444-8444-444444444401',
    ledgerCode: '1001',
    ledgerName: 'HDFC Main GL',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: '33333333-3333-4333-8333-333333333332',
    companyId: makerUser.companyId,
    bankName: 'Unmapped Legacy Bank',
    accountHolderName: 'CoreERP Inc',
    accountNumber: '****1111',
    routingCode: null,
    branchName: null,
    swiftBic: null,
    iban: null,
    upiId: null,
    accountType: 'CURRENT',
    currency: 'USD',
    isDefault: false,
    isActive: true,
    showOnInvoices: false,
    showOnQuotations: false,
    ledgerId: null,
    ledgerCode: null,
    ledgerName: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];

const draftVoucherByMaker: PaymentVoucherItem = {
  id: '55555555-5555-4555-8555-555555555501',
  companyId: makerUser.companyId,
  voucherNumber: 'PV-2026-00001',
  voucherDate: '2026-12-06',
  category: 'SALARY_EMPLOYEE',
  paidToLedgerId: '44444444-4444-4444-8444-444444444410',
  paidToLedgerCode: '2101',
  paidToLedgerName: 'Alice Employee Payable',
  bankAccountId: sampleBanks[0].id,
  bankAccountName: 'HDFC Operating Bank',
  paymentFromLedgerId: sampleBanks[0].ledgerId!,
  paymentFromLedgerCode: '1001',
  paymentFromLedgerName: 'HDFC Main GL',
  currency: 'USD',
  amount: '1500.0000',
  supportsOutstandingBalance: true,
  outstandingBalanceSnapshot: '5000.0000',
  settlementAmount: '1500.0000',
  excessAdvanceAmount: '0.0000',
  paymentMethod: 'BANK_TRANSFER',
  referenceNumber: 'UTR-100',
  narration: 'Salary partial payout',
  status: 'DRAFT',
  createdByUserId: makerUser.id,
  createdByUserName: 'Maker Admin',
  createdAt: '2026-12-06T00:00:00Z',
  updatedAt: '2026-12-06T00:00:00Z',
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

describe('Phase 2 Payment Voucher UI & Sidebar Placement (DOM)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([draftVoucherByMaker]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue(sampleBanks);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockImplementation(async (cat) => {
      if (cat === 'EXPENSE_PAYMENT') {
        return {
          category: 'EXPENSE_PAYMENT',
          ledgers: [
            {
              id: '44444444-4444-4444-8444-444444444417',
              code: '5201',
              name: 'Office Utilities',
              groupId: 'grp-exp',
              groupName: 'Operating Expenses',
              rootType: 'EXPENSE',
              currency: 'USD',
              paymentClassification: 'OPERATING_EXPENSE',
              supportsOutstandingBalance: false,
              outstandingBalance: null,
              outstandingBalanceLabel: 'Not Applicable',
            },
          ],
          advanceLedgers: [],
        } satisfies PaymentVoucherEligibleLedgersResponse;
      }
      if (cat === 'SUPPLIER_VENDOR') {
        return {
          category: 'SUPPLIER_VENDOR',
          ledgers: [
            {
              id: '44444444-4444-4444-8444-444444444413',
              code: '2201',
              name: 'Acme Vendor Payable',
              groupId: 'grp-liab',
              groupName: 'Accounts Payable',
              rootType: 'LIABILITY',
              currency: 'USD',
              paymentClassification: 'SUPPLIER_PAYABLE',
              supportsOutstandingBalance: true,
              outstandingBalance: '2000.0000',
              outstandingBalanceLabel: '2000.0000',
            },
          ],
          advanceLedgers: [
            {
              id: '44444444-4444-4444-8444-444444444414',
              code: '1205',
              name: 'Vendor Advance Asset',
              groupName: 'Current Assets',
              paymentClassification: 'VENDOR_ADVANCE',
            },
          ],
        } satisfies PaymentVoucherEligibleLedgersResponse;
      }
      return {
        category: cat,
        ledgers: [
          {
            id: '44444444-4444-4444-8444-444444444410',
            code: '2101',
            name: 'Alice Employee Payable',
            groupId: 'grp-liab',
            groupName: 'Employee Payables',
            rootType: 'LIABILITY',
            currency: 'USD',
            employeeId: 'emp-1',
            paymentClassification: 'EMPLOYEE_PAYABLE',
            supportsOutstandingBalance: true,
            isEmployeeMainLedger: true,
            allowsContinuousDebit: true,
            outstandingBalance: '2000.0000',
            outstandingBalanceLabel: '2000.0000 CR',
            netPayableBalance: '2000.0000',
            currentBalance: '2000.0000',
            currentBalanceType: 'CREDIT',
          },
        ],
        advanceLedgers: [],
      } satisfies PaymentVoucherEligibleLedgersResponse;
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('places Payment Vouchers alongside Receipt Vouchers in Business Operations (NOT Core Accounting)', () => {
    render(
      <Sidebar
        currentTab="payments"
        onTabChange={vi.fn()}
        currentUser={makerUser}
        companyProfile={null}
        isSetupRequired={false}
      />
    );

    const businessOpsHeader = screen.getByText('Business Operations');
    const businessOpsSection = businessOpsHeader.closest('div')?.parentElement;
    expect(businessOpsSection).toBeTruthy();
    expect(businessOpsSection?.textContent).toContain('Receipt Vouchers');
    expect(businessOpsSection?.textContent).toContain('Payment Vouchers');

    const coreAccountingHeader = screen.getByText('Core Accounting');
    const coreAccountingSection = coreAccountingHeader.closest('div')?.parentElement;
    expect(coreAccountingSection?.textContent).not.toContain('Payment Vouchers');
  });

  it('enforces four-eyes UI state: creator sees disabled Approve button while independent checker can approve', async () => {
    const { rerender } = render(<PaymentVouchersPage currentUser={makerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00001')).toBeTruthy();
    });

    const makerApproveBtn = screen.getByRole('button', { name: /Approve/i }) as HTMLButtonElement;
    expect(makerApproveBtn.disabled).toBe(true);

    const approveSpy = vi.spyOn(api, 'approvePaymentVoucher').mockResolvedValue({
      ...draftVoucherByMaker,
      status: 'APPROVED',
      approvedByUserId: checkerUser.id,
      approvedByUserName: 'Checker Admin',
    });

    rerender(<PaymentVouchersPage currentUser={checkerUser} />);
    await waitFor(() => {
      const checkerApproveBtn = screen.getByRole('button', { name: /Approve/i }) as HTMLButtonElement;
      expect(checkerApproveBtn.disabled).toBe(false);
    });

    fireEvent.click(screen.getByRole('button', { name: /Approve/i }));
    await waitFor(() => {
      expect(approveSpy).toHaveBeenCalledWith(draftVoucherByMaker.id);
    });
  });

  it('shows category-first ledger filtering, excess advance split prompt, N/A for direct expense, and blocks unmapped bank accounts', async () => {
    render(<PaymentVouchersPage currentUser={makerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00001')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));

    await waitFor(() => {
      expect(screen.getByLabelText(/1\. Payment Category/i)).toBeTruthy();
    });

    // 1. SALARY_EMPLOYEE on individual Employee Main Ledger (2,000 CR) with 2,500 payment:
    //    Shows continuous settlement preview with projected 500 DR carry-forward (NO pv-excess-panel / EMPLOYEE_ADVANCE prompt)
    const ledgerCombo = screen.getByLabelText(/2\. Paid To Ledger/i) as HTMLInputElement;
    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      expect(getComboboxOptionTexts(ledgerCombo).some((t) => t.includes('Alice Employee Payable'))).toBe(true);
    });
    selectComboboxOption(ledgerCombo, 'Alice Employee Payable');

    expect(screen.getByTestId('pv-outstanding-panel').textContent).toContain('2,000');
    expect(screen.getByTestId('pv-outstanding-panel').textContent).toContain('CR');

    const amountInput = screen.getByLabelText(/Payment Amount/i);
    fireEvent.change(amountInput, { target: { value: '2500' } });

    await waitFor(() => {
      const continuousPanel = screen.getByTestId('pv-continuous-settlement-panel');
      expect(continuousPanel.textContent).toContain('500');
      expect(continuousPanel.textContent).toContain('DR');
      expect(screen.queryByTestId('pv-excess-panel')).toBeNull();
    });

    // 2. SUPPLIER_VENDOR (2,000 outstanding) with 2,500 payment -> Excess panel + Advance Asset Ledger prompt appears
    const categorySelect = screen.getByLabelText(/1\. Payment Category/i);
    fireEvent.change(categorySelect, { target: { value: 'SUPPLIER_VENDOR' } });
    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      expect(getComboboxOptionTexts(ledgerCombo).some((t) => t.includes('Acme Vendor Payable'))).toBe(true);
    });
    selectComboboxOption(ledgerCombo, 'Acme Vendor Payable');
    await waitFor(() => {
      expect(screen.getByTestId('pv-excess-panel')).toBeTruthy();
      expect(screen.getByLabelText(/Advance \/ On Account Asset Ledger/i)).toBeTruthy();
    });

    // 3. Switch category to EXPENSE_PAYMENT -> Outstanding shows "Not Applicable"
    fireEvent.change(categorySelect, { target: { value: 'EXPENSE_PAYMENT' } });

    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      expect(getComboboxOptionTexts(ledgerCombo).some((t) => t.includes('Office Utilities'))).toBe(true);
    });
    selectComboboxOption(ledgerCombo, 'Office Utilities');
    expect(screen.getByTestId('pv-outstanding-panel').textContent).toContain('Not Applicable');

    // 4. Select unmapped bank account -> blocks submit button
    const bankCombo = screen.getByLabelText(/3\. Payment From Bank \/ Cash Account/i) as HTMLInputElement;
    selectComboboxOption(bankCombo, 'Unmapped Legacy Bank');

    expect(screen.getByText(/not mapped to an active General Ledger account/i)).toBeTruthy();
    const submitBtn = screen.getByRole('button', { name: /Create Draft Voucher/i }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('MEDIUM-4: skips live API calls in Preview Mode while supporting in-memory preview parity with RBAC enforcement, and aligns Sidebar visibility with PAYMENT_VOUCHER:VIEW', async () => {
    const getVouchersSpy = vi.spyOn(api, 'getPaymentVouchers');
    const getBanksSpy = vi.spyOn(api, 'getCompanyBankAccounts');

    const previewCreatorUser: AuthUser = {
      ...makerUser,
      isPreview: true,
    };

    const { rerender: rerenderPreview } = render(
      <PaymentVouchersPage currentUser={previewCreatorUser} />
    );

    await waitFor(() => {
      expect(screen.getByText(/Preview Mode is active/i)).toBeTruthy();
      expect(screen.getByText('PV-2026-00001')).toBeTruthy();
    });
    expect(getVouchersSpy).not.toHaveBeenCalled();
    expect(getBanksSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /New Payment Voucher/i })).toBeTruthy();

    // Preview Mode MUST NOT bypass explicit RBAC restrictions
    const previewReadOnlyUser: AuthUser = {
      ...makerUser,
      isPreview: true,
      effectivePermissions: {
        PAYMENT_VOUCHER: { VIEW: true, CREATE: false, EDIT: false, APPROVE: false },
      },
    };
    rerenderPreview(<PaymentVouchersPage currentUser={previewReadOnlyUser} />);
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /New Payment Voucher/i })).toBeNull();
    });
    expect(getVouchersSpy).not.toHaveBeenCalled();
    expect(getBanksSpy).not.toHaveBeenCalled();

    cleanup();

    // EMPLOYEE explicitly granted PAYMENT_VOUCHER:VIEW sees Payment Vouchers in Sidebar
    const employeeWithPaymentView: AuthUser = {
      ...makerUser,
      role: 'EMPLOYEE',
      effectivePermissions: {
        PAYMENT_VOUCHER: { VIEW: true, CREATE: false, EDIT: false, APPROVE: false },
      },
    };
    const { rerender } = render(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={employeeWithPaymentView}
        companyProfile={null}
        isSetupRequired={false}
      />
    );
    expect(screen.getByText('Payment Vouchers')).toBeTruthy();

    // ADMIN with PAYMENT_VOUCHER:VIEW explicitly revoked does NOT see Payment Vouchers in Sidebar
    const adminRevokedPaymentView: AuthUser = {
      ...makerUser,
      role: 'ADMIN',
      effectivePermissions: {
        PAYMENT_VOUCHER: { VIEW: false, CREATE: false, EDIT: false, APPROVE: false },
      },
    };
    rerender(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={adminRevokedPaymentView}
        companyProfile={null}
        isSetupRequired={false}
      />
    );
    expect(screen.queryByText('Payment Vouchers')).toBeNull();
  });

  it('MEDIUM-3: renders read-only Payment Role for VICE_ADMIN without ACCOUNTING:EDIT and disables select while saving for ADMIN', async () => {
    vi.spyOn(api, 'getAccountGroups').mockResolvedValue([
      {
        id: 'grp-liab',
        companyId: makerUser.companyId,
        name: 'Accounts Payable',
        rootType: 'LIABILITY',
        code: '2000',
        isSystem: true,
        createdAt: '2026-12-01T00:00:00Z',
      },
    ]);
    vi.spyOn(api, 'getAccountLedgers').mockResolvedValue([
      {
        id: 'ledger-vendor-1',
        companyId: makerUser.companyId,
        groupId: 'grp-liab',
        groupName: 'Accounts Payable',
        rootType: 'LIABILITY',
        code: '2201',
        name: 'Acme Vendor Payable',
        description: null,
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'CREDIT',
        employeeId: null,
        paymentClassification: 'SUPPLIER_PAYABLE',
        createdAt: '2026-12-01T00:00:00Z',
      },
    ]);

    const viceAdminNoEdit: AuthUser = {
      ...makerUser,
      role: 'VICE_ADMIN',
      effectivePermissions: {
        ACCOUNTING: { VIEW: true, CREATE: false, EDIT: false, APPROVE: false },
      },
    };

    const { rerender } = render(<ChartOfAccountsPage currentUser={viceAdminNoEdit} />);

    await waitFor(() => {
      expect(screen.getByText('Acme Vendor Payable')).toBeTruthy();
    });

    // VICE_ADMIN without ACCOUNTING:EDIT sees read-only badge, NOT an editable select
    expect(screen.queryByLabelText('Payment classification for Acme Vendor Payable')).toBeNull();
    expect(screen.getByTestId('payment-classification-readonly-ledger-vendor-1').textContent).toContain(
      'Supplier / Vendor Payable'
    );

    // ADMIN with ACCOUNTING:EDIT sees editable select that disables while update is in flight
    let resolveUpdate!: () => void;
    const updatePromise = new Promise<any>((resolve) => {
      resolveUpdate = () => resolve({});
    });
    vi.spyOn(api, 'updateAccountLedger').mockReturnValue(updatePromise);

    const adminWithEdit: AuthUser = {
      ...makerUser,
      role: 'ADMIN',
      effectivePermissions: {
        ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
      },
    };
    rerender(<ChartOfAccountsPage currentUser={adminWithEdit} />);

    const select = (await screen.findByLabelText(
      'Payment classification for Acme Vendor Payable'
    )) as HTMLSelectElement;
    expect(select.disabled).toBe(false);

    fireEvent.change(select, { target: { value: 'PURCHASE_PAYABLE' } });
    expect(select.disabled).toBe(true);

    resolveUpdate();
    await waitFor(() => {
      expect(select.disabled).toBe(false);
    });
  });

  it('HIGH-1 & LOW: supports Return to Draft / Cancel UI actions, sends idempotencyKey on create, and groups multi-currency KPI totals', async () => {
    const approvedVoucher: PaymentVoucherItem = {
      ...draftVoucherByMaker,
      id: '55555555-5555-4555-8555-555555555502',
      voucherNumber: 'PV-2026-00002',
      status: 'APPROVED',
      approvedByUserId: checkerUser.id,
      approvedByUserName: 'Checker Admin',
    };
    const postedUsd: PaymentVoucherItem = {
      ...draftVoucherByMaker,
      id: '55555555-5555-4555-8555-555555555503',
      voucherNumber: 'PV-2026-00003',
      status: 'POSTED',
      currency: 'USD',
      amount: '1000.0000',
    };
    const postedEur: PaymentVoucherItem = {
      ...draftVoucherByMaker,
      id: '55555555-5555-4555-8555-555555555504',
      voucherNumber: 'PV-2026-00004',
      status: 'POSTED',
      currency: 'EUR',
      amount: '500.0000',
    };

    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([approvedVoucher, postedUsd, postedEur]);
    const returnSpy = vi.spyOn(api, 'returnPaymentVoucherToDraft').mockResolvedValue({
      ...approvedVoucher,
      status: 'DRAFT',
      approvedByUserId: null,
      approvedByUserName: null,
    });
    const createSpy = vi.spyOn(api, 'createPaymentVoucher').mockResolvedValue(draftVoucherByMaker);

    render(<PaymentVouchersPage currentUser={checkerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00002')).toBeTruthy();
    });

    // Multi-currency KPI displays grouped totals rather than summing USD + EUR
    const multiCurrencyKpi = screen.getByTestId('posted-totals-multi-currency');
    expect(multiCurrencyKpi.textContent).toContain('1,000');
    expect(multiCurrencyKpi.textContent).toContain('500');

    // Return to Draft modal flow on APPROVED voucher
    fireEvent.click(screen.getByTitle('Return approved voucher to DRAFT for edits'));
    fireEvent.change(screen.getByLabelText(/Reason/i), {
      target: { value: 'Need to attach advance ledger' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Confirm Return to Draft/i }));

    await waitFor(() => {
      expect(returnSpy).toHaveBeenCalledWith(approvedVoucher.id, 'Need to attach advance ledger');
      expect(screen.queryByRole('button', { name: /Confirm Return to Draft/i })).toBeNull();
    });

    // Create Draft Voucher sends generated idempotencyKey
    fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));
    const ledgerCombo = (await screen.findByLabelText(/2\. Paid To Ledger/i)) as HTMLInputElement;
    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      expect(getComboboxOptionTexts(ledgerCombo).some((t) => t.includes('Alice Employee Payable'))).toBe(true);
    });
    selectComboboxOption(ledgerCombo, 'Alice Employee Payable');
    fireEvent.change(screen.getByLabelText(/Payment Amount/i), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText(/Narration/i), {
      target: { value: 'Idempotent UI submission test' },
    });
    const submitBtn = screen.getByRole('button', { name: /Create Draft Voucher/i });
    fireEvent.submit(submitBtn.closest('form')!);

    await waitFor(() => {
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: expect.stringMatching(/\S+/),
          narration: 'Idempotent UI submission test',
        })
      );
    });
  });

  it('FINDING-4: displays reservedExpenseClaimAmount in outstanding balance panel and displays cancellation reason for CANCELLED vouchers in detail modal', async () => {
    const cancelledVoucher: PaymentVoucherItem = {
      ...draftVoucherByMaker,
      id: '55555555-5555-4555-8555-555555555509',
      voucherNumber: 'PV-2026-00009',
      status: 'CANCELLED',
      reversalReason: 'Duplicate draft created by mistake',
    };

    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([cancelledVoucher]);
    vi.spyOn(api, 'getPaymentVoucher').mockResolvedValue(cancelledVoucher);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
      category: 'SALARY_EMPLOYEE',
      ledgers: [
        {
          id: '44444444-4444-4444-8444-444444444410',
          code: '2101',
          name: 'Alice Employee Payable',
          groupId: 'grp-liab',
          groupName: 'Employee Payables',
          rootType: 'LIABILITY',
          currency: 'USD',
          employeeId: 'emp-1',
          paymentClassification: 'EMPLOYEE_PAYABLE',
          supportsOutstandingBalance: true,
          outstandingBalance: '4000.0000',
          outstandingBalanceLabel: '4000.0000',
          reservedExpenseClaimAmount: '1000.0000',
        },
      ],
      advanceLedgers: [
        {
          id: '44444444-4444-4444-8444-444444444412',
          code: '1201',
          name: 'Employee Salary Advance',
          groupName: 'Employee Advances',
          paymentClassification: 'EMPLOYEE_ADVANCE',
        },
      ],
    });

    render(<PaymentVouchersPage currentUser={checkerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00009')).toBeTruthy();
    });

    // Open Detail Modal for CANCELLED voucher and verify cancellation reason banner renders
    fireEvent.click(screen.getByTitle('View voucher details'));
    const cancelBanner = await screen.findByTestId('pv-cancelled-reason-banner');
    expect(cancelBanner.textContent).toContain('Duplicate draft created by mistake');

    // Close detail modal and open Create Modal to verify reservedExpenseClaimAmount display
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));
    fireEvent.click(screen.getByRole('button', { name: /New Payment Voucher/i }));

    const ledgerCombo = (await screen.findByLabelText(/2\. Paid To Ledger/i)) as HTMLInputElement;
    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      expect(getComboboxOptionTexts(ledgerCombo).some((t) => t.includes('Alice Employee Payable'))).toBe(true);
    });
    selectComboboxOption(ledgerCombo, 'Alice Employee Payable');

    const reservedNotice = await screen.findByTestId('pv-reserved-claim-notice');
    expect(reservedNotice.textContent).toContain('Reserved for Open Expense Claims');
    expect(reservedNotice.textContent).toContain('1,000');
  });

  it('LOW-2: formats eligible ledger option outstanding balance with formatMoney and warns without silently replacing an inactive bank account when editing a DRAFT voucher', async () => {
    const INACTIVE_BANK_ID = '33333333-3333-4333-8333-333333333399';
    const draftWithInactiveBank: PaymentVoucherItem = {
      ...draftVoucherByMaker,
      bankAccountId: INACTIVE_BANK_ID,
      bankAccountName: 'Closed Legacy Bank',
    };

    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([draftWithInactiveBank]);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
      category: 'SALARY_EMPLOYEE',
      ledgers: [
        {
          id: '44444444-4444-4444-8444-444444444410',
          code: '2101',
          name: 'Alice Employee Payable',
          groupId: 'grp-liab',
          groupName: 'Employee Payables',
          rootType: 'LIABILITY',
          currency: 'USD',
          employeeId: 'emp-1',
          paymentClassification: 'EMPLOYEE_PAYABLE',
          supportsOutstandingBalance: true,
          outstandingBalance: '4000.0000',
          outstandingBalanceLabel: '4000.0000',
        },
      ],
      advanceLedgers: [],
    });

    render(<PaymentVouchersPage currentUser={checkerUser} />);

    await waitFor(() => {
      expect(screen.getByText('PV-2026-00001')).toBeTruthy();
    });

    fireEvent.click(screen.getByTitle('Edit draft voucher'));

    const ledgerCombo = (await screen.findByLabelText(/2\. Paid To Ledger/i)) as HTMLInputElement;
    let ledgerOptionTexts: string[] = [];
    await waitFor(() => {
      expect(ledgerCombo.disabled).toBe(false);
      ledgerOptionTexts = getComboboxOptionTexts(ledgerCombo);
      expect(ledgerOptionTexts.some((t) => t.includes('Alice Employee Payable'))).toBe(true);
    });
    // Formatted currency instead of raw '4000.0000'
    const joinedLedgerOptions = ledgerOptionTexts.join(' ');
    expect(joinedLedgerOptions).toContain('$4,000.00');
    expect(joinedLedgerOptions).not.toContain('4000.0000');

    // Bank combobox preserves the saved inactive bankAccountId rather than silently replacing it
    const bankCombo = screen.getByLabelText(/3\. Payment From Bank/i) as HTMLInputElement;
    expect(bankCombo.getAttribute('data-selected-value')).toBe(INACTIVE_BANK_ID);
    expect(bankCombo.value).toContain('Closed Legacy Bank (INACTIVE');

    // Clear inline warning banner rendered and submit disabled until user picks an active bank
    const warning = screen.getByTestId('pv-inactive-bank-warning');
    expect(warning.textContent).toContain('Closed Legacy Bank');
    expect(warning.textContent).toContain('inactive');

    const saveBtn = screen.getByRole('button', { name: /Save Draft Changes/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });
});
