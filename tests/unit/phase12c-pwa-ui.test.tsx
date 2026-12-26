// @vitest-environment happy-dom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/App.tsx';
import { Header } from '../../src/client/components/layout/Header.tsx';
import { OfflineIndicator } from '../../src/client/pwa/OfflineIndicator.tsx';
import { PWAInstallButton } from '../../src/client/pwa/PWAInstallButton.tsx';
import * as registerSwModule from '../../src/client/pwa/registerSw.ts';
import { api } from '../../src/client/services/api.ts';
import type {
  AuthUser,
  CompanyProfile,
  ReadinessResponse,
  SetupStatusResponse,
} from '../../src/shared/types.ts';

const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';

const COMPANY_PROFILE: CompanyProfile = {
  id: COMPANY_A_ID,
  code: 'ACME',
  name: 'Acme Industries',
  legalName: 'Acme Industries Pvt Ltd',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const EMPLOYEE_USER: AuthUser = {
  id: '55555555-5555-4555-8555-555555555555',
  userId: '55555555-5555-4555-8555-555555555555',
  companyId: COMPANY_A_ID,
  email: 'jane@acme.test',
  fullName: 'Jane Employee',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    PAYMENT_VOUCHER: { VIEW: false, CREATE: false, EDIT: false, APPROVE: false },
  },
};

const ADMIN_USER: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: '33333333-3333-4333-8333-333333333333',
  companyId: COMPANY_A_ID,
  email: 'admin@acme.test',
  fullName: 'Acme Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  effectivePermissions: {
    PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
  },
};

const READY_RESPONSE: ReadinessResponse = {
  status: 'ready',
  timestamp: '2026-12-26T00:00:00.000Z',
  checks: {
    postgres: {
      status: 'connected',
      database: 'PostgreSQL',
      latencyMs: 5,
    },
  },
};

const SETUP_DONE_RESPONSE: SetupStatusResponse = {
  isSetupRequired: false,
  hasCompany: true,
  hasSuperAdmin: true,
  databaseConnected: true,
};

