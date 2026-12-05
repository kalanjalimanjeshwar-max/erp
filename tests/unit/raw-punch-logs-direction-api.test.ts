import { describe, it, expect, vi, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { resolveRawPunchAttendanceDirection } from '../../src/client/pages/BiometricDevicesPage.tsx';
import { api } from '../../src/client/services/api.ts';

describe('Phase A — Raw Punch Logs API Direction Mapping (No Schema/Business-Rule Changes)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves original RawPunchLog.inOutMode and exposes persisted AttendancePunchEvent.inOutMode as attendanceDirection', async () => {
    const companyId = 'comp-phase-a-uuid';
    const terminalId = 'term-x2008-uuid';
    const employeeId = 'emp-101-uuid';

    const countSpy = vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValueOnce(2);
    const findManySpy = vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([
      {
        id: 'punch-2',
        companyId,
        terminalId,
        devicePunchId: 'NFZ8252800275:101:20261205162512:CHECK_IN',
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-05T10:55:12.000Z'), // 16:25:12 IST
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN', // Original raw device mode
        syncStatus: 'PROCESSED',
        errorMessage: null,
        idempotencyKey: 'idem-2',
        matchedEmployeeId: employeeId,
        createdAt: new Date('2026-12-05T10:55:15.000Z'),
        updatedAt: new Date('2026-12-05T10:55:15.000Z'),
        terminal: { name: 'Main Entrance X2008', deviceSerialNumber: 'NFZ8252800275' },
        matchedEmployee: { employeeCode: 'EMP-101', fullName: 'Himakara Acharya' },
        attendanceEvent: { inOutMode: 'CHECK_OUT' },
      },
      {
        id: 'punch-1',
        companyId,
        terminalId,
        devicePunchId: 'NFZ8252800275:101:20261205161835:CHECK_IN',
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-05T10:48:35.000Z'), // 16:18:35 IST
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN', // Original raw device mode
        syncStatus: 'PROCESSED',
        errorMessage: null,
        idempotencyKey: 'idem-1',
        matchedEmployeeId: employeeId,
        createdAt: new Date('2026-12-05T10:48:38.000Z'),
        updatedAt: new Date('2026-12-05T10:48:38.000Z'),
        terminal: { name: 'Main Entrance X2008', deviceSerialNumber: 'NFZ8252800275' },
        matchedEmployee: { employeeCode: 'EMP-101', fullName: 'Himakara Acharya' },
        attendanceEvent: { inOutMode: 'CHECK_IN' },
      },
    ] as any);

    const result = await PunchReconciliationService.listPunches(companyId, {
      userEnrollmentId: '101',
    });

    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(findManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId,
          userEnrollmentId: '101',
        }),
        include: expect.objectContaining({
          attendanceEvent: { select: { inOutMode: true } },
        }),
      })
    );

    expect(result.total).toBe(2);
    expect(result.items).toHaveLength(2);

    // Second punch (16:25:12 IST): raw device event mode stays CHECK_IN; paired direction is CHECK_OUT
    expect(result.items[0].inOutMode).toBe('CHECK_IN');
    expect(result.items[0].attendanceDirection).toBe('CHECK_OUT');
    expect(result.items[0].syncStatus).toBe('PROCESSED');
    expect(result.items[0].errorMessage).toBeNull();

    // First punch (16:18:35 IST): raw device event mode stays CHECK_IN; paired direction is CHECK_IN
    expect(result.items[1].inOutMode).toBe('CHECK_IN');
    expect(result.items[1].attendanceDirection).toBe('CHECK_IN');
    expect(result.items[1].syncStatus).toBe('PROCESSED');
  });

  it('returns attendanceDirection as null when no linked AttendancePunchEvent exists, even for PROCESSED punches (never infers direction)', async () => {
    const companyId = 'comp-phase-a-uuid';

    vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValueOnce(3);
    vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([
      {
        id: 'punch-processed-unlinked',
        companyId,
        terminalId: 'term-1',
        devicePunchId: 'SN:101:1:CHECK_IN',
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-05T10:00:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PROCESSED', // Processed without linked attendanceEvent (e.g. legacy or break)
        errorMessage: null,
        idempotencyKey: 'idem-u1',
        matchedEmployeeId: 'emp-1',
        createdAt: new Date('2026-12-05T10:00:01.000Z'),
        updatedAt: new Date('2026-12-05T10:00:01.000Z'),
        terminal: { name: 'Lobby', deviceSerialNumber: 'SN' },
        matchedEmployee: { employeeCode: 'EMP-1', fullName: 'Test User' },
        attendanceEvent: null,
      },
      {
        id: 'punch-pending',
        companyId,
        terminalId: 'term-1',
        devicePunchId: 'SN:101:2:CHECK_IN',
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-05T10:05:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        errorMessage: null,
        idempotencyKey: 'idem-u2',
        matchedEmployeeId: null,
        createdAt: new Date('2026-12-05T10:05:01.000Z'),
        updatedAt: new Date('2026-12-05T10:05:01.000Z'),
        terminal: { name: 'Lobby', deviceSerialNumber: 'SN' },
        matchedEmployee: null,
        attendanceEvent: null,
      },
      {
        id: 'punch-ignored',
        companyId,
        terminalId: 'term-1',
        devicePunchId: 'SN:101:3:CHECK_OUT',
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-05T10:06:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_OUT',
        syncStatus: 'IGNORED',
        errorMessage: 'Debounced duplicate punch within 2 minutes',
        idempotencyKey: 'idem-u3',
        matchedEmployeeId: 'emp-1',
        createdAt: new Date('2026-12-05T10:06:01.000Z'),
        updatedAt: new Date('2026-12-05T10:06:01.000Z'),
        terminal: { name: 'Lobby', deviceSerialNumber: 'SN' },
        matchedEmployee: { employeeCode: 'EMP-1', fullName: 'Test User' },
        attendanceEvent: null,
      },
    ] as any);

    const result = await PunchReconciliationService.listPunches(companyId);

    expect(result.items[0].inOutMode).toBe('CHECK_IN');
    expect(result.items[0].attendanceDirection).toBeNull();
    expect(result.items[1].inOutMode).toBe('CHECK_IN');
    expect(result.items[1].attendanceDirection).toBeNull();
    expect(result.items[2].inOutMode).toBe('CHECK_OUT');
    expect(result.items[2].attendanceDirection).toBeNull();
    expect(result.items[2].errorMessage).toBe('Debounced duplicate punch within 2 minutes');
  });

  it('resolveRawPunchAttendanceDirection strictly accepts persisted direction values and returns null when missing', () => {
    expect(resolveRawPunchAttendanceDirection({ attendanceDirection: 'CHECK_IN' })).toBe('CHECK_IN');
    expect(resolveRawPunchAttendanceDirection({ attendanceDirection: 'CHECK_OUT' })).toBe('CHECK_OUT');
    expect(resolveRawPunchAttendanceDirection({ attendanceDirection: null })).toBeNull();
    expect(resolveRawPunchAttendanceDirection({ attendanceDirection: undefined })).toBeNull();
  });

  it('api.getBiometricPunches() passes { cache: "no-store" } to fetch with preserved query params', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ items: [], total: 0, page: 2, limit: 20 }),
    } as Response);

    const res = await api.getBiometricPunches({
      syncStatus: 'PROCESSED',
      userEnrollmentId: '101',
      page: 2,
      limit: 20,
    });

    expect(res.page).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/biometric/punches?syncStatus=PROCESSED&userEnrollmentId=101&page=2&limit=20',
      expect.objectContaining({
        cache: 'no-store',
        credentials: 'include',
      })
    );
  });

  it('api.getBiometricSyncSummary() passes { cache: "no-store" } to fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        pendingCount: 1,
        processedCount: 2,
        ignoredCount: 0,
        errorCount: 0,
        totalCount: 3,
        lastSyncAt: null,
      }),
    } as Response);

    const summary = await api.getBiometricSyncSummary();

    expect(summary.totalCount).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/biometric/sync/summary',
      expect.objectContaining({
        cache: 'no-store',
        credentials: 'include',
      })
    );
  });
});
