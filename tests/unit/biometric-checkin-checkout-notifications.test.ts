import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import {
  PunchReconciliationService,
  formatBiometricNotificationMessage,
  formatBiometricAdminNotificationMessage,
  BIOMETRIC_CHECK_IN_NOTIFICATION_TYPE,
  BIOMETRIC_CHECK_OUT_NOTIFICATION_TYPE,
} from '../../src/server/services/punch-reconciliation.service.js';
import { NotificationService } from '../../src/server/services/notification.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { AutoCheckoutService } from '../../src/server/services/auto-checkout.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuthUser, PunchInOutMode, PunchSyncStatus } from '../../src/shared/types.js';

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

describe('Phase 1 — ESSL Biometric Check-in / Check-out In-App Notifications (Employee + Admin + Super Admin)', () => {
  const companyAId = '11111111-1111-4111-8111-111111111111';
  const companyBId = '99999999-9999-4999-8999-999999999999';
  const platformCompanyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const terminalId = '22222222-2222-4222-8222-222222222222';

  const employeeId = '33333333-3333-4333-8333-333333333331';
  const employeeNoUserId = '33333333-3333-4333-8333-333333333332';
  const employeeInactiveUserId = '33333333-3333-4333-8333-333333333333';
  const employeeCrossTenantUserId = '33333333-3333-4333-8333-333333333334';
  const employeeInactiveId = '33333333-3333-4333-8333-333333333335';
  const employeeWhoIsAdminId = '33333333-3333-4333-8333-333333333336';
  const employeeWhoIsSuperAdminId = '33333333-3333-4333-8333-333333333337';

  const activeUserId = '55555555-5555-4555-8555-555555555551';
  const inactiveUserId = '55555555-5555-4555-8555-555555555552';
  const companyBUserId = '55555555-5555-4555-8555-555555555559';

  const companyAAdmin1Id = '55555555-5555-4555-8555-555555555561';
  const companyAAdmin2Id = '55555555-5555-4555-8555-555555555562';
  const companyAInactiveAdminId = '55555555-5555-4555-8555-555555555563';
  const companyASuperAdmin1Id = '55555555-5555-4555-8555-555555555571';
  const companyASuperAdmin2Id = '55555555-5555-4555-8555-555555555572';
  const companyAInactiveSuperAdminId = '55555555-5555-4555-8555-555555555573';
  const companyAViceAdminId = '55555555-5555-4555-8555-555555555581';
  const companyBAdminId = '55555555-5555-4555-8555-555555555582';
  const companyBSuperAdminId = '55555555-5555-4555-8555-555555555583';
  const platformSuperAdminOtherCompanyId = '55555555-5555-4555-8555-555555555591';
  const platformSuperAdminFlaggedId = '55555555-5555-4555-8555-555555555592';

  const dayShift = {
    id: '44444444-4444-4444-8444-444444444441',
    companyId: companyAId,
    code: 'DAY8',
    name: 'Day 8h Shift',
    startTime: '09:00',
    endTime: '17:00',
    isOvernight: false,
    graceMinutes: 15,
    halfDayMinutes: 240,
    isActive: true,
  };

  type MockEmployee = {
    id: string;
    companyId: string;
    employeeCode: string;
    fullName: string;
    biometricDeviceId: string;
    status: string;
    userId: string | null;
    shiftId: string;
    shift: typeof dayShift;
    dailyWorkingHours: number;
    monthlyLeaveAllowance: number;
  };

  const employees: MockEmployee[] = [
    {
      id: employeeId,
      companyId: companyAId,
      employeeCode: 'EMP-001',
      fullName: 'Aarav Sharma',
      biometricDeviceId: '101',
      status: 'ACTIVE',
      userId: activeUserId,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeNoUserId,
      companyId: companyAId,
      employeeCode: 'EMP-002',
      fullName: 'Kiran Patel',
      biometricDeviceId: '102',
      status: 'ACTIVE',
      userId: null,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeInactiveUserId,
      companyId: companyAId,
      employeeCode: 'EMP-003',
      fullName: 'Inactive Account Employee',
      biometricDeviceId: '103',
      status: 'ACTIVE',
      userId: inactiveUserId,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeCrossTenantUserId,
      companyId: companyAId,
      employeeCode: 'EMP-004',
      fullName: 'Cross Tenant User Employee',
      biometricDeviceId: '104',
      status: 'ACTIVE',
      userId: companyBUserId,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeInactiveId,
      companyId: companyAId,
      employeeCode: 'EMP-005',
      fullName: 'Terminated Employee',
      biometricDeviceId: '105',
      status: 'INACTIVE',
      userId: activeUserId,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeWhoIsAdminId,
      companyId: companyAId,
      employeeCode: 'EMP-006',
      fullName: 'Priya Admin',
      biometricDeviceId: '106',
      status: 'ACTIVE',
      userId: companyAAdmin1Id,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
    {
      id: employeeWhoIsSuperAdminId,
      companyId: companyAId,
      employeeCode: 'EMP-007',
      fullName: 'Rohan SuperAdmin',
      biometricDeviceId: '107',
      status: 'ACTIVE',
      userId: companyASuperAdmin1Id,
      shiftId: dayShift.id,
      shift: dayShift,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    },
  ];

  type MockUser = {
    id: string;
    companyId: string;
    isActive: boolean;
    role: string;
    tokenVersion?: number;
    isPlatformSuperAdmin?: boolean;
  };

  let users: MockUser[];

  type RawPunchRow = {
    id: string;
    companyId: string;
    terminalId: string;
    userEnrollmentId: string;
    punchTime: Date;
    inOutMode: PunchInOutMode;
    syncStatus: PunchSyncStatus;
    errorMessage: string | null;
    matchedEmployeeId: string | null;
    createdAt: Date;
  };

  type AttRow = {
    id: string;
    companyId: string;
    employeeId: string;
    shiftId: string | null;
    workDate: Date;
    checkIn: Date | null;
    checkOut: Date | null;
    status: string;
    lateMinutes: number;
    overtimeMinutes: number;
    actualWorkedMinutes: number | null;
    hasIncompletePunch: boolean;
    punchPairsCount: number;
    source: string;
    notes: string | null;
  };

  type EventRow = {
    id: string;
    companyId: string;
    attendanceId: string;
    rawPunchLogId: string | null;
    punchTime: Date;
    inOutMode: PunchInOutMode;
    source: string;
    createdAt: Date;
  };

  type NotificationRow = {
    id: string;
    companyId: string;
    dedupeKey: string;
    type: string;
    severity: string;
    audience: string;
    targetUserId: string | null;
    title: string;
    message: string;
    actionUrl: string | null;
    status: string;
    metadata: Record<string, unknown> | null;
  };

  let rawPunches: RawPunchRow[];
  let attendances: AttRow[];
  let events: EventRow[];
  let notifications: NotificationRow[];
  let companyTimezone: string;
  let eventSeq: number;
  let notifSeq: number;
  let punchSeq: number;

  function makeEventUuid(seq: number): string {
    return `77777777-7777-4777-8777-${String(seq).padStart(12, '0')}`;
  }

  function makePunchUuid(seq: number): string {
    return `66666666-6666-4666-8666-${String(seq).padStart(12, '0')}`;
  }

  function makeNotifUuid(seq: number): string {
    return `88888888-8888-4888-8888-${String(seq).padStart(12, '0')}`;
  }

  function enqueuePunch(params: {
    enrollmentId?: string;
    punchTime: Date;
    inOutMode?: PunchInOutMode;
    matchedEmployeeId?: string | null;
    companyId?: string;
    syncStatus?: PunchSyncStatus;
  }): RawPunchRow {
    punchSeq += 1;
    const row: RawPunchRow = {
      id: makePunchUuid(punchSeq),
      companyId: params.companyId ?? companyAId,
      terminalId,
      userEnrollmentId: params.enrollmentId ?? '101',
      punchTime: params.punchTime,
      inOutMode: params.inOutMode ?? 'CHECK_IN',
      syncStatus: params.syncStatus ?? 'PENDING',
      errorMessage: null,
      matchedEmployeeId:
        params.matchedEmployeeId !== undefined ? params.matchedEmployeeId : employeeId,
      createdAt: new Date(params.punchTime.getTime()),
    };
    rawPunches.push(row);
    return row;
  }

  function setupMockStore(
    tz = 'Asia/Kolkata',
    customUsers?: MockUser[]
  ) {
    rawPunches = [];
    attendances = [];
    events = [];
    notifications = [];
    companyTimezone = tz;
    eventSeq = 0;
    notifSeq = 0;
    punchSeq = 0;

    users = customUsers ?? [
      { id: activeUserId, companyId: companyAId, isActive: true, role: 'EMPLOYEE', tokenVersion: 1 },
      { id: inactiveUserId, companyId: companyAId, isActive: false, role: 'EMPLOYEE', tokenVersion: 1 },
      { id: companyAAdmin1Id, companyId: companyAId, isActive: true, role: 'ADMIN', tokenVersion: 1 },
      { id: companyAInactiveAdminId, companyId: companyAId, isActive: false, role: 'ADMIN', tokenVersion: 1 },
      { id: companyASuperAdmin1Id, companyId: companyAId, isActive: true, role: 'SUPER_ADMIN', tokenVersion: 1 },
      { id: companyAInactiveSuperAdminId, companyId: companyAId, isActive: false, role: 'SUPER_ADMIN', tokenVersion: 1 },
      { id: companyAViceAdminId, companyId: companyAId, isActive: true, role: 'VICE_ADMIN', tokenVersion: 1 },
      { id: companyBUserId, companyId: companyBId, isActive: true, role: 'EMPLOYEE', tokenVersion: 1 },
      { id: companyBAdminId, companyId: companyBId, isActive: true, role: 'ADMIN', tokenVersion: 1 },
      { id: companyBSuperAdminId, companyId: companyBId, isActive: true, role: 'SUPER_ADMIN', tokenVersion: 1 },
      {
        id: platformSuperAdminOtherCompanyId,
        companyId: platformCompanyId,
        isActive: true,
        role: 'SUPER_ADMIN',
        tokenVersion: 1,
      },
      {
        id: platformSuperAdminFlaggedId,
        companyId: companyAId,
        isActive: true,
        role: 'SUPER_ADMIN',
        tokenVersion: 1,
        isPlatformSuperAdmin: true,
      },
    ];

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: 'locked' }] as any);
    vi.spyOn(prisma, '$executeRaw').mockResolvedValue(1 as any);

    vi.spyOn(prisma.company, 'findUnique').mockImplementation((async () => ({
      id: companyAId,
      timezone: companyTimezone,
    })) as any);
    vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.biometricTerminal, 'findFirst').mockResolvedValue({
      id: terminalId,
      companyId: companyAId,
    } as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.leaveRequest, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.payrollPeriod, 'findFirst').mockResolvedValue(null);
    vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);

    vi.spyOn(prisma.employee, 'findUnique').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return employees.find((emp) => emp.id === w.id) || null;
    }) as any);

    vi.spyOn(prisma.shift, 'findUnique').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return w.id === dayShift.id ? dayShift : null;
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return (
        employees.find((emp) => {
          if (w.companyId && emp.companyId !== w.companyId) return false;
          if (w.id && emp.id !== w.id) return false;
          if (w.biometricDeviceId && emp.biometricDeviceId !== w.biometricDeviceId) return false;
          return true;
        }) || null
      ) as any;
    }) as any);

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return employees.filter((emp) => {
        if (w.companyId && emp.companyId !== w.companyId) return false;
        if (typeof w.biometricDeviceId === 'string' && emp.biometricDeviceId !== w.biometricDeviceId) {
          return false;
        }
        if (w.id?.notIn && w.id.notIn.includes(emp.id)) return false;
        if (w.id?.in && !w.id.in.includes(emp.id)) return false;
        return true;
      }) as any;
    }) as any);

    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      return (users.find((u) => u.id === id) || null) as any;
    }) as any);

    vi.spyOn(prisma.user, 'findFirst').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return (
        users.find((u) => u.id === w.id && u.companyId === w.companyId) || null
      ) as any;
    }) as any);

    vi.spyOn(prisma.user, 'findMany').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return users.filter((u) => {
        if (w.companyId !== undefined && u.companyId !== w.companyId) return false;
        if (w.isActive !== undefined && u.isActive !== w.isActive) return false;
        if (w.role?.in && !w.role.in.includes(u.role)) return false;
        if (typeof w.role === 'string' && u.role !== w.role) return false;
        return true;
      }) as any;
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      const filtered = rawPunches
        .filter((p) => {
          if (w.companyId && p.companyId !== w.companyId) return false;
          if (w.terminalId && p.terminalId !== w.terminalId) return false;
          if (w.id?.in && !w.id.in.includes(p.id)) return false;
          if (typeof w.id === 'string' && p.id !== w.id) return false;
          if (w.syncStatus) {
            if (typeof w.syncStatus === 'string' && p.syncStatus !== w.syncStatus) return false;
            if (w.syncStatus.in && !w.syncStatus.in.includes(p.syncStatus)) return false;
          }
          if (w.punchTime?.gte && p.punchTime < w.punchTime.gte) return false;
          if (w.punchTime?.lte && p.punchTime > w.punchTime.lte) return false;
          return true;
        })
        .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime());
      return filtered.map((p) => ({ id: p.id })) as any;
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'findUnique').mockImplementation((async (args: any) => {
      const p = rawPunches.find((item) => item.id === args?.where?.id);
      if (!p) return null;
      return {
        ...p,
        company: { id: p.companyId, timezone: companyTimezone },
        terminal: { id: terminalId, name: 'eSSL X2008 Main', location: 'Lobby' },
        matchedEmployee: employees.find((e) => e.id === p.matchedEmployeeId) || null,
      } as any;
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'update').mockImplementation((async (args: any) => {
      const p = rawPunches.find((item) => item.id === args?.where?.id);
      if (!p) throw new Error('Punch not found');
      Object.assign(p, args.data);
      return p as any;
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'updateMany').mockImplementation((async (args: any) => {
      let count = 0;
      for (const p of rawPunches) {
        if (args?.where?.id && p.id !== args.where.id) continue;
        if (args?.where?.syncStatus?.notIn?.includes(p.syncStatus)) continue;
        Object.assign(p, args.data);
        count += 1;
      }
      return { count } as any;
    }) as any);

    vi.spyOn(prisma.attendance, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id) {
        return (attendances.find((a) => a.id === args.where.id) || null) as any;
      }
      const key = args?.where?.companyId_employeeId_workDate;
      if (!key) return null;
      return (
        attendances.find(
          (a) =>
            a.companyId === key.companyId &&
            a.employeeId === key.employeeId &&
            a.workDate.toISOString() === new Date(key.workDate).toISOString()
        ) || null
      ) as any;
    }) as any);

    vi.spyOn(prisma.attendance, 'create').mockImplementation((async (args: any) => {
      const row: AttRow = {
        id: `att-${attendances.length + 1}`,
        companyId: args.data.companyId,
        employeeId: args.data.employeeId,
        shiftId: args.data.shiftId ?? null,
        workDate: new Date(args.data.workDate),
        checkIn: args.data.checkIn ?? null,
        checkOut: args.data.checkOut ?? null,
        status: args.data.status,
        lateMinutes: args.data.lateMinutes ?? 0,
        overtimeMinutes: args.data.overtimeMinutes ?? 0,
        actualWorkedMinutes: args.data.actualWorkedMinutes ?? null,
        hasIncompletePunch: Boolean(args.data.hasIncompletePunch),
        punchPairsCount: args.data.punchPairsCount ?? 0,
        source: args.data.source,
        notes: args.data.notes ?? null,
      };
      attendances.push(row);
      return row as any;
    }) as any);

    vi.spyOn(prisma.attendance, 'update').mockImplementation((async (args: any) => {
      const row = attendances.find((a) => a.id === args.where.id);
      if (!row) throw new Error('Attendance not found');
      Object.assign(row, args.data);
      return row as any;
    }) as any);

    vi.spyOn((prisma as any).attendancePunchEvent, 'findMany').mockImplementation((async (args: any) => {
      const w = args?.where || {};
      return events
        .filter((e) => e.attendanceId === w.attendanceId && e.companyId === w.companyId)
        .sort((a, b) => a.punchTime.getTime() - b.punchTime.getTime()) as any;
    }) as any);

    vi.spyOn((prisma as any).attendancePunchEvent, 'create').mockImplementation((async (args: any) => {
      eventSeq += 1;
      const row: EventRow = {
        id: makeEventUuid(eventSeq),
        companyId: args.data.companyId,
        attendanceId: args.data.attendanceId,
        rawPunchLogId: args.data.rawPunchLogId ?? null,
        punchTime: new Date(args.data.punchTime),
        inOutMode: args.data.inOutMode,
        source: args.data.source,
        createdAt: new Date(Date.now() + eventSeq),
      };
      events.push(row);
      return row as any;
    }) as any);

    vi.spyOn((prisma as any).attendancePunchEvent, 'update').mockImplementation((async (args: any) => {
      const row = events.find((e) => e.id === args.where.id);
      if (!row) throw new Error('Event not found');
      Object.assign(row, args.data);
      return row as any;
    }) as any);

    vi.spyOn((prisma as any).attendanceInterval, 'deleteMany').mockResolvedValue({ count: 0 } as any);
    vi.spyOn((prisma as any).attendanceInterval, 'create').mockImplementation((async (args: any) => ({
      id: `iv-${Math.random()}`,
      ...args.data,
    })) as any);

    vi.spyOn(prisma.notification, 'findUnique').mockImplementation((async (args: any) => {
      const key = args?.where?.companyId_dedupeKey;
      if (!key) return null;
      return (
        notifications.find(
          (n) => n.companyId === key.companyId && n.dedupeKey === key.dedupeKey
        ) || null
      ) as any;
    }) as any);

    vi.spyOn(prisma.notification, 'create').mockImplementation((async (args: any) => {
      const existing = notifications.find(
        (n) => n.companyId === args.data.companyId && n.dedupeKey === args.data.dedupeKey
      );
      if (existing) {
        const err = new Error('Unique constraint failed on Notification(companyId, dedupeKey)');
        (err as any).code = 'P2002';
        throw err;
      }
      notifSeq += 1;
      const row: NotificationRow = {
        id: makeNotifUuid(notifSeq),
        companyId: args.data.companyId,
        dedupeKey: args.data.dedupeKey,
        type: args.data.type,
        severity: args.data.severity,
        audience: args.data.audience,
        targetUserId: args.data.targetUserId ?? null,
        title: args.data.title,
        message: args.data.message,
        actionUrl: args.data.actionUrl ?? null,
        status: args.data.status,
        metadata: args.data.metadata ?? null,
      };
      notifications.push(row);
      return row as any;
    }) as any);

    vi.spyOn(prisma.notification, 'updateMany').mockImplementation((async (args: any) => {
      const row = notifications.find(
        (n) =>
          n.id === args?.where?.id &&
          n.companyId === args?.where?.companyId &&
          n.audience === args?.where?.audience &&
          n.targetUserId === args?.where?.targetUserId
      );
      if (!row) return { count: 0 } as any;
      Object.assign(row, args.data);
      return { count: 1 } as any;
    }) as any);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // 27 Dec 2026 18:30 IST (13:00 UTC)
    vi.setSystemTime(new Date('2026-12-27T13:00:00.000Z'));
    setupMockStore('Asia/Kolkata');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('1. First valid biometric punch notifies matched employee, active same-company ADMIN, and active same-company SUPER_ADMIN with exact "Check-in" title (ignoring raw device mode)', async () => {
    // Device reports unreliable CHECK_OUT on the first tap — effectiveMode must still be CHECK_IN
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'), // 09:04 AM IST
      inOutMode: 'CHECK_OUT',
    });

    const res = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p1.id]
    );

    expect(res.processed).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].inOutMode).toBe('CHECK_IN');

    // Exactly 3 recipients: matched active employee + active ADMIN + active SUPER_ADMIN
    expect(notifications).toHaveLength(3);
    const recipientIds = notifications.map((n) => n.targetUserId).sort();
    expect(recipientIds).toEqual([activeUserId, companyAAdmin1Id, companyASuperAdmin1Id].sort());

    const empNotif = notifications.find((n) => n.targetUserId === activeUserId)!;
    expect(empNotif.companyId).toBe(companyAId);
    expect(empNotif.audience).toBe('TARGET_USER');
    expect(empNotif.title).toBe('Check-in');
    expect(empNotif.type).toBe(BIOMETRIC_CHECK_IN_NOTIFICATION_TYPE);
    expect(empNotif.message).toBe('Recorded on 27 Dec 2026 at 09:04 AM');
    expect(empNotif.actionUrl).toBe('/attendance');
    expect(empNotif.dedupeKey).toBe(`BIOMETRIC_ATTENDANCE:${events[0].id}`);

    const adminNotif = notifications.find((n) => n.targetUserId === companyAAdmin1Id)!;
    expect(adminNotif.companyId).toBe(companyAId);
    expect(adminNotif.audience).toBe('TARGET_USER');
    expect(adminNotif.title).toBe('Check-in');
    expect(adminNotif.type).toBe(BIOMETRIC_CHECK_IN_NOTIFICATION_TYPE);
    expect(adminNotif.message).toBe('Aarav Sharma — Recorded on 27 Dec 2026 at 09:04 AM');
    expect(adminNotif.actionUrl).toBe('/attendance');
    expect(adminNotif.dedupeKey).toBe(`BIOMETRIC_ATTENDANCE:${events[0].id}:ADMIN:${companyAAdmin1Id}`);

    const superAdminNotif = notifications.find((n) => n.targetUserId === companyASuperAdmin1Id)!;
    expect(superAdminNotif.companyId).toBe(companyAId);
    expect(superAdminNotif.audience).toBe('TARGET_USER');
    expect(superAdminNotif.title).toBe('Check-in');
    expect(superAdminNotif.type).toBe(BIOMETRIC_CHECK_IN_NOTIFICATION_TYPE);
    expect(superAdminNotif.message).toBe('Aarav Sharma — Recorded on 27 Dec 2026 at 09:04 AM');
    expect(superAdminNotif.actionUrl).toBe('/attendance');
    expect(superAdminNotif.dedupeKey).toBe(
      `BIOMETRIC_ATTENDANCE:${events[0].id}:ADMIN:${companyASuperAdmin1Id}`
    );

    // Security check: no biometric enrollment ID, terminal serial, templates, credentials, or session tokens exposed
    const serialized = JSON.stringify(notifications);
    expect(serialized).not.toContain('101');
    expect(serialized).not.toContain('serial');
    expect(serialized).not.toContain('enrollment');
    expect(serialized).not.toContain('template');
    expect(serialized).not.toContain('fingerprint');
  });

  it('2. Second valid biometric punch creates "Check-out" notifications for employee, ADMIN, and SUPER_ADMIN even when X2008 reports raw CHECK_IN', async () => {
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'), // 09:04 AM IST
      inOutMode: 'CHECK_IN',
    });
    const p2 = enqueuePunch({
      punchTime: new Date('2026-12-27T12:15:00.000Z'), // 05:45 PM IST
      inOutMode: 'CHECK_IN',
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p1.id]);
    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p2.id]);

    expect(events).toHaveLength(2);
    expect(events[0].inOutMode).toBe('CHECK_IN');
    expect(events[1].inOutMode).toBe('CHECK_OUT');
    expect(notifications).toHaveLength(6);

    const checkOutNotifs = notifications.filter((n) => n.type === BIOMETRIC_CHECK_OUT_NOTIFICATION_TYPE);
    expect(checkOutNotifs).toHaveLength(3);
    expect(checkOutNotifs.every((n) => n.title === 'Check-out')).toBe(true);

    const empOut = checkOutNotifs.find((n) => n.targetUserId === activeUserId)!;
    expect(empOut.message).toBe('Recorded on 27 Dec 2026 at 05:45 PM');
    expect(empOut.dedupeKey).toBe(`BIOMETRIC_ATTENDANCE:${events[1].id}`);

    const adminOut = checkOutNotifs.find((n) => n.targetUserId === companyAAdmin1Id)!;
    expect(adminOut.message).toBe('Aarav Sharma — Recorded on 27 Dec 2026 at 05:45 PM');
    expect(adminOut.dedupeKey).toBe(`BIOMETRIC_ATTENDANCE:${events[1].id}:ADMIN:${companyAAdmin1Id}`);

    const superAdminOut = checkOutNotifs.find((n) => n.targetUserId === companyASuperAdmin1Id)!;
    expect(superAdminOut.message).toBe('Aarav Sharma — Recorded on 27 Dec 2026 at 05:45 PM');
    expect(superAdminOut.dedupeKey).toBe(
      `BIOMETRIC_ATTENDANCE:${events[1].id}:ADMIN:${companyASuperAdmin1Id}`
    );
  });

  it('3. Supports multiple active ADMIN and multiple active SUPER_ADMIN users in the same company while excluding inactive ones', async () => {
    setupMockStore('Asia/Kolkata', [
      { id: activeUserId, companyId: companyAId, isActive: true, role: 'EMPLOYEE' },
      { id: companyAAdmin1Id, companyId: companyAId, isActive: true, role: 'ADMIN' },
      { id: companyAAdmin2Id, companyId: companyAId, isActive: true, role: 'ADMIN' },
      { id: companyAInactiveAdminId, companyId: companyAId, isActive: false, role: 'ADMIN' },
      { id: companyASuperAdmin1Id, companyId: companyAId, isActive: true, role: 'SUPER_ADMIN' },
      { id: companyASuperAdmin2Id, companyId: companyAId, isActive: true, role: 'SUPER_ADMIN' },
      { id: companyAInactiveSuperAdminId, companyId: companyAId, isActive: false, role: 'SUPER_ADMIN' },
    ]);

    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
      inOutMode: 'CHECK_IN',
    });

    const res = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p1.id]
    );

    expect(res.processed).toBe(1);
    // 1 employee + 2 active ADMIN + 2 active SUPER_ADMIN = 5 notifications
    expect(notifications).toHaveLength(5);
    const recipients = notifications.map((n) => n.targetUserId).sort();
    expect(recipients).toEqual(
      [
        activeUserId,
        companyAAdmin1Id,
        companyAAdmin2Id,
        companyASuperAdmin1Id,
        companyASuperAdmin2Id,
      ].sort()
    );
    expect(recipients).not.toContain(companyAInactiveAdminId);
    expect(recipients).not.toContain(companyAInactiveSuperAdminId);
  });

  it('4. Strictly excludes VICE_ADMIN and Platform Super Admin accounts', async () => {
    // Also test defense-in-depth when a misconfigured query/mock returns unexpected roles/flags
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
      inOutMode: 'CHECK_IN',
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p1.id]);

    const recipientIds = notifications.map((n) => n.targetUserId);
    expect(recipientIds).toContain(activeUserId);
    expect(recipientIds).toContain(companyAAdmin1Id);
    expect(recipientIds).toContain(companyASuperAdmin1Id);
    expect(recipientIds).not.toContain(companyAViceAdminId);
    expect(recipientIds).not.toContain(platformSuperAdminOtherCompanyId);
    expect(recipientIds).not.toContain(platformSuperAdminFlaggedId);
    expect(notifications).toHaveLength(3);

    // Defense-in-depth: even if prisma.user.findMany returned a VICE_ADMIN, PLATFORM_SUPER_ADMIN,
    // or cross-company user, application-layer guard must still drop them
    notifications = [];
    vi.spyOn(prisma.user, 'findMany').mockResolvedValueOnce([
      { id: companyAAdmin1Id, companyId: companyAId, role: 'ADMIN', isActive: true },
      { id: companyAViceAdminId, companyId: companyAId, role: 'VICE_ADMIN', isActive: true },
      {
        id: platformSuperAdminOtherCompanyId,
        companyId: platformCompanyId,
        role: 'SUPER_ADMIN',
        isActive: true,
      },
      {
        id: platformSuperAdminFlaggedId,
        companyId: companyAId,
        role: 'PLATFORM_SUPER_ADMIN',
        isActive: true,
      },
      { id: companyBAdminId, companyId: companyBId, role: 'ADMIN', isActive: true },
    ] as any);

    const p2 = enqueuePunch({
      punchTime: new Date('2026-12-27T12:15:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p2.id]);

    const secondRecipients = notifications.map((n) => n.targetUserId).sort();
    expect(secondRecipients).toEqual([activeUserId, companyAAdmin1Id].sort());
  });

  it('5. Deduplicates recipient when matched employee is also an ADMIN or SUPER_ADMIN (exactly one notification per user per event)', async () => {
    // A. Matched employee IS companyAAdmin1Id (role: ADMIN)
    const pAdminSelf = enqueuePunch({
      enrollmentId: '106',
      matchedEmployeeId: employeeWhoIsAdminId,
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [
      pAdminSelf.id,
    ]);

    // companyAAdmin1Id receives EXACTLY 1 notification (employee path), companyASuperAdmin1Id receives 1 (admin path)
    expect(notifications).toHaveLength(2);
    expect(notifications.filter((n) => n.targetUserId === companyAAdmin1Id)).toHaveLength(1);
    expect(notifications.filter((n) => n.targetUserId === companyASuperAdmin1Id)).toHaveLength(1);

    const selfAdminNotif = notifications.find((n) => n.targetUserId === companyAAdmin1Id)!;
    expect(selfAdminNotif.message).toBe('Recorded on 27 Dec 2026 at 09:04 AM');
    const otherSuperAdminNotif = notifications.find((n) => n.targetUserId === companyASuperAdmin1Id)!;
    expect(otherSuperAdminNotif.message).toBe('Priya Admin — Recorded on 27 Dec 2026 at 09:04 AM');

    // B. Matched employee IS companyASuperAdmin1Id (role: SUPER_ADMIN)
    notifications = [];
    const pSuperAdminSelf = enqueuePunch({
      enrollmentId: '107',
      matchedEmployeeId: employeeWhoIsSuperAdminId,
      punchTime: new Date('2026-12-27T03:45:00.000Z'),
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [
      pSuperAdminSelf.id,
    ]);

    // companyASuperAdmin1Id receives EXACTLY 1 notification, companyAAdmin1Id receives 1
    expect(notifications).toHaveLength(2);
    expect(notifications.filter((n) => n.targetUserId === companyASuperAdmin1Id)).toHaveLength(1);
    expect(notifications.filter((n) => n.targetUserId === companyAAdmin1Id)).toHaveLength(1);
    expect(
      notifications.find((n) => n.targetUserId === companyAAdmin1Id)!.message
    ).toBe('Rohan SuperAdmin — Recorded on 27 Dec 2026 at 09:15 AM');
  });

  it('6. Employee without linked user account skips employee cleanly while still notifying active same-company ADMIN and SUPER_ADMIN; inactive/unmapped employees notify nobody', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Employee with userId === null -> ADMIN and SUPER_ADMIN must STILL be notified
    const pNoUser = enqueuePunch({
      enrollmentId: '102',
      matchedEmployeeId: employeeNoUserId,
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
    });

    const resNoUser = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pNoUser.id]
    );
    expect(resNoUser.processed).toBe(1);
    expect(notifications).toHaveLength(2);
    expect(notifications.map((n) => n.targetUserId).sort()).toEqual(
      [companyAAdmin1Id, companyASuperAdmin1Id].sort()
    );
    expect(
      notifications.every(
        (n) =>
          n.title === 'Check-in' &&
          n.message === 'Kiran Patel — Recorded on 27 Dec 2026 at 09:04 AM'
      )
    ).toBe(true);

    // Employee linked to an inactive User -> employee skipped safely, active ADMIN/SUPER_ADMIN still notified
    notifications = [];
    const pInactiveUser = enqueuePunch({
      enrollmentId: '103',
      matchedEmployeeId: employeeInactiveUserId,
      punchTime: new Date('2026-12-27T03:40:00.000Z'),
    });
    const resInactiveUser = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pInactiveUser.id]
    );
    expect(resInactiveUser.processed).toBe(1);
    expect(notifications).toHaveLength(2);
    expect(notifications.map((n) => n.targetUserId).sort()).toEqual(
      [companyAAdmin1Id, companyASuperAdmin1Id].sort()
    );

    // Inactive employee (status: INACTIVE) & unmapped enrollment -> 0 notifications to anyone
    notifications = [];
    const pInactiveEmp = enqueuePunch({
      enrollmentId: '105',
      matchedEmployeeId: employeeInactiveId,
      punchTime: new Date('2026-12-27T03:45:00.000Z'),
    });
    const pUnmapped = enqueuePunch({
      enrollmentId: '999',
      matchedEmployeeId: null,
      punchTime: new Date('2026-12-27T03:50:00.000Z'),
    });
    const resExcluded = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pInactiveEmp.id, pUnmapped.id]
    );
    expect(resExcluded.ignored).toBe(1);
    expect(resExcluded.pending).toBe(1);
    expect(resExcluded.errors).toBe(0);
    expect(notifications).toHaveLength(0);
  });

  it('7. Enforces strict cross-company isolation for employee, ADMIN, and SUPER_ADMIN recipients', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Employee in Company A whose userId points to a User belonging to Company B
    const pCrossTenantUser = enqueuePunch({
      enrollmentId: '104',
      matchedEmployeeId: employeeCrossTenantUserId,
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
    });

    const res = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pCrossTenantUser.id]
    );

    expect(res.processed).toBe(1);
    expect(res.errors).toBe(0);

    // Company B users (employee, admin, super admin) and platform super admin receive ZERO notifications
    const notifiedIds = notifications.map((n) => n.targetUserId);
    expect(notifiedIds).not.toContain(companyBUserId);
    expect(notifiedIds).not.toContain(companyBAdminId);
    expect(notifiedIds).not.toContain(companyBSuperAdminId);
    expect(notifiedIds).not.toContain(platformSuperAdminOtherCompanyId);

    // Only Company A's active ADMIN and SUPER_ADMIN receive Company A notifications
    expect(notifications.every((n) => n.companyId === companyAId)).toBe(true);
    expect(notifiedIds.sort()).toEqual([companyAAdmin1Id, companyASuperAdmin1Id].sort());
    expect(warnSpy).toHaveBeenCalledWith(
      '[NotificationService] Non-fatal employee notification delivery failure.',
      expect.objectContaining({
        companyId: companyAId,
        targetUserId: companyBUserId,
        errorCode: 'TARGET_USER_TENANT_MISMATCH',
      })
    );
  });

  it('8. Formats recorded date and time accurately using the authoritative company timezone for both employee and admin messages', async () => {
    expect(
      formatBiometricNotificationMessage(new Date('2026-12-27T03:34:00.000Z'), 'Asia/Kolkata')
    ).toBe('Recorded on 27 Dec 2026 at 09:04 AM');

    expect(
      formatBiometricAdminNotificationMessage(
        'Aarav Sharma',
        new Date('2026-12-27T03:34:00.000Z'),
        'Asia/Kolkata'
      )
    ).toBe('Aarav Sharma — Recorded on 27 Dec 2026 at 09:04 AM');

    expect(
      formatBiometricNotificationMessage(new Date('2026-12-27T05:05:00.000Z'), 'America/New_York')
    ).toBe('Recorded on 27 Dec 2026 at 12:05 AM');

    expect(
      formatBiometricNotificationMessage(new Date('2026-12-27T12:00:00.000Z'), 'UTC')
    ).toBe('Recorded on 27 Dec 2026 at 12:00 PM');

    vi.setSystemTime(new Date('2026-12-27T16:00:00.000Z')); // 11:00 AM EST
    setupMockStore('America/New_York');
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T14:04:00.000Z'), // 09:04 AM EST
      inOutMode: 'CHECK_IN',
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p1.id]);
    expect(notifications).toHaveLength(3);
    expect(notifications.find((n) => n.targetUserId === activeUserId)!.message).toBe(
      'Recorded on 27 Dec 2026 at 09:04 AM'
    );
    expect(notifications.find((n) => n.targetUserId === companyAAdmin1Id)!.message).toBe(
      'Aarav Sharma — Recorded on 27 Dec 2026 at 09:04 AM'
    );
  });

  it('9. Duplicate or replayed punches do not create duplicate notifications for any recipient', async () => {
    const emitSpy = vi.spyOn(NotificationService, 'emitEmployeeNotificationSafely');
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
      inOutMode: 'CHECK_IN',
    });

    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p1.id]);
    expect(notifications).toHaveLength(3);
    expect(emitSpy).toHaveBeenCalledTimes(3);

    // Replay reconcileIngestedPunchesByIds with the same punch ID
    await PunchReconciliationService.reconcileIngestedPunchesByIds(companyAId, terminalId, [p1.id]);
    // Direct replay of reconcilePunch on already-PROCESSED punch
    await PunchReconciliationService.reconcilePunch(p1.id, undefined, {
      expectedCompanyId: companyAId,
      emitBiometricNotification: true,
    });
    // Reset RawPunchLog back to PENDING while AttendancePunchEvent is already linked
    p1.syncStatus = 'PENDING';
    await PunchReconciliationService.reconcilePunch(p1.id, undefined, {
      expectedCompanyId: companyAId,
      emitBiometricNotification: true,
    });

    expect(notifications).toHaveLength(3);
    expect(emitSpy).toHaveBeenCalledTimes(3);

    // Verify per-recipient DB dedupeKey idempotency even on direct repeated NotificationService call
    const replayRes = await NotificationService.emitEmployeeNotificationSafely({
      companyId: companyAId,
      targetUserId: companyAAdmin1Id,
      dedupeKey: `BIOMETRIC_ATTENDANCE:${events[0].id}:ADMIN:${companyAAdmin1Id}`,
      type: BIOMETRIC_CHECK_IN_NOTIFICATION_TYPE,
      severity: 'INFO',
      title: 'Check-in',
      message: 'Aarav Sharma — Recorded on 27 Dec 2026 at 09:04 AM',
      actionUrl: '/attendance',
    });
    expect(replayRes.delivered).toBe(true);
    expect(replayRes.created).toBe(false);
    expect(notifications).toHaveLength(3);
  });

  it('10. Two-minute debounced punches and BREAK_IN / BREAK_OUT events produce no notifications for any recipient', async () => {
    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'), // 09:04:00 AM IST
      inOutMode: 'CHECK_IN',
    });
    const p2DoubleTap = enqueuePunch({
      punchTime: new Date('2026-12-27T03:35:30.000Z'), // 09:05:30 AM IST (90s later -> debounced)
      inOutMode: 'CHECK_IN',
    });
    const pBreakOut = enqueuePunch({
      punchTime: new Date('2026-12-27T06:30:00.000Z'),
      inOutMode: 'BREAK_OUT',
    });
    const pBreakIn = enqueuePunch({
      punchTime: new Date('2026-12-27T07:15:00.000Z'),
      inOutMode: 'BREAK_IN',
    });

    const res = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p1.id, p2DoubleTap.id, pBreakOut.id, pBreakIn.id]
    );

    expect(res.processed).toBe(3);
    expect(res.ignored).toBe(1);
    expect(events).toHaveLength(1);
    // Only the 3 notifications from p1 (employee + ADMIN + SUPER_ADMIN); zero from debounce or breaks
    expect(notifications).toHaveLength(3);
    expect(notifications.every((n) => n.title === 'Check-in')).toBe(true);
  });

  it('11. Manual attendance, system auto-checkout, and historical/manual backfill reconciliation produce no biometric notifications', async () => {
    const emitSpy = vi.spyOn(NotificationService, 'emitEmployeeNotificationSafely');

    const adminActor: AuthUser = {
      id: companyASuperAdmin1Id,
      userId: companyASuperAdmin1Id,
      companyId: companyAId,
      email: 'admin@coreerp.test',
      fullName: 'Company Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    vi.spyOn(prisma.attendance, 'findUnique').mockResolvedValueOnce(null);
    vi.spyOn(prisma.attendance, 'create').mockResolvedValueOnce({
      id: 'att-manual-1',
      companyId: companyAId,
      employeeId,
      shiftId: dayShift.id,
      workDate: new Date('2026-12-27T00:00:00.000Z'),
      checkIn: new Date('2026-12-27T03:30:00.000Z'),
      checkOut: new Date('2026-12-27T11:30:00.000Z'),
      status: 'PRESENT',
      lateMinutes: 0,
      overtimeMinutes: 0,
      actualWorkedMinutes: 480,
      hasIncompletePunch: false,
      punchPairsCount: 1,
      source: 'MANUAL',
      notes: 'Manual HR entry',
      employee: {
        id: employeeId,
        employeeCode: 'EMP-001',
        fullName: 'Aarav Sharma',
        dailyWorkingHours: 8,
        department: null,
        designation: null,
      },
      shift: dayShift,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);

    await AttendanceService.createAttendance(adminActor, {
      employeeId,
      workDate: '2026-12-27',
      checkIn: '2026-12-27T03:30:00.000Z',
      checkOut: '2026-12-27T11:30:00.000Z',
      status: 'PRESENT',
      source: 'MANUAL',
    });

    const openAttId = 'att-auto-checkout-1';
    const openAttendanceRecord = {
      id: openAttId,
      companyId: companyAId,
      employeeId,
      shiftId: dayShift.id,
      workDate: new Date('2026-12-26T00:00:00.000Z'),
      checkIn: new Date('2026-12-26T03:30:00.000Z'),
      checkOut: null,
      status: 'PRESENT',
      lateMinutes: 0,
      overtimeMinutes: 0,
      actualWorkedMinutes: 0,
      hasIncompletePunch: true,
      punchPairsCount: 0,
      source: 'BIOMETRIC',
      notes: null,
      employee: {
        id: employeeId,
        employeeCode: 'EMP-001',
        fullName: 'Aarav Sharma',
        dailyWorkingHours: 8,
        shiftId: dayShift.id,
        shift: dayShift,
      },
      shift: dayShift,
    };

    attendances.push(openAttendanceRecord as any);
    vi.spyOn(prisma.attendance, 'findMany')
      .mockResolvedValueOnce([openAttendanceRecord] as any)
      .mockResolvedValue([] as any);
    vi.spyOn(prisma.attendance, 'updateMany').mockResolvedValueOnce({ count: 1 } as any);
    vi.spyOn((prisma as any).attendanceInterval, 'findMany').mockResolvedValueOnce([] as any);

    const autoRes = await AutoCheckoutService.runForCompanyDate(
      companyAId,
      '2026-12-26',
      { companyTimezone: 'Asia/Kolkata' }
    );
    expect(autoRes.autoCheckedOut).toBe(1);

    // Current-day manual backfill reconciliation
    const pBackfill = enqueuePunch({
      punchTime: new Date('2026-12-27T04:00:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    const pendingRes = await PunchReconciliationService.reconcilePendingPunches(
      companyAId,
      { terminalId, punchId: pBackfill.id, allowHistorical: false },
      { userId: companyASuperAdmin1Id, role: 'ADMIN' }
    );
    expect(pendingRes.processed).toBe(1);

    // Historical backfill reconciliation (authenticated SUPER_ADMIN)
    const superAdminActor = {
      id: companyASuperAdmin1Id,
      userId: companyASuperAdmin1Id,
      companyId: companyAId,
      role: 'SUPER_ADMIN' as const,
      email: 'superadmin@coreerp.test',
      fullName: 'Super Admin',
      tokenVersion: 1,
    };
    vi.spyOn(AuthService, 'getAuthenticatedActorProvenance').mockReturnValue({
      userId: companyASuperAdmin1Id,
      companyId: companyAId,
      role: 'SUPER_ADMIN',
      tokenVersion: 1,
      isActive: true,
      isPreview: false,
    } as any);

    const pHistorical = enqueuePunch({
      punchTime: new Date('2026-12-20T04:00:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    const histRes = await PunchReconciliationService.reconcilePendingPunches(
      companyAId,
      {
        terminalId,
        punchId: pHistorical.id,
        fromPunchTime: new Date('2026-12-20T00:00:00.000Z'),
        toPunchTime: new Date('2026-12-20T23:59:59.000Z'),
        allowHistorical: true,
      },
      superAdminActor as any
    );
    expect(histRes.processed).toBe(1);

    expect(emitSpy).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(0);
  });

  it('12. Notification and admin-lookup failures never affect attendance reconciliation and isolate per-recipient errors; transaction rollback never emits notifications', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Case A: First recipient's notification.create fails -> other recipients still get notified and reconciliation succeeds
    vi.spyOn(prisma.notification, 'create').mockRejectedValueOnce(
      new Error('Simulated single-recipient DB failure')
    );

    const p1 = enqueuePunch({
      punchTime: new Date('2026-12-27T03:34:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    const res1 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p1.id]
    );
    expect(res1.processed).toBe(1);
    expect(res1.errors).toBe(0);
    expect(p1.syncStatus).toBe('PROCESSED');
    expect(events).toHaveLength(1);
    // Employee write failed, ADMIN + SUPER_ADMIN still succeeded
    expect(notifications).toHaveLength(2);

    // Case B: prisma.user.findMany fails during admin lookup -> employee notification still succeeds and reconciliation succeeds
    notifications = [];
    vi.spyOn(prisma.user, 'findMany').mockRejectedValueOnce(
      new Error('Simulated admin user lookup outage')
    );

    const p2 = enqueuePunch({
      punchTime: new Date('2026-12-27T12:15:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    const res2 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p2.id]
    );
    expect(res2.processed).toBe(1);
    expect(res2.errors).toBe(0);
    expect(p2.syncStatus).toBe('PROCESSED');
    expect(notifications).toHaveLength(1);
    expect(notifications[0].targetUserId).toBe(activeUserId);

    // Case C: Transaction rollback -> zero notifications emitted to employee or admins
    const emitSpy = vi.spyOn(NotificationService, 'emitEmployeeNotificationSafely');
    emitSpy.mockClear();
    notifications = [];

    const p3 = enqueuePunch({
      punchTime: new Date('2026-12-27T12:45:00.000Z'),
      inOutMode: 'CHECK_IN',
    });
    vi.spyOn(prisma.rawPunchLog, 'update').mockRejectedValueOnce(
      new Error('Simulated transaction failure before commit')
    );

    const res3 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [p3.id]
    );
    expect(res3.errors).toBe(1);
    expect(emitSpy).not.toHaveBeenCalled();
    expect(notifications).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
  });

  it('13. Out-of-order resequencing preserves attendance pairing but suppresses misleading notifications for all recipients', async () => {
    const pLater = enqueuePunch({
      punchTime: new Date('2026-12-27T04:30:00.000Z'), // 10:00 AM IST
      inOutMode: 'CHECK_IN',
    });
    const res1 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pLater.id]
    );
    expect(res1.processed).toBe(1);
    expect(notifications).toHaveLength(3);

    // Late / out-of-order punch at 09:00 AM IST flips 10:00 AM from CHECK_IN -> CHECK_OUT
    const pEarlier = enqueuePunch({
      punchTime: new Date('2026-12-27T03:30:00.000Z'), // 09:00 AM IST
      inOutMode: 'CHECK_IN',
    });
    const res2 = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      companyAId,
      terminalId,
      [pEarlier.id]
    );

    expect(res2.processed).toBe(1);
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.rawPunchLogId === pEarlier.id)?.inOutMode).toBe('CHECK_IN');
    expect(events.find((e) => e.rawPunchLogId === pLater.id)?.inOutMode).toBe('CHECK_OUT');
    expect(attendances[0].punchPairsCount).toBe(1);
    expect(attendances[0].actualWorkedMinutes).toBe(60);

    // Zero additional notifications emitted to employee, ADMIN, or SUPER_ADMIN
    expect(notifications).toHaveLength(3);
  });
});
