// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';
import App from '../../src/App.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { OnlineEmployeesPage } from '../../src/client/pages/OnlineEmployeesPage.tsx';
import { MultiBranchBiometricPage } from '../../src/client/pages/MultiBranchBiometricPage.tsx';
import { EmployeesPage } from '../../src/client/pages/EmployeesPage.tsx';
import { resolveInternalTabFromActionUrl } from '../../src/client/components/notifications/NotificationsDropdown.tsx';
import {
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
  isSafeImageSrc,
  sanitizeTelHref,
} from '../../src/client/utils/authSessionState.ts';
import {
  deriveOnlineEmployeesFromRecords,
  resetMultiBranchPreviewSandbox,
} from '../../src/client/services/multiBranchBiometricData.ts';
import { api } from '../../src/client/services/api.ts';
import type {
  AttendanceItem,
  AuthUser,
  BiometricTerminalItem,
  CompanyProfile,
  EmployeeItem,
  RawPunchLogItem,
  ReadinessResponse,
  SetupStatusResponse,
} from '../../src/shared/types.ts';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

const companyProfile: CompanyProfile = {
  id: COMPANY_A,
  code: 'CORE',
  name: 'CoreERP Test Corp',
  legalName: 'CoreERP Test Corp Ltd',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const readyResponse: ReadinessResponse = {
  status: 'ready',
  timestamp: '2026-12-27T10:00:00.000Z',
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
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId: COMPANY_A,
    email: 'admin@coreerp.test',
    fullName: 'Operations Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isPreview: true,
    effectivePermissions: {
      ATTENDANCE: { VIEW: true },
      EMPLOYEE: { VIEW: true },
      BIOMETRIC: { VIEW: true },
      PAYMENT_VOUCHER: { VIEW: true },
    },
    ...overrides,
  };
}

