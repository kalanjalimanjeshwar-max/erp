// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { EmployeesPage } from '../../src/client/pages/EmployeesPage.tsx';
import { api } from '../../src/client/services/api.ts';
import type {
  AuthUser,
  CompanyProfile,
  EmployeeItem,
  EmployeeWorkPolicyRevisionItem,
  SalaryRevisionItem,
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

const superAdminUser: AuthUser = {
  id: '10000000-0000-4000-8000-000000000001',
  userId: '10000000-0000-4000-8000-000000000001',
  companyId: COMPANY_ID,
  email: 'super@corp.local',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
  allowedBranchIds: [],
  defaultBranchId: null,
  isCompanyWide: true,
  effectivePermissions: {
    EMPLOYEE: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: true },
    USER: { VIEW: true, CREATE: true, EDIT: true, DEACTIVATE: true },
    ACCOUNTING: { VIEW: true, CREATE: true, EDIT: true },
  },
};

function makeEmployee(overrides: Partial<EmployeeItem> = {}): EmployeeItem {
  return {
    id: '30000000-0000-4000-8000-000000000010',
    companyId: COMPANY_ID,
    employeeCode: 'EMP-101',
    fullName: 'Anita Rao',
    email: 'anita.old@corp.local',
    phone: '9876543210',
    address: '123 Main Street',
    photoUrl: null,
    dateOfBirth: '1992-05-10',
    dateOfJoining: '2024-01-15',
    departmentId: null,
    departmentName: 'Engineering',
    designationId: null,
    designationName: 'Senior Engineer',
    branchId: BRANCH_A_ID,
    branchName: 'HQ Branch',
    employmentType: 'FULL_TIME',
    status: 'EXITED',
    resignationDate: '2026-06-01',
    lastWorkingDate: '2026-06-30',
    resignationReason: 'Personal reasons',
    notes: null,
    ledgerId: null,
    ledgerCode: null,
    ledgerName: null,
    userId: '10000000-0000-4000-8000-000000000010',
    userEmail: 'anita.old@corp.local',
    userActive: false,
    biometricDeviceId: null,
    biometricMappings: [],
    shiftId: null,
    shiftName: 'General Shift',
    dailyWorkingHours: 8,
    configuredDailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    currentSalary: '75000.00',
    salaryRevisionsCount: 1,
    createdAt: '2024-01-15T00:00:00.000Z',
    updatedAt: '2026-06-30T00:00:00.000Z',
    ...overrides,
  };
}

const sampleWorkPolicyRevisions: EmployeeWorkPolicyRevisionItem[] = [
  {
    id: 'wp-rev-1',
    companyId: COMPANY_ID,
    employeeId: '30000000-0000-4000-8000-000000000010',
    effectiveFrom: '2024-01-15',
    effectiveTo: null,
    shiftId: null,
    shiftName: 'General Shift',
    shiftStartTime: '09:00',
    shiftEndTime: '18:00',
    dailyWorkingHours: 8,
    effectiveDailyWorkingHours: 8,
    monthlyLeaveAllowance: 4,
    effectiveMonthlyLeaveAllowance: 4,
    revisionReason: 'Initial onboarding policy',
    notes: 'Historical policy snapshot',
    createdByUserId: superAdminUser.id,
    createdByUserName: 'Super Admin',
    createdAt: '2024-01-15T00:00:00.000Z',
    updatedAt: '2024-01-15T00:00:00.000Z',
  },
];

const sampleSalaryRevisions: SalaryRevisionItem[] = [
  {
    id: 'sal-rev-1',
    companyId: COMPANY_ID,
    employeeId: '30000000-0000-4000-8000-000000000010',
    fixedSalary: '75000.00',
    effectiveFrom: '2024-01-15',
    effectiveTo: null,
    revisionReason: 'Initial Joining CTC',
    notes: null,
    createdByUserId: superAdminUser.id,
    createdByUserName: 'Super Admin',
    createdAt: '2024-01-15T00:00:00.000Z',
  },
];

