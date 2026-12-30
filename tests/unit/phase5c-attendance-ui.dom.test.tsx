// @vitest-environment happy-dom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import {
  AttendancePage,
  AttendanceFormModal,
  formatAttendanceSaveError,
  isExitedAttendanceRecord,
} from '../../src/client/pages/AttendancePage.tsx';
import { api, ApiError } from '../../src/client/services/api.ts';
import type {
  AuthUser,
  CompanyProfile,
  AttendanceItem,
  EmployeeItem,
} from '../../src/shared/types.ts';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';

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

const adminUser: AuthUser = {
  id: '10000000-0000-4000-8000-000000000001',
  userId: '10000000-0000-4000-8000-000000000001',
  companyId: COMPANY_ID,
  email: 'admin@corp.local',
  fullName: 'HR Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
  allowedBranchIds: [],
  defaultBranchId: null,
  isCompanyWide: true,
  effectivePermissions: {
    ATTENDANCE: { VIEW: true, CREATE: true, EDIT: true },
  } as any,
};

function makeAttendance(overrides: Partial<AttendanceItem> = {}): AttendanceItem {
  return {
    id: 'att-1',
    companyId: COMPANY_ID,
    employeeId: 'emp-active',
    employeeCode: 'EMP-100',
    employeeName: 'Active Worker',
    employeeStatus: 'ACTIVE',
    employeeLastWorkingDate: null,
    workDate: '2026-06-25T00:00:00.000Z',
    shiftId: null,
    shiftName: 'General',
    checkIn: '2026-06-25T03:30:00.000Z',
    checkOut: '2026-06-25T11:30:00.000Z',
    lateMinutes: 0,
    overtimeMinutes: 0,
    actualWorkedMinutes: 480,
    requiredMinutes: 480,
    hasIncompletePunch: false,
    punchPairsCount: 1,
    status: 'PRESENT',
    source: 'MANUAL',
    notes: 'Regular day',
    intervals: [],
    createdAt: '2026-06-25T03:30:00.000Z',
    updatedAt: '2026-06-25T11:30:00.000Z',
    ...overrides,
  };
}