describe('Phase 12C — Batch 2 PWA UI Components & Lifecycle Integration', () => {
  const originalUserAgent = navigator.userAgent;
  const originalPlatform = navigator.platform;

  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(navigator, 'standalone' as any, {
      configurable: true,
      get: () => false,
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      get: () => originalUserAgent,
    });
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      get: () => originalPlatform,
    });
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => true,
    });
  });

  describe('1. PWAInstallButton', () => {
    it('stays hidden until beforeinstallprompt fires, then triggers prompt() and hides after install', async () => {
      render(<PWAInstallButton />);
      expect(screen.queryByRole('button', { name: /Install App/i })).toBeNull();

      const promptMock = vi.fn(async () => undefined);
      const installEvent = new Event('beforeinstallprompt', { cancelable: true }) as any;
      installEvent.prompt = promptMock;
      installEvent.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });

      fireEvent(window, installEvent);
      expect(installEvent.defaultPrevented).toBe(true);

      const installBtn = await screen.findByRole('button', { name: /Install App/i });
      fireEvent.click(installBtn);

      await waitFor(() => {
        expect(promptMock).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', { name: /Install App/i })).toBeNull();
      });
    });

    it('remains hidden when running in standalone display mode or iOS standalone', () => {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: query === '(display-mode: standalone)',
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });

      render(<PWAInstallButton />);
      const installEvent = new Event('beforeinstallprompt', { cancelable: true }) as any;
      installEvent.prompt = vi.fn(async () => undefined);
      installEvent.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' });
      fireEvent(window, installEvent);

      expect(screen.queryByRole('button', { name: /Install App/i })).toBeNull();
    });

    it('displays iOS Safari Add to Home Screen instructions modal on iOS non-standalone browsers', () => {
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      });

      render(<PWAInstallButton />);
      const trigger = screen.getByRole('button', { name: /Install App/i });
      fireEvent.click(trigger);

      expect(screen.getByRole('dialog', { name: /Install CoreERP on iOS/i })).toBeTruthy();
      expect(screen.getByText(/Add to Home Screen/i)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /Got it/i }));
      expect(screen.queryByRole('dialog', { name: /Install CoreERP on iOS/i })).toBeNull();
    });
  });

  describe('2. OfflineIndicator', () => {
    it('stays hidden online, appears on offline event, and disappears when back online', () => {
      let onlineState = true;
      Object.defineProperty(navigator, 'onLine', {
        configurable: true,
        get: () => onlineState,
      });

      render(<OfflineIndicator />);
      expect(screen.queryByTestId('pwa-offline-indicator')).toBeNull();

      onlineState = false;
      fireEvent(window, new Event('offline'));
      expect(screen.getByTestId('pwa-offline-indicator')).toBeTruthy();

      onlineState = true;
      fireEvent(window, new Event('online'));
      expect(screen.queryByTestId('pwa-offline-indicator')).toBeNull();
    });
  });

  describe('3. Header Regression & Batch 1 Notifications Coexistence', () => {
    it('renders PWAInstallButton beside NotificationsDropdown for Employee and Admin without breaking bell unread badge', async () => {
      vi.spyOn(api, 'getNotifications').mockResolvedValue({
        items: [
          {
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            companyId: COMPANY_A_ID,
            type: 'EMPLOYEE_UPDATE',
            severity: 'INFO',
            audience: 'TARGET_USER',
            title: 'Leave Approved',
            message: 'Your annual leave was approved.',
            actionUrl: '/leave',
            status: 'ACTIVE',
            isRead: false,
            readAt: null,
            isDismissed: false,
            dismissedAt: null,
            createdAt: '2026-12-26T08:00:00.000Z',
            updatedAt: '2026-12-26T08:00:00.000Z',
          },
        ],
        total: 1,
        unreadCount: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      });

      const { rerender } = render(
        <Header
          currentUser={EMPLOYEE_USER}
          companyProfile={COMPANY_PROFILE}
          readiness={READY_RESPONSE.checks.postgres}
        />
      );

      const installEvent = new Event('beforeinstallprompt', { cancelable: true }) as any;
      installEvent.prompt = vi.fn(async () => undefined);
      installEvent.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' });
      fireEvent(window, installEvent);

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Install App/i })).toBeTruthy();
        expect(screen.getByRole('button', { name: /Notifications \(1 unread or active\)/i })).toBeTruthy();
      });

      vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
        items: [
          {
            id: 'alert-1',
            companyId: COMPANY_A_ID,
            type: 'INCOMPLETE_PUNCH',
            severity: 'WARN',
            title: 'Missing Check-Out Punch',
            message: 'Employee missed punch.',
            employeeId: 'emp-1',
            employeeName: 'Jane Employee',
            employeeCode: 'EMP-001',
            workDate: '2026-12-26',
            actionUrl: '/attendance',
            createdAt: '2026-12-26T10:00:00.000Z',
          },
        ],
        total: 1,
      });

      rerender(
        <Header
          currentUser={ADMIN_USER}
          companyProfile={COMPANY_PROFILE}
          readiness={READY_RESPONSE.checks.postgres}
        />
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Install App/i })).toBeTruthy();
        expect(screen.getByRole('button', { name: /Notifications \(2 unread or active\)/i })).toBeTruthy();
      });
    });
  });

  describe('4. App Logout & Tenant Switch Cache Purge Integration', () => {
    it('purges Service Worker caches cleanly on logout', async () => {
      const purgeSpy = vi.spyOn(registerSwModule, 'purgeServiceWorkerCaches').mockResolvedValue(undefined);
      vi.spyOn(api, 'getReadiness').mockResolvedValue(READY_RESPONSE);
      vi.spyOn(api, 'getSetupStatus').mockResolvedValue(SETUP_DONE_RESPONSE);
      vi.spyOn(api, 'getMe').mockResolvedValue({
        user: ADMIN_USER,
        company: COMPANY_PROFILE,
      });
      vi.spyOn(api, 'getNotifications').mockResolvedValue({
        items: [],
        total: 0,
        unreadCount: 0,
        limit: 25,
        offset: 0,
        hasMore: false,
      });
      vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
        items: [],
        total: 0,
      });
      vi.spyOn(api, 'logout').mockResolvedValue({ success: true, message: 'Logged out' });

      render(<App />);

      const logoutButton = await screen.findByTitle('Sign out of CoreERP');
      fireEvent.click(logoutButton);

      await waitFor(() => {
        expect(api.logout).toHaveBeenCalledTimes(1);
        expect(purgeSpy).toHaveBeenCalledTimes(1);
      });
    });
  });
});
