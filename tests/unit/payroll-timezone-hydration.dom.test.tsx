// @vitest-environment happy-dom

import React, { createContext, useContext, useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  AuthUser,
  CompanyProfile,
  EmployeeItem,
  MonthlyLeaveSummary,
  PayrollPeriodItem,
} from '../../src/shared/types.ts';
import {
  resolveCompanyDefaultYearMonth,
  syncCompanyTimezoneYearMonth,
} from '../../src/shared/timezone.ts';

const apiMocks = vi.hoisted(() => ({
  getPayrollPeriods: vi.fn(),
  getLedgers: vi.fn(),
  getPeriodPayslips: vi.fn(),
  getMyPayslips: vi.fn(),
  createPayrollPeriod: vi.fn(),
  getLeaveRequests: vi.fn(),
  getLeaveTypes: vi.fn(),
  getEmployees: vi.fn(),
  getLeaveSummary: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode?: number;
    constructor(message: string, statusCode?: number) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

import { PayrollPage } from '../../src/client/pages/PayrollPage.tsx';
import { LeavePage } from '../../src/client/pages/LeavePage.tsx';
import { EmployeeSelfServicePage } from '../../src/client/pages/EmployeeSelfServicePage.tsx';

// ============================================================================
// Controllable Test AuthContext Harness (async companyProfile transitions)
// ============================================================================

interface TestAuthContextValue {
  currentUser: AuthUser;
  companyProfile: CompanyProfile | null;
}

const TestAuthContext = createContext<TestAuthContextValue | null>(null);

interface AuthController {
  setProfile: (nextProfile: CompanyProfile | null) => Promise<void>;
}

function renderWithControllableAuth(
  initialUser: AuthUser,
  initialProfile: CompanyProfile | null,
  renderChild: (ctx: TestAuthContextValue) => React.ReactElement
) {
  let externalSetProfile: React.Dispatch<React.SetStateAction<CompanyProfile | null>> | null = null;

  const Consumer: React.FC = () => {
    const ctx = useContext(TestAuthContext);
    if (!ctx) {
      throw new Error('TestAuthContext missing');
    }
    return renderChild(ctx);
  };

  const Provider: React.FC = () => {
    const [companyProfile, setCompanyProfile] = useState<CompanyProfile | null>(initialProfile);
    externalSetProfile = setCompanyProfile;
    return (
      <TestAuthContext.Provider value={{ currentUser: initialUser, companyProfile }}>
        <Consumer />
      </TestAuthContext.Provider>
    );
  };

  const utils = render(<Provider />);

  const controller: AuthController = {
    setProfile: async (nextProfile: CompanyProfile | null) => {
      await act(async () => {
        externalSetProfile?.(nextProfile);
      });
    },
  };

  return { ...utils, auth: controller };
}

// ============================================================================
// Deterministic Browser-Local Timezone Simulation Helper
// ============================================================================

function getCalendarPartsInZone(date: Date, timeZone: string): {
  year: number;
  monthIndex: number;
  day: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  return {
    year: Number(map.year),
    monthIndex: Number(map.month) - 1,
    day: Number(map.day),
  };
}

/**
 * Forces Date.prototype local calendar getters (getFullYear, getMonth, getDate, getTimezoneOffset)
 * to reflect the simulated browser-local IANA timezone so any accidental browser-local clock
 * leakage in components is caught immediately.
 */
function simulateBrowserLocalTimezone(browserTimeZone: string, offsetMinutes: number) {
  vi.spyOn(Date.prototype, 'getFullYear').mockImplementation(function (this: Date) {
    return getCalendarPartsInZone(this, browserTimeZone).year;
  });
  vi.spyOn(Date.prototype, 'getMonth').mockImplementation(function (this: Date) {
    return getCalendarPartsInZone(this, browserTimeZone).monthIndex;
  });
  vi.spyOn(Date.prototype, 'getDate').mockImplementation(function (this: Date) {
    return getCalendarPartsInZone(this, browserTimeZone).day;
  });
  vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(() => offsetMinutes);
}

// ============================================================================
// Test Fixtures (Pure In-Memory — Zero DB / Zero Network)
// ============================================================================

const ADMIN_USER: AuthUser = {
  id: 'user-admin-01',
  userId: 'user-admin-01',
  companyId: 'comp-01',
  email: 'admin@coreerp.test',
  fullName: 'Payroll Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const EMPLOYEE_USER: AuthUser = {
  id: 'user-emp-01',
  userId: 'user-emp-01',
  companyId: 'comp-01',
  email: 'employee@coreerp.test',
  fullName: 'Asha Verma',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

const SAMPLE_EMPLOYEE: EmployeeItem = {
  id: 'emp-01',
  companyId: 'comp-01',
  employeeCode: 'EMP-001',
  fullName: 'Asha Verma',
  email: 'employee@coreerp.test',
  phone: null,
  address: null,
  photoUrl: null,
  dateOfBirth: null,
  dateOfJoining: '2025-01-01',
  departmentId: null,
  departmentName: 'Engineering',
  designationId: null,
  designationName: 'Engineer',
  employmentType: 'FULL_TIME',
  status: 'ACTIVE',
  notes: null,
  biometricDeviceId: null,
  shiftId: null,
  shiftName: 'General Shift',
  dailyWorkingHours: 8,
  monthlyLeaveAllowance: 4,
  userId: 'user-emp-01',
  ledgerId: null,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z',
};

function makeCompanyProfile(timezone: string | null | undefined): CompanyProfile {
  return {
    id: 'comp-01',
    name: 'CoreERP Demo Ltd',
    code: 'CORE01',
    currency: 'INR',
    roundingPrecision: 2,
    timezone: timezone as string,
  } as CompanyProfile;
}

function makeLeaveSummary(overrides: Partial<MonthlyLeaveSummary> = {}): MonthlyLeaveSummary {
  return {
    year: 2026,
    month: 3,
    employeeId: 'emp-01',
    employeeName: 'Asha Verma',
    employeeCode: 'EMP-001',
    totalRequestedDays: 2,
    approvedDays: 2,
    pendingDays: 0,
    rejectedDays: 0,
    rejectedCount: 0,
    pendingCount: 0,
    approvedCount: 1,
    totalAnnualEntitlement: 24,
    annualUsedDays: 2,
    annualRemainingBalance: 22,
    excessLeaveDays: 0,
    monthlyLeaveAllowance: 4,
    monthApprovedDays: 2,
    monthRemainingLeave: 2,
    monthlyExcessLeaveDays: 0,
    monthlySalary: '60000.00',
    dailySalaryRate: '2000.00',
    hourlySalaryRate: '250.00',
    configuredDailyWorkingHours: 8,
    shiftSchedule: 'General Shift (09:00 – 17:00)',
    totalActualWorkedMinutes: 4800,
    totalRequiredMinutes: 4800,
    shortTimeMinutes: 0,
    shortTimeHours: 0,
    extraTimeHours: 0,
    deductibleShortHours: 0,
    incompleteAttendanceCount: 0,
    excessLeaveDeduction: '0.00',
    shortHoursDeduction: '0.00',
    totalSalaryDeductions: '0.00',
    warnings: [],
    byType: [],
    reconciliationStatus: 'PROVISIONAL',
    isProvisional: true,
    isMonthEnded: false,
    companyTimezone: 'Asia/Kolkata',
    asOfDate: '2026-03-15',
    eligibleForProcessingFrom: '2026-04-01',
    ...overrides,
  };
}

function makePayrollPeriod(overrides: Partial<PayrollPeriodItem> = {}): PayrollPeriodItem {
  return {
    id: 'pp-01',
    companyId: 'comp-01',
    name: 'March 2026',
    month: 3,
    year: 2026,
    startDate: '2026-03-01',
    endDate: '2026-03-31',
    status: 'DRAFT',
    processedAt: null,
    postedAt: null,
    createdByUserId: 'user-admin-01',
    createdByUserName: 'Payroll Admin',
    payslipsCount: 0,
    totalGross: '0.00',
    totalDeductions: '0.00',
    totalNet: '0.00',
    createdAt: '2026-03-01T00:00:00.000Z',
    updatedAt: '2026-03-01T00:00:00.000Z',
    reconciliationStatus: 'PROVISIONAL',
    isProvisional: true,
    isMonthEnded: false,
    companyTimezone: 'Asia/Kolkata',
    asOfDate: '2026-03-15',
    eligibleForProcessingFrom: '2026-04-01',
    ...overrides,
  };
}

// ============================================================================
// DOM Selector Helpers (query real visible controls)
// ============================================================================

function getPayrollFilterYearSelect(container: HTMLElement): HTMLSelectElement {
  const selects = Array.from(container.querySelectorAll('select'));
  const found = selects.find((s) =>
    Array.from(s.options).some((opt) => opt.textContent?.trim() === 'All Years')
  );
  if (!found) {
    throw new Error('Could not locate PayrollPage Year filter <select>');
  }
  return found;
}

function getLeaveInspectorSelects(container: HTMLElement): {
  monthSelect: HTMLSelectElement;
  yearSelect: HTMLSelectElement;
} {
  const selects = Array.from(container.querySelectorAll('select'));
  const monthSelect = selects.find((s) =>
    Array.from(s.options).some((opt) => opt.textContent?.trim() === '01 - January')
  );
  const yearSelect = selects.find((s) =>
    Array.from(s.options).some((opt) => opt.textContent?.trim() === '2027') &&
    Array.from(s.options).some((opt) => opt.textContent?.trim() === '2028')
  );
  if (!monthSelect || !yearSelect) {
    throw new Error('Could not locate LeavePage inspector Month/Year <select> elements');
  }
  return { monthSelect, yearSelect };
}

function getEssPeriodSelects(container: HTMLElement): {
  monthSelect: HTMLSelectElement;
  yearSelect: HTMLSelectElement;
} {
  const selects = Array.from(container.querySelectorAll('select'));
  const monthSelect = selects.find((s) =>
    Array.from(s.options).some((opt) => opt.textContent?.trim() === 'January')
  );
  const yearSelect = selects.find(
    (s) =>
      Array.from(s.options).some((opt) => opt.textContent?.trim() === '2025') &&
      Array.from(s.options).some((opt) => opt.textContent?.trim() === '2027') &&
      !Array.from(s.options).some((opt) => opt.textContent?.trim() === 'All Years')
  );
  if (!monthSelect || !yearSelect) {
    throw new Error('Could not locate EmployeeSelfServicePage Month/Year <select> elements');
  }
  return { monthSelect, yearSelect };
}

// ============================================================================
// Suite Setup / Teardown
// ============================================================================

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.getPayrollPeriods.mockResolvedValue([]);
  apiMocks.getLedgers.mockResolvedValue([]);
  apiMocks.getPeriodPayslips.mockResolvedValue([]);
  apiMocks.getMyPayslips.mockResolvedValue([]);
  apiMocks.getLeaveRequests.mockResolvedValue({ items: [], total: 0 });
  apiMocks.getLeaveTypes.mockResolvedValue([]);
  apiMocks.getEmployees.mockResolvedValue({ items: [SAMPLE_EMPLOYEE], total: 1 });
  apiMocks.getLeaveSummary.mockImplementation(
    async (params?: { year?: number; month?: number }) =>
      makeLeaveSummary({
        year: params?.year ?? 2026,
        month: params?.month ?? 3,
      })
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ============================================================================
// Phase 1 React DOM Timezone Hydration Regression Suite (C-1 through C-8)
// ============================================================================

describe('React DOM Timezone Hydration Regression Suite (C-1 to C-8)', () => {
  // --------------------------------------------------------------------------
  // C-1 — Initial render before profile hydration (companyProfile = null)
  // --------------------------------------------------------------------------
  describe('C-1 — Initial render before profile hydration', () => {
    it('uses deterministic UTC defaults without browser-local leakage and renders missing-timezone UI safely on all 3 pages', async () => {
      // UTC = 2026-03-01 02:00 (March 2026), Browser America/Los_Angeles = 2026-02-28 18:00 (February 2026)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-01T02:00:00.000Z'));
      simulateBrowserLocalTimezone('America/Los_Angeles', 480);

      // Confirm simulated browser clock indeed differs from UTC
      expect(new Date().getMonth() + 1).toBe(2);

      // 1. PayrollPage with missing-timezone period returned by API
      const missingTzPeriod = makePayrollPeriod({
        id: 'pp-missing-tz',
        name: 'March 2026',
        month: 3,
        year: 2026,
        companyTimezone: null,
        isMonthEnded: false,
        isProvisional: true,
        reconciliationStatus: 'PROVISIONAL',
        eligibleForProcessingFrom: null,
      });
      apiMocks.getPayrollPeriods.mockResolvedValue([missingTzPeriod]);

      const user = userEvent.setup();
      const payrollRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));

      await waitFor(() => {
        expect(screen.getByText('PROVISIONAL · Timezone Required')).toBeTruthy();
      });
      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2026');

      // Opening Create Period modal must default to UTC March 2026, NOT browser-local February 2026
      await user.click(screen.getByRole('button', { name: /New Payroll Period/i }));
      const modalHeading = screen.getByText('Establish New Payroll Period');
      const modalRoot = modalHeading.closest('.rounded-xl') as HTMLElement;
      const modalMonthSelect = within(modalRoot).getByRole('combobox') as HTMLSelectElement;
      const modalYearInput = within(modalRoot).getByRole('spinbutton') as HTMLInputElement;
      expect(modalMonthSelect.value).toBe('3');
      expect(modalYearInput.value).toBe('2026');
      payrollRender.unmount();

      // 2. LeavePage (Monthly Policy & Summary tab) with companyProfile = null
      apiMocks.getLeaveSummary.mockResolvedValue(
        makeLeaveSummary({
          year: 2026,
          month: 3,
          companyTimezone: null,
          isMonthEnded: false,
          isProvisional: true,
          reconciliationStatus: 'PROVISIONAL',
        })
      );

      const leaveRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
      ));

      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));
      const leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      expect(leaveSelects.yearSelect.value).toBe('2026');
      expect(leaveSelects.monthSelect.value).toBe('3');
      await waitFor(() => {
        expect(
          screen.getByText(/Company timezone is not configured or invalid, so calendar month-end cannot be confirmed/i)
        ).toBeTruthy();
      });
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage with companyProfile = null
      const essRender = renderWithControllableAuth(EMPLOYEE_USER, null, ({ currentUser, companyProfile }) => (
        <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
      ));

      const essSelects = getEssPeriodSelects(essRender.container);
      expect(essSelects.yearSelect.value).toBe('2026');
      expect(essSelects.monthSelect.value).toBe('3');
      await waitFor(() => {
        expect(
          screen.getByText(/Company timezone is not configured or invalid, so month-end eligibility cannot be confirmed yet/i)
        ).toBeTruthy();
      });
    });
  });

  // --------------------------------------------------------------------------
  // C-2 — Async company timezone hydration (null -> Pacific/Auckland)
  // --------------------------------------------------------------------------
  describe('C-2 — Async company timezone hydration', () => {
    it('updates untouched controls across PayrollPage, LeavePage, and EmployeeSelfServicePage when companyProfile hydrates to Pacific/Auckland', async () => {
      // UTC = 2026-01-31 23:30 (Jan 2026), Pacific/Auckland = 2026-02-01 12:30 (Feb 2026)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-31T23:30:00.000Z'));
      simulateBrowserLocalTimezone('America/Los_Angeles', 480);

      const user = userEvent.setup();

      // 1. PayrollPage: untouched Create Period modal & filterYear hydrate to Pacific/Auckland (2026-02)
      const payrollRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2026');

      await payrollRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await user.click(screen.getByRole('button', { name: /New Payroll Period/i }));
      const modalRoot = screen.getByText('Establish New Payroll Period').closest('.rounded-xl') as HTMLElement;
      const modalMonthSelect = within(modalRoot).getByRole('combobox') as HTMLSelectElement;
      const modalYearInput = within(modalRoot).getByRole('spinbutton') as HTMLInputElement;
      expect(modalMonthSelect.value).toBe('2');
      expect(modalYearInput.value).toBe('2026');
      payrollRender.unmount();

      // 2. LeavePage: inspector month transitions 1 -> 2 on async hydration
      const leaveRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));

      let leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      expect(leaveSelects.yearSelect.value).toBe('2026');
      expect(leaveSelects.monthSelect.value).toBe('1');

      await leaveRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await waitFor(() => {
        leaveSelects = getLeaveInspectorSelects(leaveRender.container);
        expect(leaveSelects.yearSelect.value).toBe('2026');
        expect(leaveSelects.monthSelect.value).toBe('2');
      });
      await waitFor(() => {
        expect(apiMocks.getLeaveSummary).toHaveBeenCalledWith(
          expect.objectContaining({ employeeId: 'emp-01', year: 2026, month: 2 })
        );
      });
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage: month transitions 1 -> 2 on async hydration
      const essRender = renderWithControllableAuth(EMPLOYEE_USER, null, ({ currentUser, companyProfile }) => (
        <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
      ));

      let essSelects = getEssPeriodSelects(essRender.container);
      expect(essSelects.yearSelect.value).toBe('2026');
      expect(essSelects.monthSelect.value).toBe('1');

      await essRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await waitFor(() => {
        essSelects = getEssPeriodSelects(essRender.container);
        expect(essSelects.yearSelect.value).toBe('2026');
        expect(essSelects.monthSelect.value).toBe('2');
      });
      await waitFor(() => {
        expect(apiMocks.getLeaveSummary).toHaveBeenCalledWith({ year: 2026, month: 2 });
      });
    });
  });

  // --------------------------------------------------------------------------
  // C-3 — Year-boundary hydration (2026-12-31T20:00Z -> Pacific/Auckland 2027-01-01)
  // --------------------------------------------------------------------------
  describe('C-3 — Year-boundary hydration', () => {
    it('transitions year from 2026 to 2027 across PayrollPage, LeavePage, and EmployeeSelfServicePage when hydrating to Pacific/Auckland', async () => {
      // UTC = 2026-12-31 20:00 (Dec 2026), Pacific/Auckland = 2027-01-01 09:00 (Jan 2027)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z'));
      simulateBrowserLocalTimezone('America/Los_Angeles', 480);

      const user = userEvent.setup();

      // 1. PayrollPage (Manager view): filterYear updates 2026 -> 2027 and Create Period defaults to Jan 2027
      const payrollRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2026');

      await payrollRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await waitFor(() => {
        expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2027');
      });
      await waitFor(() => {
        expect(apiMocks.getPayrollPeriods).toHaveBeenCalledWith(
          expect.objectContaining({ year: 2027 })
        );
      });

      await user.click(screen.getByRole('button', { name: /New Payroll Period/i }));
      const modalRoot = screen.getByText('Establish New Payroll Period').closest('.rounded-xl') as HTMLElement;
      expect((within(modalRoot).getByRole('combobox') as HTMLSelectElement).value).toBe('1');
      expect((within(modalRoot).getByRole('spinbutton') as HTMLInputElement).value).toBe('2027');
      payrollRender.unmount();

      // 2. LeavePage: inspector transitions 2026/12 -> 2027/1
      const leaveRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));

      let leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      expect(leaveSelects.yearSelect.value).toBe('2026');
      expect(leaveSelects.monthSelect.value).toBe('12');

      await leaveRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await waitFor(() => {
        leaveSelects = getLeaveInspectorSelects(leaveRender.container);
        expect(leaveSelects.yearSelect.value).toBe('2027');
        expect(leaveSelects.monthSelect.value).toBe('1');
      });
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage: selectors transition 2026/12 -> 2027/1
      const essRender = renderWithControllableAuth(EMPLOYEE_USER, null, ({ currentUser, companyProfile }) => (
        <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
      ));

      let essSelects = getEssPeriodSelects(essRender.container);
      expect(essSelects.yearSelect.value).toBe('2026');
      expect(essSelects.monthSelect.value).toBe('12');

      await essRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      await waitFor(() => {
        essSelects = getEssPeriodSelects(essRender.container);
        expect(essSelects.yearSelect.value).toBe('2027');
        expect(essSelects.monthSelect.value).toBe('1');
      });
    });
  });

  // --------------------------------------------------------------------------
  // C-4 — Browser timezone behind UTC (Pacific/Honolulu, UTC-10)
  // --------------------------------------------------------------------------
  describe('C-4 — Browser timezone behind UTC', () => {
    it('uses UTC month/year rather than browser-local Pacific/Honolulu when companyProfile is null', async () => {
      // UTC = 2026-03-01 02:00 (March 2026), Pacific/Honolulu = 2026-02-28 16:00 (February 2026)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-01T02:00:00.000Z'));
      simulateBrowserLocalTimezone('Pacific/Honolulu', 600);

      // Verify simulated browser local Date is February 2026
      expect(new Date().getFullYear()).toBe(2026);
      expect(new Date().getMonth() + 1).toBe(2);

      const user = userEvent.setup();

      // PayrollPage Create Period modal must default to UTC March (3), never Honolulu Feb (2)
      const payrollRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      await user.click(screen.getByRole('button', { name: /New Payroll Period/i }));
      const modalRoot = screen.getByText('Establish New Payroll Period').closest('.rounded-xl') as HTMLElement;
      expect((within(modalRoot).getByRole('combobox') as HTMLSelectElement).value).toBe('3');
      expect((within(modalRoot).getByRole('spinbutton') as HTMLInputElement).value).toBe('2026');
      payrollRender.unmount();

      // LeavePage inspector must default to UTC March (3), never Honolulu Feb (2)
      const leaveRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));
      const leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      expect(leaveSelects.yearSelect.value).toBe('2026');
      expect(leaveSelects.monthSelect.value).toBe('3');
      leaveRender.unmount();

      // EmployeeSelfServicePage must default to UTC March (3), never Honolulu Feb (2)
      const essRender = renderWithControllableAuth(EMPLOYEE_USER, null, ({ currentUser, companyProfile }) => (
        <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      const essSelects = getEssPeriodSelects(essRender.container);
      expect(essSelects.yearSelect.value).toBe('2026');
      expect(essSelects.monthSelect.value).toBe('3');
      essRender.unmount();

      // Also verify year boundary behind UTC: UTC = 2026-01-01 05:00 vs Honolulu = 2025-12-31 19:00
      vi.setSystemTime(new Date('2026-01-01T05:00:00.000Z'));
      expect(new Date().getFullYear()).toBe(2025);
      expect(new Date().getMonth() + 1).toBe(12);

      const yearBoundaryPayroll = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      expect(getPayrollFilterYearSelect(yearBoundaryPayroll.container).value).toBe('2026');
    });
  });

  // --------------------------------------------------------------------------
  // C-5 — Manual selection before hydration (preserved on all 3 pages)
  // --------------------------------------------------------------------------
  describe('C-5 — Manual selection before hydration', () => {
    it('preserves user manual year/month selection when companyProfile resolves asynchronously on all 3 pages', async () => {
      // UTC = 2026-12-31 20:00 (Dec 2026), Pacific/Auckland = 2027-01-01 09:00 (Jan 2027)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z'));
      simulateBrowserLocalTimezone('America/Los_Angeles', 480);

      const user = userEvent.setup();

      // 1. PayrollPage: user selects 2025 before profile loads -> stays 2025 after Pacific/Auckland hydrates
      const payrollRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      const payrollYearSelect = getPayrollFilterYearSelect(payrollRender.container);
      expect(payrollYearSelect.value).toBe('2026');

      await user.selectOptions(payrollYearSelect, '2025');
      expect(payrollYearSelect.value).toBe('2025');

      await payrollRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2025');
      payrollRender.unmount();

      // 2. LeavePage: user selects June 2025 before profile loads -> stays June 2025 after Pacific/Auckland hydrates
      const leaveRender = renderWithControllableAuth(ADMIN_USER, null, ({ currentUser, companyProfile }) => (
        <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));

      const leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      await user.selectOptions(leaveSelects.yearSelect, '2025');
      await user.selectOptions(leaveSelects.monthSelect, '6');
      expect(leaveSelects.yearSelect.value).toBe('2025');
      expect(leaveSelects.monthSelect.value).toBe('6');

      await leaveRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      const postHydrateLeave = getLeaveInspectorSelects(leaveRender.container);
      expect(postHydrateLeave.yearSelect.value).toBe('2025');
      expect(postHydrateLeave.monthSelect.value).toBe('6');
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage: user selects June 2025 before profile loads -> stays June 2025
      const essRender = renderWithControllableAuth(EMPLOYEE_USER, null, ({ currentUser, companyProfile }) => (
        <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
      ));
      const essSelects = getEssPeriodSelects(essRender.container);
      await user.selectOptions(essSelects.yearSelect, '2025');
      await user.selectOptions(essSelects.monthSelect, '6');
      expect(essSelects.yearSelect.value).toBe('2025');
      expect(essSelects.monthSelect.value).toBe('6');

      await essRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));

      const postHydrateEss = getEssPeriodSelects(essRender.container);
      expect(postHydrateEss.yearSelect.value).toBe('2025');
      expect(postHydrateEss.monthSelect.value).toBe('6');
    });
  });

  // --------------------------------------------------------------------------
  // C-6 — Timezone refresh (America/New_York -> Pacific/Auckland)
  // --------------------------------------------------------------------------
  describe('C-6 — Timezone refresh', () => {
    it('updates untouched controls when timezone refreshes from America/New_York to Pacific/Auckland', async () => {
      // UTC = 2026-12-31 20:00 -> America/New_York = 2026-12-31 15:00 (2026-12), Pacific/Auckland = 2027-01-01 09:00 (2027-01)
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z'));

      const user = userEvent.setup();

      // 1. PayrollPage untouched
      const payrollRender = renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2026');

      await payrollRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      await waitFor(() => {
        expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2027');
      });
      payrollRender.unmount();

      // 2. LeavePage untouched
      const leaveRender = renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));
      expect(getLeaveInspectorSelects(leaveRender.container).yearSelect.value).toBe('2026');
      expect(getLeaveInspectorSelects(leaveRender.container).monthSelect.value).toBe('12');

      await leaveRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      await waitFor(() => {
        const selects = getLeaveInspectorSelects(leaveRender.container);
        expect(selects.yearSelect.value).toBe('2027');
        expect(selects.monthSelect.value).toBe('1');
      });
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage untouched
      const essRender = renderWithControllableAuth(
        EMPLOYEE_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      expect(getEssPeriodSelects(essRender.container).yearSelect.value).toBe('2026');
      expect(getEssPeriodSelects(essRender.container).monthSelect.value).toBe('12');

      await essRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      await waitFor(() => {
        const selects = getEssPeriodSelects(essRender.container);
        expect(selects.yearSelect.value).toBe('2027');
        expect(selects.monthSelect.value).toBe('1');
      });
    });

    it('preserves manually changed controls when timezone refreshes from America/New_York to Pacific/Auckland', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-31T20:00:00.000Z'));

      const user = userEvent.setup();

      // 1. PayrollPage manual selection after initial hydration
      const payrollRender = renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      await user.selectOptions(getPayrollFilterYearSelect(payrollRender.container), '2025');
      await payrollRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2025');
      payrollRender.unmount();

      // 2. LeavePage manual selection after initial hydration
      const leaveRender = renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));
      const leaveSelects = getLeaveInspectorSelects(leaveRender.container);
      await user.selectOptions(leaveSelects.yearSelect, '2025');
      await user.selectOptions(leaveSelects.monthSelect, '8');

      await leaveRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      expect(getLeaveInspectorSelects(leaveRender.container).yearSelect.value).toBe('2025');
      expect(getLeaveInspectorSelects(leaveRender.container).monthSelect.value).toBe('8');
      leaveRender.unmount();

      // 3. EmployeeSelfServicePage manual selection after initial hydration
      const essRender = renderWithControllableAuth(
        EMPLOYEE_USER,
        makeCompanyProfile('America/New_York'),
        ({ currentUser, companyProfile }) => (
          <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      const essSelects = getEssPeriodSelects(essRender.container);
      await user.selectOptions(essSelects.yearSelect, '2025');
      await user.selectOptions(essSelects.monthSelect, '8');

      await essRender.auth.setProfile(makeCompanyProfile('Pacific/Auckland'));
      expect(getEssPeriodSelects(essRender.container).yearSelect.value).toBe('2025');
      expect(getEssPeriodSelects(essRender.container).monthSelect.value).toBe('8');
    });
  });

  // --------------------------------------------------------------------------
  // C-7 — Missing or invalid timezone (null, empty, invalid IANA)
  // --------------------------------------------------------------------------
  describe('C-7 — Missing or invalid timezone', () => {
    it.each([
      { label: 'null', tz: null },
      { label: 'empty string', tz: '' },
      { label: 'invalid IANA timezone', tz: 'Mars/Olympus_Mons' },
    ])(
      'handles $label safely with deterministic UTC defaults, zero browser-local leakage, and visible missing-timezone guidance',
      async ({ tz }) => {
        // UTC = 2026-03-01 02:00 (March 2026), browser Pacific/Honolulu = 2026-02-28 16:00 (Feb 2026)
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-03-01T02:00:00.000Z'));
        simulateBrowserLocalTimezone('Pacific/Honolulu', 600);

        // Helper contract check
        const resolved = resolveCompanyDefaultYearMonth(tz);
        expect(resolved).toEqual({
          year: 2026,
          month: 3,
          dateStr: '2026-03-01',
          hasValidCompanyTimezone: false,
        });
        expect(
          syncCompanyTimezoneYearMonth({
            companyTimezone: tz,
            lastSyncedTimezone: null,
            userManuallySelected: false,
          })
        ).toEqual({
          shouldUpdate: false,
          nextSyncedTimezone: null,
        });

        const user = userEvent.setup();

        // 1. PayrollPage: missing-timezone period displays rose badge & blocks Process Payroll
        const missingTzPeriod = makePayrollPeriod({
          id: 'pp-tz-missing',
          name: 'March 2026',
          month: 3,
          year: 2026,
          companyTimezone: null,
          isMonthEnded: false,
          isProvisional: true,
          reconciliationStatus: 'PROVISIONAL',
          eligibleForProcessingFrom: null,
        });
        apiMocks.getPayrollPeriods.mockResolvedValue([missingTzPeriod]);

        const payrollRender = renderWithControllableAuth(
          ADMIN_USER,
          makeCompanyProfile(tz),
          ({ currentUser, companyProfile }) => (
            <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
          )
        );

        await waitFor(() => {
          expect(screen.getByText('PROVISIONAL · Timezone Required')).toBeTruthy();
        });
        expect(getPayrollFilterYearSelect(payrollRender.container).value).toBe('2026');

        // Clicking period row reveals Timezone Configuration Required banner and disables Process Payroll
        await user.click(screen.getByText('March 2026'));
        await waitFor(() => {
          expect(screen.getByText(/Timezone Configuration Required \(PROVISIONAL\):/i)).toBeTruthy();
        });
        const processBtn = screen.getByRole('button', { name: /Process Payroll/i }) as HTMLButtonElement;
        expect(processBtn.disabled).toBe(true);
        payrollRender.unmount();

        // 2. LeavePage & EmployeeSelfServicePage: UTC month (3) preserved and missing-timezone guidance shown
        apiMocks.getLeaveSummary.mockResolvedValue(
          makeLeaveSummary({
            year: 2026,
            month: 3,
            companyTimezone: null,
            isMonthEnded: false,
            isProvisional: true,
            reconciliationStatus: 'PROVISIONAL',
          })
        );

        const leaveRender = renderWithControllableAuth(
          ADMIN_USER,
          makeCompanyProfile(tz),
          ({ currentUser, companyProfile }) => (
            <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
          )
        );
        await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));
        expect(getLeaveInspectorSelects(leaveRender.container).monthSelect.value).toBe('3');
        await waitFor(() => {
          expect(
            screen.getByText(
              /Company timezone is not configured or invalid, so calendar month-end cannot be confirmed/i
            )
          ).toBeTruthy();
        });
        leaveRender.unmount();

        const essRender = renderWithControllableAuth(
          EMPLOYEE_USER,
          makeCompanyProfile(tz),
          ({ currentUser, companyProfile }) => (
            <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
          )
        );
        expect(getEssPeriodSelects(essRender.container).monthSelect.value).toBe('3');
        await waitFor(() => {
          expect(
            screen.getByText(
              /Company timezone is not configured or invalid, so month-end eligibility cannot be confirmed yet/i
            )
          ).toBeTruthy();
        });
      }
    );
  });

  // --------------------------------------------------------------------------
  // C-8 — Provisional and Final-Eligible rendering
  // --------------------------------------------------------------------------
  describe('C-8 — Provisional and Final-Eligible rendering', () => {
    it('renders PROVISIONAL open-month lock and FINAL_ELIGIBLE completed-month guidance on PayrollPage', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-15T10:00:00.000Z'));

      const openPeriod = makePayrollPeriod({
        id: 'pp-open-mar',
        name: 'March 2026',
        month: 3,
        year: 2026,
        startDate: '2026-03-01',
        endDate: '2026-03-31',
        status: 'DRAFT',
        reconciliationStatus: 'PROVISIONAL',
        isProvisional: true,
        isMonthEnded: false,
        companyTimezone: 'Asia/Kolkata',
        asOfDate: '2026-03-15',
        eligibleForProcessingFrom: '2026-04-01',
      });

      const endedPeriod = makePayrollPeriod({
        id: 'pp-ended-feb',
        name: 'February 2026',
        month: 2,
        year: 2026,
        startDate: '2026-02-01',
        endDate: '2026-02-28',
        status: 'DRAFT',
        reconciliationStatus: 'FINAL_ELIGIBLE',
        isProvisional: false,
        isMonthEnded: true,
        companyTimezone: 'Asia/Kolkata',
        asOfDate: '2026-03-15',
        eligibleForProcessingFrom: '2026-03-01',
      });

      apiMocks.getPayrollPeriods.mockResolvedValue([openPeriod, endedPeriod]);

      const user = userEvent.setup();
      renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('Asia/Kolkata'),
        ({ currentUser, companyProfile }) => (
          <PayrollPage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );

      // List badges visible simultaneously
      await waitFor(() => {
        expect(screen.getByText('PROVISIONAL · Month Open')).toBeTruthy();
        expect(screen.getByText('FINAL_ELIGIBLE')).toBeTruthy();
      });

      // Click open period -> Month-End Lock banner & Process Payroll disabled
      await user.click(screen.getByText('March 2026'));
      await waitFor(() => {
        expect(screen.getByText(/Month-End Lock \(PROVISIONAL\):/i)).toBeTruthy();
        expect(
          screen.getByText(/Calendar month has not ended yet in Asia\/Kolkata \(eligible from 2026-04-01 00:00\)/i)
        ).toBeTruthy();
      });
      expect((screen.getByRole('button', { name: /Process Payroll/i }) as HTMLButtonElement).disabled).toBe(true);

      // Click completed period -> Month Ended (FINAL_ELIGIBLE) banner & Process Payroll enabled
      await user.click(screen.getByText('February 2026'));
      await waitFor(() => {
        expect(screen.getByText(/Month Ended \(FINAL_ELIGIBLE\):/i)).toBeTruthy();
        expect(
          screen.getByText(/Accounts Approval and Admin GL Posting are still required before finalization/i)
        ).toBeTruthy();
      });
      expect((screen.getByRole('button', { name: /Process Payroll/i }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('renders PROVISIONAL vs FINAL_ELIGIBLE monthly summary banners on LeavePage and EmployeeSelfServicePage', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-03-15T10:00:00.000Z'));

      apiMocks.getLeaveSummary.mockImplementation(async (params?: { year?: number; month?: number }) => {
        if (params?.month === 2) {
          return makeLeaveSummary({
            year: 2026,
            month: 2,
            reconciliationStatus: 'FINAL_ELIGIBLE',
            isProvisional: false,
            isMonthEnded: true,
            companyTimezone: 'Asia/Kolkata',
            asOfDate: '2026-03-15',
            eligibleForProcessingFrom: '2026-03-01',
          });
        }
        return makeLeaveSummary({
          year: 2026,
          month: 3,
          reconciliationStatus: 'PROVISIONAL',
          isProvisional: true,
          isMonthEnded: false,
          companyTimezone: 'Asia/Kolkata',
          asOfDate: '2026-03-15',
          eligibleForProcessingFrom: '2026-04-01',
        });
      });

      const user = userEvent.setup();

      // 1. LeavePage
      const leaveRender = renderWithControllableAuth(
        ADMIN_USER,
        makeCompanyProfile('Asia/Kolkata'),
        ({ currentUser, companyProfile }) => (
          <LeavePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );
      await user.click(screen.getByRole('button', { name: /Monthly Policy & Summary/i }));

      await waitFor(() => {
        expect(screen.getByText('PROVISIONAL')).toBeTruthy();
        expect(screen.getByText(/Provisional Month-to-Date Estimate \(PROVISIONAL\):/i)).toBeTruthy();
        expect(screen.getByText(/Provisional Month-to-Date Estimate \(Not Final\)/i)).toBeTruthy();
      });

      // Switch to completed month (February 2026)
      await user.selectOptions(getLeaveInspectorSelects(leaveRender.container).monthSelect, '2');
      await waitFor(() => {
        expect(screen.getByText('FINAL_ELIGIBLE')).toBeTruthy();
        expect(screen.getByText(/Completed Calendar Month \(FINAL_ELIGIBLE\):/i)).toBeTruthy();
        expect(
          screen.getByText(/Final-Eligible Month-End Computation \(Not Yet Approved\/Posted\)/i)
        ).toBeTruthy();
      });
      leaveRender.unmount();

      // 2. EmployeeSelfServicePage
      const essRender = renderWithControllableAuth(
        EMPLOYEE_USER,
        makeCompanyProfile('Asia/Kolkata'),
        ({ currentUser, companyProfile }) => (
          <EmployeeSelfServicePage currentUser={currentUser} companyProfile={companyProfile} />
        )
      );

      await waitFor(() => {
        expect(screen.getByText('PROVISIONAL')).toBeTruthy();
        expect(screen.getByText(/Provisional Estimate \(PROVISIONAL\):/i)).toBeTruthy();
        expect(screen.getByText(/This calendar month is still in progress/i)).toBeTruthy();
      });

      // Switch to completed month (February 2026)
      await user.selectOptions(getEssPeriodSelects(essRender.container).monthSelect, '2');
      await waitFor(() => {
        expect(screen.getByText('FINAL_ELIGIBLE')).toBeTruthy();
        expect(screen.getByText(/Completed Month \(FINAL_ELIGIBLE\):/i)).toBeTruthy();
        expect(
          screen.getByText(/This calendar month has ended and is eligible for final payroll processing/i)
        ).toBeTruthy();
      });
    });
  });
});