describe('CoreERP Phase 5C — AttendancePage EXITED Read-Only UI Protection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('keeps historical EXITED attendance rows visible while hiding Edit buttons and showing Read-only indicators', async () => {
    const activeRow = makeAttendance({
      id: 'att-active-1',
      employeeId: 'emp-active',
      employeeCode: 'EMP-200',
      employeeName: 'Priya Active',
      employeeStatus: 'ACTIVE',
      notes: 'Active shift note',
    });
    const exitedRow = makeAttendance({
      id: 'att-exited-1',
      employeeId: 'emp-exited',
      employeeCode: 'EMP-101',
      employeeName: 'Anita Exited',
      employeeStatus: 'EXITED',
      employeeLastWorkingDate: '2026-06-30T00:00:00.000Z',
      workDate: '2026-06-20T00:00:00.000Z',
      notes: 'Historical final month attendance',
    });

    vi.spyOn(api, 'getAttendance').mockResolvedValue({
      items: [activeRow, exitedRow],
      total: 2,
      page: 1,
      limit: 50,
    });
    vi.spyOn(api, 'getShifts').mockResolvedValue([]);
    vi.spyOn(api, 'getEmployees').mockResolvedValue({
      items: [
        {
          id: 'emp-active',
          employeeCode: 'EMP-200',
          fullName: 'Priya Active',
          status: 'ACTIVE',
        } as EmployeeItem,
      ],
      total: 1,
      page: 1,
      limit: 100,
    });

    render(<AttendancePage currentUser={adminUser} companyProfile={companyProfile} />);

    // Both ACTIVE and EXITED historical rows must be rendered and visible
    await waitFor(() => {
      expect(screen.getByText('Priya Active')).toBeTruthy();
      expect(screen.getByText('Anita Exited')).toBeTruthy();
    });
    expect(screen.getByText('Historical final month attendance')).toBeTruthy();
    expect(screen.getByText('Exited')).toBeTruthy();
    expect(screen.getByLabelText('Read-only historical attendance record')).toBeTruthy();

    // Only the ACTIVE row should have an Edit button
    const editButtons = screen.getAllByTitle('Edit Attendance Record');
    expect(editButtons).toHaveLength(1);

    // Clicking the ACTIVE row's Edit button opens the Edit Attendance Record modal
    fireEvent.click(editButtons[0]);
    await waitFor(() => {
      expect(screen.getByText('Edit Attendance Record')).toBeTruthy();
    });
  });

  it('locks AttendanceFormModal in read-only mode for EXITED records and excludes EXITED employees from create dropdown', () => {
    const exitedRecord = makeAttendance({
      id: 'att-exited-2',
      employeeStatus: 'EXITED',
      employeeName: 'Anita Exited',
    });
    expect(isExitedAttendanceRecord(exitedRecord)).toBe(true);

    const onSubmit = vi.fn();
    render(
      <AttendanceFormModal
        isOpen={true}
        timezone="Asia/Kolkata"
        editingAttendance={exitedRecord}
        employees={[]}
        shifts={[]}
        formEmployeeId={exitedRecord.employeeId}
        formWorkDate="2026-06-20"
        formShiftId=""
        formCheckIn="09:00"
        formCheckOut="17:00"
        formStatus="PRESENT"
        formNotes="Historical"
        attendanceFormError={null}
        isSubmittingAttendance={false}
        onClose={vi.fn()}
        onEmployeeChange={vi.fn()}
        onWorkDateChange={vi.fn()}
        onShiftChange={vi.fn()}
        onCheckInChange={vi.fn()}
        onCheckOutChange={vi.fn()}
        onStatusChange={vi.fn()}
        onNotesChange={vi.fn()}
        onSubmit={onSubmit}
      />
    );

    expect(screen.getByText('Exited Employee Record (Permanently Read-Only)')).toBeTruthy();
    expect(screen.queryByText('Save Changes')).toBeNull();
    expect(screen.getByText('Close')).toBeTruthy();

    cleanup();

    // Create mode: EXITED employees passed in employees array must be filtered out
    render(
      <AttendanceFormModal
        isOpen={true}
        timezone="Asia/Kolkata"
        editingAttendance={null}
        employees={[
          { id: 'emp-a', employeeCode: 'EMP-A', fullName: 'Active User', status: 'ACTIVE' } as EmployeeItem,
          { id: 'emp-e', employeeCode: 'EMP-E', fullName: 'Exited User', status: 'EXITED' } as EmployeeItem,
        ]}
        shifts={[]}
        formEmployeeId="emp-a"
        formWorkDate="2026-07-01"
        formShiftId=""
        formCheckIn="09:00"
        formCheckOut="17:00"
        formStatus="PRESENT"
        formNotes=""
        attendanceFormError={null}
        isSubmittingAttendance={false}
        onClose={vi.fn()}
        onEmployeeChange={vi.fn()}
        onWorkDateChange={vi.fn()}
        onShiftChange={vi.fn()}
        onCheckInChange={vi.fn()}
        onCheckOutChange={vi.fn()}
        onStatusChange={vi.fn()}
        onNotesChange={vi.fn()}
        onSubmit={vi.fn()}
      />
    );

    expect(screen.getByText('EMP-A — Active User')).toBeTruthy();
    expect(screen.queryByText('EMP-E — Exited User')).toBeNull();
  });

  it('formats Phase 5C policy errors clearly for UI display', () => {
    const exitedErr = new ApiError('Employee EMP-101 has status EXITED and is permanently immutable.', 409, 'EMPLOYEE_EXITED_IMMUTABLE');
    expect(formatAttendanceSaveError(exitedErr)).toContain('EXITED');

    const windowErr = new ApiError('Attendance date precedes date of joining.', 400, 'ATTENDANCE_OUTSIDE_EMPLOYMENT_WINDOW');
    expect(formatAttendanceSaveError(windowErr)).toContain('date of joining');

    const sourceErr = new ApiError("Manual attendance endpoint only permits source 'MANUAL'.", 400, 'INVALID_ATTENDANCE_SOURCE');
    expect(formatAttendanceSaveError(sourceErr)).toContain('MANUAL');
  });
});
