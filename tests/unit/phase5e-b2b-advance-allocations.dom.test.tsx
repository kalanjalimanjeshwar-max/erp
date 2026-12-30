// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdvanceAllocationsPage } from '../../src/client/pages/AdvanceAllocationsPage.tsx';
import { api, ApiError } from '../../src/client/services/api.ts';
import type {
  AdvanceAllocationEmployeeLookupResponse,
  AuthUser,
  EligibleAdvanceVoucherOption,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const VOUCHER_MULTI = '66666666-6666-4666-8666-666666666601';
const VOUCHER_HEADER = '66666666-6666-4666-8666-666666666602';
const LINE_1 = '77777777-7777-4777-8777-777777777701';
const LINE_2 = '77777777-7777-4777-8777-777777777702';
const LEDGER_POOLED = '88888888-8888-4888-8888-888888888801';
const LEDGER_INACTIVE = '88888888-8888-4888-8888-888888888802';
const EMP_1 = '55555555-5555-4555-8555-555555555501';
const EMP_205 = '55555555-5555-4555-8555-555555555205';

const financeUserWithoutEmployeeView: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: '22222222-2222-4222-8222-222222222222',
  companyId: COMPANY_ID,
  email: 'finance@coreerp.test',
  fullName: 'Finance User',
  role: 'VICE_ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: false, APPROVE: false },
    EMPLOYEE: { VIEW: false, CREATE: false, EDIT: false, APPROVE: false },
  },
};

const multiLineVoucher: EligibleAdvanceVoucherOption = {
  id: VOUCHER_MULTI,
  voucherNumber: 'PV-ML-001',
  voucherDate: '2026-12-10',
  payeeName: 'Pool',
  narration: 'Multi-line advance',
  currency: 'USD',
  amount: '600.0000',
  activeAllocated: '100.0000',
  availableAmount: '500.0000',
  headerAdvanceLedgerId: null,
  headerAdvanceLedgerCode: null,
  headerAdvanceLedgerName: null,
  headerAdvanceLedgerEmployeeId: null,
  headerAdvanceLedgerIsActive: false,
  headerAdvanceLedgerCurrency: null,
  isHeaderPooled: false,
  hasLines: true,
  lines: [
    {
      id: LINE_1,
      lineNumber: 1,
      ledgerId: LEDGER_POOLED,
      ledgerCode: '1201',
      ledgerName: 'Pooled Advances',
      ledgerEmployeeId: null,
      ledgerIsActive: true,
      ledgerCurrency: 'USD',
      isPooledAdvanceLedger: true,
      amount: '350.0000',
      activeAllocated: '100.0000',
      availableAmount: '250.0000',
      description: 'Line 1',
    },
    {
      id: LINE_2,
      lineNumber: 2,
      ledgerId: LEDGER_INACTIVE,
      ledgerCode: '1202',
      ledgerName: 'Legacy Inactive Advance',
      ledgerEmployeeId: null,
      ledgerIsActive: false,
      ledgerCurrency: 'USD',
      isPooledAdvanceLedger: true,
      amount: '250.0000',
      activeAllocated: '0.0000',
      availableAmount: '250.0000',
      description: 'Line 2',
    },
  ],
};

const headerVoucher: EligibleAdvanceVoucherOption = {
  id: VOUCHER_HEADER,
  voucherNumber: 'PV-HD-001',
  voucherDate: '2026-12-11',
  payeeName: 'Pool',
  narration: 'Header-only advance',
  currency: 'USD',
  amount: '1000.0000',
  activeAllocated: '0.0000',
  availableAmount: '1000.0000',
  headerAdvanceLedgerId: LEDGER_POOLED,
  headerAdvanceLedgerCode: '1201',
  headerAdvanceLedgerName: 'Pooled Advances',
  headerAdvanceLedgerEmployeeId: null,
  headerAdvanceLedgerIsActive: true,
  headerAdvanceLedgerCurrency: 'USD',
  isHeaderPooled: true,
  hasLines: false,
  lines: [],
};