describe('Online Employees & Multi-Branch Biometric Integration (UI Stage)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    resetMultiBranchPreviewSandbox(COMPANY_A, 'Asia/Kolkata');
    resetMultiBranchPreviewSandbox(COMPANY_B, 'Asia/Kolkata');

    vi.spyOn(api, 'getReadiness').mockResolvedValue(readyResponse);
    vi.spyOn(api, 'getSetupStatus').mockResolvedValue(setupCompletedResponse);
    vi.spyOn(api, 'getAdminNotifications').mockResolvedValue({
      items: [],
      total: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  function makeTerminal(
    overrides: Partial<BiometricTerminalItem> & Pick<BiometricTerminalItem, 'id' | 'companyId' | 'name'>
  ): BiometricTerminalItem {
    return {
      terminalModel: 'eSSL-X2008',
      deviceSerialNumber: 'SN-DEFAULT',
      ipAddress: '192.168.1.201',
      port: 4370,
      location: 'Bengaluru HQ',
      apiKeyPrefix: 'bio_key_',
      status: 'ONLINE',
      lastHeartbeatAt: '2026-12-27T04:00:00.000Z',
      lastSyncAt: '2026-12-27T04:00:00.000Z',
      firmwareVersion: '10.0',
      registeredByUserId: 'user-admin-1',
      isActive: true,
      notes: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-27T04:00:00.000Z',
      ...overrides,
    };
  }

  function makeEmployee(
    overrides: Partial<EmployeeItem> & Pick<EmployeeItem, 'id' | 'companyId' | 'employeeCode' | 'fullName'>
  ): EmployeeItem {
    return {
      email: null,
      phone: null,
      address: null,
      photoUrl: null,
      dateOfBirth: null,
      dateOfJoining: '2025-01-01',
      departmentId: null,
      designationId: null,
      employmentType: 'FULL_TIME',
      status: 'ACTIVE',
      notes: null,
      biometricDeviceId: null,
      userId: null,
      ledgerId: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2026-12-27T04:00:00.000Z',
      ...overrides,
    };
  }

  function makeAttendance(
    overrides: Partial<AttendanceItem> & Pick<AttendanceItem, 'id' | 'companyId' | 'employeeId'>
  ): AttendanceItem {
    return {
      shiftId: null,
      workDate: '2026-12-27T00:00:00.000Z',
      checkIn: '2026-12-27T03:30:00.000Z',
      checkOut: null,
      status: 'PRESENT',
      lateMinutes: 0,
      overtimeMinutes: 0,
      source: 'BIOMETRIC',
      notes: null,
      createdAt: '2026-12-27T03:30:00.000Z',
      updatedAt: '2026-12-27T03:30:00.000Z',
      ...overrides,
    };
  }

  function makeRawPunch(
    overrides: Partial<RawPunchLogItem> & Pick<RawPunchLogItem, 'id' | 'companyId' | 'terminalId'>
  ): RawPunchLogItem {
    return {
      terminalName: 'BLR Lobby X2008',
      devicePunchId: null,
      userEnrollmentId: '101',
      punchTime: '2026-12-27T03:30:00.000Z',
      verifyType: 'FINGERPRINT',
      inOutMode: 'CHECK_IN',
      syncStatus: 'PROCESSED',
      errorMessage: null,
      idempotencyKey: 'k1',
      matchedEmployeeId: null,
      createdAt: '2026-12-27T03:30:05.000Z',
      updatedAt: '2026-12-27T03:30:05.000Z',
      ...overrides,
    };
  }

  describe('Pure biometric derivation, security sanitization, and RBAC helpers', () => {
    it('derives online employees strictly from open BIOMETRIC check-ins with company isolation and drops completed check-outs', () => {
      const terminals: BiometricTerminalItem[] = [
        makeTerminal({
          id: 'term-blr-1',
          companyId: COMPANY_A,
          name: 'BLR Lobby X2008',
          terminalModel: 'eSSL-X2008',
          deviceSerialNumber: 'SN-BLR-01',
          location: 'Bengaluru HQ',
        }),
        makeTerminal({
          id: 'term-other-co',
          companyId: COMPANY_B,
          name: 'Other Tenant Terminal',
          terminalModel: 'DS-K1T671M',
          deviceSerialNumber: 'SN-B-01',
          location: 'Pune Branch',
          ipAddress: '10.10.1.5',
          port: 443,
          lastHeartbeatAt: null,
          lastSyncAt: null,
          firmwareVersion: null,
        }),
      ];

      const employees: EmployeeItem[] = [
        makeEmployee({
          id: 'emp-1',
          companyId: COMPANY_A,
          employeeCode: 'E001',
          fullName: 'Active Checked-In Staff',
          phone: '+91 98450 11223',
          photoUrl: '/uploads/emp1.jpg',
          departmentName: 'Operations',
          designationName: 'Lead',
        }),
        makeEmployee({
          id: 'emp-2',
          companyId: COMPANY_A,
          employeeCode: 'E002',
          fullName: 'Already Checked Out Staff',
          phone: '+91 98450 22334',
        }),
        makeEmployee({
          id: 'emp-3',
          companyId: COMPANY_A,
          employeeCode: 'E003',
          fullName: 'Manual Portal Entry Only',
          phone: '+91 98450 33445',
        }),
        makeEmployee({
          id: 'emp-other',
          companyId: COMPANY_B,
          employeeCode: 'OB001',
          fullName: 'Other Company Employee',
          phone: '+91 99999 00000',
        }),
      ];

      const attendances: AttendanceItem[] = [
        makeAttendance({
          id: 'att-1',
          companyId: COMPANY_A,
          employeeId: 'emp-1',
          checkIn: '2026-12-27T03:30:00.000Z',
          checkOut: null,
          source: 'BIOMETRIC',
        }),
        makeAttendance({
          id: 'att-2',
          companyId: COMPANY_A,
          employeeId: 'emp-2',
          checkIn: '2026-12-27T03:00:00.000Z',
          checkOut: '2026-12-27T09:00:00.000Z',
          source: 'BIOMETRIC',
        }),
        makeAttendance({
          id: 'att-3',
          companyId: COMPANY_A,
          employeeId: 'emp-3',
          checkIn: '2026-12-27T03:15:00.000Z',
          checkOut: null,
          source: 'MANUAL',
        }),
        makeAttendance({
          id: 'att-other',
          companyId: COMPANY_B,
          employeeId: 'emp-other',
          checkIn: '2026-12-27T03:00:00.000Z',
          checkOut: null,
          source: 'BIOMETRIC',
        }),
      ];

      const rawPunches: RawPunchLogItem[] = [
        makeRawPunch({
          id: 'raw-1',
          companyId: COMPANY_A,
          terminalId: 'term-blr-1',
          matchedEmployeeId: 'emp-1',
          inOutMode: 'CHECK_IN',
          idempotencyKey: 'k1',
        }),
      ];

      const result = deriveOnlineEmployeesFromRecords({
        companyId: COMPANY_A,
        employees,
        attendances,
        terminals,
        rawPunches,
        targetWorkDate: '2026-12-27',
      });

      expect(result).toHaveLength(1);
      expect(result[0].employeeId).toBe('emp-1');
      expect(result[0].branchName).toBe('Bengaluru HQ');
      expect(result[0].deviceName).toBe('BLR Lobby X2008');

      // Once a raw CHECK_OUT punch arrives at/after checkIn, emp-1 is immediately removed
      const afterCheckout = deriveOnlineEmployeesFromRecords({
        companyId: COMPANY_A,
        employees,
        attendances,
        terminals,
        rawPunches: [
          ...rawPunches,
          makeRawPunch({
            id: 'raw-2',
            companyId: COMPANY_A,
            terminalId: 'term-blr-1',
            punchTime: '2026-12-27T11:30:00.000Z',
            inOutMode: 'CHECK_OUT',
            matchedEmployeeId: 'emp-1',
            idempotencyKey: 'k2',
          }),
        ],
        targetWorkDate: '2026-12-27',
      });
      expect(afterCheckout).toHaveLength(0);
    });

    it('sanitizes tel: mobile numbers and image URLs safely', () => {
      expect(sanitizeTelHref('+91 98450-11223')).toBe('+919845011223');
      expect(sanitizeTelHref('9845011223')).toBe('9845011223');
      expect(sanitizeTelHref(null)).toBeNull();
      expect(sanitizeTelHref('123')).toBeNull();
      expect(sanitizeTelHref('tel:javascript:alert(1)')).toBeNull();

      expect(isSafeImageSrc('/uploads/avatar.png')).toBe(true);
      expect(isSafeImageSrc('https://cdn.example.com/a.jpg')).toBe(true);
      expect(isSafeImageSrc('javascript:alert(1)')).toBe(false);
      expect(isSafeImageSrc('//evil.example/a.png')).toBe(false);
      expect(isSafeImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    });

    it('enforces fail-closed role and module permission rules for both new modules', () => {
      expect(canViewOnlineEmployees(null)).toBe(false);
      expect(canViewMultiBranchBiometric(null)).toBe(false);
      expect(canViewOnlineEmployees(makeUser({ role: 'SUPER_ADMIN' }), true)).toBe(false);

      const empUser = makeUser({ role: 'EMPLOYEE' });
      expect(canViewOnlineEmployees(empUser)).toBe(false);
      expect(canViewMultiBranchBiometric(empUser)).toBe(false);

      const deniedAttendanceAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { ATTENDANCE: { VIEW: false }, BIOMETRIC: { VIEW: true } },
      });
      expect(canViewOnlineEmployees(deniedAttendanceAdmin)).toBe(false);
      expect(canViewMultiBranchBiometric(deniedAttendanceAdmin)).toBe(true);

      const deniedBiometricAdmin = makeUser({
        role: 'VICE_ADMIN',
        effectivePermissions: { ATTENDANCE: { VIEW: true }, BIOMETRIC: { VIEW: false } },
      });
      expect(canViewOnlineEmployees(deniedBiometricAdmin)).toBe(true);
      expect(canViewMultiBranchBiometric(deniedBiometricAdmin)).toBe(false);
    });
  });

  describe('Sidebar visibility and App fail-closed routing', () => {
    it('shows Online Employees & Multi-Branch Biometric for ADMIN/SUPER_ADMIN while hiding them from EMPLOYEE', () => {
      const { unmount } = render(
        <Sidebar
          currentTab="dashboard"
          onTabChange={vi.fn()}
          currentUser={makeUser({ role: 'ADMIN' })}
          companyProfile={companyProfile}
          isSetupRequired={false}
        />
      );
      expect(screen.getByText('Online Employees')).toBeTruthy();
      expect(screen.getByText('Biometric Terminals')).toBeTruthy();
      expect(screen.getByText('Multi-Branch Biometric')).toBeTruthy();
      unmount();

      render(
        <Sidebar
          currentTab="dashboard"
          onTabChange={vi.fn()}
          currentUser={makeUser({ role: 'EMPLOYEE' })}
          companyProfile={companyProfile}
          isSetupRequired={false}
        />
      );
      expect(screen.queryByText('Online Employees')).toBeNull();
      expect(screen.queryByText('Multi-Branch Biometric')).toBeNull();
    });

    it('blocks EMPLOYEE direct hash navigation to #/online-employees and #/biometric-branches with AccessDenied', async () => {
      const empUser = makeUser({ role: 'EMPLOYEE', isPreview: false });
      vi.spyOn(api, 'getMe').mockResolvedValue({ user: empUser, company: companyProfile });

      window.history.replaceState(null, '', '/#/online-employees');
      const { unmount } = render(<App />);

      await waitFor(() => {
        expect(screen.getByText(/Access Denied|Restricted/i)).toBeTruthy();
      });
      unmount();

      window.history.replaceState(null, '', '/#/biometric-branches');
      render(<App />);
      await waitFor(() => {
        expect(screen.getByText(/Access Denied|Restricted/i)).toBeTruthy();
      });
    });
  });

  describe('OnlineEmployeesPage — live presence, branch filters, avatar fallback, mobile Call, punch reactivity', () => {
    it('renders checked-in staff, filters by branch, omits Call when mobile missing, and updates immediately on Check-Out / Check-In', async () => {
      const adminUser = makeUser({ isPreview: true });
      render(
        <OnlineEmployeesPage
          currentUser={adminUser}
          companyProfile={companyProfile}
          onNavigate={vi.fn()}
        />
      );

      // Initially 5 preview employees are checked in; EMP-106 Vikram Menon already checked out
      expect(await screen.findByText('Aarav Nair')).toBeTruthy();
      expect(screen.getByText('Meera Kulkarni')).toBeTruthy();
      expect(screen.getByText('Rohan Deshmukh')).toBeTruthy();
      expect(screen.getByText('Farhan Siddiqui')).toBeTruthy();
      expect(screen.getByText('Ananya Verma')).toBeTruthy();
      expect(screen.queryByTestId('online-employee-row-EMP-106')).toBeNull();

      // Mobile-only Call button present for valid phone (+91 98450 11223 -> tel:+919845011223) with md:hidden class
      const aaravCallLink = screen.getByRole('link', { name: 'Call Aarav Nair' });
      expect(aaravCallLink.getAttribute('href')).toBe('tel:+919845011223');
      expect(aaravCallLink.className).toContain('md:hidden');

      // Omitted when employee has no registered mobile number (EMP-104 Farhan Siddiqui)
      expect(screen.queryByRole('link', { name: 'Call Farhan Siddiqui' })).toBeNull();

      // Branch filtering
      const branchSelect = screen.getByLabelText('Branch:') as HTMLSelectElement;
      const mumbaiOption = Array.from(branchSelect.options).find((o) =>
        o.text.includes('Mumbai Logistics Hub')
      )!;
      fireEvent.change(branchSelect, { target: { value: mumbaiOption.value } });

      expect(screen.queryByText('Aarav Nair')).toBeNull();
      expect(screen.getByText('Rohan Deshmukh')).toBeTruthy();
      expect(screen.getByText('Farhan Siddiqui')).toBeTruthy();

      // Reset to All Branches
      fireEvent.change(branchSelect, { target: { value: 'ALL' } });
      expect(screen.getByText('Aarav Nair')).toBeTruthy();

      // Simulate biometric Check-Out -> employee disappears immediately
      const aaravRow = screen.getByTestId('online-employee-row-EMP-101');
      fireEvent.click(within(aaravRow).getByRole('button', { name: 'Check-Out' }));

      await waitFor(() => {
        expect(screen.queryByTestId('online-employee-row-EMP-101')).toBeNull();
      });

      // Simulate biometric Check-In for Vikram Menon -> appears immediately
      const punchInSelect = screen.getByLabelText(
        'Select offline employee to simulate check-in'
      ) as HTMLSelectElement;
      const vikramOpt = Array.from(punchInSelect.options).find((o) =>
        o.text.includes('Vikram Menon')
      )!;
      fireEvent.change(punchInSelect, { target: { value: vikramOpt.value } });
      fireEvent.click(screen.getByRole('button', { name: 'Simulate Check-In' }));

      await waitFor(() => {
        expect(screen.getByTestId('online-employee-row-EMP-106')).toBeTruthy();
      });
    });

    it('falls back cleanly to initials when employee photo fails to load and recovers when photoUrl updates', async () => {
      const adminUser = makeUser({ isPreview: false });
      const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
        new Date()
      );
      const getOnlineSpy = vi.spyOn(api, 'getOnlineEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: [todayIst, todayIst],
        totalOnline: 1,
        branches: [
          {
            id: 'branch-1',
            companyId: COMPANY_A,
            code: 'BLR',
            name: 'Bengaluru HQ',
            city: 'Bengaluru',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: true,
            isActive: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        items: [
          {
            employeeId: 'emp-img-1',
            companyId: COMPANY_A,
            employeeCode: 'EMP-900',
            fullName: 'Kavya Rao',
            photoUrl: 'https://broken.example.invalid/kavya.jpg',
            phone: '+91 98000 12345',
            departmentName: 'Operations',
            designationName: 'Coordinator',
            branchId: 'branch-1',
            branchName: 'Bengaluru HQ',
            deviceId: 'dev-1',
            deviceName: 'HQ Lobby X2008',
            deviceModel: 'eSSL-X2008',
            workDate: todayIst,
            checkInTime: new Date(Date.now() - 30 * 60_000).toISOString(),
            lastPunchTime: new Date(Date.now() - 30 * 60_000).toISOString(),
            source: 'BIOMETRIC',
            sourceOrigin: 'LIVE_API',
          },
        ],
        loadedAtIso: new Date().toISOString(),
      });

      render(
        <OnlineEmployeesPage
          currentUser={adminUser}
          companyProfile={companyProfile}
          onNavigate={vi.fn()}
        />
      );

      // Preview Sandbox toggle must never appear in live sessions
      expect(screen.queryByRole('button', { name: /Local Preview Sandbox/i })).toBeNull();

      const img = await screen.findByAltText('Kavya Rao profile');
      fireEvent.error(img);

      await waitFor(() => {
        expect(screen.getByLabelText('Kavya Rao initials').textContent).toBe('KR');
      });

      // Updating photoUrl in next poll resets imgFailed so fixed avatar URL renders again
      getOnlineSpy.mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: [todayIst, todayIst],
        totalOnline: 1,
        branches: [
          {
            id: 'branch-1',
            companyId: COMPANY_A,
            code: 'BLR',
            name: 'Bengaluru HQ',
            city: 'Bengaluru',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: true,
            isActive: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        items: [
          {
            employeeId: 'emp-img-1',
            companyId: COMPANY_A,
            employeeCode: 'EMP-900',
            fullName: 'Kavya Rao',
            photoUrl: '/uploads/kavya-fixed.jpg',
            phone: '+91 98000 12345',
            departmentName: 'Operations',
            designationName: 'Coordinator',
            branchId: 'branch-1',
            branchName: 'Bengaluru HQ',
            deviceId: 'dev-1',
            deviceName: 'HQ Lobby X2008',
            deviceModel: 'eSSL-X2008',
            workDate: todayIst,
            checkInTime: new Date(Date.now() - 30 * 60_000).toISOString(),
            lastPunchTime: new Date(Date.now() - 30 * 60_000).toISOString(),
            source: 'BIOMETRIC',
            sourceOrigin: 'LIVE_API',
          },
        ],
        loadedAtIso: new Date().toISOString(),
      });

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      const recoveredImg = await screen.findByAltText('Kavya Rao profile');
      expect(recoveredImg.getAttribute('src')).toBe('/uploads/kavya-fixed.jpg');
    });

    it('drops stale slow poll responses and keeps latest employee presence snapshot', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const adminUser = makeUser({ isPreview: false });
        const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
          new Date()
        );

        let resolveSlowPoll!: (val: Awaited<ReturnType<typeof api.getOnlineEmployees>>) => void;
        const slowPollPromise = new Promise<Awaited<ReturnType<typeof api.getOnlineEmployees>>>(
          (res) => {
            resolveSlowPoll = res;
          }
        );

        const getOnlineSpy = vi.spyOn(api, 'getOnlineEmployees');
        // 1. Initial load finishes cleanly so Refresh button is enabled
        getOnlineSpy.mockResolvedValueOnce({
          companyId: COMPANY_A,
          timezone: 'Asia/Kolkata',
          workDatesEvaluated: [todayIst, todayIst],
          totalOnline: 0,
          branches: [],
          items: [],
          loadedAtIso: new Date().toISOString(),
        });
        // 2. Background 15s auto-refresh fires and hangs
        getOnlineSpy.mockReturnValueOnce(slowPollPromise);
        // 3. Manual Refresh clicked while slow poll is in flight wins immediately
        getOnlineSpy.mockResolvedValueOnce({
          companyId: COMPANY_A,
          timezone: 'Asia/Kolkata',
          workDatesEvaluated: [todayIst, todayIst],
          totalOnline: 1,
          branches: [],
          items: [
            {
              employeeId: 'emp-fresh',
              companyId: COMPANY_A,
              employeeCode: 'EMP-902',
              fullName: 'Fresh Synced Employee',
              photoUrl: null,
              phone: '+91 98111 22334',
              departmentName: null,
              designationName: null,
              branchId: 'UNASSIGNED',
              branchName: 'Unassigned / Main Location',
              deviceId: 'dev-1',
              deviceName: 'Main X2008',
              deviceModel: 'eSSL-X2008',
              workDate: todayIst,
              checkInTime: new Date().toISOString(),
              lastPunchTime: new Date().toISOString(),
              source: 'BIOMETRIC',
              sourceOrigin: 'LIVE_API',
            },
          ],
          loadedAtIso: new Date().toISOString(),
        });

        render(
          <OnlineEmployeesPage
            currentUser={adminUser}
            companyProfile={companyProfile}
            onNavigate={vi.fn()}
          />
        );

        expect(await screen.findByText('No Employees Currently Checked In')).toBeTruthy();

        // Trigger the 15s background silent poll (leaves Refresh enabled)
        await vi.advanceTimersByTimeAsync(15_100);
        expect(getOnlineSpy).toHaveBeenCalledTimes(2);

        // Trigger manual Refresh while slow background poll is still pending
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
        expect(await screen.findByText('Fresh Synced Employee')).toBeTruthy();

        // Now settle stale background poll with an outdated employee
        resolveSlowPoll({
          companyId: COMPANY_A,
          timezone: 'Asia/Kolkata',
          workDatesEvaluated: [todayIst, todayIst],
          totalOnline: 1,
          branches: [],
          items: [
            {
              employeeId: 'emp-stale',
              companyId: COMPANY_A,
              employeeCode: 'EMP-901',
              fullName: 'Stale Outdated Employee',
              photoUrl: null,
              phone: null,
              departmentName: null,
              designationName: null,
              branchId: 'UNASSIGNED',
              branchName: 'Unassigned / Main Location',
              deviceId: 'dev-1',
              deviceName: 'Main X2008',
              deviceModel: 'eSSL-X2008',
              workDate: todayIst,
              checkInTime: new Date(Date.now() - 3600_000).toISOString(),
              lastPunchTime: new Date(Date.now() - 3600_000).toISOString(),
              source: 'BIOMETRIC',
              sourceOrigin: 'LIVE_API',
            },
          ],
          loadedAtIso: new Date(Date.now() - 60_000).toISOString(),
        });

        await waitFor(() => {
          expect(screen.getByText('Fresh Synced Employee')).toBeTruthy();
          expect(screen.queryByText('Stale Outdated Employee')).toBeNull();
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('supports overnight cross-midnight open check-ins and gates notification/cross-module navigation by RBAC', () => {
      const overnightEmployees: EmployeeItem[] = [
        makeEmployee({
          id: 'emp-night-1',
          companyId: COMPANY_A,
          employeeCode: 'N001',
          fullName: 'Night Shift Security',
          phone: '+91 98450 55667',
        }),
      ];
      const overnightAttendances: AttendanceItem[] = [
        makeAttendance({
          id: 'att-night-1',
          companyId: COMPANY_A,
          employeeId: 'emp-night-1',
          workDate: '2026-12-26T00:00:00.000Z',
          checkIn: '2026-12-26T16:30:00.000Z',
          checkOut: null,
          source: 'BIOMETRIC',
        }),
      ];
      const derivedOvernight = deriveOnlineEmployeesFromRecords({
        companyId: COMPANY_A,
        employees: overnightEmployees,
        attendances: overnightAttendances,
        terminals: [],
        targetWorkDate: '2026-12-27',
      });
      expect(derivedOvernight).toHaveLength(1);
      expect(derivedOvernight[0].fullName).toBe('Night Shift Security');

      // NotificationsDropdown RBAC deep-link gating
      const deniedAttAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { ATTENDANCE: { VIEW: false }, BIOMETRIC: { VIEW: true } },
      });
      const deniedBioAdmin = makeUser({
        role: 'ADMIN',
        effectivePermissions: { ATTENDANCE: { VIEW: true }, BIOMETRIC: { VIEW: false } },
      });
      expect(resolveInternalTabFromActionUrl('/online-employees', deniedAttAdmin)).toBeNull();
      expect(resolveInternalTabFromActionUrl('/biometric-branches', deniedAttAdmin)).toBe(
        'biometric-branches'
      );
      expect(resolveInternalTabFromActionUrl('/online-employees', deniedBioAdmin)).toBe(
        'online-employees'
      );
      expect(resolveInternalTabFromActionUrl('/biometric-branches', deniedBioAdmin)).toBeNull();
      expect(resolveInternalTabFromActionUrl('/biometric', deniedBioAdmin)).toBeNull();
    });
  });

  describe('MultiBranchBiometricPage — multi-branch, multi-model, bridge offline flush, idempotency, reports', () => {
    it('supports branch creation, multi-protocol device registration, device punch history, offline bridge flush, duplicate suppression, and reports', async () => {
      const adminUser = makeUser({ isPreview: true });
      render(
        <MultiBranchBiometricPage
          currentUser={adminUser}
          companyProfile={companyProfile}
          onNavigate={vi.fn()}
        />
      );

      // Overview shows all 3 seeded branches
      expect(await screen.findByText('Bengaluru Head Office')).toBeTruthy();
      expect(screen.getByText('Mumbai Logistics Hub')).toBeTruthy();
      expect(screen.getByText('Delhi Regional Branch')).toBeTruthy();

      // Switch to Branches & Devices
      fireEvent.click(screen.getByRole('button', { name: /Branches & Devices/i }));
      expect(screen.getByText('HQ Main Lobby X2008')).toBeTruthy();
      expect(screen.getByText('HQ Server Room Face Terminal')).toBeTruthy();
      expect(screen.getByText('HIKVISION_ISAPI')).toBeTruthy();
      expect(screen.getByText('SUPREMA_BIOSTAR')).toBeTruthy();

      // Open device-specific punch history drawer
      const punchHistoryButtons = screen.getAllByRole('button', { name: 'Punch History' });
      fireEvent.click(punchHistoryButtons[0]);
      expect(screen.getByText(/Device Punch History — HQ Main Lobby X2008/i)).toBeTruthy();

      // Add a new branch in preview sandbox
      fireEvent.click(screen.getByRole('button', { name: /Add Branch \(Preview\)/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. HYD-01'), {
        target: { value: 'HYD-01' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g. Hyderabad Tech Hub'), {
        target: { value: 'Hyderabad Tech Hub' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g. Hyderabad'), {
        target: { value: 'Hyderabad' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create Branch' }));

      await waitFor(() => {
        expect(screen.getByText(/Added preview branch "Hyderabad Tech Hub"/i)).toBeTruthy();
      });

      // Register a Hikvision ISAPI device assigned to the new branch
      fireEvent.click(screen.getByRole('button', { name: /Register Device \(Multi-Model\)/i }));
      const branchAssignSelect = screen.getByLabelText('Assign Branch') as HTMLSelectElement;
      const hydOption = Array.from(branchAssignSelect.options).find((o) =>
        o.text.includes('Hyderabad Tech Hub')
      )!;
      fireEvent.change(branchAssignSelect, { target: { value: hydOption.value } });
      fireEvent.change(screen.getByLabelText('Hardware Protocol Adapter'), {
        target: { value: 'HIKVISION_ISAPI' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g. DEV-HYD-01'), {
        target: { value: 'DEV-HYD-01' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g. East Gate SpeedFace'), {
        target: { value: 'Hyderabad Gate Hikvision' },
      });
      fireEvent.change(screen.getByPlaceholderText('e.g. ZK99012883'), {
        target: { value: 'HKV-HYD-901' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Register Device' }));

      await waitFor(() => {
        expect(screen.getByText('Hyderabad Gate Hikvision')).toBeTruthy();
      });

      // Switch to Bridge Sync & Offline Queue
      fireEvent.click(screen.getByRole('button', { name: /Bridge Sync & Offline Queue/i }));
      expect(screen.getByText('BLR-BRIDGE-WIN01')).toBeTruthy();

      // Simulate connectivity drop & reconnect auto-flush
      const dropButtons = screen.getAllByRole('button', { name: 'Simulate Connectivity Drop' });
      fireEvent.click(dropButtons[0]);
      await waitFor(() => {
        expect(
          screen.getByRole('button', { name: 'Reconnect & Auto-Flush Offline Queue' })
        ).toBeTruthy();
      });

      // Simulate duplicate punch idempotency check
      fireEvent.click(screen.getByRole('button', { name: 'Simulate Duplicate Punch' }));
      await waitFor(() => {
        expect(screen.getAllByText('DUPLICATE_BLOCKED').length).toBeGreaterThan(0);
      });

      // Reconnect & auto-flush
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect & Auto-Flush Offline Queue' }));
      await waitFor(() => {
        expect(
          screen.queryByRole('button', { name: 'Reconnect & Auto-Flush Offline Queue' })
        ).toBeNull();
      });

      // Switch to Branch Attendance Reports
      fireEvent.click(screen.getByRole('button', { name: /Branch Attendance Reports/i }));
      expect(screen.getByRole('button', { name: 'Export Branch CSV' })).toBeTruthy();
      expect(screen.getByText('Hyderabad Tech Hub')).toBeTruthy();
    });

    it('hides preview sandbox toggle in live mode, filters KPI strip by branch, and creates real branches & devices via Option A APIs with accessible labels', async () => {
      const adminUser = makeUser({
        isPreview: false,
        effectivePermissions: {
          ATTENDANCE: { VIEW: true },
          BIOMETRIC: { VIEW: true, CREATE: true, EDIT: true },
        },
      });

      const summarySpy = vi.spyOn(api, 'getMultiBranchSummary').mockResolvedValue({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        reportDate: '2026-12-27',
        branches: [
          {
            id: 'br-blr',
            companyId: COMPANY_A,
            code: 'BLR-HQ',
            name: 'Bengaluru HQ',
            city: 'Bengaluru',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: true,
            isActive: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'br-mum',
            companyId: COMPANY_A,
            code: 'MUM-HUB',
            name: 'Mumbai Hub',
            city: 'Mumbai',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: false,
            isActive: true,
            createdAt: '2026-12-02T00:00:00.000Z',
          },
        ],
        devices: [
          {
            id: 'term-1',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceCode: 'SN-BLR-01',
            name: 'BLR Reception X2008',
            manufacturer: 'eSSL',
            model: 'eSSL-X2008',
            serialNumber: 'SN-BLR-01',
            protocol: 'ZKTECO_TCP_4370',
            host: '192.168.1.201',
            port: 4370,
            bridgeAgentId: 'bridge-br-blr',
            bridgeHost: 'WIN-BLR-01',
            connectionStatus: 'ONLINE',
            lastHeartbeatAt: '2026-12-27T08:00:00.000Z',
            lastSyncAt: '2026-12-27T08:00:00.000Z',
            firmwareVersion: '10.0',
            enrolledUserCount: 40,
            isActive: true,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
          {
            id: 'term-2',
            companyId: COMPANY_A,
            branchId: 'br-mum',
            branchName: 'Mumbai Hub',
            deviceCode: null,
            name: 'Mumbai Gate Hikvision',
            manufacturer: null,
            model: 'DS-K1T671M',
            serialNumber: 'SN-MUM-01',
            protocol: null,
            host: '10.20.4.50',
            port: 443,
            bridgeAgentId: 'bridge-br-mum',
            bridgeHost: 'LNX-MUM-01',
            connectionStatus: 'OFFLINE',
            lastHeartbeatAt: null,
            lastSyncAt: null,
            firmwareVersion: null,
            enrolledUserCount: 15,
            isActive: true,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
        ],
        bridgeAgents: [
          {
            id: 'bridge-br-blr',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            agentName: 'WIN-BLR-01',
            hostPlatform: 'Windows Local',
            endpointUrl: '/api/biometric/punches',
            transportSecurity: 'HTTPS_TLS_1_3',
            status: 'ONLINE',
            offlineQueueCount: 0,
            lastSyncAt: '2026-12-27T08:00:00.000Z',
            lastRetryAt: null,
            duplicatesBlockedToday: 2,
            lastError: null,
          },
          {
            id: 'bridge-br-mum',
            companyId: COMPANY_A,
            branchId: 'br-mum',
            branchName: 'Mumbai Hub',
            agentName: 'LNX-MUM-01',
            hostPlatform: 'Linux VPS',
            endpointUrl: '/api/biometric/punches',
            transportSecurity: 'HTTPS_TLS_1_3',
            status: 'BUFFERING',
            offlineQueueCount: 4,
            lastSyncAt: null,
            lastRetryAt: null,
            duplicatesBlockedToday: 5,
            lastError: null,
          },
        ],
        syncLogs: [],
        punchHistory: [],
        onlineEmployees: [
          {
            employeeId: 'e1',
            companyId: COMPANY_A,
            employeeCode: 'E1',
            fullName: 'Online BLR User',
            photoUrl: null,
            phone: null,
            departmentName: null,
            designationName: null,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceId: 'term-1',
            deviceName: 'BLR Reception X2008',
            deviceModel: 'eSSL-X2008',
            workDate: '2026-12-27',
            checkInTime: '2026-12-27T03:30:00.000Z',
            lastPunchTime: '2026-12-27T03:30:00.000Z',
            source: 'BIOMETRIC',
            sourceOrigin: 'LIVE_API',
          },
          {
            employeeId: 'e2',
            companyId: COMPANY_A,
            employeeCode: 'E2',
            fullName: 'Online MUM User',
            photoUrl: null,
            phone: null,
            departmentName: null,
            designationName: null,
            branchId: 'br-mum',
            branchName: 'Mumbai Hub',
            deviceId: 'term-2',
            deviceName: 'Mumbai Gate Hikvision',
            deviceModel: 'DS-K1T671M',
            workDate: '2026-12-27',
            checkInTime: '2026-12-27T04:00:00.000Z',
            lastPunchTime: '2026-12-27T04:00:00.000Z',
            source: 'BIOMETRIC',
            sourceOrigin: 'LIVE_API',
          },
        ],
        attendanceReports: [
          {
            branchId: 'br-blr',
            branchCode: 'BLR-HQ',
            branchName: 'Bengaluru HQ',
            reportDate: '2026-12-27',
            totalAssignedEmployees: 10,
            currentlyOnlineCount: 1,
            checkedInTodayCount: 4,
            checkedOutCount: 3,
            lateCount: 0,
            duplicatesSuppressedCount: 2,
            offlineQueuedCount: 0,
          },
          {
            branchId: 'br-mum',
            branchCode: 'MUM-HUB',
            branchName: 'Mumbai Hub',
            reportDate: '2026-12-27',
            totalAssignedEmployees: 8,
            currentlyOnlineCount: 1,
            checkedInTodayCount: 3,
            checkedOutCount: 2,
            lateCount: 0,
            duplicatesSuppressedCount: 5,
            offlineQueuedCount: 4,
          },
        ],
        loadedAtIso: '2026-12-27T08:05:00.000Z',
      });

      const createBranchSpy = vi.spyOn(api, 'createBranch').mockResolvedValue({
        id: 'br-chn',
        companyId: COMPANY_A,
        code: 'CHN-01',
        name: 'Chennai Port Office',
        city: 'Chennai',
        timezone: 'Asia/Kolkata',
        address: 'Harbor Gate',
        isHeadquarters: false,
        isActive: true,
        createdAt: '2026-12-27T08:10:00.000Z',
      });

      const createTermSpy = vi.spyOn(api, 'createBiometricTerminal').mockResolvedValue({
        terminal: {
          id: 'term-chn-1',
          companyId: COMPANY_A,
          branchId: 'br-blr',
          branchCode: 'BLR-HQ',
          branchName: 'Bengaluru HQ',
          deviceSerialNumber: 'CHN-SN-7788',
          name: 'Chennai Lobby Terminal',
          manufacturer: 'ZKTeco',
          terminalModel: 'ZKTeco-SpeedFace-V5L',
          protocol: 'ZKTECO_ADMS_HTTP',
          ipAddress: '192.168.10.50',
          port: 8081,
          location: 'Bengaluru HQ',
          apiKeyPrefix: 'bio_live_123',
          status: 'OFFLINE',
          lastHeartbeatAt: null,
          lastSyncAt: null,
          firmwareVersion: null,
          registeredByUserId: adminUser.userId,
          isActive: true,
          notes: null,
          createdAt: '2026-12-27T08:12:00.000Z',
          updatedAt: '2026-12-27T08:12:00.000Z',
        },
        apiKey: 'bio_live_secret_token_once',
      });

      render(
        <MultiBranchBiometricPage
          currentUser={adminUser}
          companyProfile={companyProfile}
          onNavigate={vi.fn()}
        />
      );

      expect(await screen.findByText('Bengaluru HQ')).toBeTruthy();
      expect(summarySpy).toHaveBeenCalledTimes(1);
      // No preview sandbox button in live session
      expect(screen.queryByRole('button', { name: /Local Preview Sandbox/i })).toBeNull();

      // KPI filtering by branch
      const branchScope = screen.getByLabelText('Branch Scope:') as HTMLSelectElement;
      fireEvent.change(branchScope, { target: { value: 'br-mum' } });
      expect(screen.getByText('Selected branch (live)')).toBeTruthy();

      // Open Add Branch modal in live mode via accessible labels
      fireEvent.click(screen.getByRole('button', { name: /Branches & Devices/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Add Branch' }));
      fireEvent.change(screen.getByLabelText('Branch Code'), { target: { value: 'CHN-01' } });
      fireEvent.change(screen.getByLabelText('Branch Name'), {
        target: { value: 'Chennai Port Office' },
      });
      fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Chennai' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create Branch' }));

      await waitFor(() => {
        expect(createBranchSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            code: 'CHN-01',
            name: 'Chennai Port Office',
            city: 'Chennai',
          })
        );
      });

      // Open Register Device modal and submit live Option A terminal registration with Device Code
      fireEvent.click(screen.getByRole('button', { name: 'Register Device' }));
      expect(screen.getAllByText(/Not specified/i).length).toBeGreaterThanOrEqual(2);
      fireEvent.change(screen.getByLabelText('Device Code'), {
        target: { value: 'DEV-CHN-01' },
      });
      fireEvent.change(screen.getByLabelText('Device Name'), {
        target: { value: 'Chennai Lobby Terminal' },
      });
      fireEvent.change(screen.getByLabelText('Serial Number'), {
        target: { value: 'CHN-SN-7788' },
      });
      const deviceModalRoot = screen
        .getByRole('heading', { name: /Register Biometric Device/i })
        .closest('form, div')!.parentElement!;
      fireEvent.click(within(deviceModalRoot).getByRole('button', { name: 'Register Device' }));

      await waitFor(() => {
        expect(createTermSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            deviceCode: 'DEV-CHN-01',
            name: 'Chennai Lobby Terminal',
            deviceSerialNumber: 'CHN-SN-7788',
            protocol: 'ZKTECO_ADMS_HTTP',
          })
        );
        expect(screen.getByText('bio_live_secret_token_once')).toBeTruthy();
      });
    });

    it('Issue #9: renders Branch filter and Add/Edit Branch selector in EmployeesPage and submits selected branchId', async () => {
      const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

      const getEmployeesSpy = vi.spyOn(api, 'getEmployees').mockResolvedValue({
        items: [
          {
            id: 'emp-1',
            companyId: COMPANY_A,
            employeeCode: 'E-001',
            fullName: 'Anita Sharma',
            email: null,
            phone: null,
            address: null,
            photoUrl: null,
            dateOfBirth: null,
            dateOfJoining: '2026-01-01',
            departmentId: null,
            designationId: null,
            branchId: BRANCH_A,
            branchCode: 'BLR-HQ',
            branchName: 'Bengaluru HQ',
            shiftId: null,
            employmentType: 'FULL_TIME',
            status: 'ACTIVE',
            notes: null,
            biometricDeviceId: null,
            ledgerId: null,
            userId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
      });
      vi.spyOn(api, 'getDepartments').mockResolvedValue([]);
      vi.spyOn(api, 'getDesignations').mockResolvedValue([]);
      vi.spyOn(api, 'getBranches').mockResolvedValue([
        {
          id: BRANCH_A,
          companyId: COMPANY_A,
          code: 'BLR-HQ',
          name: 'Bengaluru HQ',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: BRANCH_B,
          companyId: COMPANY_A,
          code: 'MUM-01',
          name: 'Mumbai Hub',
          city: 'Mumbai',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: false,
          isActive: true,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]);
      vi.spyOn(api, 'getLedgers').mockResolvedValue([]);
      vi.spyOn(api, 'getShifts').mockResolvedValue([]);
      vi.spyOn(api, 'getCompanyProfile').mockResolvedValue(companyProfile);
      vi.spyOn(api, 'getEmployeeBiometricOptions').mockResolvedValue({
        terminals: [],
        deviceUsersByTerminal: {},
        activeMappings: [],
      });

      const createEmployeeSpy = vi.spyOn(api, 'createEmployee').mockResolvedValue({
        id: 'emp-2',
        companyId: COMPANY_A,
        employeeCode: 'E-002',
        fullName: 'Vikram Nair',
        email: null,
        phone: null,
        address: null,
        photoUrl: null,
        dateOfBirth: null,
        dateOfJoining: '2026-12-01',
        departmentId: null,
        designationId: null,
        branchId: BRANCH_B,
        branchCode: 'MUM-01',
        branchName: 'Mumbai Hub',
        shiftId: null,
        employmentType: 'FULL_TIME',
        status: 'ACTIVE',
        notes: null,
        biometricDeviceId: null,
        ledgerId: null,
        userId: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });

      const adminUser = makeUser({
        isPreview: false,
        effectivePermissions: {
          EMPLOYEE: { VIEW: true, CREATE: true, EDIT: true },
        },
      });

      render(
        <EmployeesPage
          currentUser={adminUser}
          companyProfile={companyProfile}
        />
      );

      expect(await screen.findByText('Anita Sharma')).toBeTruthy();
      expect(screen.getAllByText(/Bengaluru HQ/).length).toBeGreaterThanOrEqual(2);

      const filterSelect = screen.getByLabelText('Filter by Branch') as HTMLSelectElement;
      fireEvent.change(filterSelect, { target: { value: BRANCH_B } });

      await waitFor(() => {
        expect(getEmployeesSpy).toHaveBeenCalledWith(
          expect.objectContaining({ branchId: BRANCH_B })
        );
      });

      // Open Add Employee modal and verify Branch selector works
      fireEvent.click(screen.getByRole('button', { name: /Add Employee/i }));
      fireEvent.change(screen.getByPlaceholderText('e.g. EMP-001'), { target: { value: 'E-002' } });
      fireEvent.change(screen.getByPlaceholderText('John Doe'), { target: { value: 'Vikram Nair' } });
      fireEvent.change(screen.getByLabelText('Employee Branch'), {
        target: { value: BRANCH_B },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Create Employee' }));

      await waitFor(() => {
        expect(createEmployeeSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            employeeCode: 'E-002',
            fullName: 'Vikram Nair',
            branchId: BRANCH_B,
          })
        );
      });
    });

    it('Correction #2: excludes deactivated devices (isActive=false or DEACTIVATED) from active KPI and branch card counts while displaying them separately', async () => {
      const adminUser = makeUser({
        isPreview: false,
        effectivePermissions: {
          ATTENDANCE: { VIEW: true },
          BIOMETRIC: { VIEW: true },
        },
      });

      vi.spyOn(api, 'getMultiBranchSummary').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        reportDate: '2026-12-27',
        branches: [
          {
            id: 'br-blr',
            companyId: COMPANY_A,
            code: 'BLR-HQ',
            name: 'Bengaluru HQ',
            city: 'Bengaluru',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: true,
            isActive: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          {
            id: 'br-mum',
            companyId: COMPANY_A,
            code: 'MUM-HUB',
            name: 'Mumbai Hub',
            city: 'Mumbai',
            timezone: 'Asia/Kolkata',
            address: null,
            isHeadquarters: false,
            isActive: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        devices: [
          {
            id: 'dev-1',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceCode: 'BLR-01',
            name: 'BLR Active Online',
            manufacturer: 'eSSL',
            model: 'eSSL-X2008',
            serialNumber: 'SN-1',
            protocol: 'ZKTECO_TCP_4370',
            host: '192.168.1.10',
            port: 4370,
            bridgeAgentId: 'bridge-br-blr',
            bridgeHost: 'WIN-BLR',
            connectionStatus: 'ONLINE',
            lastHeartbeatAt: '2026-12-27T08:00:00.000Z',
            lastSyncAt: '2026-12-27T08:00:00.000Z',
            firmwareVersion: null,
            enrolledUserCount: 10,
            isActive: true,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
          {
            id: 'dev-2',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceCode: 'BLR-02',
            name: 'BLR Active Offline',
            manufacturer: 'eSSL',
            model: 'eSSL-X2008',
            serialNumber: 'SN-2',
            protocol: 'ZKTECO_TCP_4370',
            host: '192.168.1.11',
            port: 4370,
            bridgeAgentId: 'bridge-br-blr',
            bridgeHost: 'WIN-BLR',
            connectionStatus: 'OFFLINE',
            lastHeartbeatAt: null,
            lastSyncAt: null,
            firmwareVersion: null,
            enrolledUserCount: 5,
            isActive: true,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
          {
            id: 'dev-3',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceCode: 'BLR-OLD-1',
            name: 'BLR Deactivated Status',
            manufacturer: 'eSSL',
            model: 'eSSL-X2008',
            serialNumber: 'SN-3',
            protocol: 'ZKTECO_TCP_4370',
            host: '192.168.1.12',
            port: 4370,
            bridgeAgentId: 'bridge-br-blr',
            bridgeHost: 'WIN-BLR',
            connectionStatus: 'DEACTIVATED',
            lastHeartbeatAt: null,
            lastSyncAt: null,
            firmwareVersion: null,
            enrolledUserCount: 0,
            isActive: false,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
          {
            id: 'dev-4',
            companyId: COMPANY_A,
            branchId: 'br-blr',
            branchName: 'Bengaluru HQ',
            deviceCode: 'BLR-OLD-2',
            name: 'BLR Inactive Flag Only',
            manufacturer: 'eSSL',
            model: 'eSSL-X2008',
            serialNumber: 'SN-4',
            protocol: 'ZKTECO_TCP_4370',
            host: '192.168.1.13',
            port: 4370,
            bridgeAgentId: 'bridge-br-blr',
            bridgeHost: 'WIN-BLR',
            connectionStatus: 'OFFLINE',
            lastHeartbeatAt: null,
            lastSyncAt: null,
            firmwareVersion: null,
            enrolledUserCount: 0,
            isActive: false,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
          {
            id: 'dev-5',
            companyId: COMPANY_A,
            branchId: 'br-mum',
            branchName: 'Mumbai Hub',
            deviceCode: 'MUM-01',
            name: 'MUM Active Online',
            manufacturer: 'ZKTeco',
            model: 'SpeedFace',
            serialNumber: 'SN-5',
            protocol: 'ZKTECO_ADMS_HTTP',
            host: '10.20.4.50',
            port: 8081,
            bridgeAgentId: 'bridge-br-mum',
            bridgeHost: 'LNX-MUM',
            connectionStatus: 'ONLINE',
            lastHeartbeatAt: '2026-12-27T08:00:00.000Z',
            lastSyncAt: '2026-12-27T08:00:00.000Z',
            firmwareVersion: null,
            enrolledUserCount: 12,
            isActive: true,
            notes: null,
            sourceOrigin: 'LIVE_TERMINAL',
          },
        ],
        bridgeAgents: [],
        syncLogs: [],
        punchHistory: [],
        punchHistoryTotal: 0,
        onlineEmployees: [],
        attendanceReports: [],
        loadedAtIso: '2026-12-27T08:05:00.000Z',
      });

      render(
        <MultiBranchBiometricPage
          currentUser={adminUser}
          companyProfile={companyProfile}
          onNavigate={vi.fn()}
        />
      );

      expect(await screen.findByText('Bengaluru HQ')).toBeTruthy();

      // KPI strip: 3 active devices = 2 online + 1 offline (plus 2 deactivated shown separately)
      const devicesKpiCard = screen.getByText('Biometric Devices').parentElement!;
      expect(within(devicesKpiCard).getByText('3')).toBeTruthy();
      expect(within(devicesKpiCard).getByText('2 online · 1 offline · 2 deactivated')).toBeTruthy();

      // Branch cards: Bengaluru HQ has 1/2 active + 2 deactivated; Mumbai Hub has 1/1 active + no deactivated note
      const blrCard = screen.getByRole('heading', { name: 'Bengaluru HQ' }).closest('div.p-5') as HTMLElement;
      expect(within(blrCard).getByText('1/2')).toBeTruthy();
      expect(within(blrCard).getByText('2 deactivated')).toBeTruthy();

      const mumCard = screen.getByRole('heading', { name: 'Mumbai Hub' }).closest('div.p-5') as HTMLElement;
      expect(within(mumCard).getByText('1/1')).toBeTruthy();
      expect(within(mumCard).queryByText(/deactivated/i)).toBeNull();
    });
  });
});
