import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { BranchService } from '../../src/server/services/branch.service.js';
import { normalizeReconciliationActor } from '../../src/server/services/biometric-safety.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TERM_A = '33333333-3333-4333-8333-333333333331';
const TERM_B = '33333333-3333-4333-8333-333333333332';
const EMP_A = '44444444-4444-4444-8444-444444444441';
const EMP_B = '44444444-4444-4444-8444-444444444442';
const EMP_UNASSIGNED = '44444444-4444-4444-8444-444444444443';
const USER_SUPER = '55555555-5555-4555-8555-555555555551';
const USER_BRANCH_ADMIN_A = '55555555-5555-4555-8555-555555555552';
const USER_BRANCH_ADMIN_B = '55555555-5555-4555-8555-555555555553';
const PUNCH_A_ON_TERM_A = '66666666-6666-4666-8666-666666666661';
const PUNCH_B_ON_TERM_B = '66666666-6666-4666-8666-666666666662';
const PUNCH_UNMAPPED_B_ON_TERM_A = '66666666-6666-4666-8666-666666666663';
const PUNCH_VISITING_A_ON_TERM_B = '66666666-6666-4666-8666-666666666664';

const FIXED_NOW_UTC = new Date('2026-12-20T04:00:00.000Z'); // 2026-12-20 09:30 IST