describe('AdvanceAllocationsPage — M-2 & M-4 UI safeguards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, 'getAdvanceAllocations').mockResolvedValue([]);
    vi.spyOn(api, 'getEligibleAdvanceVouchers').mockResolvedValue([
      multiLineVoucher,
      headerVoucher,
    ]);
  });

  afterEach(() => {
    cleanup();
  });

  it('uses /api/advance-allocations/employees (never getEmployees), supports pagination beyond 200, and searches server-side', async () => {
    const getEmployeesSpy = vi.spyOn(api, 'getEmployees');
    const lookupSpy = vi
      .spyOn(api, 'getAdvanceAllocationEmployees')
      .mockImplementation(async (params) => {
        if (params?.search === 'EMP-205') {
          return {
            items: [
              {
                id: EMP_205,
                employeeCode: 'EMP-205',
                fullName: 'Employee Two Hundred Five',
                status: 'ACTIVE',
                branchId: null,
                previousEmployeeId: null,
              },
            ],
            total: 1,
            page: 1,
            limit: 25,
            totalPages: 1,
          } satisfies AdvanceAllocationEmployeeLookupResponse;
        }
        return {
          items: [
            {
              id: EMP_1,
              employeeCode: 'EMP-001',
              fullName: 'Alice First',
              status: 'ACTIVE',
              branchId: null,
              previousEmployeeId: null,
            },
          ],
          total: 250,
          page: params?.page ?? 1,
          limit: 25,
          totalPages: 10,
        } satisfies AdvanceAllocationEmployeeLookupResponse;
      });

    render(<AdvanceAllocationsPage currentUser={financeUserWithoutEmployeeView} />);

    fireEvent.click(screen.getByRole('button', { name: /New Allocation/i }));

    await waitFor(() => {
      expect(screen.getByText(/PV-ML-001/)).toBeTruthy();
      expect(screen.getByText(/Showing 1 of 250 employees \(Page 1 of 10\)/i)).toBeTruthy();
    });

    expect(getEmployeesSpy).not.toHaveBeenCalled();

    // Advance pagination to page 2
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(lookupSpy).toHaveBeenCalledWith(expect.objectContaining({ page: 2, limit: 25 }));
    });

    // Search for employee beyond first 200
    fireEvent.change(screen.getByLabelText(/Employee Employment Record/i), {
      target: { value: 'EMP-205' },
    });
    await waitFor(() => {
      expect(lookupSpy).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'EMP-205', page: 1, limit: 25 })
      );
      expect(screen.getByText(/Employee Two Hundred Five \(EMP-205\)/i)).toBeTruthy();
    });
  });

  it('keeps eligible vouchers usable when employee lookup fails in the create modal', async () => {
    vi.spyOn(api, 'getAdvanceAllocationEmployees').mockRejectedValue(
      new ApiError('Forbidden employee lookup', 403, 'FORBIDDEN')
    );

    render(<AdvanceAllocationsPage currentUser={financeUserWithoutEmployeeView} />);
    fireEvent.click(screen.getByRole('button', { name: /New Allocation/i }));

    await waitFor(() => {
      expect(screen.getByText(/PV-HD-001/)).toBeTruthy();
      expect(screen.getByText(/Forbidden employee lookup/i)).toBeTruthy();
    });

    // Voucher selector remains enabled and selectable
    const voucherSelect = screen.getByLabelText(/Posted Employee Advance Voucher/i) as HTMLSelectElement;
    expect(voucherSelect.disabled).toBe(false);
    fireEvent.change(voucherSelect, { target: { value: VOUCHER_HEADER } });
    expect(screen.getByText(/Available: 1000\.0000 USD/i)).toBeTruthy();
  });

  it('requires explicit line selection on multi-line vouchers and blocks inactive line ledgers', async () => {
    vi.spyOn(api, 'getAdvanceAllocationEmployees').mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      limit: 25,
      totalPages: 1,
    });

    render(<AdvanceAllocationsPage currentUser={financeUserWithoutEmployeeView} />);
    fireEvent.click(screen.getByRole('button', { name: /New Allocation/i }));

    await waitFor(() => {
      expect(screen.getByText(/PV-ML-001/)).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText(/Posted Employee Advance Voucher/i), {
      target: { value: VOUCHER_MULTI },
    });

    // Multi-line voucher omits header option & hides misleading header capacity
    expect(screen.queryByText(/Allocate against voucher header/i)).toBeNull();
    expect(
      screen.getByText(/Select a voucher line to view line-level ledger and capacity/i)
    ).toBeTruthy();

    const submitBtn = screen.getByRole('button', {
      name: /Create Draft Allocation/i,
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Select active line -> shows accurate line capacity and enables submit
    fireEvent.change(screen.getByLabelText(/Voucher Line/i), { target: { value: LINE_1 } });
    expect(screen.getByText(/Line #1 Avail: 250\.0000 \/ 350\.0000 USD/i)).toBeTruthy();
    expect(submitBtn.disabled).toBe(false);

    // Select inactive line -> shows warning and disables submit
    fireEvent.change(screen.getByLabelText(/Voucher Line/i), { target: { value: LINE_2 } });
    expect(screen.getByText(/is inactive and cannot be used for allocation/i)).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);
  });
});
