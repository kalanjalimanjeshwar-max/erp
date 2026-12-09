// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import App from '../../src/App.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { resolvePaymentVoucherAccessState } from '../../src/client/utils/authSessionState.ts';
import { api, ApiError } from '../../src/client/services/api.ts';
import type {
  AuthUser,
  CompanyProfile,
  PaymentVoucherEligibleLedgersResponse,
  ReadinessResponse,
  SetupStatusResponse,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

const companyProfile: CompanyProfile = {
  id: COMPANY_ID,
  code: 'CORE',
  name: 'CoreERP Test Corp',
  legalName: 'CoreERP Test Corp Ltd',
  currency: 'USD',
  timezone: 'UTC',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const readyResponse: ReadinessResponse = {
  status: 'ready',
  timestamp: '2026-12-08T00:00:00.000Z',
  checks: {
    postgres: {
      status: 'connected',
      database: 'PostgreSQL',
      latencyMs: 4,
    },
  },
};

const setupCompletedResponse: SetupStatusResponse = {
  isSetupRequired: false,
  hasCompany: true,
  hasSuperAdmin: true,
  databaseConnected: true,
};

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    companyId: COMPANY_ID,
    email: 'admin@coreerp.test',
    fullName: 'Finance Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {
      PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    },
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 1 Task A — Payment Voucher Sidebar Visibility & Fail-Closed Guard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    vi.spyOn(api, 'getReadiness').mockResolvedValue(readyResponse);
    vi.spyOn(api, 'getSetupStatus').mockResolvedValue(setupCompletedResponse);
    vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
      items: [],
      total: 0,
    });
    vi.spyOn(api, 'getPaymentVouchers').mockResolvedValue([]);
    vi.spyOn(api, 'getCompanyBankAccounts').mockResolvedValue([]);
    vi.spyOn(api, 'getPaymentVoucherEligibleLedgers').mockResolvedValue({
      category: 'SALARY_EMPLOYEE',
      ledgers: [],
      advanceLedgers: [],
    } satisfies PaymentVoucherEligibleLedgersResponse);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  describe('resolvePaymentVoucherAccessState (pure fail-closed helper)', () => {
    it('distinguishes loading, unauthenticated, authorized, explicitly denied, and missing permissions', () => {
      const authorizedAdmin = makeUser({ role: 'ADMIN' });
      const superAdminNoMap = makeUser({
        role: 'SUPER_ADMIN',
        effectivePermissions: undefined,
      });
      const deniedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
      });
      const missingPermsAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const emptyPermsViceAdmin = makeUser({
        role: 'VICE_ADMIN',
        effectivePermissions: {},
      });
      const missingKeyAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: {} },
      });
      const employeeMissingPerms = makeUser({
        role: 'EMPLOYEE',
        effectivePermissions: undefined,
      });
      const employeeDenied = makeUser({
        role: 'EMPLOYEE',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
      });

      expect(resolvePaymentVoucherAccessState(authorizedAdmin, true)).toEqual({
        status: 'LOADING',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(null, false)).toEqual({
        status: 'UNAUTHENTICATED',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(authorizedAdmin, false)).toEqual({
        status: 'ALLOWED',
        canView: true,
      });
      expect(resolvePaymentVoucherAccessState(superAdminNoMap, false)).toEqual({
        status: 'ALLOWED',
        canView: true,
      });
      expect(resolvePaymentVoucherAccessState(deniedAdmin, false)).toEqual({
        status: 'DENIED',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(missingPermsAdmin, false)).toEqual({
        status: 'MISSING_PERMISSIONS',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(emptyPermsViceAdmin, false)).toEqual({
        status: 'MISSING_PERMISSIONS',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(missingKeyAdmin, false)).toEqual({
        status: 'MISSING_PERMISSIONS',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(employeeMissingPerms, false)).toEqual({
        status: 'MISSING_PERMISSIONS',
        canView: false,
      });
      expect(resolvePaymentVoucherAccessState(employeeDenied, false)).toEqual({
        status: 'DENIED',
        canView: false,
      });
    });
  });

  describe('Sidebar visibility states', () => {
    it('renders Payment Vouchers link for authorized SUPER_ADMIN, ADMIN, and VICE_ADMIN users', () => {
      const authorizedUsers: AuthUser[] = [
        makeUser({ role: 'SUPER_ADMIN', effectivePermissions: undefined }),
        makeUser({
          role: 'ADMIN',
          effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true } },
        }),
        makeUser({
          role: 'VICE_ADMIN',
          effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true } },
        }),
      ];

      for (const user of authorizedUsers) {
        const { container, unmount } = render(
          <Sidebar
            currentTab="dashboard"
            onTabChange={vi.fn()}
            currentUser={user}
            companyProfile={companyProfile}
            isSetupRequired={false}
          />
        );
        expect(screen.getByRole('button', { name: /Payment Vouchers/i })).toBeTruthy();
        expect(
          container.querySelector('nav[data-payment-voucher-access="ALLOWED"]')
        ).toBeTruthy();
        unmount();
      }
    });

    it('hides Payment Vouchers when PAYMENT_VOUCHER.VIEW is explicitly false', () => {
      const deniedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false, CREATE: false } },
      });

      const { container } = render(
        <Sidebar
          currentTab="dashboard"
          onTabChange={vi.fn()}
          currentUser={deniedAdmin}
          companyProfile={companyProfile}
          isSetupRequired={false}
        />
      );

      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();
      expect(
        container.querySelector('nav[data-payment-voucher-access="DENIED"]')
      ).toBeTruthy();
    });

    it('keeps Payment Vouchers hidden for EMPLOYEE users without explicit grant, and shows it only with explicit VIEW=true override', () => {
      const defaultEmployee = makeUser({
        role: 'EMPLOYEE',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
      });
      const employeeMissingPerms = makeUser({
        role: 'EMPLOYEE',
        effectivePermissions: undefined,
      });

      for (const emp of [defaultEmployee, employeeMissingPerms]) {
        const { unmount } = render(
          <Sidebar
            currentTab="dashboard"
            onTabChange={vi.fn()}
            currentUser={emp}
            companyProfile={companyProfile}
            isSetupRequired={false}
          />
        );
        expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
        expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();
        unmount();
      }

      const explicitlyGrantedEmployee = makeUser({
        role: 'EMPLOYEE',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true } },
      });
      const { container } = render(
        <Sidebar
          currentTab="dashboard"
          onTabChange={vi.fn()}
          currentUser={explicitlyGrantedEmployee}
          companyProfile={companyProfile}
          isSetupRequired={false}
        />
      );
      expect(screen.getByRole('button', { name: /Payment Vouchers/i })).toBeTruthy();
      expect(
        container.querySelector('nav[data-payment-voucher-access="ALLOWED"]')
      ).toBeTruthy();
    });

    it('shows non-interactive loading indicator during permission loading and NEVER grants visibility', () => {
      const authorizedAdmin = makeUser({ role: 'ADMIN' });

      const { container } = render(
        <Sidebar
          currentTab="dashboard"
          onTabChange={vi.fn()}
          currentUser={authorizedAdmin}
          companyProfile={companyProfile}
          isSetupRequired={false}
          isPermissionsLoading={true}
        />
      );

      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(screen.getByTestId('sidebar-payment-voucher-loading')).toBeTruthy();
      expect(
        container.querySelector('nav[data-payment-voucher-access="LOADING"]')
      ).toBeTruthy();
    });

    it('fails closed when effectivePermissions are missing or incomplete for non-SUPER_ADMIN users', () => {
      const incompleteUsers: AuthUser[] = [
        makeUser({ role: 'ADMIN', effectivePermissions: undefined }),
        makeUser({ role: 'ADMIN', effectivePermissions: {} }),
        makeUser({ role: 'ADMIN', effectivePermissions: { PAYMENT_VOUCHER: {} } }),
        makeUser({ role: 'VICE_ADMIN', effectivePermissions: undefined }),
      ];

      for (const user of incompleteUsers) {
        const { container, unmount } = render(
          <Sidebar
            currentTab="dashboard"
            onTabChange={vi.fn()}
            currentUser={user}
            companyProfile={companyProfile}
            isSetupRequired={false}
          />
        );
        expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
        expect(
          container.querySelector('nav[data-payment-voucher-access="MISSING_PERMISSIONS"]')
        ).toBeTruthy();
        unmount();
      }
    });
  });

  describe('App session hydration and direct #/payments route protection', () => {
    it('keeps #/payments protected with AccessDenied for EMPLOYEE and explicitly denied ADMIN users', async () => {
      window.history.replaceState(null, '', '/#/payments');
      vi.spyOn(api, 'getMe').mockResolvedValue({
        user: makeUser({
          role: 'EMPLOYEE',
          effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
        }),
        company: companyProfile,
      });

      render(<App />);

      expect(await screen.findByText(/Access Denied/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();

      cleanup();

      window.history.replaceState(null, '', '/#/payments');
      vi.spyOn(api, 'getMe').mockResolvedValue({
        user: makeUser({
          role: 'ADMIN',
          effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
        }),
        company: companyProfile,
      });

      render(<App />);

      expect(await screen.findByText(/Access Denied/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();
    });

    it('hydrates missing permissions cleanly: blocks access while loading, then reveals link and page only when authorized', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const hydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });

      const hydrationDeferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();
      vi.spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockImplementationOnce(() => hydrationDeferred.promise);

      render(<App />);

      // While hydrating missing permissions, link is NOT rendered and route shows loading verification state
      expect(await screen.findByText(/Verifying Payment Voucher permissions/i)).toBeTruthy();
      expect(screen.getByTestId('sidebar-payment-voucher-loading')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();

      // Resolve hydration with explicit PAYMENT_VOUCHER.VIEW = true
      await act(async () => {
        hydrationDeferred.resolve({ user: hydratedAdmin, company: companyProfile });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Payment Vouchers/i })).toBeTruthy();
        expect(api.getPaymentVouchers).toHaveBeenCalledTimes(1);
      });
    });

    it('fails closed (hides sidebar link and shows AccessDenied on #/payments) when permission hydration fails', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });

      vi.spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockRejectedValueOnce(new ApiError('Permission service unavailable', 503, 'PERM_ERROR'));

      render(<App />);

      expect(await screen.findByText(/Access Denied/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();
    });

    it('clears loading state and fails closed without looping when permission hydration returns incomplete permissions (F-01)', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });

      const getMeSpy = vi
        .spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockResolvedValueOnce({ user: { ...unhydratedAdmin, effectivePermissions: {} }, company: companyProfile });

      render(<App />);

      expect(await screen.findByText(/Access Denied/i)).toBeTruthy();
      expect(screen.queryByText(/Verifying Payment Voucher permissions/i)).toBeNull();
      expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();
      expect(getMeSpy).toHaveBeenCalledTimes(2);
    });

    it('prevents a stale in-flight api.getMe() hydration response from resurrecting a logged-out session (F-02)', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const hydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });

      const staleHydrationDeferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();
      vi.spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockImplementationOnce(() => staleHydrationDeferred.promise);
      vi.spyOn(api, 'logout').mockResolvedValue({ success: true, message: 'Logged out' });

      render(<App />);

      // Wait until hydration is in flight and header logout button is mounted
      expect(await screen.findByText(/Verifying Payment Voucher permissions/i)).toBeTruthy();
      const signOutBtn = screen.getByTitle('Sign out of CoreERP');
      fireEvent.click(signOutBtn);

      // Logout transitions to Login screen immediately
      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();

      // Now the stale pre-logout api.getMe() finally resolves — must be ignored
      await act(async () => {
        staleHydrationDeferred.resolve({ user: hydratedAdmin, company: companyProfile });
        await Promise.resolve();
      });

      expect(screen.getByText(/Sign In to CoreERP/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();
    });

    it('prevents a stale in-flight api.getMe() response from overwriting a newly logged-in user (F-02)', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const userAUnhydrated = makeUser({
        id: 'user-a-admin',
        userId: 'user-a-admin',
        fullName: 'User A Admin',
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const userAHydrated = makeUser({
        id: 'user-a-admin',
        userId: 'user-a-admin',
        fullName: 'User A Admin',
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });
      const userBEmployee = makeUser({
        id: 'user-b-emp',
        userId: 'user-b-emp',
        email: 'employee.b@coreerp.test',
        fullName: 'Employee User B',
        role: 'EMPLOYEE',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: false } },
      });

      const staleUserADeferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();
      vi.spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: userAUnhydrated, company: companyProfile })
        .mockImplementationOnce(() => staleUserADeferred.promise);
      vi.spyOn(api, 'logout').mockResolvedValue({ success: true, message: 'Logged out' });
      vi.spyOn(api, 'login').mockResolvedValue({ user: userBEmployee, company: companyProfile });

      render(<App />);

      expect(await screen.findByText(/Verifying Payment Voucher permissions/i)).toBeTruthy();

      // User A logs out while User A's hydration getMe() is still pending
      fireEvent.click(screen.getByTitle('Sign out of CoreERP'));
      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();

      // User B signs in via the login form
      fireEvent.change(screen.getByPlaceholderText(/admin@yourcompany.com/i), {
        target: { value: 'employee.b@coreerp.test' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••••••'), {
        target: { value: 'EmployeePass_2026!' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

      expect(await screen.findByText('Employee User B')).toBeTruthy();

      // Now User A's late api.getMe() resolves — must NOT overwrite User B or grant Payment Vouchers
      await act(async () => {
        staleUserADeferred.resolve({ user: userAHydrated, company: companyProfile });
        await Promise.resolve();
      });

      expect(screen.getByText('Employee User B')).toBeTruthy();
      expect(screen.queryByText('User A Admin')).toBeNull();
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(api.getPaymentVouchers).not.toHaveBeenCalled();
    });

    it('clears hydration lock and fails closed when an overlapping refreshCurrentUserSession() fails, ignores late earlier hydration, and allows a later explicit refresh to recover (F-01, NEW-02)', async () => {
      window.history.replaceState(null, '', '/#/permissions');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const hydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });

      const hydrationReq1Deferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();
      const refreshReq2Deferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();
      const refreshReq3Deferred = createDeferred<{ user: AuthUser; company: CompanyProfile }>();

      const getMeSpy = vi
        .spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockImplementationOnce(() => hydrationReq1Deferred.promise)
        .mockImplementationOnce(() => refreshReq2Deferred.promise)
        .mockImplementationOnce(() => refreshReq3Deferred.promise);

      const matrixDeferred = createDeferred<Record<string, unknown>>();
      const getPermissionMatrixSpy = vi
        .spyOn(api, 'getPermissionMatrix')
        .mockReturnValue(matrixDeferred.promise as never);
      vi.spyOn(api, 'setPermissionOverride').mockResolvedValue({ message: 'Updated' } as never);

      const { container } = render(<App />);

      // Wait until initial hydration (req 1) is in flight and PermissionMatrixPage has requested the matrix
      expect(await screen.findByText(/Role Permission Matrix/i)).toBeTruthy();
      await waitFor(() => {
        expect(getPermissionMatrixSpy).toHaveBeenCalledTimes(1);
      });

      // Deterministically resolve initial permission matrix load before toggling so matrix state is populated
      await act(async () => {
        matrixDeferred.resolve({
          SUPER_ADMIN: {},
          ADMIN: {
            COMPANY: { VIEW: true },
            PAYMENT_VOUCHER: { VIEW: false },
          },
          VICE_ADMIN: {},
          EMPLOYEE: {},
        });
        await Promise.resolve();
      });
      expect(await screen.findByTitle('Click to revoke VIEW on COMPANY for ADMIN')).toBeTruthy();

      expect(screen.getByTestId('sidebar-payment-voucher-loading')).toBeTruthy();
      expect(
        container.querySelector('nav[data-payment-voucher-access="LOADING"]')
      ).toBeTruthy();

      // Trigger overlapping refreshCurrentUserSession() (req 2) while req 1 is still pending
      const grantToggle = await screen.findByTitle(
        'Click to grant VIEW on PAYMENT_VOUCHER for ADMIN'
      );
      fireEvent.click(grantToggle);

      await waitFor(() => {
        expect(getMeSpy).toHaveBeenCalledTimes(3);
      });

      // Req 2 fails — must NOT strand isAwaitingPermissionHydration in LOADING forever
      await act(async () => {
        refreshReq2Deferred.reject(new ApiError('Transient refresh error', 503, 'TEMP_ERR'));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();
        expect(
          container.querySelector('nav[data-payment-voucher-access="MISSING_PERMISSIONS"]')
        ).toBeTruthy();
      });
      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();

      // Late req 1 now resolves with VIEW=true — must be IGNORED because req 2 superseded it
      await act(async () => {
        hydrationReq1Deferred.resolve({ user: hydratedAdmin, company: companyProfile });
        await Promise.resolve();
      });

      expect(screen.queryByRole('button', { name: /Payment Vouchers/i })).toBeNull();
      expect(
        container.querySelector('nav[data-payment-voucher-access="MISSING_PERMISSIONS"]')
      ).toBeTruthy();

      // Subsequent explicit refresh (req 3) succeeds — permissions can now be re-evaluated cleanly
      const revokeToggle = await screen.findByTitle(
        'Click to revoke VIEW on PAYMENT_VOUCHER for ADMIN'
      );
      fireEvent.click(revokeToggle);

      await waitFor(() => {
        expect(getMeSpy).toHaveBeenCalledTimes(4);
      });

      await act(async () => {
        refreshReq3Deferred.resolve({ user: hydratedAdmin, company: companyProfile });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Payment Vouchers/i })).toBeTruthy();
        expect(
          container.querySelector('nav[data-payment-voucher-access="ALLOWED"]')
        ).toBeTruthy();
      });
    });

    it('does not trigger a spurious api.getMe() permission hydration request during pending logout and completes normal logout cleanly (F-02, NEW-03)', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const unhydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: undefined,
      });
      const incompleteHydratedAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: {},
      });

      const getMeSpy = vi
        .spyOn(api, 'getMe')
        .mockResolvedValueOnce({ user: unhydratedAdmin, company: companyProfile })
        .mockResolvedValueOnce({ user: incompleteHydratedAdmin, company: companyProfile });

      const logoutDeferred = createDeferred<{ success: boolean; message: string }>();
      vi.spyOn(api, 'logout').mockImplementationOnce(() => logoutDeferred.promise);

      render(<App />);

      // Initial boot + one hydration attempt finish fail-closed (2 total getMe calls)
      expect(await screen.findByText(/Access Denied/i)).toBeTruthy();
      expect(getMeSpy).toHaveBeenCalledTimes(2);

      // Start logout (pending) — must NOT reset hydration key and trigger a 3rd api.getMe()
      fireEvent.click(screen.getByTitle('Sign out of CoreERP'));

      await act(async () => {
        await Promise.resolve();
      });

      expect(getMeSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('sidebar-payment-voucher-loading')).toBeNull();

      // Complete logout
      await act(async () => {
        logoutDeferred.resolve({ success: true, message: 'Logged out' });
        await Promise.resolve();
      });

      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();
      expect(window.location.hash).toBe('');
      expect(getMeSpy).toHaveBeenCalledTimes(2);
    });

    it('prevents a stale pending api.logout() from clobbering a concurrent User B login or mutating state after unmount (F-02, NEW-03)', async () => {
      window.history.replaceState(null, '', '/#/payments');
      const userA = makeUser({
        id: 'user-a-slow-logout',
        userId: 'user-a-slow-logout',
        fullName: 'User A Slow Logout',
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });
      const userB = makeUser({
        id: 'user-b-active',
        userId: 'user-b-active',
        email: 'user.b@coreerp.test',
        fullName: 'User B Active',
        role: 'ADMIN',
        effectivePermissions: { PAYMENT_VOUCHER: { VIEW: true, CREATE: true } },
      });

      vi.spyOn(api, 'getMe').mockResolvedValueOnce({ user: userA, company: companyProfile });

      const slowLogout1Deferred = createDeferred<{ success: boolean; message: string }>();
      vi.spyOn(api, 'logout')
        .mockImplementationOnce(() => slowLogout1Deferred.promise)
        .mockResolvedValueOnce({ success: true, message: 'Logged out' });
      vi.spyOn(api, 'login').mockResolvedValueOnce({ user: userB, company: companyProfile });

      render(<App />);
      expect(await screen.findByText('User A Slow Logout')).toBeTruthy();

      // First logout starts and hangs on network; second logout completes quickly
      const signOutBtn = screen.getByTitle('Sign out of CoreERP');
      fireEvent.click(signOutBtn);
      fireEvent.click(signOutBtn);

      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();

      // User B signs in while slowLogout1Deferred is still pending
      fireEvent.change(screen.getByPlaceholderText(/admin@yourcompany.com/i), {
        target: { value: 'user.b@coreerp.test' },
      });
      fireEvent.change(screen.getByPlaceholderText('••••••••••••'), {
        target: { value: 'UserBPass_2026!' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

      expect(await screen.findByText('User B Active')).toBeTruthy();

      // Now User A's stale first api.logout() finally resolves — must NOT clear User B's session
      await act(async () => {
        slowLogout1Deferred.resolve({ success: true, message: 'Stale logout settled' });
        await Promise.resolve();
      });

      expect(screen.getByText('User B Active')).toBeTruthy();
      expect(screen.queryByText(/Sign In to CoreERP/i)).toBeNull();
      expect(screen.getByRole('button', { name: /Payment Vouchers/i })).toBeTruthy();

      // Also verify unmount while api.logout() is pending does not mutate hash or throw
      cleanup();
      window.history.replaceState(null, '', '/#/payments');
      const unmountLogoutDeferred = createDeferred<{ success: boolean; message: string }>();
      vi.spyOn(api, 'getMe').mockResolvedValueOnce({ user: userA, company: companyProfile });
      vi.spyOn(api, 'logout').mockImplementationOnce(() => unmountLogoutDeferred.promise);

      const { unmount } = render(<App />);
      expect(await screen.findByText('User A Slow Logout')).toBeTruthy();
      fireEvent.click(screen.getByTitle('Sign out of CoreERP'));
      unmount();

      await act(async () => {
        unmountLogoutDeferred.resolve({ success: true, message: 'Settled after unmount' });
        await Promise.resolve();
      });
      expect(window.location.hash).toBe('#/payments');
    });

    it('prevents a stale pending api.logout() from clobbering an active Preview Mode session (F-02, NEW-03)', async () => {
      const offlineReadiness: ReadinessResponse = {
        status: 'not_ready',
        timestamp: '2026-12-08T00:00:00.000Z',
        checks: {
          postgres: {
            status: 'disconnected',
            database: 'PostgreSQL',
            error: 'Offline for preview',
          },
        },
      };
      const userA = makeUser({
        id: 'user-a-preview-race',
        userId: 'user-a-preview-race',
        fullName: 'User A Before Preview',
        role: 'ADMIN',
      });

      vi.spyOn(api, 'getReadiness')
        .mockResolvedValueOnce(readyResponse)
        .mockResolvedValue(offlineReadiness);
      vi.spyOn(api, 'getMe').mockResolvedValueOnce({ user: userA, company: companyProfile });

      const slowLogoutDeferred = createDeferred<{ success: boolean; message: string }>();
      vi.spyOn(api, 'logout')
        .mockImplementationOnce(() => slowLogoutDeferred.promise)
        .mockResolvedValueOnce({ success: true, message: 'Logged out' });
      vi.spyOn(api, 'previewLogin').mockRejectedValueOnce(new Error('Offline fallback'));

      render(<App />);
      expect(await screen.findByText('User A Before Preview')).toBeTruthy();

      // Transition readiness to offline so LoginPage displays the Preview Mode button after logout
      fireEvent.click(screen.getByTitle('Refresh database probe'));
      expect(await screen.findByText(/PostgreSQL Service Offline or Unreachable/i)).toBeTruthy();

      // Trigger slow logout then fast retry logout to reach LoginPage while slowLogoutDeferred is pending
      const signOutBtn = screen.getByTitle('Sign out of CoreERP');
      fireEvent.click(signOutBtn);
      fireEvent.click(signOutBtn);

      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();

      // Enter Preview Mode while slowLogoutDeferred is still in flight
      fireEvent.click(
        screen.getByRole('button', { name: /Explore Dashboard in Preview Mode/i })
      );
      expect(await screen.findByText(/Read-Only Preview Session/i)).toBeTruthy();

      // Late logout settles — Preview Mode session must remain completely intact
      await act(async () => {
        slowLogoutDeferred.resolve({ success: true, message: 'Late logout settled' });
        await Promise.resolve();
      });

      expect(screen.getByText(/Read-Only Preview Session/i)).toBeTruthy();
      expect(screen.queryByText(/Sign In to CoreERP/i)).toBeNull();
    });

    it('ignores stale refreshDiagnostics() responses that resolve after logout or session switch (NEW-07)', async () => {
      const userA = makeUser({
        id: 'user-a-diag',
        userId: 'user-a-diag',
        fullName: 'User A Diagnostics',
        role: 'ADMIN',
      });

      const staleReadinessDeferred = createDeferred<ReadinessResponse>();
      const staleSetupDeferred = createDeferred<SetupStatusResponse>();

      vi.spyOn(api, 'getMe').mockResolvedValueOnce({ user: userA, company: companyProfile });
      vi.spyOn(api, 'getReadiness')
        .mockResolvedValueOnce(readyResponse)
        .mockImplementationOnce(() => staleReadinessDeferred.promise);
      vi.spyOn(api, 'getSetupStatus')
        .mockResolvedValueOnce(setupCompletedResponse)
        .mockImplementationOnce(() => staleSetupDeferred.promise);
      vi.spyOn(api, 'logout').mockResolvedValueOnce({ success: true, message: 'Logged out' });

      render(<App />);
      expect(await screen.findByText('User A Diagnostics')).toBeTruthy();

      // Start diagnostics refresh via ConnectionStatusBanner "Re-check"
      fireEvent.click(screen.getByTitle('Refresh database probe'));

      // Log out before diagnostics promises resolve
      fireEvent.click(screen.getByTitle('Sign out of CoreERP'));
      expect(await screen.findByText(/Sign In to CoreERP/i)).toBeTruthy();

      // Stale pre-logout diagnostics resolve with offline DB and setup-required flag — must be ignored
      await act(async () => {
        staleReadinessDeferred.resolve({
          status: 'not_ready',
          timestamp: '2026-12-08T00:01:00.000Z',
          checks: {
            postgres: {
              status: 'disconnected',
              database: 'PostgreSQL',
              error: 'Stale pre-logout timeout',
            },
          },
        });
        staleSetupDeferred.resolve({
          isSetupRequired: true,
          hasCompany: false,
          hasSuperAdmin: false,
          databaseConnected: false,
        });
        await Promise.resolve();
      });

      // Login screen must retain clean post-logout state without stale offline/setup banners
      expect(screen.queryByText(/PostgreSQL is not reachable/i)).toBeNull();
      expect(screen.queryByText(/Initial Setup Required/i)).toBeNull();
    });
  });
});
