import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import type { AuthUser, AppModule, AppAction, Role } from '../../src/shared/types.ts';
import { addCalendarDaysToDateStr, formatDateInTimezone } from '../../src/shared/timezone.ts';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'user-admin-1',
    userId: 'user-admin-1',
    companyId: COMPANY_A,
    email: 'ops@coreerp.test',
    fullName: 'Ops Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    isPreview: false,
    ...overrides,
  };
}

function makeAuthHeader(actor: AuthUser): string {
  const token = AuthService.generateSessionToken({
    userId: actor.userId,
    companyId: actor.companyId,
    email: actor.email,
    role: actor.role,
    tokenVersion: actor.tokenVersion,
  });
  return `Bearer ${token}`;
}

describe('Multi-Branch Option A & Online Employees Backend Tests', () => {
  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('Asia/Kolkata');
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_A,
      timezone: 'Asia/Kolkata',
    } as never);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Finding 1 & Finding 4: Unbounded live online presence + overnight shifts', () => {
    it('returns all >100 checked-in biometric employees without pagination truncation', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const todayIst = formatDateInTimezone(new Date(), 'Asia/Kolkata');
      const nowIso = new Date(Date.now() - 20 * 60_000);

      const attendanceRows = Array.from({ length: 135 }, (_, idx) => ({
        id: `att-${idx + 1}`,
        companyId: COMPANY_A,
        employeeId: `emp-${idx + 1}`,
        workDate: new Date(`${todayIst}T00:00:00.000Z`),
        checkIn: nowIso,
        checkOut: null,
        source: 'BIOMETRIC',
        updatedAt: nowIso,
        intervals: [],
        employee: {
          id: `emp-${idx + 1}`,
          employeeCode: `EMP-${String(idx + 1).padStart(3, '0')}`,
          fullName: `Employee ${idx + 1}`,
          photoUrl: null,
          phone: `+9198000${String(idx).padStart(5, '0')}`,
          branchId: 'br-hq',
          branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
          department: { name: 'Operations' },
          designation: { name: 'Technician' },
        },
      }));

      const findAttSpy = vi
        .spyOn(prisma.attendance, 'findMany')
        .mockResolvedValueOnce(attendanceRows as never);
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: 'br-hq',
          companyId: COMPANY_A,
          code: 'HQ',
          name: 'Head Office',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([] as never);

      const res = await request(app)
        .get('/api/attendance/online')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      expect(res.body.totalOnline).toBe(135);
      expect(res.body.items).toHaveLength(135);
      // Verify no take/limit truncation was injected on the attendance query
      const findArg = findAttSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(findArg.take).toBeUndefined();
    });

    it('includes yesterday open overnight biometric sessions and immediately excludes on CHECK_OUT', async () => {
      const admin = makeActor();
      const todayIst = formatDateInTimezone(new Date(), 'Asia/Kolkata');
      const yesterdayIst = addCalendarDaysToDateStr(todayIst, -1);
      const overnightCheckIn = new Date(Date.now() - 8 * 3600_000);

      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([
        {
          id: 'att-overnight',
          companyId: COMPANY_A,
          employeeId: 'emp-night',
          workDate: new Date(`${yesterdayIst}T00:00:00.000Z`),
          checkIn: overnightCheckIn,
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: overnightCheckIn,
          intervals: [{ id: 'iv-1', sequence: 1, checkIn: overnightCheckIn, checkOut: null }],
          employee: {
            id: 'emp-night',
            employeeCode: 'N-01',
            fullName: 'Ramesh Night Guard',
            photoUrl: null,
            phone: '+91 98450 99887',
            branchId: 'br-hq',
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
            department: { name: 'Security' },
            designation: { name: 'Supervisor' },
          },
        },
        {
          id: 'att-checked-out',
          companyId: COMPANY_A,
          employeeId: 'emp-out',
          workDate: new Date(`${yesterdayIst}T00:00:00.000Z`),
          checkIn: overnightCheckIn,
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: overnightCheckIn,
          intervals: [],
          employee: {
            id: 'emp-out',
            employeeCode: 'N-02',
            fullName: 'Suresh Already Out',
            photoUrl: null,
            phone: null,
            branchId: 'br-hq',
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
            department: { name: 'Security' },
            designation: { name: 'Guard' },
          },
        },
      ] as never);

      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([
        {
          id: 'raw-out',
          companyId: COMPANY_A,
          terminalId: 'term-1',
          matchedEmployeeId: 'emp-out',
          punchTime: new Date(overnightCheckIn.getTime() + 60_000),
          inOutMode: 'CHECK_OUT',
          syncStatus: 'PROCESSED',
          attendanceEvent: { inOutMode: 'CHECK_OUT' },
          terminal: {
            id: 'term-1',
            name: 'Main X2008',
            terminalModel: 'eSSL-X2008',
            branchId: 'br-hq',
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
          },
        },
      ] as never);
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValue([
        {
          id: 'br-hq',
          companyId: COMPANY_A,
          code: 'HQ',
          name: 'Head Office',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([] as never);

      const online = await AttendanceService.listOnlineBiometricEmployees(admin);
      expect(online.workDatesEvaluated).toEqual([yesterdayIst, todayIst]);
      expect(online.items).toHaveLength(1);
      expect(online.items[0].employeeId).toBe('emp-night');
      expect(online.items[0].workDate).toBe(yesterdayIst);
    });
  });

  describe('2. Finding 2: Timezone-aware YYYY-MM-DD biometric punch filtering', () => {
    it('expands bare YYYY-MM-DD startDate/endDate to full company-timezone UTC bounds in GET /api/biometric/punches', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const listSpy = vi
        .spyOn(PunchReconciliationService, 'listPunches')
        .mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 50 });

      const res = await request(app)
        .get('/api/biometric/punches?startDate=2026-12-27&endDate=2026-12-27')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      expect(listSpy).toHaveBeenCalledTimes(1);
      const filtersArg = listSpy.mock.calls[0]?.[1];
      // Asia/Kolkata (+05:30) 2026-12-27T00:00:00.000+05:30 .. 23:59:59.999+05:30
      expect(filtersArg.startDate).toBe('2026-12-26T18:30:00.000Z');
      expect(filtersArg.endDate).toBe('2026-12-27T18:29:59.999Z');
    });

    it('defaults bare YYYY-MM-DD bounds to full UTC day boundaries inside PunchReconciliationService.listPunches', async () => {
      const findManySpy = vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.rawPunchLog, 'count').mockResolvedValueOnce(0);

      await PunchReconciliationService.listPunches(COMPANY_A, {
        startDate: '2026-12-27',
        endDate: '2026-12-27',
      });

      const whereArg = (findManySpy.mock.calls[0]?.[0] as { where: { punchTime: { gte: Date; lte: Date } } }).where;
      expect(whereArg.punchTime.gte.toISOString()).toBe('2026-12-27T00:00:00.000Z');
      expect(whereArg.punchTime.lte.toISOString()).toBe('2026-12-27T23:59:59.999Z');
    });
  });

  describe('3. Finding 3: Cross-module RBAC isolation & EMPLOYEE fail-closed protection', () => {
    it('allows ADMIN with ATTENDANCE:VIEW=true & BIOMETRIC:VIEW=false on /api/attendance/online and /api/branches while blocking /api/biometric/multi-branch/summary', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_companyId: string, _role: Role, module: AppModule, action: AppAction) => {
          if (module === 'ATTENDANCE' && action === 'VIEW') return true;
          if (module === 'BIOMETRIC') return false;
          if (module === 'EMPLOYEE') return false;
          return false;
        }
      );

      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-26', '2026-12-27'],
        totalOnline: 0,
        items: [],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([] as never);

      const onlineRes = await request(app)
        .get('/api/attendance/online')
        .set('Authorization', makeAuthHeader(admin));
      expect(onlineRes.status).toBe(200);

      const branchesRes = await request(app)
        .get('/api/branches')
        .set('Authorization', makeAuthHeader(admin));
      expect(branchesRes.status).toBe(200);

      const multiBranchRes = await request(app)
        .get('/api/biometric/multi-branch/summary')
        .set('Authorization', makeAuthHeader(admin));
      expect(multiBranchRes.status).toBe(403);
      expect(multiBranchRes.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    });

    it('rejects EMPLOYEE role on /api/attendance/online, /api/branches, and /api/biometric/multi-branch/summary with 403', async () => {
      const emp = makeActor({ role: 'EMPLOYEE', id: 'user-emp-1', userId: 'user-emp-1' });
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(emp);
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_companyId: string, _role: Role, module: AppModule, action: AppAction) => {
          // Even if EMPLOYEE has ATTENDANCE:VIEW for self-attendance, listOnline enforces role !== EMPLOYEE
          if (module === 'ATTENDANCE' && action === 'VIEW') return true;
          return false;
        }
      );

      const onlineRes = await request(app)
        .get('/api/attendance/online')
        .set('Authorization', makeAuthHeader(emp));
      expect(onlineRes.status).toBe(403);

      const branchesRes = await request(app)
        .get('/api/branches')
        .set('Authorization', makeAuthHeader(emp));
      expect(branchesRes.status).toBe(403);

      const multiBranchRes = await request(app)
        .get('/api/biometric/multi-branch/summary')
        .set('Authorization', makeAuthHeader(emp));
      expect(multiBranchRes.status).toBe(403);
    });
  });

  describe('4. Finding 7 (Option A): Tenant-isolated Branch & Terminal APIs + ESSL X2008 Compatibility', () => {
    it('creates a company branch and rejects cross-company branchId during biometric device registration', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      vi.spyOn(prisma.branch, 'findUnique').mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          branch: {
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
            create: vi.fn().mockResolvedValue({
              id: 'br-new-1',
              companyId: COMPANY_A,
              code: 'HYD-01',
              name: 'Hyderabad Tech Hub',
              city: 'Hyderabad',
              timezone: 'Asia/Kolkata',
              address: null,
              isHeadquarters: false,
              isActive: true,
              createdAt: new Date('2026-12-27T08:00:00.000Z'),
            }),
          },
        })
      );

      const createBranchRes = await request(app)
        .post('/api/branches')
        .set('Authorization', makeAuthHeader(admin))
        .send({ code: 'hyd-01', name: 'Hyderabad Tech Hub', city: 'Hyderabad' });

      expect(createBranchRes.status).toBe(201);
      expect(createBranchRes.body.code).toBe('HYD-01');
      expect(createBranchRes.body.companyId).toBe(COMPANY_A);

      // Attempt registering a device referencing a branch belonging to COMPANY_B -> 400
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce(null);
      vi.spyOn(prisma.branch, 'findUnique').mockResolvedValueOnce({
        id: 'br-company-b',
        companyId: COMPANY_B,
        code: 'OTH',
        name: 'Other Tenant Branch',
      } as never);

      const badDeviceRes = await request(app)
        .post('/api/biometric/devices')
        .set('Authorization', makeAuthHeader(admin))
        .send({
          name: 'Cross Tenant Probe',
          deviceSerialNumber: 'SN-CROSS-1',
          branchId: 'br-company-b',
          protocol: 'HIKVISION_ISAPI',
        });

      expect(badDeviceRes.status).toBe(400);
      expect(badDeviceRes.body.error.message).toMatch(/another company|invalid/i);
    });

    it('preserves 100% ESSL X2008 backward compatibility when registering terminal without branchId/manufacturer/protocol', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce(null);
      const createTermSpy = vi.spyOn(prisma.biometricTerminal, 'create').mockResolvedValueOnce({
        id: 'term-essl-1',
        companyId: COMPANY_A,
        branchId: null,
        branch: null,
        deviceSerialNumber: 'NFZ8252800275',
        name: 'Main Gate X2008',
        manufacturer: null,
        terminalModel: 'ESSL-X2008',
        protocol: null,
        ipAddress: '192.168.1.201',
        port: 4370,
        location: 'Ground Floor Lobby',
        apiKeyPrefix: 'bio_live_xxx',
        status: 'OFFLINE',
        lastHeartbeatAt: null,
        lastSyncAt: null,
        firmwareVersion: null,
        registeredByUserId: admin.userId,
        registeredByUser: { fullName: admin.fullName },
        isActive: true,
        notes: null,
        createdAt: new Date('2026-12-27T08:00:00.000Z'),
        updatedAt: new Date('2026-12-27T08:00:00.000Z'),
      } as never);

      const res = await request(app)
        .post('/api/biometric/devices')
        .set('Authorization', makeAuthHeader(admin))
        .send({
          name: 'Main Gate X2008',
          deviceSerialNumber: 'NFZ8252800275',
          terminalModel: 'ESSL-X2008',
          ipAddress: '192.168.1.201',
          port: 4370,
          location: 'Ground Floor Lobby',
        });

      expect(res.status).toBe(201);
      expect(res.body.apiKey).toMatch(/^bio_live_/);
      expect(res.body.terminal.location).toBe('Ground Floor Lobby');
      expect(res.body.terminal.branchId).toBeNull();
      expect(createTermSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            branchId: null,
            manufacturer: null,
            protocol: null,
            location: 'Ground Floor Lobby',
          }),
        })
      );
    });

    it('computes multi-branch summary using real persisted branches, avoids fake vendor labels, and keeps live online presence independent of historical reportDate', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: 'br-1',
          companyId: COMPANY_A,
          code: 'BLR-HQ',
          name: 'Bengaluru HQ',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: 'term-legacy',
          companyId: COMPANY_A,
          branchId: null,
          branch: null,
          deviceSerialNumber: 'LEGACY-01',
          name: 'Legacy Terminal',
          manufacturer: null,
          terminalModel: 'eSSL-X2008',
          protocol: null,
          ipAddress: '192.168.1.201',
          port: 4370,
          location: 'Lobby',
          apiKeyPrefix: 'bio_live_leg',
          status: 'ONLINE',
          lastHeartbeatAt: new Date(),
          lastSyncAt: new Date(),
          firmwareVersion: null,
          registeredByUserId: admin.userId,
          registeredByUser: { fullName: admin.fullName },
          isActive: true,
          notes: null,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          updatedAt: new Date('2026-12-27T08:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        { id: 'emp-1', branchId: 'br-1' },
      ] as never);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([
        { employeeId: 'emp-1', checkIn: new Date('2026-12-20T04:00:00.000Z'), checkOut: new Date('2026-12-20T12:00:00.000Z') },
      ] as never);
      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-26', '2026-12-27'],
        totalOnline: 1,
        items: [
          {
            employeeId: 'emp-1',
            companyId: COMPANY_A,
            employeeCode: 'E01',
            fullName: 'Active Live Staff',
            photoUrl: null,
            phone: null,
            departmentName: null,
            designationName: null,
            branchId: 'br-1',
            branchName: 'Bengaluru HQ',
            deviceId: 'term-legacy',
            deviceName: 'Legacy Terminal',
            deviceModel: 'eSSL-X2008',
            workDate: '2026-12-27',
            checkInTime: '2026-12-27T03:30:00.000Z',
            lastPunchTime: '2026-12-27T03:30:00.000Z',
            source: 'BIOMETRIC',
            sourceOrigin: 'LIVE_API',
          },
        ],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });

      const res = await request(app)
        .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      expect(res.body.reportDate).toBe('2026-12-20');
      expect(res.body.onlineEmployees).toHaveLength(1);
      // Unassigned legacy terminal does NOT invent fake manufacturer names or protocols
      expect(res.body.devices[0].branchId).toBe('UNASSIGNED');
      expect(res.body.devices[0].manufacturer).toBeNull();
      expect(res.body.devices[0].protocol).toBeNull();
      expect(res.body.devices[0].deviceCode).toBeNull();
      const blrReport = res.body.attendanceReports.find((r: any) => r.branchId === 'br-1');
      expect(blrReport.currentlyOnlineCount).toBe(1);
      expect(blrReport.checkedInTodayCount).toBe(1);
      expect(blrReport.checkedOutCount).toBe(1);
    });
  });

  describe('3. Phase 2 Audit Regression Tests (Issues #3, #4, #5, #6, #7, #8, #10)', () => {
    it('Issue #3: fails closed (no silent UTC fallback) when company timezone cannot be resolved', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: COMPANY_A,
        timezone: null,
      } as never);

      const onlineRes = await request(app)
        .get('/api/attendance/online')
        .set('Authorization', makeAuthHeader(admin));
      expect(onlineRes.status).toBe(422);
      expect(onlineRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_MISSING');

      const summaryRes = await request(app)
        .get('/api/biometric/multi-branch/summary')
        .set('Authorization', makeAuthHeader(admin));
      expect(summaryRes.status).toBe(422);
      expect(summaryRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_MISSING');

      const branchRes = await request(app)
        .post('/api/branches')
        .set('Authorization', makeAuthHeader(admin))
        .send({ code: 'PNQ-01', name: 'Pune Office' });
      expect(branchRes.status).toBe(422);
      expect(branchRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_MISSING');
    });

    it('Issue #4 & #5: avoids cross-branch double-counting and computes policy-aware lateCount while preserving Attendance.lateMinutes = 0', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // Attendance.calculateLateMinutes policy invariant remains untouched (= 0)
      expect(
        AttendanceService.calculateLateMinutes(
          new Date('2026-12-20T04:00:00.000Z'),
          '2026-12-20',
          { startTime: '09:00', graceMinutes: 15 },
          'Asia/Kolkata'
        )
      ).toBe(0);

      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: 'br-a',
          companyId: COMPANY_A,
          code: 'BR-A',
          name: 'Branch A',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
        {
          id: 'br-b',
          companyId: COMPANY_A,
          code: 'BR-B',
          name: 'Branch B',
          city: 'Mumbai',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: false,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);

      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: 'term-b',
          companyId: COMPANY_A,
          branchId: 'br-b',
          branch: { id: 'br-b', code: 'BR-B', name: 'Branch B' },
          deviceSerialNumber: 'SN-B-01',
          name: 'Mumbai Gate',
          manufacturer: 'ZKTeco',
          terminalModel: 'SpeedFace',
          protocol: 'ZKTECO_ADMS_HTTP',
          ipAddress: '192.168.2.10',
          port: 4370,
          location: 'Gate',
          apiKeyPrefix: 'bio_live_b',
          status: 'ONLINE',
          lastHeartbeatAt: new Date(),
          lastSyncAt: new Date(),
          firmwareVersion: null,
          registeredByUserId: admin.userId,
          registeredByUser: { fullName: admin.fullName },
          isActive: true,
          notes: null,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          updatedAt: new Date('2026-12-20T05:00:00.000Z'),
        },
      ] as never);

      const morningShift = {
        id: 'shift-1',
        code: 'GEN',
        name: 'General',
        startTime: '09:00',
        endTime: '18:00',
        isOvernight: false,
        graceMinutes: 15,
      };

      // Employee assigned to Branch A, checked in at 09:25 IST (03:55 UTC) on Branch B terminal -> late & belongs to Branch B only
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        {
          id: 'emp-cross',
          branchId: 'br-a',
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 4,
          shiftId: 'shift-1',
          shift: morningShift,
        },
      ] as never);

      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([
        {
          employeeId: 'emp-cross',
          status: 'PRESENT',
          checkIn: new Date('2026-12-20T03:55:00.000Z'), // 09:25 IST (> 09:15 grace)
          checkOut: new Date('2026-12-20T12:30:00.000Z'),
          shiftId: 'shift-1',
          shift: morningShift,
        },
      ] as never);

      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([
        {
          id: 'p-in',
          terminalId: 'term-b',
          matchedEmployeeId: 'emp-cross',
          userEnrollmentId: '101',
          punchTime: new Date('2026-12-20T03:55:00.000Z'),
          inOutMode: 'CHECK_IN',
          verifyType: 'FINGERPRINT',
          syncStatus: 'PROCESSED',
          idempotencyKey: 'k-in',
          terminal: { id: 'term-b', name: 'Mumbai Gate', branchId: 'br-b' },
          matchedEmployee: { id: 'emp-cross', employeeCode: 'E01', fullName: 'Cross Staff', branchId: 'br-a' },
          attendanceEvent: { inOutMode: 'CHECK_IN' },
        },
      ] as never);

      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-26', '2026-12-27'],
        totalOnline: 0,
        items: [],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });

      const res = await request(app)
        .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      const repA = res.body.attendanceReports.find((r: any) => r.branchId === 'br-a');
      const repB = res.body.attendanceReports.find((r: any) => r.branchId === 'br-b');
      // Unique employee is NOT double-counted across Branch A and Branch B
      expect(repA.checkedInTodayCount + repB.checkedInTodayCount).toBe(1);
      expect(repA.checkedOutCount + repB.checkedOutCount).toBe(1);
      expect(repB.checkedInTodayCount).toBe(1);
      expect(repB.lateCount).toBe(1);
      expect(repA.checkedInTodayCount).toBe(0);
      expect(repA.lateCount).toBe(0);
    });

    it('Issue #6: persists and returns Device Code (deviceCode) on terminal create and update without modifying deviceSerialNumber', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      let telemetryJson = '{}';
      vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async () => ({
        value: telemetryJson,
      })) as any);
      vi.spyOn(prisma.companySetting, 'upsert').mockImplementation((async (args: any) => {
        telemetryJson = args.update.value;
        return { value: telemetryJson };
      }) as any);

      vi.spyOn(prisma.biometricTerminal, 'findUnique')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: 'term-devcode-1',
          companyId: COMPANY_A,
          deviceSerialNumber: 'ORIG-SN-999',
          name: 'Hyd Terminal',
          branchId: null,
        } as any);

      vi.spyOn(prisma.biometricTerminal, 'create').mockResolvedValueOnce({
        id: 'term-devcode-1',
        companyId: COMPANY_A,
        branchId: null,
        branch: null,
        deviceSerialNumber: 'ORIG-SN-999',
        name: 'Hyd Terminal',
        manufacturer: 'Hikvision',
        terminalModel: 'DS-K1T671M',
        protocol: 'HIKVISION_ISAPI',
        ipAddress: '192.168.1.55',
        port: 80,
        location: null,
        apiKeyPrefix: 'bio_live_111',
        status: 'OFFLINE',
        lastHeartbeatAt: null,
        lastSyncAt: null,
        firmwareVersion: null,
        registeredByUserId: admin.userId,
        registeredByUser: { fullName: admin.fullName },
        isActive: true,
        notes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      vi.spyOn(prisma.biometricTerminal, 'update').mockResolvedValueOnce({
        id: 'term-devcode-1',
        companyId: COMPANY_A,
        branchId: null,
        branch: null,
        deviceSerialNumber: 'ORIG-SN-999',
        name: 'Hyd Terminal',
        manufacturer: 'Hikvision',
        terminalModel: 'DS-K1T671M',
        protocol: 'HIKVISION_ISAPI',
        ipAddress: '192.168.1.55',
        port: 80,
        location: null,
        apiKeyPrefix: 'bio_live_111',
        status: 'OFFLINE',
        lastHeartbeatAt: null,
        lastSyncAt: null,
        firmwareVersion: null,
        registeredByUserId: admin.userId,
        registeredByUser: { fullName: admin.fullName },
        isActive: true,
        notes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);

      const createRes = await request(app)
        .post('/api/biometric/devices')
        .set('Authorization', makeAuthHeader(admin))
        .send({
          deviceCode: 'dev-hyd-01',
          deviceSerialNumber: 'ORIG-SN-999',
          name: 'Hyd Terminal',
          manufacturer: 'Hikvision',
          terminalModel: 'DS-K1T671M',
          protocol: 'HIKVISION_ISAPI',
          ipAddress: '192.168.1.55',
          port: 80,
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.terminal.deviceCode).toBe('DEV-HYD-01');
      expect(createRes.body.terminal.deviceSerialNumber).toBe('ORIG-SN-999');

      const updateRes = await request(app)
        .patch('/api/biometric/devices/term-devcode-1')
        .set('Authorization', makeAuthHeader(admin))
        .send({ deviceCode: 'DEV-HYD-02' });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.deviceCode).toBe('DEV-HYD-02');
      expect(updateRes.body.deviceSerialNumber).toBe('ORIG-SN-999');
    });

    it('Issue #7 & #10: loads >500 punches without truncation, excludes deactivated devices from active bridge state, and returns only real persisted audit logs', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: 'term-deactivated',
          companyId: COMPANY_A,
          branchId: null,
          branch: null,
          deviceSerialNumber: 'OLD-SN-01',
          name: 'Decommissioned Reader',
          manufacturer: null,
          terminalModel: 'eSSL-X2008',
          protocol: null,
          ipAddress: '192.168.1.99',
          port: 4370,
          location: null,
          apiKeyPrefix: 'bio_live_old',
          status: 'DEACTIVATED',
          lastHeartbeatAt: null,
          lastSyncAt: null,
          firmwareVersion: null,
          registeredByUserId: admin.userId,
          registeredByUser: { fullName: admin.fullName },
          isActive: false,
          notes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as never);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValueOnce({
        value: JSON.stringify({
          'term-deactivated': { lastConnectionError: 'Stale pre-deactivation timeout' },
        }),
      } as never);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([] as never);

      const punches520 = Array.from({ length: 520 }, (_, i) => ({
        id: `p-${i}`,
        terminalId: 'term-deactivated',
        matchedEmployeeId: null,
        userEnrollmentId: String(i + 1),
        punchTime: new Date('2026-12-20T05:00:00.000Z'),
        inOutMode: 'CHECK_IN',
        verifyType: 'FINGERPRINT',
        syncStatus: 'PROCESSED',
        idempotencyKey: `ik-${i}`,
        terminal: { id: 'term-deactivated', name: 'Decommissioned Reader', branchId: null },
        matchedEmployee: null,
        attendanceEvent: null,
      }));
      const rawPunchSpy = vi
        .spyOn(prisma.rawPunchLog, 'findMany')
        .mockResolvedValueOnce(punches520 as never);
      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-26', '2026-12-27'],
        totalOnline: 0,
        items: [],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });

      const res = await request(app)
        .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      // Issue #7: No take: 500 DB cap; inline punchHistory capped at latest 200 with full punchHistoryTotal
      const rawArg = rawPunchSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(rawArg.take).toBeUndefined();
      expect(res.body.punchHistory).toHaveLength(200);
      expect(res.body.punchHistoryTotal).toBe(520);
      // Issue #10: Deactivated device does NOT pollute bridgeAgents or synthesize fake syncLogs
      expect(res.body.bridgeAgents).toEqual([]);
      expect(res.body.syncLogs).toEqual([]);
      expect(res.body.devices[0].manufacturer).toBeNull();
      expect(res.body.devices[0].protocol).toBeNull();
    });

    it('Issue #8: excludes stale previous-day open attendance records (non-overnight shift or missed auto-checkout >14h) from Online Employees', async () => {
      const admin = makeActor();
      const todayIst = formatDateInTimezone(new Date(), 'Asia/Kolkata');
      const yesterdayIst = addCalendarDaysToDateStr(todayIst, -1);

      const staleDayCheckIn = new Date(Date.now() - 20 * 3600_000);
      const recentOvernightCheckIn = new Date(Date.now() - 6 * 3600_000);

      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([
        {
          id: 'att-stale-dayshift',
          companyId: COMPANY_A,
          employeeId: 'emp-stale-day',
          workDate: new Date(`${yesterdayIst}T00:00:00.000Z`),
          checkIn: recentOvernightCheckIn,
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: recentOvernightCheckIn,
          shift: { id: 's-day', code: 'DAY', name: 'Day Shift', startTime: '09:00', endTime: '18:00', isOvernight: false, graceMinutes: 15 },
          intervals: [],
          employee: {
            id: 'emp-stale-day',
            employeeCode: 'D-01',
            fullName: 'Day Shift Missed Checkout',
            photoUrl: null,
            phone: null,
            branchId: 'br-hq',
            shiftId: 's-day',
            shift: { id: 's-day', code: 'DAY', name: 'Day Shift', startTime: '09:00', endTime: '18:00', isOvernight: false, graceMinutes: 15 },
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
            department: { name: 'Ops' },
            designation: { name: 'Staff' },
          },
        },
        {
          id: 'att-stale-old-shiftless',
          companyId: COMPANY_A,
          employeeId: 'emp-stale-20h',
          workDate: new Date(`${yesterdayIst}T00:00:00.000Z`),
          checkIn: staleDayCheckIn,
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: staleDayCheckIn,
          intervals: [],
          employee: {
            id: 'emp-stale-20h',
            employeeCode: 'D-02',
            fullName: 'Old Shiftless Unclosed',
            photoUrl: null,
            phone: null,
            branchId: 'br-hq',
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
            department: { name: 'Ops' },
            designation: { name: 'Staff' },
          },
        },
        {
          id: 'att-valid-night',
          companyId: COMPANY_A,
          employeeId: 'emp-valid-night',
          workDate: new Date(`${yesterdayIst}T00:00:00.000Z`),
          checkIn: recentOvernightCheckIn,
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: recentOvernightCheckIn,
          shift: { id: 's-night', code: 'NGT', name: 'Night Shift', startTime: '22:00', endTime: '06:00', isOvernight: true, graceMinutes: 15 },
          intervals: [],
          employee: {
            id: 'emp-valid-night',
            employeeCode: 'N-99',
            fullName: 'Active Night Engineer',
            photoUrl: null,
            phone: null,
            branchId: 'br-hq',
            shiftId: 's-night',
            shift: { id: 's-night', code: 'NGT', name: 'Night Shift', startTime: '22:00', endTime: '06:00', isOvernight: true, graceMinutes: 15 },
            branch: { id: 'br-hq', code: 'HQ', name: 'Head Office' },
            department: { name: 'Support' },
            designation: { name: 'Engineer' },
          },
        },
      ] as never);

      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([] as never);
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValue([
        {
          id: 'br-hq',
          companyId: COMPANY_A,
          code: 'HQ',
          name: 'Head Office',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue([] as never);

      const online = await AttendanceService.listOnlineBiometricEmployees(admin);
      expect(online.items.map((e) => e.employeeId)).toEqual(['emp-valid-night']);
    });

    it('Correction #1: GET /api/biometric/punches propagates strict company timezone errors without silent UTC fallback', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // Missing company timezone -> HTTP 422 BIOMETRIC_TIMEZONE_MISSING
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: null } as never);
      const missingRes = await request(app)
        .get('/api/biometric/punches?startDate=2026-12-20&endDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));
      expect(missingRes.status).toBe(422);
      expect(missingRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_MISSING');

      // Invalid company timezone -> HTTP 422 BIOMETRIC_TIMEZONE_INVALID
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({
        timezone: 'Invalid/Zone_Name',
      } as never);
      const invalidRes = await request(app)
        .get('/api/biometric/punches?startDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));
      expect(invalidRes.status).toBe(422);
      expect(invalidRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_INVALID');

      // DB lookup error -> HTTP 503 BIOMETRIC_TIMEZONE_LOOKUP_FAILED
      vi.spyOn(prisma.company, 'findUnique').mockRejectedValueOnce(new Error('DB connection lost'));
      const lookupFailRes = await request(app)
        .get('/api/biometric/punches?endDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));
      expect(lookupFailRes.status).toBe(503);
      expect(lookupFailRes.body.error.code).toBe('BIOMETRIC_TIMEZONE_LOOKUP_FAILED');
    });

    it('Correction #3: caps inline summary.punchHistory to latest 200 punches descending with punchHistoryTotal while aggregating all 260 employees', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const BRANCH_UUID = '11111111-1111-4111-8111-111111111101';
      vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([
        {
          id: BRANCH_UUID,
          companyId: COMPANY_A,
          code: 'HQ',
          name: 'Main HQ',
          city: 'Bengaluru',
          timezone: 'Asia/Kolkata',
          address: null,
          isHeadquarters: true,
          isActive: true,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
        },
      ] as never);
      vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([
        {
          id: 'term-hq-1',
          companyId: COMPANY_A,
          branchId: BRANCH_UUID,
          branch: { id: BRANCH_UUID, code: 'HQ', name: 'Main HQ' },
          deviceSerialNumber: 'SN-HQ-1',
          name: 'HQ Gate',
          manufacturer: 'eSSL',
          terminalModel: 'eSSL-X2008',
          protocol: 'ZKTECO_TCP_4370',
          ipAddress: '192.168.1.201',
          port: 4370,
          location: 'Main HQ',
          apiKeyPrefix: 'bio_live_hq',
          status: 'ONLINE',
          lastHeartbeatAt: new Date(),
          lastSyncAt: new Date(),
          firmwareVersion: null,
          registeredByUserId: admin.userId,
          registeredByUser: { fullName: admin.fullName },
          isActive: true,
          notes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as never);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([] as never);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([] as never);

      // 260 distinct employees punching 1 minute apart; returned unsorted to verify deterministic desc sorting
      const baseMs = new Date('2026-12-20T03:00:00.000Z').getTime();
      const punches260 = Array.from({ length: 260 }, (_, idx) => ({
        id: `punch-${idx}`,
        terminalId: 'term-hq-1',
        matchedEmployeeId: `emp-${idx}`,
        userEnrollmentId: String(idx + 1),
        punchTime: new Date(baseMs + idx * 60_000),
        inOutMode: 'CHECK_IN',
        verifyType: 'FINGERPRINT',
        syncStatus: 'PROCESSED',
        idempotencyKey: `ik-260-${idx}`,
        terminal: { id: 'term-hq-1', name: 'HQ Gate', branchId: BRANCH_UUID },
        matchedEmployee: {
          id: `emp-${idx}`,
          employeeCode: `E-${idx}`,
          fullName: `Employee ${idx}`,
          branchId: BRANCH_UUID,
        },
        attendanceEvent: { inOutMode: 'CHECK_IN' },
      }));

      vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce(punches260 as never);
      vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
        companyId: COMPANY_A,
        timezone: 'Asia/Kolkata',
        workDatesEvaluated: ['2026-12-19', '2026-12-20'],
        totalOnline: 0,
        items: [],
        branches: [],
        loadedAtIso: new Date().toISOString(),
      });

      const res = await request(app)
        .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
        .set('Authorization', makeAuthHeader(admin));

      expect(res.status).toBe(200);
      expect(res.body.punchHistory).toHaveLength(200);
      expect(res.body.punchHistoryTotal).toBe(260);
      // Newest punch (idx 259) is first; oldest included (idx 60) is last
      expect(res.body.punchHistory[0].id).toBe('punch-259');
      expect(res.body.punchHistory[199].id).toBe('punch-60');
      // Full server-side aggregation preserves all 260 checked-in employees
      const hqReport = res.body.attendanceReports.find((r: any) => r.branchId === BRANCH_UUID);
      expect(hqReport.checkedInTodayCount).toBe(260);
    });

    it('Correction #4: rejects malformed branchId UUIDs with HTTP 400 INVALID_BRANCH_ID before Prisma queries in BranchService.updateBranch and BiometricService register/updateTerminal', async () => {
      const admin = makeActor();
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(admin);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const branchFindSpy = vi.spyOn(prisma.branch, 'findUnique');

      // 1. PATCH /api/branches/:id with malformed UUID
      const badBranchUpdate = await request(app)
        .patch('/api/branches/not-a-valid-uuid')
        .set('Authorization', makeAuthHeader(admin))
        .send({ name: 'Renamed Branch' });
      expect(badBranchUpdate.status).toBe(400);
      expect(badBranchUpdate.body.error.code).toBe('INVALID_BRANCH_ID');
      expect(branchFindSpy).not.toHaveBeenCalled();

      // 2. POST /api/biometric/devices with malformed branchId
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce(null);
      const badTermCreate = await request(app)
        .post('/api/biometric/devices')
        .set('Authorization', makeAuthHeader(admin))
        .send({
          deviceSerialNumber: 'SN-UUID-CHECK-1',
          name: 'Gate Terminal',
          branchId: 'invalid-branch-id',
        });
      expect(badTermCreate.status).toBe(400);
      expect(badTermCreate.body.error.code).toBe('INVALID_BRANCH_ID');
      expect(branchFindSpy).not.toHaveBeenCalled();

      // 3. PATCH /api/biometric/devices/:id with malformed branchId
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce({
        id: 'term-existing-1',
        companyId: COMPANY_A,
        deviceSerialNumber: 'SN-UUID-CHECK-2',
        name: 'Existing Terminal',
        branchId: null,
      } as never);
      const badTermUpdate = await request(app)
        .patch('/api/biometric/devices/term-existing-1')
        .set('Authorization', makeAuthHeader(admin))
        .send({ branchId: 'malformed-uuid-123' });
      expect(badTermUpdate.status).toBe(400);
      expect(badTermUpdate.body.error.code).toBe('INVALID_BRANCH_ID');
      expect(branchFindSpy).not.toHaveBeenCalled();

      // 4. Valid canonical UUID from another tenant is rejected cleanly (tenant isolation)
      const OTHER_TENANT_BRANCH = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      vi.spyOn(prisma.biometricTerminal, 'findUnique').mockResolvedValueOnce({
        id: 'term-existing-1',
        companyId: COMPANY_A,
        deviceSerialNumber: 'SN-UUID-CHECK-2',
        name: 'Existing Terminal',
        branchId: null,
      } as never);
      branchFindSpy.mockResolvedValueOnce({
        id: OTHER_TENANT_BRANCH,
        companyId: COMPANY_B,
      } as never);
      const crossTenantTermUpdate = await request(app)
        .patch('/api/biometric/devices/term-existing-1')
        .set('Authorization', makeAuthHeader(admin))
        .send({ branchId: OTHER_TENANT_BRANCH });
      expect(crossTenantTermUpdate.status).toBe(400);
      expect(crossTenantTermUpdate.body.error.code).toBe('INVALID_BRANCH_ID');
    });
  });
});

