// @vitest-environment happy-dom

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, within } from '@testing-library/react';
import type {
  AuthUser,
  BiometricTerminalItem,
  CompanyProfile,
  PunchSyncSummaryResponse,
  RawPunchLogItem,
} from '../../src/shared/types.ts';

const apiMocks = vi.hoisted(() => ({
  getBiometricDevices: vi.fn(),
  getBiometricSyncSummary: vi.fn(),
  getBiometricPunches: vi.fn(),
  getBiometricTerminalDeviceUsers: vi.fn(),
  getEmployees: vi.fn(),
  triggerBiometricSync: vi.fn(),
  triggerBiometricDeviceSync: vi.fn(),
}));

vi.mock('../../src/client/services/api.ts', () => ({
  api: apiMocks,
  ApiError: class ApiError extends Error {
    statusCode: number;
    code: string;
    constructor(message: string, statusCode = 500, code = 'API_ERROR') {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
    }
  },
}));

import {
  BiometricDevicesPage,
  RAW_PUNCH_LOGS_REFRESH_INTERVAL_MS,
} from '../../src/client/pages/BiometricDevicesPage.tsx';

const adminUser: AuthUser = {
  id: 'user-admin-1',
  userId: 'user-admin-1',
  companyId: 'comp-1',
  email: 'admin@coreerp.local',
  fullName: 'Ops Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const companyProfile: CompanyProfile = {
  id: 'comp-1',
  code: 'CORE-TEST',
  name: 'CoreERP Test Co',
  timezone: 'Asia/Kolkata',
  currency: 'INR',
};

const sampleTerminal: BiometricTerminalItem = {
  id: 'term-x2008-1',
  companyId: 'comp-1',
  deviceSerialNumber: 'NFZ8252800275',
  name: 'Main Entrance X2008',
  terminalModel: 'eSSL X2008',
  ipAddress: '192.168.1.201',
  port: 4370,
  location: 'Main Gate',
  apiKeyPrefix: 'bio_live_test',
  status: 'ONLINE',
  deviceConnectionStatus: 'CONNECTED',
  lastHeartbeatAt: '2026-12-05T10:55:00.000Z',
  lastSyncAt: '2026-12-05T10:55:15.000Z',
  firmwareVersion: 'ZLM60_TFT',
  registeredByUserId: 'user-admin-1',
  isActive: true,
  notes: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-12-05T10:55:15.000Z',
};

const defaultSummary: PunchSyncSummaryResponse = {
  pendingCount: 0,
  processedCount: 2,
  ignoredCount: 0,
  errorCount: 0,
  totalCount: 2,
  lastSyncAt: '2026-12-05T10:55:15.000Z',
};

function makePunch(overrides: Partial<RawPunchLogItem> = {}): RawPunchLogItem {
  return {
    id: 'punch-1',
    companyId: 'comp-1',
    terminalId: 'term-x2008-1',
    terminalName: 'Main Entrance X2008',
    deviceSerialNumber: 'NFZ8252800275',
    devicePunchId: 'NFZ8252800275:101:20261205161835:CHECK_IN',
    userEnrollmentId: '101',
    punchTime: '2026-12-05T10:48:35.000Z', // 16:18:35 IST
    verifyType: 'FINGERPRINT',
    inOutMode: 'CHECK_IN',
    attendanceDirection: 'CHECK_IN',
    syncStatus: 'PROCESSED',
    errorMessage: null,
    idempotencyKey: 'idem-1',
    matchedEmployeeId: 'emp-101',
    matchedEmployeeCode: 'EMP-101',
    matchedEmployeeName: 'Himakara Acharya',
    createdAt: '2026-12-05T10:48:38.000Z',
    updatedAt: '2026-12-05T10:48:38.000Z',
    ...overrides,
  };
}

let originalVisibilityDescriptor: PropertyDescriptor | undefined;
let hasCapturedVisibilityDescriptor = false;

