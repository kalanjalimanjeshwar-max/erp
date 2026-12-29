// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import App from '../../src/App.tsx';
import { Sidebar } from '../../src/client/components/layout/Sidebar.tsx';
import { PayrollPage } from '../../src/client/pages/PayrollPage.tsx';
import { BiometricDevicesPage } from '../../src/client/pages/BiometricDevicesPage.tsx';
import { MultiBranchBiometricPage } from '../../src/client/pages/MultiBranchBiometricPage.tsx';
import { PermissionMatrixPage } from '../../src/client/pages/PermissionMatrixPage.tsx';
import { EmployeesPage } from '../../src/client/pages/EmployeesPage.tsx';
import { LeaveMonthlySummaryInspectorPanel } from '../../src/client/pages/LeavePage.tsx';
import { api } from '../../src/client/services/api.ts';
import {
  canDeactivateBiometricDevices,
  canManageBranches,
  canViewMultiBranchBiometric,
  canViewOnlineEmployees,
} from '../../src/client/utils/authSessionState.ts';
import type {
  AuthUser,
  BiometricTerminalItem,
  CompanyProfile,
  EmployeeItem,
  MonthlyLeaveSummary,
  ReadinessResponse,
  SetupStatusResponse,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const BRANCH_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const companyProfile: CompanyProfile = {
  id: COMPANY_ID,
  code: 'CORP',
  name: 'CoreERP Test Corp',
  legalName: 'CoreERP Test Corp Ltd',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  roundingPrecision: 2,
  salesInvoiceEnabled: true,
};

const readyResponse: ReadinessResponse = {
  status: 'ready',
  timestamp: '2026-12-28T10:00:00.000Z',
  checks: {
    postgres: {
      status: 'connected',
      database: 'PostgreSQL',
      latencyMs: 3,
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
    id: 'user-ba-uuid',
    userId: 'user-ba-uuid',
    companyId: COMPANY_ID,
    email: 'branch.admin@corp.local',
    fullName: 'Branch A Admin',
    role: 'BRANCH_ADMIN',
    isActive: true,
    tokenVersion: 1,
    allowedBranchIds: [BRANCH_A_ID],
    defaultBranchId: BRANCH_A_ID,
    isCompanyWide: false,
    effectivePermissions: {
      EMPLOYEE: { VIEW: true, CREATE: true, EDIT: true },
      ATTENDANCE: { VIEW: true, CREATE: true, EDIT: true },
      BIOMETRIC: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: false },
    },
    ...overrides,
  };
}

const sampleRedactedEmployee: EmployeeItem = {
  id: 'emp-1',
  companyId: COMPANY_ID,
  employeeCode: 'EMP-001',
  fullName: 'Alice Worker',
  email: 'alice@corp.local',
  phone: '9876543210',
  address: null,
  photoUrl: null,
  dateOfBirth: null,
  dateOfJoining: '2026-01-10',
  departmentId: null,
  departmentName: 'Operations',
  designationId: null,
  designationName: 'Operator',
  branchId: BRANCH_A_ID,
  branchName: 'Branch Alpha',
  employmentType: 'FULL_TIME',
  status: 'ACTIVE',
  notes: null,
  ledgerId: null,
  ledgerCode: null,
  ledgerName: null,
  userId: null,
  userEmail: null,
  userActive: null,
  biometricDeviceId: null,
  biometricMappings: [],
  shiftId: null,
  shiftName: null,
  dailyWorkingHours: 8,
  configuredDailyWorkingHours: 8,
  monthlyLeaveAllowance: 4,
  currentSalary: null,
  salaryRevisionsCount: 0,
  createdAt: '2026-01-10T00:00:00.000Z',
  updatedAt: '2026-01-10T00:00:00.000Z',
};

const sampleTerminal: BiometricTerminalItem = {
  id: 'term-1',
  companyId: COMPANY_ID,
  branchId: BRANCH_A_ID,
  branchName: 'Branch Alpha',
  deviceSerialNumber: 'X2008-A1',
  name: 'Main Gate Alpha',
  terminalModel: 'ESSL X2008',
  ipAddress: '192.168.1.50',
  port: 4370,
  location: 'Lobby',
  apiKeyPrefix: 'bio_live_1',
  status: 'ONLINE',
  deviceConnectionStatus: 'CONNECTED',
  bridgeConnected: true,
  lastHeartbeatAt: '2026-12-28T10:00:00.000Z',
  lastSyncAt: '2026-12-28T10:00:00.000Z',
  firmwareVersion: '1.0',
  registeredByUserId: 'user-sa-uuid',
  isActive: true,
  notes: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

describe('CoreERP Stage 2.0B — Frontend Role Visibility & UI Guards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    window.location.hash = '';
  });

  afterEach(() => {
    cleanup();
  });

  it('hides Finance/Accounting, Payroll Manager, User Management, Permission Matrix, Audit Trail, and Company Admin from BRANCH_ADMIN Sidebar while showing allowed tabs', () => {
    const branchAdmin = makeUser();
    expect(canViewOnlineEmployees(branchAdmin, false)).toBe(true);
    expect(canViewMultiBranchBiometric(branchAdmin, false)).toBe(true);
    expect(canDeactivateBiometricDevices(branchAdmin)).toBe(false);
    expect(canManageBranches(branchAdmin)).toBe(false);

    render(
      <Sidebar
        currentTab="dashboard"
        onTabChange={vi.fn()}
        currentUser={branchAdmin}
        companyProfile={companyProfile}
        isSetupRequired={false}
        isPermissionsLoading={false}
      />
    );

    // Allowed operational + own self-service tabs
    expect(screen.getByText('My Self-Service (ESS)')).toBeTruthy();
    expect(screen.getByText('My Profile & Salary')).toBeTruthy();
    expect(screen.getByText('Employee Directory')).toBeTruthy();
    expect(screen.getByText('Time & Attendance')).toBeTruthy();
    expect(screen.getByText('Online Employees')).toBeTruthy();
    expect(screen.getByText('Biometric Terminals')).toBeTruthy();
    expect(screen.getByText('Multi-Branch Biometric')).toBeTruthy();
    expect(screen.getByText('Leave Management')).toBeTruthy();

    // Forbidden tabs
    expect(screen.queryByText('User Directory')).toBeNull();
    expect(screen.queryByText('Permission Matrix')).toBeNull();
    expect(screen.queryByText('Audit Trail')).toBeNull();
    expect(screen.queryByText('Company Settings')).toBeNull();
    expect(screen.queryByText('Payroll & Compensation')).toBeNull();
    expect(screen.queryByText('Chart of Accounts')).toBeNull();
    expect(screen.queryByText('Financial Reports')).toBeNull();
    expect(screen.queryByText('Journal Entries')).toBeNull();
    expect(screen.queryByText('Payment Vouchers')).toBeNull();
    expect(screen.queryByText('Customers')).toBeNull();
  });

  it('blocks direct hash navigation by BRANCH_ADMIN to payroll/accounting/user admin/permission routes in App and PayrollPage', async () => {
    const branchAdmin = makeUser();
    vi.spyOn(api, 'getReadiness').mockResolvedValue(readyResponse);
    vi.spyOn(api, 'getSetupStatus').mockResolvedValue(setupCompletedResponse);
    vi.spyOn(api, 'getMe').mockResolvedValue({ user: branchAdmin, company: companyProfile });
    vi.spyOn(api, 'getNotifications').mockResolvedValue({ items: [], unreadCount: 0 } as any);

    for (const blockedTab of ['payroll', 'reports', 'permissions', 'users', 'company', 'coa']) {
      window.location.hash = `#/${blockedTab}`;
      const { unmount } = render(<App />);
      await waitFor(() => {
        expect(screen.getByText(/Access Denied/i)).toBeTruthy();
      });
      unmount();
    }

    const { unmount } = render(
      <PayrollPage currentUser={branchAdmin} companyProfile={companyProfile} />
    );
    expect(screen.getByText(/Access Denied/i)).toBeTruthy();
    unmount();
  });

  it('shows Deactivate terminal action only for SUPER_ADMIN and hides company-wide reconciliation engine from BRANCH_ADMIN', async () => {
    vi.spyOn(api, 'getBiometricDevices').mockResolvedValue([sampleTerminal]);
    vi.spyOn(api, 'getBiometricSyncSummary').mockResolvedValue({
      pendingCount: 2,
      processedCount: 10,
      ignoredCount: 0,
      errorCount: 0,
      totalCount: 12,
      lastSyncAt: null,
    });

    // 1. BRANCH_ADMIN: no Deactivate, no Reconcile Punches / Reconciliation Engine, yes Register Terminal & Sync
    const branchAdmin = makeUser();
    const baView = render(
      <BiometricDevicesPage currentUser={branchAdmin} companyProfile={companyProfile} />
    );
    await waitFor(() => expect(screen.getByText('Main Gate Alpha')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Deactivate/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reconcile Punches/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reconciliation Engine/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Register Terminal/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Sync$/i })).toBeTruthy();
    baView.unmount();

    // 2. ADMIN: no Deactivate, yes Reconciliation Engine
    const adminUser = makeUser({ role: 'ADMIN', allowedBranchIds: [], defaultBranchId: null, isCompanyWide: true });
    const adminView = render(
      <BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />
    );
    await waitFor(() => expect(screen.getByText('Main Gate Alpha')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Deactivate/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Reconcile Punches/i })).toBeTruthy();
    adminView.unmount();

    // 3. SUPER_ADMIN: yes Deactivate
    const superAdmin = makeUser({ role: 'SUPER_ADMIN', allowedBranchIds: [], defaultBranchId: null, isCompanyWide: true });
    render(<BiometricDevicesPage currentUser={superAdmin} companyProfile={companyProfile} />);
    await waitFor(() => expect(screen.getByText('Main Gate Alpha')).toBeTruthy());
    expect(screen.getByRole('button', { name: /^Deactivate$/i })).toBeTruthy();
  });

  it('hides Add Branch button from BRANCH_ADMIN in MultiBranchBiometricPage while allowing Register Device', async () => {
    const branchAdmin = makeUser({ isPreview: true });
    const { container } = render(
      <MultiBranchBiometricPage currentUser={branchAdmin} companyProfile={companyProfile} />
    );

    const devicesTab = await screen.findByRole('button', { name: /Branches & Devices/i });
    devicesTab.click();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Register Device/i })).toBeTruthy();
    });
    expect(within(container).queryByRole('button', { name: /Add Branch/i })).toBeNull();
  });

  it('renders BRANCH_ADMIN in PermissionMatrixPage and locks BIOMETRIC:DEACTIVATE for non-SUPER_ADMIN roles', async () => {
    const superAdmin = makeUser({
      role: 'SUPER_ADMIN',
      allowedBranchIds: [],
      defaultBranchId: null,
      isCompanyWide: true,
    });
    const fakeMatrix: any = {};
    for (const role of ['SUPER_ADMIN', 'ADMIN', 'VICE_ADMIN', 'BRANCH_ADMIN', 'EMPLOYEE']) {
      fakeMatrix[role] = {};
      for (const mod of [
        'COMPANY', 'USER', 'ROLE_PERMISSION', 'AUDIT_LOG', 'FISCAL_PERIOD', 'CURRENCY',
        'ACCOUNTING', 'QUOTATION', 'CUSTOMER', 'INVOICE', 'RECEIPT', 'PAYMENT_VOUCHER',
        'EMPLOYEE', 'DEPARTMENT', 'DESIGNATION', 'PAYROLL', 'ATTENDANCE', 'BIOMETRIC', 'EXPENSE',
      ]) {
        fakeMatrix[role][mod] = {
          VIEW: true,
          CREATE: true,
          EDIT: true,
          APPROVE: false,
          DEACTIVATE: role === 'SUPER_ADMIN',
          DELETE: false,
        };
      }
    }
    vi.spyOn(api, 'getPermissionMatrix').mockResolvedValueOnce(fakeMatrix);

    render(<PermissionMatrixPage currentUser={superAdmin} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'BRANCH_ADMIN' })).toBeTruthy());

    // Selected role defaults to ADMIN; BIOMETRIC:DEACTIVATE button must be disabled by ceiling lock
    const lockedAdminCell = screen.getByTitle(
      'DEACTIVATE on BIOMETRIC is locked by system security policy for ADMIN'
    ) as HTMLButtonElement;
    expect(lockedAdminCell.disabled).toBe(true);
  });

  it('hides financial columns and tabs from BRANCH_ADMIN in EmployeesPage and uses self/salaries for self-service', async () => {
    const branchAdmin = makeUser();
    vi.spyOn(api, 'getEmployees').mockResolvedValueOnce({
      items: [sampleRedactedEmployee],
      total: 1,
      page: 1,
      limit: 20,
    });
    vi.spyOn(api, 'getDepartments').mockResolvedValueOnce([]);
    vi.spyOn(api, 'getDesignations').mockResolvedValueOnce([]);
    vi.spyOn(api, 'getBranches').mockResolvedValueOnce([]);
    const getLedgersSpy = vi.spyOn(api, 'getLedgers').mockResolvedValue([]);
    vi.spyOn(api, 'getShifts').mockResolvedValueOnce([]);
    vi.spyOn(api, 'getCompanyProfile').mockResolvedValueOnce(companyProfile);
    vi.spyOn(api, 'getEmployeeBiometricOptions').mockResolvedValueOnce(null as any);

    const dirView = render(
      <EmployeesPage currentUser={branchAdmin} companyProfile={companyProfile} />
    );
    await waitFor(() => expect(screen.getByText('Alice Worker')).toBeTruthy());
    expect(getLedgersSpy).not.toHaveBeenCalled();
    expect(screen.queryByText('Fixed Salary')).toBeNull();
    expect(screen.queryByText('Ledger Link')).toBeNull();
    dirView.unmount();

    // Self-service mode uses api.getMyEmployeeSalaries()
    vi.spyOn(api, 'getEmployeeSelf').mockResolvedValueOnce({
      ...sampleRedactedEmployee,
      id: 'emp-self',
      currentSalary: '55000.00',
    });
    const mySalSpy = vi.spyOn(api, 'getMyEmployeeSalaries').mockResolvedValueOnce([]);
    const empSalSpy = vi.spyOn(api, 'getEmployeeSalaries').mockResolvedValue([]);
    vi.spyOn(api, 'getEmployeeWorkPolicies').mockResolvedValueOnce([]);

    render(
      <EmployeesPage
        currentUser={branchAdmin}
        companyProfile={companyProfile}
        isSelfServiceOnly={true}
      />
    );
    await waitFor(() => expect(screen.getByText('My Employee Profile & Salary')).toBeTruthy());
    expect(mySalSpy).toHaveBeenCalledTimes(1);
    expect(empSalSpy).not.toHaveBeenCalled();
  });

  it('hides daily/hourly rates and salary deduction cards in LeaveMonthlySummaryInspectorPanel when financialRedacted is true', () => {
    const redactedSummary: MonthlyLeaveSummary = {
      employeeId: 'emp-1',
      employeeName: 'Alice Worker',
      employeeCode: 'EMP-001',
      year: 2026,
      month: 11,
      totalRequestedDays: 1,
      approvedDays: 1,
      pendingDays: 0,
      rejectedDays: 0,
      rejectedCount: 0,
      pendingCount: 0,
      approvedCount: 1,
      totalAnnualEntitlement: 12,
      annualUsedDays: 1,
      annualRemainingBalance: 11,
      excessLeaveDays: 0,
      monthlyLeaveAllowance: 4,
      monthApprovedDays: 1,
      monthRemainingLeave: 3,
      monthlyExcessLeaveDays: 0,
      monthlySalary: null,
      dailySalaryRate: null,
      hourlySalaryRate: null,
      configuredDailyWorkingHours: 8,
      shiftSchedule: null,
      deductibleShortHours: 0,
      incompleteAttendanceCount: 0,
      excessLeaveDeduction: null,
      shortHoursDeduction: null,
      totalSalaryDeductions: null,
      financialRedacted: true,
      byType: [],
      reconciliationStatus: 'FINAL_ELIGIBLE',
    };

    const redactedView = render(
      <LeaveMonthlySummaryInspectorPanel
        summary={redactedSummary}
        baseCurrency="INR"
        roundingPrecision={2}
      />
    );
    expect(screen.queryByText(/Daily Rate:/i)).toBeNull();
    expect(screen.queryByText(/Excess Leave Deduction/i)).toBeNull();
    expect(screen.queryByText(/Total Salary Deductions/i)).toBeNull();
    redactedView.unmount();

    render(
      <LeaveMonthlySummaryInspectorPanel
        summary={{
          ...redactedSummary,
          monthlySalary: '60000.00',
          dailySalaryRate: '2000.00',
          hourlySalaryRate: '250.00',
          excessLeaveDeduction: '0.00',
          shortHoursDeduction: '0.00',
          totalSalaryDeductions: '0.00',
          financialRedacted: false,
        }}
        baseCurrency="INR"
        roundingPrecision={2}
      />
    );
    expect(screen.getByText(/Daily Rate:/i)).toBeTruthy();
    expect(screen.getByText(/Total Salary Deductions/i)).toBeTruthy();
  });
});