describe('Phase 5B — EXITED Employee UI Protection in EmployeesPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  function mockBasePageApis(employees: EmployeeItem[]) {
    vi.spyOn(api, 'getEmployees').mockResolvedValue({
      items: employees,
      total: employees.length,
      page: 1,
      limit: 20,
    });
    vi.spyOn(api, 'getDepartments').mockResolvedValue([]);
    vi.spyOn(api, 'getDesignations').mockResolvedValue([]);
    vi.spyOn(api, 'getBranches').mockResolvedValue([
      {
        id: BRANCH_A_ID,
        companyId: COMPANY_ID,
        code: 'HQ',
        name: 'HQ Branch',
        address: null,
        city: null,
        timezone: 'Asia/Kolkata',
        isHeadquarters: true,
        isActive: true,
        createdAt: '2024-01-01T00:00:00.000Z',
      },
    ]);
    vi.spyOn(api, 'getLedgers').mockResolvedValue([
      {
        id: '40000000-0000-4000-8000-000000000001',
        companyId: COMPANY_ID,
        code: 'SAL-PAY',
        name: 'Salaries Payable',
        rootType: 'LIABILITY',
        groupId: 'grp-1',
        groupName: 'Current Liabilities',
        isActive: true,
      } as any,
    ]);
    vi.spyOn(api, 'getShifts').mockResolvedValue([]);
    vi.spyOn(api, 'getCompanyProfile').mockResolvedValue(companyProfile);
    vi.spyOn(api, 'getEmployeeBiometricOptions').mockResolvedValue(null as any);
    vi.spyOn(api, 'getEmployeeSalaries').mockResolvedValue(sampleSalaryRevisions);
    vi.spyOn(api, 'getEmployeeWorkPolicies').mockResolvedValue(sampleWorkPolicyRevisions);
    vi.spyOn(api, 'getEmployeeEmploymentHistory').mockResolvedValue([]);
  }

  it('hides WORK_POLICY, SALARY, and LEDGER mutation controls for EXITED employees while preserving read-only historical views', async () => {
    const exitedUnlinked = makeEmployee({ status: 'EXITED', ledgerId: null });
    mockBasePageApis([exitedUnlinked]);

    render(<EmployeesPage currentUser={superAdminUser} companyProfile={companyProfile} />);
    await waitFor(() => expect(screen.getByText('Anita Rao')).toBeTruthy());

    // Open Detail Modal for EXITED employee
    const viewBtn = screen.getByTitle('View Employee Detail & Salary');
    fireEvent.click(viewBtn);

    // 1. WORK_POLICY tab: mutation controls hidden, read-only banner + historical revision visible
    const workPolicyTab = await screen.findByRole('button', { name: /Work Policy \(/i });
    fireEvent.click(workPolicyTab);
    await waitFor(() => expect(screen.getByText('Initial onboarding policy')).toBeTruthy());
    expect(screen.getByText(/Historical Work Policy \(Read-Only\)/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save Work Policy Revision/i })).toBeNull();
    expect(screen.queryByText(/New Effective-Dated Work Policy Revision/i)).toBeNull();

    // 2. SALARY tab: New Effective Salary Revision form hidden, read-only banner + historical salary visible
    const salaryTab = screen.getByRole('button', { name: /Salary Structure \(/i });
    fireEvent.click(salaryTab);
    await waitFor(() => expect(screen.getByText('Initial Joining CTC')).toBeTruthy());
    expect(screen.getByText(/Historical Salary Revisions \(Read-Only\)/i)).toBeTruthy();
    expect(screen.queryByText(/New Effective Salary Revision/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Record Revision/i })).toBeNull();

    // 3. LEDGER tab (unlinked EXITED employee): Create & Link / Link Selected mutation controls hidden
    const ledgerTab = screen.getByRole('button', { name: /Accounting Ledger/i });
    fireEvent.click(ledgerTab);
    await waitFor(() => expect(screen.getByText(/Ledger Linkage Locked for Exited Employee/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Create & Link Ledger/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Link Selected Ledger/i })).toBeNull();
  });

  it('preserves read-only linked ledger display for EXITED employees who already have a historical ledger', async () => {
    const exitedLinked = makeEmployee({
      status: 'EXITED',
      ledgerId: '40000000-0000-4000-8000-000000000010',
      ledgerCode: 'EMP-EMP-101',
      ledgerName: 'Anita Rao (EMP-101)',
    });
    mockBasePageApis([exitedLinked]);

    render(<EmployeesPage currentUser={superAdminUser} companyProfile={companyProfile} />);
    await waitFor(() => expect(screen.getByText('Anita Rao')).toBeTruthy());

    fireEvent.click(screen.getByTitle('View Employee Detail & Salary'));
    const ledgerTab = await screen.findByRole('button', { name: /Accounting Ledger/i });
    fireEvent.click(ledgerTab);

    await waitFor(() => expect(screen.getByText('Anita Rao (EMP-101)')).toBeTruthy());
    expect(screen.getByText(/Code: EMP-EMP-101/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Create & Link Ledger/i })).toBeNull();
  });

  it('keeps WORK_POLICY, SALARY, and LEDGER mutation controls visible for ACTIVE employees', async () => {
    const activeEmployee = makeEmployee({
      status: 'ACTIVE',
      resignationDate: null,
      lastWorkingDate: null,
      resignationReason: null,
      ledgerId: null,
      userActive: true,
    });
    mockBasePageApis([activeEmployee]);

    render(<EmployeesPage currentUser={superAdminUser} companyProfile={companyProfile} />);
    await waitFor(() => expect(screen.getByText('Anita Rao')).toBeTruthy());

    fireEvent.click(screen.getByTitle('View Employee Detail & Salary'));

    // WORK_POLICY mutation button visible for ACTIVE employee
    fireEvent.click(await screen.findByRole('button', { name: /Work Policy \(/i }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Save Work Policy Revision/i })).toBeTruthy()
    );

    // SALARY mutation form visible for ACTIVE employee
    fireEvent.click(screen.getByRole('button', { name: /Salary Structure \(/i }));
    await waitFor(() => expect(screen.getByText(/New Effective Salary Revision/i)).toBeTruthy());
    expect(screen.getByRole('button', { name: /Record Revision/i })).toBeTruthy();

    // LEDGER mutation buttons visible for ACTIVE unlinked employee
    fireEvent.click(screen.getByRole('button', { name: /Accounting Ledger/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Create & Link Ledger/i })).toBeTruthy());
    expect(screen.getByRole('button', { name: /Link Selected Ledger/i })).toBeTruthy();
  });
});
