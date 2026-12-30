import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { AttendanceService } from '../../src/server/services/attendance.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { BiometricService } from '../../src/server/services/biometric.service.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { PunchReconciliationService } from '../../src/server/services/punch-reconciliation.service.js';
import { AutoCheckoutService } from '../../src/server/services/auto-checkout.service.js';
import { EMPLOYEE_EXITED_IMMUTABLE_CODE } from '../../src/server/security/exited-employee.policy.js';
import { INVALID_ATTENDANCE_SOURCE_CODE } from '../../src/server/security/attendance-eligibility.policy.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import { sanitizeDatabaseError } from '../../src/server/db/health.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import {
  assertIntegrationDbReady,
  checkTcpPortReachable,
  disconnectIntegrationClients,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

describe('PostgreSQL 16 Integration Test: Phase 5C Attendance Post-Resignation Punch Protection', () => {
  let validatedTestDbUrl: string | null = null;
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  const createdCompanyIds = new Set<string>();
  const originalBankKey = process.env.BANK_ENCRYPTION_KEY;

  const buildActor = (params: {
    id: string;
    companyId: string;
    role: Role;
    allowedBranchIds?: string[];
    defaultBranchId?: string | null;
    isCompanyWide?: boolean;
  }): AuthUser => {
    const isCompanyWide =
      params.isCompanyWide ??
      (params.role === 'SUPER_ADMIN' || params.role === 'ADMIN' || params.role === 'VICE_ADMIN');
    return {
      id: params.id,
      userId: params.id,
      companyId: params.companyId,
      email: `${params.role.toLowerCase()}_${params.id.slice(0, 6)}@coreerp.local`,
      fullName: `${params.role} Actor`,
      role: params.role,
      isActive: true,
      tokenVersion: 1,
      effectivePermissions: {} as any,
      allowedBranchIds: params.allowedBranchIds ?? [],
      defaultBranchId: params.defaultBranchId ?? null,
      isCompanyWide,
    };
  };

  async function seedCompanyFoundation(client: PrismaClient, prefix: string) {
    const companyId = crypto.randomUUID();
    const branchA = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const currentLiabilitiesGroupId = crypto.randomUUID();
    const employeePayableGroupId = crypto.randomUUID();
    const leaveTypeId = crypto.randomUUID();
    const terminalPrimaryId = crypto.randomUUID();
    const terminalSecondaryId = crypto.randomUUID();
    const nightShiftId = crypto.randomUUID();
    const companyCode = `${prefix}-${companyId.slice(0, 6)}`.toUpperCase();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: { id: companyId, code: companyCode, name: `Phase5C ${prefix} Corp`, currency: 'INR', timezone: 'UTC' },
    });
    await client.branch.create({
      data: { id: branchA, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true, isActive: true },
    });

    const superHash = await bcrypt.hash('SuperAdminPass#2026!', 10);
    await client.user.create({
      data: {
        id: superAdminId,
        companyId,
        email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Super Admin',
        passwordHash: superHash,
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    await client.accountGroup.create({
      data: {
        id: currentLiabilitiesGroupId,
        companyId,
        code: '2000',
        name: 'Current Liabilities',
        rootType: 'LIABILITY',
        isSystem: true,
      },
    });
    await client.accountGroup.create({
      data: {
        id: employeePayableGroupId,
        companyId,
        code: '2100',
        name: 'Employee Payables',
        rootType: 'LIABILITY',
        parentGroupId: currentLiabilitiesGroupId,
        isSystem: true,
      },
    });
    await client.leaveType.create({
      data: {
        id: leaveTypeId,
        companyId,
        code: 'CL',
        name: 'Casual Leave',
        isPaid: true,
        defaultAllowance: 12,
      },
    });
    await client.shift.create({
      data: {
        id: nightShiftId,
        companyId,
        code: 'NIGHT',
        name: 'Night Shift',
        startTime: '22:00',
        endTime: '06:00',
        isOvernight: true,
        graceMinutes: 15,
        halfDayMinutes: 240,
      },
    });
    const terminalPrimary = await client.biometricTerminal.create({
      data: {
        id: terminalPrimaryId,
        companyId,
        branchId: branchA,
        deviceSerialNumber: `SN-P-${companyId.slice(0, 6)}`,
        name: 'HQ Primary Gate',
        ipAddress: '192.168.10.50',
        port: 4370,
        apiKeyHash: crypto.createHash('sha256').update(`key-${terminalPrimaryId}`).digest('hex'),
        apiKeyPrefix: `bk_${terminalPrimaryId.slice(0, 8)}`,
        registeredByUserId: superAdminId,
      },
    });
    const terminalSecondary = await client.biometricTerminal.create({
      data: {
        id: terminalSecondaryId,
        companyId,
        branchId: branchA,
        deviceSerialNumber: `SN-S-${companyId.slice(0, 6)}`,
        name: 'HQ Rear Gate',
        ipAddress: '192.168.10.51',
        port: 4370,
        apiKeyHash: crypto.createHash('sha256').update(`key-${terminalSecondaryId}`).digest('hex'),
        apiKeyPrefix: `bk_${terminalSecondaryId.slice(0, 8)}`,
        registeredByUserId: superAdminId,
      },
    });

    return {
      companyId,
      branchA,
      superAdminId,
      leaveTypeId,
      nightShiftId,
      terminalPrimary,
      terminalSecondary,
      superActor: buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' }),
    };
  }

  const cleanupCompanyFixtures = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'attendanceInterval', run: () => client.attendanceInterval.deleteMany({ where: { companyId } }) },
      { label: 'attendancePunchEvent', run: () => client.attendancePunchEvent.deleteMany({ where: { companyId } }) },
      { label: 'rawPunchLog', run: () => client.rawPunchLog.deleteMany({ where: { companyId } }) },
      { label: 'attendance', run: () => client.attendance.deleteMany({ where: { companyId } }) },
      { label: 'leaveRequest', run: () => client.leaveRequest.deleteMany({ where: { companyId } }) },
      { label: 'leaveType', run: () => client.leaveType.deleteMany({ where: { companyId } }) },
      { label: 'salaryRevision', run: () => client.salaryRevision.deleteMany({ where: { companyId } }) },
      { label: 'employeeWorkPolicyRevision', run: () => client.employeeWorkPolicyRevision.deleteMany({ where: { companyId } }) },
      { label: 'userBranchAccess', run: () => client.userBranchAccess.deleteMany({ where: { companyId } }) },
      {
        label: 'employee-unlink-lineage',
        run: () =>
          client.employee.updateMany({
            where: { companyId },
            data: { previousEmployeeId: null, rehireReason: null, rehireApprovedById: null, rehireApprovedAt: null },
          }),
      },
      { label: 'employee', run: () => client.employee.deleteMany({ where: { companyId } }) },
      { label: 'shift', run: () => client.shift.deleteMany({ where: { companyId } }) },
      { label: 'biometricTerminal', run: () => client.biometricTerminal.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      {
        label: 'accountGroup-unlink',
        run: () => client.accountGroup.updateMany({ where: { companyId }, data: { parentGroupId: null } }),
      },
      { label: 'accountGroup', run: () => client.accountGroup.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'branch', run: () => client.branch.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ]);

  beforeAll(async () => {
    process.env.BANK_ENCRYPTION_KEY = process.env.BANK_ENCRYPTION_KEY || 'a'.repeat(64);
    EncryptionService.resetKeyRingForTesting();

    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Phase 5C Attendance Post-Resignation PG16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      return;
    }
    validatedTestDbUrl = target.cleanedUrl;

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason = `PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} (${probe.code || 'UNREACHABLE'}).`;
      return;
    }

    try {
      configureIntegrationPrismaClient(validatedTestDbUrl!);
      testPrisma = getPrismaClient();
      await testPrisma.$connect();
      isDbConnected = true;
    } catch (err) {
      const sanitized = sanitizeDatabaseError(err, validatedTestDbUrl ?? undefined);
      blockedReason = `Failed to connect to integration database: ${sanitized.sanitizedMessage}`;
      isDbConnected = false;
    }
  });

  afterAll(async () => {
    if (testPrisma && isDbConnected) {
      for (const companyId of createdCompanyIds) {
        try {
          const errors = await cleanupCompanyFixtures(testPrisma, companyId);
          throwIfCleanupErrors(errors);
        } catch {
          // Ignore teardown cleanup errors
        }
      }
    }
    process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    EncryptionService.resetKeyRingForTesting();
    resetPrismaClientForTesting();
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
  });

  it('1. Blocks manual attendance create/update (409), source spoofing (400), and leave approval (409) after resignation', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5C1');
    const emp = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5C-01',
      fullName: 'Anita Rao',
      dateOfJoining: '2025-01-10',
      branchId: env.branchA,
      dailyWorkingHours: 8,
    });

    // Valid historical attendance while ACTIVE
    const histAtt = await AttendanceService.createAttendance(env.superActor, {
      employeeId: emp.id,
      workDate: '2026-06-15',
      checkIn: '2026-06-15T09:00:00.000Z',
      checkOut: '2026-06-15T17:00:00.000Z',
      status: 'PRESENT',
      source: 'MANUAL',
    });

    // Rule 7: Source spoofing rejected even while ACTIVE
    await expect(
      AttendanceService.createAttendance(env.superActor, {
        employeeId: emp.id,
        workDate: '2026-06-16',
        status: 'PRESENT',
        source: 'BIOMETRIC',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: INVALID_ATTENDANCE_SOURCE_CODE });

    // Resign employee
    await EmployeeService.resignEmployee(env.superActor, emp.id, {
      resignationDate: '2026-06-20',
      lastWorkingDate: '2026-06-30',
      resignationReason: 'Personal reasons',
    });

    // Rule 1 & 2: New create and historical update blocked with 409 EMPLOYEE_EXITED_IMMUTABLE
    await expect(
      AttendanceService.createAttendance(env.superActor, {
        employeeId: emp.id,
        workDate: '2026-07-01',
        status: 'PRESENT',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: EMPLOYEE_EXITED_IMMUTABLE_CODE });

    await expect(
      AttendanceService.updateAttendance(env.superActor, histAtt.id, {
        notes: 'Historical edit attempt after exit',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: EMPLOYEE_EXITED_IMMUTABLE_CODE });

    // Leave submission blocked for EXITED employee
    await expect(
      LeaveService.submitLeaveRequest(env.superActor, {
        employeeId: emp.id,
        leaveTypeId: env.leaveTypeId,
        startDate: '2026-06-25',
        endDate: '2026-06-26',
        reason: 'Post-resignation leave attempt',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: EMPLOYEE_EXITED_IMMUTABLE_CODE });
  });

  it('2. Persists primary & secondary terminal post-resignation punches as IGNORED with ESSL 200 ACK and protects E1->E2->E3 rehire isolation', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5C2');
    const todayStr = new Date().toISOString().split('T')[0];
    const yesterdayStr = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const e1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5C-E1',
      fullName: 'Vikram Multi',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      dailyWorkingHours: 8,
    });

    await BiometricMappingService.replaceEmployeeMappings(env.superActor, e1.id, [
      { terminalId: env.terminalPrimary.id, enrollmentId: '101' },
      { terminalId: env.terminalSecondary.id, enrollmentId: '99101' },
    ]);

    await EmployeeService.resignEmployee(env.superActor, e1.id, {
      resignationDate: yesterdayStr,
      lastWorkingDate: yesterdayStr,
      resignationReason: 'Relocation',
    });

    // Physical post-resignation punches on BOTH primary & secondary terminals
    const batchPrimary = await BiometricService.ingestPunches(env.terminalPrimary, {
      punches: [{ userEnrollmentId: '101', punchTime: new Date().toISOString(), inOutMode: 'CHECK_IN' }],
    });
    const batchSecondary = await BiometricService.ingestPunches(env.terminalSecondary, {
      punches: [{ userEnrollmentId: '99101', punchTime: new Date().toISOString(), inOutMode: 'CHECK_IN' }],
    });

    expect(batchPrimary.success).toBe(true);
    expect(batchSecondary.success).toBe(true);

    const logs = await testPrisma.rawPunchLog.findMany({
      where: { companyId: env.companyId },
      orderBy: { createdAt: 'asc' },
    });
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log.syncStatus).toBe('IGNORED');
      expect(log.matchedEmployeeId).toBe(e1.id);
      expect(log.errorMessage).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');
    }

    // Zero Attendance rows created for post-resignation punches
    const postResAtt = await testPrisma.attendance.findMany({
      where: { companyId: env.companyId, employeeId: e1.id, workDate: new Date(`${todayStr}T00:00:00.000Z`) },
    });
    expect(postResAtt).toHaveLength(0);

    // Rehire E1 -> E2 reusing (terminalPrimary, '101')
    const rehireRes = await EmployeeService.rehireEmployee(env.superActor, e1.id, {
      employeeCode: 'EMP-5C-E2',
      dateOfJoining: todayStr,
      branchId: env.branchA,
      rehireReason: 'Returned to team',
      dailyWorkingHours: 8,
      loginEmail: `vikram.e2.${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'RehireUserPass#2026!',
    });
    const e2 = rehireRes.employee;
    await BiometricMappingService.replaceEmployeeMappings(env.superActor, e2.id, [
      { terminalId: env.terminalPrimary.id, enrollmentId: '101' },
    ]);

    // Post-rehire punch matches E2 cleanly while E1 logs remain untouched
    const postRehirePunch = await BiometricService.ingestPunches(env.terminalPrimary, {
      punches: [{ userEnrollmentId: '101', punchTime: new Date(Date.now() + 2000).toISOString(), inOutMode: 'CHECK_IN' }],
    });
    expect(postRehirePunch.success).toBe(true);

    const e2Att = await testPrisma.attendance.findMany({
      where: { companyId: env.companyId, employeeId: e2.id },
    });
    expect(e2Att).toHaveLength(1);

    const e1LogsAfter = await testPrisma.rawPunchLog.findMany({
      where: { companyId: env.companyId, matchedEmployeeId: e1.id },
    });
    expect(e1LogsAfter).toHaveLength(2);
  });

  it('3. Serializes parallel resignEmployee vs replaceEmployeeMappings / createAttendance / AutoCheckout with zero deadlocks and zero mapping resurrection', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5C3');
    const todayStr = new Date().toISOString().split('T')[0];

    const emp = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5C-RACE',
      fullName: 'Concurrency Target',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      dailyWorkingHours: 8,
    });

    await BiometricMappingService.replaceEmployeeMappings(env.superActor, emp.id, [
      { terminalId: env.terminalPrimary.id, enrollmentId: '505' },
    ]);

    // Create an open attendance record on todayStr so AutoCheckout can race with resignEmployee
    await testPrisma.attendance.create({
      data: {
        companyId: env.companyId,
        employeeId: emp.id,
        workDate: new Date(`${todayStr}T00:00:00.000Z`),
        checkIn: new Date(`${todayStr}T09:00:00.000Z`),
        checkOut: null,
        hasIncompletePunch: true,
        status: 'PRESENT',
        source: 'BIOMETRIC',
      },
    });

    // Fire parallel operations under canonical lock order
    const [resignOutcome, mappingOutcome, manualOutcome, autoOutcome] = await Promise.allSettled([
      EmployeeService.resignEmployee(env.superActor, emp.id, {
        resignationDate: todayStr,
        lastWorkingDate: todayStr,
        resignationReason: 'Race verification',
      }),
      BiometricMappingService.replaceEmployeeMappings(env.superActor, emp.id, [
        { terminalId: env.terminalPrimary.id, enrollmentId: '505' },
        { terminalId: env.terminalSecondary.id, enrollmentId: '506' },
      ]),
      AttendanceService.createAttendance(env.superActor, {
        employeeId: emp.id,
        workDate: '2026-12-25',
        status: 'PRESENT',
      }),
      AutoCheckoutService.runForCompanyDate(env.companyId, todayStr, {
        companyTimezone: 'UTC',
        referenceNow: new Date(`${todayStr}T23:56:00.000Z`),
      }),
    ]);

    // No PostgreSQL deadlocks (40P01) in any concurrent promise
    for (const outcome of [resignOutcome, mappingOutcome, manualOutcome, autoOutcome]) {
      if (outcome.status === 'rejected') {
        expect(String(outcome.reason?.message || outcome.reason)).not.toMatch(/deadlock|40P01/i);
      }
    }

    expect(resignOutcome.status).toBe('fulfilled');

    // Final committed state: Employee is EXITED and has ZERO active biometric mappings
    const finalEmp = await testPrisma.employee.findUnique({ where: { id: emp.id } });
    expect(finalEmp?.status).toBe('EXITED');

    const activeMappingsAfter = await BiometricMappingService.listMappingsForEmployee(
      env.companyId,
      emp.id
    );
    expect(activeMappingsAfter).toHaveLength(0);
  });

  it('4. FIND-01: Never creates Attendance on next-day morning punch for EXITED overnight employee without open lastWorkingDate check-in, while closing valid open overnight interval', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5CF1');
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const yesterdayDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayStr = yesterdayDate.toISOString().split('T')[0];
    const morningCutoffPunchIso = `${todayStr}T06:15:00.000Z`;

    // Case A: EXITED overnight worker WITHOUT prior open attendance on lastWorkingDate
    const noOpenEmp = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-F1-NOOPEN',
      fullName: 'Overnight Absent Checkin',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      shiftId: env.nightShiftId,
      dailyWorkingHours: 8,
    });
    await BiometricMappingService.replaceEmployeeMappings(env.superActor, noOpenEmp.id, [
      { terminalId: env.terminalPrimary.id, enrollmentId: '701' },
    ]);
    await EmployeeService.resignEmployee(env.superActor, noOpenEmp.id, {
      resignationDate: yesterdayStr,
      lastWorkingDate: yesterdayStr,
      resignationReason: 'Night shift absence',
    });

    const ingestNoOpen = await BiometricService.ingestPunches(env.terminalPrimary, {
      punches: [{ userEnrollmentId: '701', punchTime: morningCutoffPunchIso, inOutMode: 'CHECK_IN' }],
    });
    expect(ingestNoOpen.success).toBe(true);

    const noOpenLogs = await testPrisma.rawPunchLog.findMany({
      where: { companyId: env.companyId, userEnrollmentId: '701' },
    });
    expect(noOpenLogs).toHaveLength(1);
    expect(noOpenLogs[0].syncStatus).toBe('IGNORED');
    expect(noOpenLogs[0].errorMessage).toContain('[POST_RESIGNATION_PUNCH_IGNORED]');

    const createdForAbsent = await testPrisma.attendance.findMany({
      where: { companyId: env.companyId, employeeId: noOpenEmp.id },
    });
    expect(createdForAbsent).toHaveLength(0);

    // Case B: EXITED overnight worker WITH valid open checkIn on lastWorkingDate -> closes existing row
    const validOpenEmp = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-F1-OPEN',
      fullName: 'Overnight Valid Checkout',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      shiftId: env.nightShiftId,
      dailyWorkingHours: 8,
    });
    await BiometricMappingService.replaceEmployeeMappings(env.superActor, validOpenEmp.id, [
      { terminalId: env.terminalPrimary.id, enrollmentId: '702' },
    ]);
    await testPrisma.attendance.create({
      data: {
        companyId: env.companyId,
        employeeId: validOpenEmp.id,
        workDate: new Date(`${yesterdayStr}T00:00:00.000Z`),
        checkIn: new Date(`${yesterdayStr}T22:00:00.000Z`),
        checkOut: null,
        hasIncompletePunch: true,
        status: 'PRESENT',
        source: 'BIOMETRIC',
        shiftId: env.nightShiftId,
      },
    });
    await EmployeeService.resignEmployee(env.superActor, validOpenEmp.id, {
      resignationDate: yesterdayStr,
      lastWorkingDate: yesterdayStr,
      resignationReason: 'Night shift completion',
    });

    const ingestValidOpen = await BiometricService.ingestPunches(env.terminalPrimary, {
      punches: [{ userEnrollmentId: '702', punchTime: morningCutoffPunchIso, inOutMode: 'CHECK_OUT' }],
    });
    expect(ingestValidOpen.success).toBe(true);

    const closedAtt = await testPrisma.attendance.findMany({
      where: { companyId: env.companyId, employeeId: validOpenEmp.id },
    });
    expect(closedAtt).toHaveLength(1);
    expect(closedAtt[0].checkOut).not.toBeNull();
  });
});