describe('CoreERP Stage 2.0A — Punch Reconciliation & PII Security', () => {
  const app = createApp();

  async function mintSessionActor(params: {
    id: string;
    role: AuthUser['role'];
    email: string;
    fullName: string;
    assignedBranches?: Array<{ id: string; isPrimary?: boolean }>;
  }): Promise<AuthUser> {
    const userSpy = vi.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce({
      id: params.id,
      companyId: COMPANY_A,
      role: params.role,
      fullName: params.fullName,
      email: params.email,
      isActive: true,
      tokenVersion: 1,
      lastLoginAt: FIXED_NOW_UTC,
    } as never);

    const branchAccessSpy = vi.spyOn(prisma.userBranchAccess, 'findMany').mockResolvedValueOnce(
      (params.assignedBranches ?? []).map((b, idx) => ({
        branchId: b.id,
        companyId: COMPANY_A,
        isPrimary: b.isPrimary ?? idx === 0,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        branch: { id: b.id, companyId: COMPANY_A, isActive: true },
      })) as never
    );

    try {
      const token = AuthService.generateSessionToken({
        userId: params.id,
        companyId: COMPANY_A,
        email: params.email,
        role: params.role,
        tokenVersion: 1,
      });
      const payload = AuthService.verifySessionToken(token);
      if (!payload) throw new Error('Failed to verify session token');
      const actor = await AuthService.validateSessionUser(payload);
      if (!actor) throw new Error('Failed to mint provenanced session actor');
      return actor;
    } finally {
      userSpy.mockRestore();
      branchAccessSpy.mockRestore();
    }
  }

  function makeBranches() {
    return [
      {
        id: BRANCH_A,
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
        id: BRANCH_B,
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
    ];
  }

  function makeTerminals() {
    return [
      {
        id: TERM_A,
        companyId: COMPANY_A,
        branchId: BRANCH_A,
        branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch A' },
        deviceSerialNumber: 'SN-A-01',
        deviceCode: 'DEV-A',
        name: 'Gate A',
        manufacturer: 'eSSL',
        terminalModel: 'X2008',
        protocol: 'ZKTECO_TCP_4370',
        ipAddress: '192.168.1.10',
        port: 4370,
        location: 'Bengaluru Gate',
        apiKeyPrefix: 'bio_a',
        status: 'ONLINE',
        lastHeartbeatAt: FIXED_NOW_UTC,
        lastSyncAt: FIXED_NOW_UTC,
        firmwareVersion: '1.0',
        registeredByUserId: USER_SUPER,
        registeredByUser: { fullName: 'Super Admin' },
        isActive: true,
        notes: null,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: FIXED_NOW_UTC,
      },
      {
        id: TERM_B,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch B' },
        deviceSerialNumber: 'SN-B-01',
        deviceCode: 'DEV-B',
        name: 'Gate B',
        manufacturer: 'eSSL',
        terminalModel: 'X2008',
        protocol: 'ZKTECO_TCP_4370',
        ipAddress: '192.168.2.10',
        port: 4370,
        location: 'Mumbai Gate',
        apiKeyPrefix: 'bio_b',
        status: 'ONLINE',
        lastHeartbeatAt: FIXED_NOW_UTC,
        lastSyncAt: FIXED_NOW_UTC,
        firmwareVersion: '1.0',
        registeredByUserId: USER_SUPER,
        registeredByUser: { fullName: 'Super Admin' },
        isActive: true,
        notes: null,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
        updatedAt: FIXED_NOW_UTC,
      },
    ];
  }

  const morningShift = {
    id: 'shift-1',
    code: 'GEN',
    name: 'General',
    startTime: '09:00',
    endTime: '18:00',
    isOvernight: false,
    graceMinutes: 15,
  };

  function makeEmployees() {
    return [
      {
        id: EMP_A,
        companyId: COMPANY_A,
        branchId: BRANCH_A,
        employeeCode: 'EMP-A-01',
        fullName: 'Alice Bengaluru',
        firstName: 'Alice',
        lastName: 'Bengaluru',
        photoUrl: 'https://cdn.example.com/alice.jpg',
        phone: '+919900112233',
        userId: null,
        status: 'ACTIVE',
        biometricDeviceId: '101',
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        shiftId: 'shift-1',
        shift: morningShift,
        branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch A' },
        department: { name: 'Engineering' },
        designation: { name: 'Lead' },
      },
      {
        id: EMP_B,
        companyId: COMPANY_A,
        branchId: BRANCH_B,
        employeeCode: 'EMP-B-01',
        fullName: 'Bob Mumbai',
        firstName: 'Bob',
        lastName: 'Mumbai',
        photoUrl: 'https://cdn.example.com/bob.jpg',
        phone: '+919900445566',
        userId: null,
        status: 'ACTIVE',
        biometricDeviceId: '202',
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        shiftId: 'shift-1',
        shift: morningShift,
        branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch B' },
        department: { name: 'Operations' },
        designation: { name: 'Supervisor' },
      },
      {
        id: EMP_UNASSIGNED,
        companyId: COMPANY_A,
        branchId: null,
        employeeCode: 'EMP-U-01',
        fullName: 'Charlie Unassigned',
        firstName: 'Charlie',
        lastName: 'Unassigned',
        photoUrl: null,
        phone: '+919900778899',
        userId: null,
        status: 'ACTIVE',
        biometricDeviceId: '303',
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 4,
        shiftId: 'shift-1',
        shift: morningShift,
        branch: null,
        department: { name: 'Operations' },
        designation: { name: 'Support' },
      },
    ];
  }

  function setupReconciliationStore(initialPunches: Array<Record<string, any>>) {
    const branches = makeBranches();
    const terminals = makeTerminals();
    const employees = makeEmployees();
    const punches = initialPunches.map((p) => ({ ...p }));
    const attendanceRows: Array<Record<string, any>> = [];
    const attendancePunchEventRows: Array<Record<string, any>> = [];

    vi.spyOn(prisma.payrollPeriod, 'findFirst').mockResolvedValue(null);
    vi.spyOn(prisma.leaveRequest, 'findFirst').mockResolvedValue(null);

    vi.spyOn(prisma.biometricTerminal, 'findFirst').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      const cid = args?.where?.companyId;
      return terminals.find((t) => t.id === id && (!cid || t.companyId === cid)) ?? null;
    }) as any);

    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      const cid = args?.where?.companyId;
      return employees.find((e) => e.id === id && (!cid || e.companyId === cid)) ?? null;
    }) as any);

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      const cid = args?.where?.companyId;
      const bioId = args?.where?.biometricDeviceId;
      return employees.filter(
        (e) => (!cid || e.companyId === cid) && (!bioId || e.biometricDeviceId === bioId)
      );
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'findUnique').mockImplementation((async (args: any) => {
      const id = args?.where?.id;
      const p = punches.find((row) => row.id === id);
      if (!p) return null;
      return {
        ...p,
        terminal: terminals.find((t) => t.id === p.terminalId) ?? null,
        matchedEmployee: employees.find((e) => e.id === p.matchedEmployeeId) ?? null,
      };
    }) as any);

    vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
      const where = args?.where ?? {};
      return punches
        .filter((p) => {
          if (where.companyId && p.companyId !== where.companyId) return false;
          if (where.id) {
            if (typeof where.id === 'string' && p.id !== where.id) return false;
            if (Array.isArray(where.id?.in) && !where.id.in.includes(p.id)) return false;
          }
          if (where.terminalId && p.terminalId !== where.terminalId) return false;
          if (where.syncStatus === 'PENDING' && p.syncStatus !== 'PENDING') return false;
          if (where.syncStatus?.in && !where.syncStatus.in.includes(p.syncStatus)) return false;
          if (where.terminal?.branchId) {
            const term = terminals.find((t) => t.id === p.terminalId);
            const allowed =
              typeof where.terminal.branchId === 'string'
                ? [where.terminal.branchId]
                : where.terminal.branchId.in || [];
            if (!term || !allowed.includes(term.branchId)) return false;
          }
          if (Array.isArray(where.AND)) {
            for (const clause of where.AND) {
              if (Array.isArray(clause.OR)) {
                const matched = clause.OR.some((sub: any) => {
                  if (sub.matchedEmployeeId === null) return p.matchedEmployeeId === null;
                  if (sub.matchedEmployee?.branchId) {
                    const emp = employees.find((e) => e.id === p.matchedEmployeeId);
                    const allowed =
                      typeof sub.matchedEmployee.branchId === 'string'
                        ? [sub.matchedEmployee.branchId]
                        : sub.matchedEmployee.branchId.in || [];
                    return Boolean(emp?.branchId && allowed.includes(emp.branchId));
                  }
                  return false;
                });
                if (!matched) return false;
              }
            }
          }
          return true;
        })
        .map((p) => ({
          id: p.id,
          terminalId: p.terminalId,
          matchedEmployeeId: p.matchedEmployeeId,
          userEnrollmentId: p.userEnrollmentId,
          punchTime: p.punchTime,
          inOutMode: p.inOutMode,
          verifyType: p.verifyType,
          syncStatus: p.syncStatus,
          idempotencyKey: p.idempotencyKey,
        }));
    }) as any);

    const txClient: any = {
      company: prisma.company,
      companySetting: prisma.companySetting,
      payrollPeriod: prisma.payrollPeriod,
      leaveRequest: prisma.leaveRequest,
      employee: {
        findUnique: async (args: any) =>
          employees.find((e) => e.id === args?.where?.id) ?? null,
        findMany: async (args: any) =>
          employees.filter(
            (e) =>
              (!args?.where?.companyId || e.companyId === args.where.companyId) &&
              (!args?.where?.biometricDeviceId ||
                e.biometricDeviceId === args.where.biometricDeviceId)
          ),
      },
      rawPunchLog: {
        findUnique: async (args: any) => {
          const p = punches.find((row) => row.id === args?.where?.id);
          if (!p) return null;
          return {
            ...p,
            company: { id: COMPANY_A, timezone: 'Asia/Kolkata' },
            terminal: terminals.find((t) => t.id === p.terminalId) ?? null,
            matchedEmployee: employees.find((e) => e.id === p.matchedEmployeeId) ?? null,
          };
        },
        update: async (args: any) => {
          const p = punches.find((row) => row.id === args?.where?.id);
          if (!p) throw new Error('Punch missing');
          Object.assign(p, args.data);
          return p;
        },
      },
      attendancePunchEvent: {
        findUnique: async () => null,
        findMany: async (args: any) =>
          attendancePunchEventRows.filter(
            (ev) => ev.attendanceId === args?.where?.attendanceId
          ),
        create: async (args: any) => {
          const row = { id: `ev-${attendancePunchEventRows.length + 1}`, ...args.data };
          attendancePunchEventRows.push(row);
          return row;
        },
      },
      attendance: {
        findUnique: async (args: any) => {
          const key1 = args?.where?.companyId_employeeId_workDate;
          if (key1) {
            const found = attendanceRows.find(
              (a) =>
                a.companyId === key1.companyId &&
                a.employeeId === key1.employeeId &&
                new Date(a.workDate ?? a.date).toISOString() ===
                  new Date(key1.workDate).toISOString()
            );
            return found ? { ...found, intervals: [] } : null;
          }
          const key2 = args?.where?.employeeId_date;
          if (key2) {
            const found = attendanceRows.find(
              (a) =>
                a.employeeId === key2.employeeId &&
                new Date(a.date ?? a.workDate).toISOString() ===
                  new Date(key2.date).toISOString()
            );
            return found ? { ...found, intervals: [] } : null;
          }
          return null;
        },
        create: async (args: any) => {
          const row = {
            id: `att-${attendanceRows.length + 1}`,
            ...args.data,
          };
          attendanceRows.push(row);
          return row;
        },
        update: async (args: any) => {
          const row = attendanceRows.find((a) => a.id === args?.where?.id);
          if (!row) throw new Error('Attendance missing');
          Object.assign(row, args.data);
          return row;
        },
      },
    };

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txClient)) as any);

    return { branches, terminals, employees, punches, attendanceRows, attendancePunchEventRows };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_UTC);
    installUnitPrismaGuard();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('Asia/Kolkata');
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployee').mockResolvedValue([]);
    vi.spyOn(WorkPolicyService, 'listRevisionsForEmployees').mockResolvedValue(new Map());
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_A,
      timezone: 'Asia/Kolkata',
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Scenario 1 & 2: Branch Admin cannot reconcile punches from another branch terminal or employee (403, zero mutations)', async () => {
    const branchAdminA = await mintSessionActor({
      id: USER_BRANCH_ADMIN_A,
      role: 'BRANCH_ADMIN',
      email: 'ba.a@coreerp.test',
      fullName: 'Branch A Admin',
      assignedBranches: [{ id: BRANCH_A, isPrimary: true }],
    });

    const ctx = normalizeReconciliationActor(branchAdminA);
    expect(ctx.isCompanyWide).toBe(false);
    expect(ctx.allowedBranchIds).toEqual([BRANCH_A]);

    const store = setupReconciliationStore([
      {
        id: PUNCH_B_ON_TERM_B,
        companyId: COMPANY_A,
        terminalId: TERM_B,
        userEnrollmentId: '202',
        punchTime: new Date('2026-12-20T03:30:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        matchedEmployeeId: EMP_B,
        idempotencyKey: 'k-b-1',
      },
      {
        id: PUNCH_VISITING_A_ON_TERM_B,
        companyId: COMPANY_A,
        terminalId: TERM_B,
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-20T03:40:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        matchedEmployeeId: EMP_A,
        idempotencyKey: 'k-a-visiting-b',
      },
    ]);

    // 1a. Branch A Admin targeting Branch B terminal -> 403 CROSS_BRANCH_ACCESS_FORBIDDEN
    await expect(
      PunchReconciliationService.reconcilePendingPunches(
        COMPANY_A,
        { terminalId: TERM_B },
        branchAdminA
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    // 1b. Branch A Admin targeting Branch B punchId -> 403 CROSS_BRANCH_ACCESS_FORBIDDEN
    await expect(
      PunchReconciliationService.reconcilePendingPunches(
        COMPANY_A,
        { punchId: PUNCH_B_ON_TERM_B },
        branchAdminA
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    // 2. Branch A Admin targeting Branch B employeeId -> 403 CROSS_BRANCH_ACCESS_FORBIDDEN
    await expect(
      PunchReconciliationService.reconcilePendingPunches(
        COMPANY_A,
        { employeeId: EMP_B },
        branchAdminA
      )
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    // Zero mutations on RawPunchLog or Attendance
    expect(store.punches.every((p) => p.syncStatus === 'PENDING')).toBe(true);
    expect(store.attendanceRows).toHaveLength(0);
  });

  it('Scenario 3: Reconciling or syncing with unknown employeeId returns 404 BIOMETRIC_TARGET_NOT_FOUND', async () => {
    const branchAdminA = await mintSessionActor({
      id: USER_BRANCH_ADMIN_A,
      role: 'BRANCH_ADMIN',
      email: 'ba.a@coreerp.test',
      fullName: 'Branch A Admin',
      assignedBranches: [{ id: BRANCH_A, isPrimary: true }],
    });

    setupReconciliationStore([]);

    await expect(
      PunchReconciliationService.reconcilePendingPunches(
        COMPANY_A,
        { employeeId: '99999999-9999-4999-8999-999999999999' },
        branchAdminA
      )
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'BIOMETRIC_TARGET_NOT_FOUND',
    });
  });

  it('Scenario 4: Unmapped punch on Branch Admin terminal resolving inside TX to Branch B employee is left untouched', async () => {
    const branchAdminA = await mintSessionActor({
      id: USER_BRANCH_ADMIN_A,
      role: 'BRANCH_ADMIN',
      email: 'ba.a@coreerp.test',
      fullName: 'Branch A Admin',
      assignedBranches: [{ id: BRANCH_A, isPrimary: true }],
    });

    const store = setupReconciliationStore([
      {
        id: PUNCH_UNMAPPED_B_ON_TERM_A,
        companyId: COMPANY_A,
        terminalId: TERM_A,
        userEnrollmentId: '202', // Bob Mumbai (home branch: BRANCH_B) punched at Gate A
        punchTime: new Date('2026-12-20T03:35:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        matchedEmployeeId: null,
        idempotencyKey: 'k-unmapped-b-on-a',
      },
    ]);

    const res = await PunchReconciliationService.reconcilePendingPunches(
      COMPANY_A,
      { terminalId: TERM_A },
      branchAdminA
    );

    expect(res.processed).toBe(0);
    expect(res.results).toHaveLength(1);
    expect(res.results[0].status).toBe('PENDING');
    expect(store.punches[0].matchedEmployeeId).toBeNull();
    expect(store.punches[0].syncStatus).toBe('PENDING');
    expect(store.attendanceRows).toHaveLength(0);
  });

  it('Scenario 5: Device ingestion (actor === undefined) reconciles visiting cross-branch punch to employee home branch', async () => {
    const store = setupReconciliationStore([
      {
        id: PUNCH_VISITING_A_ON_TERM_B,
        companyId: COMPANY_A,
        terminalId: TERM_B, // Terminal in Branch B
        userEnrollmentId: '101', // Alice Bengaluru (home branch: BRANCH_A)
        punchTime: new Date('2026-12-20T03:30:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        matchedEmployeeId: null,
        idempotencyKey: 'k-essl-ingest-visiting',
      },
    ]);

    const res = await PunchReconciliationService.reconcileIngestedPunchesByIds(
      COMPANY_A,
      TERM_B,
      [PUNCH_VISITING_A_ON_TERM_B],
      'corr-essl-1'
    );

    expect(res.processed).toBe(1);
    expect(store.punches[0].matchedEmployeeId).toBe(EMP_A);
    expect(store.punches[0].syncStatus).toBe('PROCESSED');
    expect(store.attendanceRows).toHaveLength(1);
    expect(store.attendanceRows[0].employeeId).toBe(EMP_A);
  });

  it('Scenario 6: BiometricService.triggerTerminalSync rejects missing employeeId (404) and cross-branch employeeId/punchId (403) before telemetry mutation', async () => {
    const branchAdminA = await mintSessionActor({
      id: USER_BRANCH_ADMIN_A,
      role: 'BRANCH_ADMIN',
      email: 'ba.a@coreerp.test',
      fullName: 'Branch A Admin',
      assignedBranches: [{ id: BRANCH_A, isPrimary: true }],
    });

    setupReconciliationStore([
      {
        id: PUNCH_UNMAPPED_B_ON_TERM_A,
        companyId: COMPANY_A,
        terminalId: TERM_A,
        userEnrollmentId: '202',
        punchTime: new Date('2026-12-20T03:35:00.000Z'),
        verifyType: 'FINGERPRINT',
        inOutMode: 'CHECK_IN',
        syncStatus: 'PENDING',
        matchedEmployeeId: EMP_B,
        idempotencyKey: 'k-trigger-b',
      },
    ]);

    const upsertSpy = vi.spyOn(prisma.companySetting, 'upsert');

    await expect(
      BiometricService.triggerTerminalSync(branchAdminA, TERM_A, {
        employeeId: '99999999-9999-4999-8999-999999999999',
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'BIOMETRIC_TARGET_NOT_FOUND',
    });

    await expect(
      BiometricService.triggerTerminalSync(branchAdminA, TERM_A, {
        employeeId: EMP_B,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    await expect(
      BiometricService.triggerTerminalSync(branchAdminA, TERM_A, {
        employeeId: EMP_UNASSIGNED,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    await expect(
      BiometricService.triggerTerminalSync(branchAdminA, TERM_A, {
        punchId: PUNCH_UNMAPPED_B_ON_TERM_A,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
    });

    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('Scenario 7: listOnlineBiometricEmployees filters at DB level by home branch, attributes cross-branch puncher to home branch, and excludes UNASSIGNED for BRANCH_ADMIN', async () => {
    const branchAdminA = await mintSessionActor({
      id: USER_BRANCH_ADMIN_A,
      role: 'BRANCH_ADMIN',
      email: 'ba.a@coreerp.test',
      fullName: 'Branch A Admin',
      assignedBranches: [{ id: BRANCH_A, isPrimary: true }],
    });

    const employees = makeEmployees();
    const terminals = makeTerminals();
    const branches = makeBranches();

    const attFindMany = vi.spyOn(prisma.attendance, 'findMany').mockImplementation((async (args: any) => {
      const branchFilter = args?.where?.employee?.branchId;
      expect(branchFilter).toBe(BRANCH_A);
      // Only Alice (EMP_A) matches home branch A; Bob (EMP_B) & Charlie (null) excluded at DB level
      return [
        {
          id: 'att-alice',
          companyId: COMPANY_A,
          employeeId: EMP_A,
          workDate: new Date('2026-12-20T00:00:00.000Z'),
          checkIn: new Date('2026-12-20T03:30:00.000Z'),
          checkOut: null,
          source: 'BIOMETRIC',
          updatedAt: FIXED_NOW_UTC,
          intervals: [],
          shift: morningShift,
          employee: employees[0], // home branch BRANCH_A
        },
      ] as never;
    }) as any);

    const punchFindMany = vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.matchedEmployee?.branchId).toBe(BRANCH_A);
      // Alice punched in on Branch B terminal (visiting)
      return [
        {
          id: PUNCH_VISITING_A_ON_TERM_B,
          companyId: COMPANY_A,
          terminalId: TERM_B,
          matchedEmployeeId: EMP_A,
          userEnrollmentId: '101',
          punchTime: new Date('2026-12-20T03:30:00.000Z'),
          inOutMode: 'CHECK_IN',
          verifyType: 'FINGERPRINT',
          syncStatus: 'PROCESSED',
          terminal: {
            id: TERM_B,
            name: 'Gate B',
            terminalModel: 'X2008',
            branchId: BRANCH_B,
            branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch B' },
          },
          attendanceEvent: { inOutMode: 'CHECK_IN' },
        },
      ] as never;
    }) as any);

    const branchFindMany = vi.spyOn(prisma.branch, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.id).toBe(BRANCH_A);
      return [branches[0]] as never;
    }) as any);

    const termFindMany = vi.spyOn(prisma.biometricTerminal, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.branchId).toBe(BRANCH_A);
      return [terminals[0]] as never;
    }) as any);

    const result = await AttendanceService.listOnlineBiometricEmployees(branchAdminA);

    expect(attFindMany).toHaveBeenCalledTimes(1);
    expect(punchFindMany).toHaveBeenCalledTimes(1);
    expect(branchFindMany).toHaveBeenCalledTimes(1);
    expect(termFindMany).toHaveBeenCalledTimes(1);

    expect(result.branches.map((b) => b.id)).toEqual([BRANCH_A]);
    expect(result.totalOnline).toBe(1);
    expect(result.items).toHaveLength(1);
    // Alice belongs strictly to BRANCH_A (her home branch), NOT BRANCH_B (Gate B)
    expect(result.items[0].employeeId).toBe(EMP_A);
    expect(result.items[0].branchId).toBe(BRANCH_A);
    expect(result.items[0].branchName).toBe('Branch A');
    expect(result.branches.some((b) => b.id === 'UNASSIGNED')).toBe(false);
  });

  it('Scenario 8 & 9: getMultiBranchSummary enforces DB-level filtering, home-branch attribution, UNASSIGNED exclusion, and blocks visiting employee PII while returning aggregate punch counts & anonymized device health', async () => {
    const branchAdminB = await mintSessionActor({
      id: USER_BRANCH_ADMIN_B,
      role: 'BRANCH_ADMIN',
      email: 'ba.b@coreerp.test',
      fullName: 'Branch B Admin',
      assignedBranches: [{ id: BRANCH_B, isPrimary: true }],
    });

    const branches = makeBranches();
    const terminals = makeTerminals();
    const employees = makeEmployees();

    vi.spyOn(prisma.branch, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.id).toEqual({ in: [BRANCH_B] });
      return [branches[1]] as never;
    }) as any);

    vi.spyOn(prisma.biometricTerminal, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.branchId).toBe(BRANCH_B);
      return [terminals[1]] as never;
    }) as any);

    vi.spyOn(prisma.employee, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.branchId).toBe(BRANCH_B);
      // Only Bob (BRANCH_B) is returned at DB level
      return [employees[1]] as never;
    }) as any);

    vi.spyOn(prisma.attendance, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.employee?.branchId).toBe(BRANCH_B);
      return [] as never;
    }) as any);

    // Scenario 9: Alice (home branch A, enrollment '101') visited Branch B and punched on Gate B (TERM_B).
    // DB query filters strictly by Branch B terminal (`terminal.branchId === BRANCH_B`).
    // Visiting employee PII is stripped/excluded from punchHistory while aggregate count reports 1.
    vi.spyOn(prisma.rawPunchLog, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.terminal?.branchId).toBe(BRANCH_B);
      return [
        {
          id: PUNCH_VISITING_A_ON_TERM_B,
          terminalId: TERM_B,
          matchedEmployeeId: EMP_A,
          userEnrollmentId: '101',
          punchTime: new Date('2026-12-20T03:30:00.000Z'),
          inOutMode: 'CHECK_IN',
          verifyType: 'FINGERPRINT',
          syncStatus: 'PROCESSED',
          idempotencyKey: 'k-visit-a-gate-b',
          terminal: { id: TERM_B, name: 'Gate B', branchId: BRANCH_B },
          matchedEmployee: {
            id: EMP_A,
            employeeCode: 'EMP-A-01',
            fullName: 'Alice Bengaluru',
            branchId: BRANCH_A,
          },
          attendanceEvent: { inOutMode: 'CHECK_IN' },
        },
      ] as never;
    }) as any);

    const auditSpy = vi.spyOn(prisma.auditLog, 'findMany').mockImplementation((async (args: any) => {
      expect(args?.where?.OR).toBeTruthy();
      return [] as never;
    }) as any);

    vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
      companyId: COMPANY_A,
      timezone: 'Asia/Kolkata',
      workDatesEvaluated: ['2026-12-19', '2026-12-20'],
      totalOnline: 0,
      items: [],
      branches: [{ ...branches[1], createdAt: branches[1].createdAt.toISOString() }],
      loadedAtIso: FIXED_NOW_UTC.toISOString(),
    });

    const summary = await BranchService.getMultiBranchSummary(branchAdminB, {
      reportDate: '2026-12-20',
    });

    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(summary.branches.map((b) => b.id)).toEqual([BRANCH_B]);
    expect(summary.branches.some((b) => b.id === 'UNASSIGNED')).toBe(false);

    // Anonymized device health preserved for Branch B terminal
    expect(summary.devices).toHaveLength(1);
    expect(summary.devices[0].id).toBe(TERM_B);
    expect(summary.devices[0].connectionStatus).toBe('ONLINE');

    // Aggregate punch count shows the 1 punch on Gate B, while punchHistory exposes ZERO visiting employee PII
    expect(summary.punchHistoryTotal).toBe(1);
    expect(summary.punchHistory).toEqual([]);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(EMP_A);
    expect(serialized).not.toContain('EMP-A-01');
    expect(serialized).not.toContain('Alice Bengaluru');
    expect(serialized).not.toContain('alice.jpg');
    expect(serialized).not.toContain('+919900112233');
    expect(serialized).not.toContain('"userEnrollmentId":"101"');

    // Visiting employee Alice is NOT counted in Branch B's attendance report
    expect(summary.attendanceReports).toHaveLength(1);
    expect(summary.attendanceReports[0].branchId).toBe(BRANCH_B);
    expect(summary.attendanceReports[0].checkedInTodayCount).toBe(0);
    expect(summary.attendanceReports[0].lateCount).toBe(0);
  });

  it('Scenario 9b: Even when rawPunchLog.findMany returns visiting-employee rows in legacy/mocked shapes, PII is stripped and never exposed to Branch Admin', async () => {
    const branchAdminB = await mintSessionActor({
      id: USER_BRANCH_ADMIN_B,
      role: 'BRANCH_ADMIN',
      email: 'ba.b@coreerp.test',
      fullName: 'Branch B Admin',
      assignedBranches: [{ id: BRANCH_B, isPrimary: true }],
    });

    const branches = makeBranches();
    const terminals = makeTerminals();
    const employees = makeEmployees();

    vi.spyOn(prisma.branch, 'findMany').mockResolvedValueOnce([branches[1]] as never);
    vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValueOnce([terminals[1]] as never);
    vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([employees[1]] as never);
    vi.spyOn(prisma.attendance, 'findMany').mockResolvedValueOnce([] as never);
    // Simulate findMany returning both visiting Alice punch and local Bob punch on Gate B
    vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValueOnce([
      {
        id: PUNCH_VISITING_A_ON_TERM_B,
        terminalId: TERM_B,
        matchedEmployeeId: EMP_A,
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-20T03:30:00.000Z'),
        inOutMode: 'CHECK_IN',
        verifyType: 'FINGERPRINT',
        syncStatus: 'PROCESSED',
        idempotencyKey: 'k-visit-a',
        terminal: { id: TERM_B, name: 'Gate B', branchId: BRANCH_B },
        matchedEmployee: {
          id: EMP_A,
          employeeCode: 'EMP-A-01',
          fullName: 'Alice Bengaluru',
          branchId: BRANCH_A,
        },
        attendanceEvent: { inOutMode: 'CHECK_IN' },
      },
      {
        id: PUNCH_B_ON_TERM_B,
        terminalId: TERM_B,
        matchedEmployeeId: EMP_B,
        userEnrollmentId: '202',
        punchTime: new Date('2026-12-20T03:20:00.000Z'),
        inOutMode: 'CHECK_IN',
        verifyType: 'FINGERPRINT',
        syncStatus: 'PROCESSED',
        idempotencyKey: 'k-local-b',
        terminal: { id: TERM_B, name: 'Gate B', branchId: BRANCH_B },
        matchedEmployee: {
          id: EMP_B,
          employeeCode: 'EMP-B-01',
          fullName: 'Bob Mumbai',
          branchId: BRANCH_B,
        },
        attendanceEvent: { inOutMode: 'CHECK_IN' },
      },
    ] as never);
    vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as never);
    vi.spyOn(AttendanceService, 'listOnlineBiometricEmployees').mockResolvedValueOnce({
      companyId: COMPANY_A,
      timezone: 'Asia/Kolkata',
      workDatesEvaluated: ['2026-12-19', '2026-12-20'],
      totalOnline: 0,
      items: [],
      branches: [{ ...branches[1], createdAt: branches[1].createdAt.toISOString() }],
      loadedAtIso: FIXED_NOW_UTC.toISOString(),
    });

    const summary = await BranchService.getMultiBranchSummary(branchAdminB, {
      reportDate: '2026-12-20',
    });

    // Aggregate count includes both punches on Gate B (2), while punchHistory only includes local Branch B employee Bob
    expect(summary.punchHistoryTotal).toBe(2);
    expect(summary.punchHistory).toHaveLength(1);
    expect(summary.punchHistory[0].employeeId).toBe(EMP_B);
    expect(summary.punchHistory[0].employeeName).toBe('Bob Mumbai');

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('Alice Bengaluru');
    expect(serialized).not.toContain('EMP-A-01');
    expect(serialized).not.toContain('"userEnrollmentId":"101"');
    expect(serialized).not.toContain(EMP_A);
  });

  it('Scenario 10: SUPER_ADMIN retains company-wide visibility across all branches and UNASSIGNED buckets via HTTP summary & online presence endpoints', async () => {
    const superAdmin = await mintSessionActor({
      id: USER_SUPER,
      role: 'SUPER_ADMIN',
      email: 'super@coreerp.test',
      fullName: 'Super Admin',
    });

    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(superAdmin);

    const token = AuthService.generateSessionToken({
      userId: superAdmin.userId,
      companyId: COMPANY_A,
      email: superAdmin.email,
      role: 'SUPER_ADMIN',
      tokenVersion: 1,
    });

    const branches = makeBranches();
    const terminals = makeTerminals();
    const employees = makeEmployees();

    vi.spyOn(prisma.branch, 'findMany').mockResolvedValue(branches as never);
    vi.spyOn(prisma.biometricTerminal, 'findMany').mockResolvedValue(terminals as never);
    vi.spyOn(prisma.employee, 'findMany').mockResolvedValue(employees as never);
    vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([
      {
        id: 'att-a',
        companyId: COMPANY_A,
        employeeId: EMP_A,
        workDate: new Date('2026-12-20T00:00:00.000Z'),
        checkIn: new Date('2026-12-20T03:30:00.000Z'),
        checkOut: null,
        source: 'BIOMETRIC',
        updatedAt: FIXED_NOW_UTC,
        intervals: [],
        shift: morningShift,
        employee: employees[0],
      },
      {
        id: 'att-u',
        companyId: COMPANY_A,
        employeeId: EMP_UNASSIGNED,
        workDate: new Date('2026-12-20T00:00:00.000Z'),
        checkIn: new Date('2026-12-20T03:45:00.000Z'),
        checkOut: null,
        source: 'BIOMETRIC',
        updatedAt: FIXED_NOW_UTC,
        intervals: [],
        shift: morningShift,
        employee: employees[2],
      },
    ] as never);
    vi.spyOn(prisma.rawPunchLog, 'findMany').mockResolvedValue([
      {
        id: PUNCH_VISITING_A_ON_TERM_B,
        terminalId: TERM_B,
        matchedEmployeeId: EMP_A,
        userEnrollmentId: '101',
        punchTime: new Date('2026-12-20T03:30:00.000Z'),
        inOutMode: 'CHECK_IN',
        verifyType: 'FINGERPRINT',
        syncStatus: 'PROCESSED',
        idempotencyKey: 'k-super-visit',
        terminal: {
          id: TERM_B,
          name: 'Gate B',
          terminalModel: 'X2008',
          branchId: BRANCH_B,
          branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch B' },
        },
        matchedEmployee: {
          id: EMP_A,
          employeeCode: 'EMP-A-01',
          fullName: 'Alice Bengaluru',
          branchId: BRANCH_A,
        },
        attendanceEvent: { inOutMode: 'CHECK_IN' },
      },
    ] as never);
    vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as never);

    const summaryRes = await request(app)
      .get('/api/biometric/multi-branch/summary?reportDate=2026-12-20')
      .set('Authorization', `Bearer ${token}`);

    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.branches.map((b: any) => b.id)).toEqual([
      BRANCH_A,
      BRANCH_B,
      'UNASSIGNED',
    ]);
    expect(summaryRes.body.devices.map((d: any) => d.id)).toEqual([TERM_A, TERM_B]);
    expect(summaryRes.body.onlineEmployees.map((e: any) => e.employeeId)).toEqual(
      expect.arrayContaining([EMP_A, EMP_UNASSIGNED])
    );
    const aliceOnline = summaryRes.body.onlineEmployees.find((e: any) => e.employeeId === EMP_A);
    expect(aliceOnline.branchId).toBe(BRANCH_A); // Home branch A even when punched on Gate B

    const repA = summaryRes.body.attendanceReports.find((r: any) => r.branchId === BRANCH_A);
    const repB = summaryRes.body.attendanceReports.find((r: any) => r.branchId === BRANCH_B);
    expect(repA.checkedInTodayCount).toBe(1);
    expect(repB.checkedInTodayCount).toBe(0);
    expect(summaryRes.body.punchHistoryTotal).toBe(1);
  });
});
