// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import {
  CustomersPage,
  canUserDeleteCustomer,
  canUserEditCustomer,
} from '../../src/client/pages/CustomersPage.tsx';
import { api, ApiError } from '../../src/client/services/api.ts';
import type { AuthUser, CompanyProfile, CustomerItem, AccountLedgerItem } from '../../src/shared/types.ts';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const companyProfile: CompanyProfile = {
  id: 'comp-1',
  code: 'CORE',
  name: 'CoreERP Corp',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
};

const baseCustomers: CustomerItem[] = [
  {
    id: 'cust-clean-1',
    companyId: 'comp-1',
    code: 'CUST-0001',
    name: 'Clean Prospect LLC',
    customerType: 'BUSINESS',
    email: 'clean@prospect.local',
    phone: '+91 98450 11111',
    address: 'Bengaluru',
    taxId: null,
    currency: 'INR',
    paymentTermsDays: 30,
    receivableLedgerId: null,
    isActive: true,
    createdAt: '2026-01-10T00:00:00.000Z',
    totalInvoiced: '0.0000',
    totalPaid: '0.0000',
    balanceDue: '0.0000',
  },
  {
    id: 'cust-history-2',
    companyId: 'comp-1',
    code: 'CUST-0002',
    name: 'Historical Client Pvt Ltd',
    customerType: 'BUSINESS',
    email: 'accounts@historical.local',
    phone: '+91 98450 22222',
    address: 'Mumbai',
    taxId: '27ABCDE1234F1Z5',
    currency: 'INR',
    paymentTermsDays: 30,
    receivableLedgerId: 'ldr-ar-1',
    isActive: true,
    createdAt: '2026-01-05T00:00:00.000Z',
    totalInvoiced: '15000.0000',
    totalPaid: '5000.0000',
    balanceDue: '10000.0000',
  },
];

const mockLedgers: AccountLedgerItem[] = [
  {
    id: 'ldr-ar-1',
    companyId: 'comp-1',
    groupId: 'grp-asset',
    code: '1100',
    name: 'Accounts Receivable',
    currency: 'INR',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'DEBIT',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'user-1',
    userId: 'user-1',
    companyId: 'comp-1',
    email: 'admin@coreerp.local',
    fullName: 'Admin User',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isPreview: false,
    effectivePermissions: {
      CUSTOMER: {
        VIEW: true,
        CREATE: true,
        EDIT: true,
        APPROVE: false,
        DEACTIVATE: false,
        DELETE: false,
      },
    },
    ...overrides,
  };
}