function setDocumentVisibility(state: 'visible' | 'hidden') {
  if (!hasCapturedVisibilityDescriptor) {
    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    hasCapturedVisibilityDescriptor = true;
  }
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

function restoreDocumentVisibility() {
  if (!hasCapturedVisibilityDescriptor) return;
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
  } else {
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  }
  originalVisibilityDescriptor = undefined;
  hasCapturedVisibilityDescriptor = false;
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Phase A — Raw Punch Logs Auto-Refresh & Event Direction Display (DOM)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');

    apiMocks.getBiometricDevices.mockResolvedValue([sampleTerminal]);
    apiMocks.getBiometricSyncSummary.mockResolvedValue(defaultSummary);
    apiMocks.getBiometricTerminalDeviceUsers.mockResolvedValue([]);
    apiMocks.getEmployees.mockResolvedValue({ items: [], total: 0, page: 1, limit: 500 });
    apiMocks.getBiometricPunches.mockResolvedValue({
      items: [makePunch()],
      total: 1,
      page: 1,
      limit: 20,
    });
    apiMocks.triggerBiometricSync.mockResolvedValue({});
    apiMocks.triggerBiometricDeviceSync.mockResolvedValue({});
  });

  afterEach(() => {
    // Unmount React trees first while fake timers remain active so effect cleanups
    // clear intervals/listeners cleanly without triggering state updates after unmount.
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    restoreDocumentVisibility();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('activates Raw Punch Logs with immediate punches + KPI Sync Summary refreshes, polls both every 15s without flicker, and never triggers biometric sync', async () => {
    const punch1 = makePunch({
      id: 'punch-1',
      punchTime: '2026-12-05T10:48:35.000Z',
      inOutMode: 'CHECK_IN',
      attendanceDirection: 'CHECK_IN',
    });
    const punch2 = makePunch({
      id: 'punch-2',
      punchTime: '2026-12-05T10:55:12.000Z',
      inOutMode: 'CHECK_IN',
      attendanceDirection: 'CHECK_OUT',
      idempotencyKey: 'idem-2',
    });

    apiMocks.getBiometricPunches
      .mockResolvedValueOnce({ items: [punch1], total: 1, page: 1, limit: 20 })
      .mockResolvedValueOnce({ items: [punch2, punch1], total: 2, page: 1, limit: 20 });

    render(<BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />);
    await flushMicrotasks();

    // Mount loads summary once; initially on Physical Terminals tab — zero punch fetches
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(0);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(1);

    // Switch to Raw Punch Logs tab -> immediate load of BOTH punches and KPI Sync Summary (A-1)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();

    expect(RAW_PUNCH_LOGS_REFRESH_INTERVAL_MS).toBe(15000);
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Auto-refresh: 15s/i)).toBeTruthy();
    expect(screen.getByText(/Updated /i)).toBeTruthy();

    // Advance 14.9s — no second poll yet for either endpoint
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14900);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);

    // Advance remaining 100ms -> 15s poll fires for BOTH punches and KPI Sync Summary
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await flushMicrotasks();

    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(2);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/Querying raw biometric punches/i)).toBeNull();
    expect(screen.getAllByText('Himakara Acharya')).toHaveLength(2);

    // Polling must never trigger biometric device sync or reconciliation
    expect(apiMocks.triggerBiometricSync).not.toHaveBeenCalled();
    expect(apiMocks.triggerBiometricDeviceSync).not.toHaveBeenCalled();
  });

  it('stops polling both punches and Sync Summary when hidden or on inactive tabs, and refreshes both immediately upon return', async () => {
    render(<BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />);
    await flushMicrotasks();
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(1);

    // Open Raw Punch Logs -> immediate refresh of punches & sync summary
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);

    // Hide browser document -> polling must stop for BOTH punches and Sync Summary
    setDocumentVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);

    // Return to visible browser tab -> immediate refresh of BOTH + resume 15s polling
    setDocumentVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushMicrotasks();
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(2);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await flushMicrotasks();
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(3);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(4);

    // Switch to Physical Terminals tab -> both Raw Punch Logs & Sync Summary polling stop
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Physical Terminals/i }));
    });
    await flushMicrotasks();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(3);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(4);

    // Switch to Reconciliation Engine tab -> still no Raw Punch Logs / Sync Summary polling
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Reconciliation Engine/i }));
    });
    await flushMicrotasks();
    const punchesBeforeSyncTabWait = apiMocks.getBiometricPunches.mock.calls.length;
    const summaryBeforeSyncTabWait = apiMocks.getBiometricSyncSummary.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(45000);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(punchesBeforeSyncTabWait);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(summaryBeforeSyncTabWait);

    // Switch back to Raw Punch Logs tab -> immediate refresh of BOTH punches and Sync Summary
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(punchesBeforeSyncTabWait + 1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(summaryBeforeSyncTabWait + 1);
  });

  it('cleans up polling timers and visibilitychange listener on unmount', async () => {
    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');

    const { unmount } = render(
      <BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />
    );
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);

    unmount();

    expect(removeListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));

    // Neither timer ticks nor visibilitychange events trigger fetches after unmount
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricSyncSummary).toHaveBeenCalledTimes(2);
  });

  it('preserves active filters and pagination across automatic 15-second refreshes', async () => {
    const page1Items = Array.from({ length: 20 }, (_, i) =>
      makePunch({ id: `p-1-${i}`, userEnrollmentId: '101', idempotencyKey: `k-1-${i}` })
    );
    const page2Items = [
      makePunch({ id: 'p-2-0', userEnrollmentId: '101', idempotencyKey: 'k-2-0' }),
    ];

    apiMocks.getBiometricPunches.mockImplementation(async (params?: { page?: number }) => ({
      items: params?.page === 2 ? page2Items : page1Items,
      total: 25,
      page: params?.page || 1,
      limit: 20,
    }));

    const { container } = render(
      <BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />
    );
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();

    // Apply all filters: Sync Status, Terminal, Enrollment ID, From Date, To Date
    const selects = container.querySelectorAll('select');
    const statusSelect = selects[0] as HTMLSelectElement;
    const terminalSelect = selects[1] as HTMLSelectElement;
    const enrollmentInput = screen.getByPlaceholderText(/Enrollment ID/i) as HTMLInputElement;
    const dateInputs = container.querySelectorAll('input[type="date"]');
    const fromDateInput = dateInputs[0] as HTMLInputElement;
    const toDateInput = dateInputs[1] as HTMLInputElement;

    await act(async () => {
      fireEvent.change(statusSelect, { target: { value: 'PROCESSED' } });
      fireEvent.change(terminalSelect, { target: { value: 'term-x2008-1' } });
      fireEvent.change(enrollmentInput, { target: { value: '101' } });
      fireEvent.change(fromDateInput, { target: { value: '2026-12-01' } });
      fireEvent.change(toDateInput, { target: { value: '2026-12-05' } });
    });
    await flushMicrotasks();

    // Navigate to Page 2
    const pageIndicator = screen.getByText(/Page 1 of 2/i);
    const paginationContainer = pageIndicator.parentElement!;
    const navButtons = within(paginationContainer).getAllByRole('button');
    const nextButton = navButtons[1];
    await act(async () => {
      fireEvent.click(nextButton);
    });
    await flushMicrotasks();

    expect(screen.getByText(/Page 2 of 2/i)).toBeTruthy();

    apiMocks.getBiometricPunches.mockClear();

    // Trigger automatic 15-second poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await flushMicrotasks();

    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(1);
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledWith({
      syncStatus: 'PROCESSED',
      terminalId: 'term-x2008-1',
      userEnrollmentId: '101',
      startDate: '2026-12-01',
      endDate: '2026-12-05',
      page: 2,
      limit: 20,
    });
    // Still on Page 2 and filters untouched
    expect(screen.getByText(/Page 2 of 2/i)).toBeTruthy();
    expect(enrollmentInput.value).toBe('101');
    expect(statusSelect.value).toBe('PROCESSED');
  });

  it('prevents overlapping silent poll requests and ignores stale out-of-order responses', async () => {
    let resolveSlowPoll!: (val: { items: RawPunchLogItem[]; total: number; page: number; limit: number }) => void;
    let resolveNewerFilter!: (val: { items: RawPunchLogItem[]; total: number; page: number; limit: number }) => void;

    const initialPunch = makePunch({ id: 'initial-p', userEnrollmentId: '101', matchedEmployeeName: 'Initial Employee' });
    const stalePollPunch = makePunch({ id: 'stale-p', userEnrollmentId: '101', matchedEmployeeName: 'Stale Poll Data' });
    const newerFilterPunch = makePunch({ id: 'newer-p', userEnrollmentId: '202', matchedEmployeeName: 'Newer Filter Employee' });

    apiMocks.getBiometricPunches
      .mockResolvedValueOnce({ items: [initialPunch], total: 1, page: 1, limit: 20 })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowPoll = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNewerFilter = resolve;
          })
      );

    render(<BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />);
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();
    expect(screen.getByText('Initial Employee')).toBeTruthy();

    // 1st poll starts and stays in-flight
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(2);

    // Next 15s tick while 1st poll is still in-flight -> MUST NOT fire overlapping request
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(2);

    // User applies a new filter while slow poll is still pending -> launches request #3
    const enrollmentInput = screen.getByPlaceholderText(/Enrollment ID/i);
    await act(async () => {
      fireEvent.change(enrollmentInput, { target: { value: '202' } });
    });
    expect(apiMocks.getBiometricPunches).toHaveBeenCalledTimes(3);

    // Newer filter request (#3) resolves FIRST
    await act(async () => {
      resolveNewerFilter({ items: [newerFilterPunch], total: 1, page: 1, limit: 20 });
    });
    await flushMicrotasks();
    expect(screen.getByText('Newer Filter Employee')).toBeTruthy();

    // Older slow poll (#2) resolves LATE -> MUST NOT overwrite newer filter results
    await act(async () => {
      resolveSlowPoll({ items: [stalePollPunch], total: 1, page: 1, limit: 20 });
    });
    await flushMicrotasks();

    expect(screen.getByText('Newer Filter Employee')).toBeTruthy();
    expect(screen.queryByText('Stale Poll Data')).toBeNull();
  });

  it('handles initial-load failure without showing a misleading retained-data banner, recovers via Retry/poll, retains data on subsequent refresh failure, and recovers on next successful poll (A-2)', async () => {
    const recoveredPunch = makePunch({
      id: 'punch-recovered',
      matchedEmployeeName: 'Himakara Acharya',
      inOutMode: 'CHECK_IN',
      attendanceDirection: 'CHECK_IN',
    });
    const updatedPunch = makePunch({
      id: 'punch-updated',
      punchTime: '2026-12-05T10:55:12.000Z',
      matchedEmployeeName: 'Updated Second Punch',
      inOutMode: 'CHECK_IN',
      attendanceDirection: 'CHECK_OUT',
      idempotencyKey: 'idem-updated',
    });

    apiMocks.getBiometricPunches
      // 1. Initial load fails
      .mockRejectedValueOnce(new Error('Initial backend outage'))
      // 2. First 15s silent poll also fails before any successful load
      .mockRejectedValueOnce(new Error('Still offline'))
      // 3. Manual Retry succeeds -> first successful load
      .mockResolvedValueOnce({ items: [recoveredPunch], total: 1, page: 1, limit: 20 })
      // 4. Subsequent 15s silent poll fails after data has been loaded
      .mockRejectedValueOnce(new Error('Transient network timeout'))
      // 5. Next 15s silent poll succeeds -> clears warning and updates records
      .mockResolvedValueOnce({ items: [updatedPunch, recoveredPunch], total: 2, page: 1, limit: 20 });

    render(<BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />);
    await flushMicrotasks();

    // 1. Activate Raw Punch Logs -> initial load fails
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();

    expect(screen.getByText('Initial backend outage')).toBeTruthy();
    expect(screen.queryByText(/Showing last loaded records/i)).toBeNull();
    expect(screen.queryByText(/Background refresh failed/i)).toBeNull();

    // 2. 15s silent poll fails before any successful load -> still ONLY initial-load error, NO retained-data banner
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await flushMicrotasks();

    expect(screen.getByText('Still offline')).toBeTruthy();
    expect(screen.queryByText(/Showing last loaded records/i)).toBeNull();
    expect(screen.queryByText(/Background refresh failed/i)).toBeNull();

    // 3. Click Retry -> succeeds, clears initial error, renders loaded record
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Retry$/i }));
    });
    await flushMicrotasks();

    expect(screen.queryByText('Still offline')).toBeNull();
    expect(screen.queryByText(/Showing last loaded records/i)).toBeNull();
    expect(screen.getByText('Himakara Acharya')).toBeTruthy();

    // 4. Subsequent 15s silent poll fails -> retains loaded record and shows non-blocking warning banner
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await flushMicrotasks();

    expect(screen.getByText('Himakara Acharya')).toBeTruthy();
    expect(screen.getByText(/Background refresh failed/i)).toBeTruthy();
    expect(screen.getByText(/Transient network timeout/i)).toBeTruthy();
    expect(screen.getByText(/Showing last loaded records/i)).toBeTruthy();

    // 5. Next 15s silent poll succeeds -> clears warning banner and updates table records
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    await flushMicrotasks();

    expect(screen.queryByText(/Background refresh failed/i)).toBeNull();
    expect(screen.queryByText(/Showing last loaded records/i)).toBeNull();
    expect(screen.getByText('Updated Second Punch')).toBeTruthy();
    expect(screen.getByText('Himakara Acharya')).toBeTruthy();
  });

  it('clearly separates original Device Event Mode from Attendance Direction and renders "Not available" when direction is missing', async () => {
    const firstPunch = makePunch({
      id: 'punch-in',
      punchTime: '2026-12-05T10:48:35.000Z', // 16:18:35 IST
      inOutMode: 'CHECK_IN',
      attendanceDirection: 'CHECK_IN',
      syncStatus: 'PROCESSED',
      errorMessage: null,
    });
    const secondPunch = makePunch({
      id: 'punch-out',
      punchTime: '2026-12-05T10:55:12.000Z', // 16:25:12 IST
      inOutMode: 'CHECK_IN', // Original raw device mode preserved
      attendanceDirection: 'CHECK_OUT', // Derived by Attendance Engine
      syncStatus: 'PROCESSED',
      errorMessage: null,
      idempotencyKey: 'idem-2',
    });
    const processedWithoutDirection = makePunch({
      id: 'punch-no-dir',
      userEnrollmentId: '102',
      matchedEmployeeName: 'Unlinked Processed User',
      matchedEmployeeCode: 'EMP-102',
      punchTime: '2026-12-05T11:00:00.000Z',
      inOutMode: 'CHECK_IN',
      attendanceDirection: null, // Must NEVER be inferred from PROCESSED
      syncStatus: 'PROCESSED',
      errorMessage: null,
      idempotencyKey: 'idem-3',
    });
    const ignoredPunch = makePunch({
      id: 'punch-ignored',
      userEnrollmentId: '103',
      matchedEmployeeName: 'Debounced User',
      matchedEmployeeCode: 'EMP-103',
      punchTime: '2026-12-05T11:01:00.000Z',
      inOutMode: 'CHECK_OUT',
      attendanceDirection: undefined,
      syncStatus: 'IGNORED',
      errorMessage: 'Debounced duplicate punch',
      idempotencyKey: 'idem-4',
    });

    apiMocks.getBiometricPunches.mockResolvedValueOnce({
      items: [secondPunch, firstPunch, processedWithoutDirection, ignoredPunch],
      total: 4,
      page: 1,
      limit: 20,
    });

    render(<BiometricDevicesPage currentUser={adminUser} companyProfile={companyProfile} />);
    await flushMicrotasks();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Raw Punch Logs/i }));
    });
    await flushMicrotasks();

    // Column headers cleanly separate both concepts
    expect(screen.getByRole('columnheader', { name: 'Device Event Mode' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Attendance Direction' })).toBeTruthy();

    const rows = screen.getAllByRole('row').slice(1); // skip header
    expect(rows).toHaveLength(4);

    // Row 1 (16:25:12 IST): Device Event Mode = CHECK_IN, Attendance Direction = CHECK_OUT, Outcome unchanged
    const row1Cells = within(rows[0]).getAllByRole('cell');
    expect(row1Cells[3].textContent?.trim()).toBe('CHECK_IN');
    expect(row1Cells[4].textContent?.trim()).toBe('CHECK_OUT');
    expect(row1Cells[7].textContent?.trim()).toBe('PROCESSED');
    expect(row1Cells[8].textContent?.trim()).toBe('Reconciled successfully');

    // Row 2 (16:18:35 IST): Device Event Mode = CHECK_IN, Attendance Direction = CHECK_IN
    const row2Cells = within(rows[1]).getAllByRole('cell');
    expect(row2Cells[3].textContent?.trim()).toBe('CHECK_IN');
    expect(row2Cells[4].textContent?.trim()).toBe('CHECK_IN');
    expect(row2Cells[7].textContent?.trim()).toBe('PROCESSED');
    expect(row2Cells[8].textContent?.trim()).toBe('Reconciled successfully');

    // Row 3 (PROCESSED without persisted attendanceDirection): raw mode preserved, direction = "Not available"
    const row3Cells = within(rows[2]).getAllByRole('cell');
    expect(row3Cells[3].textContent?.trim()).toBe('CHECK_IN');
    expect(row3Cells[4].textContent?.trim()).toBe('Not available');
    expect(row3Cells[7].textContent?.trim()).toBe('PROCESSED');
    expect(row3Cells[8].textContent?.trim()).toBe('Reconciled successfully');

    // Row 4 (IGNORED): raw mode CHECK_OUT preserved, direction = "Not available", existing note preserved
    const row4Cells = within(rows[3]).getAllByRole('cell');
    expect(row4Cells[3].textContent?.trim()).toBe('CHECK_OUT');
    expect(row4Cells[4].textContent?.trim()).toBe('Not available');
    expect(row4Cells[7].textContent?.trim()).toBe('IGNORED');
    expect(row4Cells[8].textContent?.trim()).toBe('Debounced duplicate punch');
  });
});
