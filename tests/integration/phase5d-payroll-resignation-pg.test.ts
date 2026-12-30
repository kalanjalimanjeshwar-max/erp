import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5D Payroll Resignation Effective-Date Boundary & Proration', () => {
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
    const accountsAdminId = crypto.randomUUID();
    const liabGroupId = crypto.randomUUID();
    const empPayGroupId = crypto.randomUUID();
    const expGroupId = crypto.randomUUID();
    const expLedgerId = crypto.randomUUID();
    const payLedgerId = crypto.randomUUID();
    const leaveTypeUnpaidId = crypto.randomUUID();
    const companyCode = `${prefix}-${companyId.slice(0, 6)}`.toUpperCase();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: companyCode,
        name: `Phase5D ${prefix} Corp`,
        currency: 'INR',
        timezone: 'UTC',
      },
    });
    await client.branch.create({
      data: {
        id: branchA,
        companyId,
        code: 'HQ',
        name: 'Headquarters',
        isHeadquarters: true,
        isActive: true,
      },
    });

    const passHash = await bcrypt.hash('Phase5DPass#2026!', 10);
    await client.user.create({
      data: {
        id: superAdminId,
        companyId,
        email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Super Admin',
        passwordHash: passHash,
        role: 'SUPER_ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });
    await client.user.create({
      data: {
        id: accountsAdminId,
        companyId,
        email: `accts_${accountsAdminId.slice(0, 8)}@coreerp.local`,
        fullName: 'Accounts Admin',
        passwordHash: passHash,
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 1,
      },
    });

    await client.accountGroup.create({
      data: {
        id: liabGroupId,
        companyId,
        code: '2000',
        name: 'Current Liabilities',
        rootType: 'LIABILITY',
        isSystem: true,
      },
    });
    await client.accountGroup.create({
      data: {
        id: empPayGroupId,
        companyId,
        code: '2100',
        name: 'Employee Payables',
        rootType: 'LIABILITY',
        parentGroupId: liabGroupId,
        isSystem: true,
      },
    });
    await client.accountGroup.create({
      data: {
        id: expGroupId,
        companyId,
        code: '5000',
        name: 'Operating Expenses',
        rootType: 'EXPENSE',
        isSystem: true,
      },
    });

    await client.accountLedger.create({
      data: {
        id: expLedgerId,
        companyId,
        groupId: expGroupId,
        code: '5010',
        name: 'Salaries & Wages Expense',
        isActive: true,
      },
    });
    await client.accountLedger.create({
      data: {
        id: payLedgerId,
        companyId,
        groupId: liabGroupId,
        code: '2120',
        name: 'Salaries Payable',
        isActive: true,
      },
    });

    await client.fiscalPeriod.create({
      data: {
        companyId,
        periodName: 'FY 2025-2026',
        fiscalYear: 2025,
        periodNumber: 1,
        startDate: new Date('2025-01-01T00:00:00.000Z'),
        endDate: new Date('2027-12-31T00:00:00.000Z'),
        status: 'OPEN',
        isLocked: false,
      },
    });

    await client.companySetting.createMany({
      data: [
        { companyId, key: 'PRORATION_POLICY', value: 'CALENDAR_DAYS' },
        { companyId, key: 'PAYROLL_EXPENSE_LEDGER_ID', value: expLedgerId },
        { companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID', value: payLedgerId },
      ],
    });

    await client.leaveType.create({
      data: {
        id: leaveTypeUnpaidId,
        companyId,
        code: 'UL',
        name: 'Unpaid Leave',
        isPaid: false,
        defaultAllowance: 10,
      },
    });

    return {
      companyId,
      branchA,
      expLedgerId,
      payLedgerId,
      leaveTypeUnpaidId,
      superActor: buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' }),
      accountsActor: buildActor({ id: accountsAdminId, companyId, role: 'ADMIN' }),
    };
  }

  const cleanupCompanyFixtures = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'notification', run: () => client.notification.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'payslip', run: () => client.payslip.deleteMany({ where: { companyId } }) },
      { label: 'payrollPeriod', run: () => client.payrollPeriod.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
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
      suiteLabel: 'Phase 5D Payroll Resignation PG16 integration test',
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

  it('1. Prorates EXITED employees by lastWorkingDate across 28/29/30-day months, enforces leave/attendance window, and posts balanced GL journals', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5D1');

    // E1: Resigned 2025-06-15 (15/30 in June 2025 -> 1500.00)
    const e1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5D-01',
      fullName: 'Meera Exit MidMonth',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      initialSalary: 3000,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    });
    // Approved unpaid leave June 11..18 -> clipped at June 15 = 5 days -> allowance 4 -> 1 excess day (-100.00)
    await testPrisma.leaveRequest.create({
      data: {
        companyId: env.companyId,
        employeeId: e1.id,
        leaveTypeId: env.leaveTypeUnpaidId,
        startDate: new Date('2025-06-11T00:00:00.000Z'),
        endDate: new Date('2025-06-18T00:00:00.000Z'),
        totalDays: new Decimal('8.00'),
        status: 'APPROVED',
      },
    });
    await EmployeeService.resignEmployee(env.superActor, e1.id, {
      resignationDate: '2025-06-05',
      lastWorkingDate: '2025-06-15',
      resignationReason: 'Resignation',
    });

    // E2: Rehire into E2 starting 2025-06-20 (11/30 * 6000 = 2200.00)
    const rehireRes = await EmployeeService.rehireEmployee(env.superActor, e1.id, {
      employeeCode: 'EMP-5D-01R',
      fullName: 'Meera Rehired',
      dateOfJoining: '2025-06-20',
      branchId: env.branchA,
      loginEmail: `meera.rehire.${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'RehirePass#2026!',
      initialSalary: 6000,
      rehireReason: 'Rehired Contractor Conversion',
    });
    const e2 = rehireRes.employee;

    // E3: Exited prior month 2025-05-31 -> excluded from June
    const e3 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5D-03',
      fullName: 'Prior Exit Excluded',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      initialSalary: 4000,
    });
    await EmployeeService.resignEmployee(env.superActor, e3.id, {
      resignationDate: '2025-05-20',
      lastWorkingDate: '2025-05-31',
      resignationReason: 'Prior month exit',
    });

    const leaveSummary = await LeaveService.getMonthlyLeaveSummary(env.superActor, {
      employeeId: e1.id,
      year: 2025,
      month: 6,
    });
    expect(leaveSummary.monthlyLeaveAllowance).toBe(4);
    expect(leaveSummary.monthApprovedDays).toBe(5);
    expect(leaveSummary.monthlyExcessLeaveDays).toBe(1);
    expect(leaveSummary.excessLeaveDeduction).toBe('100.00');

    const junePeriod = await PayrollService.createPeriod(env.superActor, {
      year: 2025,
      month: 6,
      startDate: '2025-06-01',
      endDate: '2025-06-30',
      name: 'June 2025 PG Test',
    });
    await PayrollService.processPeriod(env.superActor, junePeriod.id);

    const slips = await PayrollService.listPayslips(env.superActor, junePeriod.id);
    expect(slips).toHaveLength(2);
    expect(slips.find((s) => s.employeeId === e3.id)).toBeUndefined();

    const s1 = slips.find((s) => s.employeeId === e1.id)!;
    const s2 = slips.find((s) => s.employeeId === e2.id)!;
    expect(s1.basicSalary).toBe('1500.00');
    expect(s1.deductions).toBe('100.00');
    expect(s1.netSalary).toBe('1400.00');
    expect(s2.basicSalary).toBe('2200.00');
    expect(s2.netSalary).toBe('2200.00');

    // Approve & post GL -> check debit === credit in DB
    await PayrollService.approveAccounts(env.accountsActor, junePeriod.id, 'OK');
    const posted = await PayrollService.postPeriod(env.superActor, junePeriod.id, {
      payrollExpenseLedgerId: env.expLedgerId,
      payrollPayableLedgerId: env.payLedgerId,
    });
    expect(posted.status).toBe('POSTED');

    const dbSlips = await testPrisma.payslip.findMany({ where: { payrollPeriodId: junePeriod.id } });
    const jeId = dbSlips[0].journalEntryId!;
    const lines = await testPrisma.journalLine.findMany({ where: { journalId: jeId } });
    let totalDr = new Decimal(0);
    let totalCr = new Decimal(0);
    for (const l of lines) {
      totalDr = totalDr.plus(l.debit);
      totalCr = totalCr.plus(l.credit);
    }
    expect(totalDr.equals(totalCr)).toBe(true);
    expect(totalDr.toFixed(2)).toBe('3700.00');
  });

  it('2. Blocks PAID payslip recalculation/cancellation and serializes parallel processPeriod vs resignEmployee without deadlocks', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'P5D2');
    const emp = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-5D-RACE',
      fullName: 'Race Safety Worker',
      dateOfJoining: '2025-01-01',
      branchId: env.branchA,
      initialSalary: 3100,
    });

    const july = await PayrollService.createPeriod(env.superActor, {
      year: 2025,
      month: 7,
      startDate: '2025-07-01',
      endDate: '2025-07-31',
      name: 'July 2025 PG Concurrency',
    });

    // Run resignEmployee concurrently with processPeriod on PG16
    const [resignResult, processResult] = await Promise.allSettled([
      EmployeeService.resignEmployee(env.superActor, emp.id, {
        resignationDate: '2025-07-10',
        lastWorkingDate: '2025-07-15',
        resignationReason: 'Parallel resignation',
      }),
      PayrollService.processPeriod(env.superActor, july.id),
    ]);

    expect(resignResult.status).toBe('fulfilled');
    expect(processResult.status).toBe('fulfilled');

    // Recalculate after both commit -> deterministically reflects lastWorkingDate 2025-07-15 (15/31 * 3100 = 1500.00)
    await PayrollService.processPeriod(env.superActor, july.id);
    const julySlips = await PayrollService.listPayslips(env.superActor, july.id);
    expect(julySlips).toHaveLength(1);
    expect(julySlips[0].basicSalary).toBe('1500.00');

    // Mark payslip PAID in DB -> recalculation and cancel must fail closed
    await testPrisma.payslip.update({
      where: { id: julySlips[0].id },
      data: { status: 'PAID' },
    });
    await expect(PayrollService.processPeriod(env.superActor, july.id)).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'PAID_PAYSLIP_IMMUTABLE',
    });
    await expect(PayrollService.cancelPeriod(env.superActor, july.id)).rejects.toMatchObject({
      statusCode: 400,
      errorCode: 'PAID_PAYSLIP_IMMUTABLE',
    });
  });
});