describe('CustomersPage — Safe Customer Delete UI, Permissions, Double-Click Lock & Deactivation Fallback', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getCustomers').mockResolvedValue([...baseCustomers]);
    vi.spyOn(api, 'getAccountLedgers').mockResolvedValue([...mockLedgers]);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows Delete action for user with CUSTOMER CREATE permission only and allows safe permanent deletion', async () => {
    const createOnlyUser = makeUser({
      role: 'VICE_ADMIN',
      effectivePermissions: {
        CUSTOMER: { VIEW: true, CREATE: true, EDIT: false, DELETE: false },
      },
    });

    const getCustomersSpy = vi
      .spyOn(api, 'getCustomers')
      .mockResolvedValueOnce([...baseCustomers])
      .mockResolvedValueOnce([baseCustomers[1]]);

    const deleteSpy = vi.spyOn(api, 'deleteCustomer').mockResolvedValue({
      success: true,
      deletedCustomerId: 'cust-clean-1',
      code: 'CUST-0001',
      name: 'Clean Prospect LLC',
      message: 'Customer "Clean Prospect LLC" (CUST-0001) was permanently deleted.',
    });

    render(<CustomersPage currentUser={createOnlyUser} companyProfile={companyProfile} />);

    await screen.findByText('Clean Prospect LLC');
    expect(screen.getByText('2')).toBeTruthy(); // Active Customers KPI = 2

    const deleteBtn = screen.getByRole('button', {
      name: 'Delete customer Clean Prospect LLC (CUST-0001)',
    });
    fireEvent.click(deleteBtn);

    // Confirmation dialog shows customer name, code, and consequence explanation
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Clean Prospect LLC');
    expect(dialog.textContent).toContain('CUST-0001');
    expect(dialog.textContent).toContain('permanently remove');
    expect(dialog.textContent).toContain('cannot be undone');

    fireEvent.click(screen.getByRole('button', { name: 'Delete Permanently' }));

    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(deleteSpy).toHaveBeenCalledWith('cust-clean-1');
    });

    // Success notification shown, dialog closed, customer list and KPI summary refreshed
    await screen.findByText('Customer "Clean Prospect LLC" (CUST-0001) was permanently deleted.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Clean Prospect LLC')).toBeNull();
    expect(getCustomersSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByText('1')).toBeTruthy(); // Active Customers KPI updated to 1
  });

  it('shows Delete action for user with CUSTOMER EDIT permission only', async () => {
    const editOnlyUser = makeUser({
      role: 'VICE_ADMIN',
      effectivePermissions: {
        CUSTOMER: { VIEW: true, CREATE: false, EDIT: true, DELETE: false },
      },
    });

    render(<CustomersPage currentUser={editOnlyUser} companyProfile={companyProfile} />);
    await screen.findByText('Clean Prospect LLC');

    expect(
      screen.getByRole('button', { name: 'Delete customer Clean Prospect LLC (CUST-0001)' })
    ).toBeTruthy();
  });

  it('hides Delete action for CUSTOMER VIEW-only user', async () => {
    const viewOnlyUser = makeUser({
      role: 'VICE_ADMIN',
      effectivePermissions: {
        CUSTOMER: { VIEW: true, CREATE: false, EDIT: false, DELETE: false },
      },
    });

    render(<CustomersPage currentUser={viewOnlyUser} companyProfile={companyProfile} />);
    await screen.findByText('Clean Prospect LLC');

    expect(
      screen.queryByRole('button', { name: /Delete customer/i })
    ).toBeNull();
  });

  it('prevents same-tick duplicate delete requests when Delete Permanently is double-clicked', async () => {
    const deferred = createDeferred<{
      success: boolean;
      deletedCustomerId: string;
      code: string;
      name: string;
      message: string;
    }>();
    const deleteSpy = vi.spyOn(api, 'deleteCustomer').mockReturnValue(deferred.promise);

    render(<CustomersPage currentUser={makeUser()} companyProfile={companyProfile} />);
    await screen.findByText('Clean Prospect LLC');

    fireEvent.click(
      screen.getByRole('button', { name: 'Delete customer Clean Prospect LLC (CUST-0001)' })
    );

    const confirmBtn = screen.getByRole('button', { name: 'Delete Permanently' });
    await act(async () => {
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(deleteSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve({
        success: true,
        deletedCustomerId: 'cust-clean-1',
        code: 'CUST-0001',
        name: 'Clean Prospect LLC',
        message: 'Customer "Clean Prospect LLC" (CUST-0001) was permanently deleted.',
      });
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('shows blocked dependency explanation and offers Deactivate Customer Instead for users with CUSTOMER EDIT permission', async () => {
    vi.spyOn(api, 'deleteCustomer').mockRejectedValue(
      new ApiError(
        'Cannot permanently delete customer "Historical Client Pvt Ltd" (CUST-0002) because it has linked historical records: 2 sales invoices, 1 customer receipt. You can deactivate this customer instead to preserve historical records while preventing new transactions.',
        409,
        'CUSTOMER_DELETE_BLOCKED'
      )
    );

    const updatedCustomers = [
      baseCustomers[0],
      { ...baseCustomers[1], isActive: false },
    ];
    vi.spyOn(api, 'getCustomers')
      .mockResolvedValueOnce([...baseCustomers])
      .mockResolvedValueOnce(updatedCustomers);

    const updateSpy = vi
      .spyOn(api, 'updateCustomer')
      .mockResolvedValue({ ...baseCustomers[1], isActive: false });

    render(<CustomersPage currentUser={makeUser()} companyProfile={companyProfile} />);
    await screen.findByText('Historical Client Pvt Ltd');

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Delete customer Historical Client Pvt Ltd (CUST-0002)',
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete Permanently' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('2 sales invoices');
    expect(alert.textContent).toContain('1 customer receipt');

    // Offers existing deactivation alternative via PATCH /api/customers/:id
    const deactivateBtn = screen.getByRole('button', { name: 'Deactivate Customer Instead' });
    fireEvent.click(deactivateBtn);

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith('cust-history-2', { isActive: false });
    });

    await screen.findByText(
      'Customer "Historical Client Pvt Ltd" (CUST-0002) was deactivated. Historical records remain preserved.'
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does NOT offer Deactivate Customer Instead when blocked user has only CUSTOMER CREATE (no EDIT) permission', async () => {
    const createOnlyUser = makeUser({
      role: 'VICE_ADMIN',
      effectivePermissions: {
        CUSTOMER: { VIEW: true, CREATE: true, EDIT: false, DELETE: false },
      },
    });

    vi.spyOn(api, 'deleteCustomer').mockRejectedValue(
      new ApiError(
        'Cannot permanently delete customer "Historical Client Pvt Ltd" (CUST-0002) because it has linked historical records: 1 sales invoice.',
        409,
        'CUSTOMER_DELETE_BLOCKED'
      )
    );

    render(<CustomersPage currentUser={createOnlyUser} companyProfile={companyProfile} />);
    await screen.findByText('Historical Client Pvt Ltd');

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Delete customer Historical Client Pvt Ltd (CUST-0002)',
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete Permanently' }));

    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Deactivate Customer Instead' })).toBeNull();
  });

  it('preserves existing customer Edit modal workflow unchanged', async () => {
    const updateSpy = vi
      .spyOn(api, 'updateCustomer')
      .mockResolvedValue({ ...baseCustomers[0], name: 'Clean Prospect Renamed' });

    render(<CustomersPage currentUser={makeUser()} companyProfile={companyProfile} />);
    await screen.findByText('Clean Prospect LLC');

    const editButtons = screen.getAllByRole('button', { name: /Edit/i });
    fireEvent.click(editButtons[0]);

    expect(screen.getByText('Edit Customer')).toBeTruthy();
    const nameInput = screen.getByDisplayValue('Clean Prospect LLC');
    fireEvent.change(nameInput, { target: { value: 'Clean Prospect Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Customer' }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateSpy).toHaveBeenCalledWith(
      'cust-clean-1',
      expect.objectContaining({ name: 'Clean Prospect Renamed' })
    );
  });

  it('treats 409 CUSTOMER_CONCURRENT_CONFLICT as a retryable error (not a dependency block) and keeps Delete Permanently available', async () => {
    const deleteSpy = vi
      .spyOn(api, 'deleteCustomer')
      .mockRejectedValueOnce(
        new ApiError(
          'This customer was modified by another concurrent request. Please refresh and try again.',
          409,
          'CUSTOMER_CONCURRENT_CONFLICT'
        )
      )
      .mockResolvedValueOnce({
        success: true,
        deletedCustomerId: 'cust-clean-1',
        code: 'CUST-0001',
        name: 'Clean Prospect LLC',
        message: 'Customer "Clean Prospect LLC" (CUST-0001) was permanently deleted.',
      });

    vi.spyOn(api, 'getCustomers')
      .mockResolvedValueOnce([...baseCustomers])
      .mockResolvedValueOnce([baseCustomers[1]]);

    render(<CustomersPage currentUser={makeUser()} companyProfile={companyProfile} />);
    await screen.findByText('Clean Prospect LLC');

    fireEvent.click(
      screen.getByRole('button', { name: 'Delete customer Clean Prospect LLC (CUST-0001)' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete Permanently' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('concurrent request');

    // Must NOT treat concurrency conflict as a permanent dependency block
    expect(screen.queryByRole('button', { name: 'Deactivate Customer Instead' })).toBeNull();
    const retryDeleteBtn = screen.getByRole('button', { name: 'Delete Permanently' });
    expect((retryDeleteBtn as HTMLButtonElement).disabled).toBe(false);

    // Retry succeeds cleanly
    fireEvent.click(retryDeleteBtn);
    await waitFor(() => {
      expect(deleteSpy).toHaveBeenCalledTimes(2);
    });
    await screen.findByText('Customer "Clean Prospect LLC" (CUST-0001) was permanently deleted.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('fails closed for ADMIN when effectivePermissions is missing and hides Delete action', async () => {
    const adminWithoutEffectivePerms = makeUser({
      role: 'ADMIN',
      effectivePermissions: undefined,
    });

    expect(canUserDeleteCustomer(adminWithoutEffectivePerms)).toBe(false);
    expect(canUserEditCustomer(adminWithoutEffectivePerms)).toBe(false);

    render(
      <CustomersPage currentUser={adminWithoutEffectivePerms} companyProfile={companyProfile} />
    );
    await screen.findByText('Clean Prospect LLC');

    expect(screen.queryByRole('button', { name: /Delete customer/i })).toBeNull();
  });

  it('preserves SUPER_ADMIN permission when effectivePermissions is missing (while respecting inactive users)', async () => {
    const superAdminWithoutEffectivePerms = makeUser({
      role: 'SUPER_ADMIN',
      effectivePermissions: undefined,
    });
    const inactiveSuperAdmin = makeUser({
      role: 'SUPER_ADMIN',
      isActive: false,
      effectivePermissions: undefined,
    });

    expect(canUserDeleteCustomer(superAdminWithoutEffectivePerms)).toBe(true);
    expect(canUserEditCustomer(superAdminWithoutEffectivePerms)).toBe(true);
    expect(canUserDeleteCustomer(inactiveSuperAdmin)).toBe(false);
    expect(canUserEditCustomer(inactiveSuperAdmin)).toBe(false);

    render(
      <CustomersPage currentUser={superAdminWithoutEffectivePerms} companyProfile={companyProfile} />
    );
    await screen.findByText('Clean Prospect LLC');

    expect(
      screen.getByRole('button', { name: 'Delete customer Clean Prospect LLC (CUST-0001)' })
    ).toBeTruthy();
  });
});
