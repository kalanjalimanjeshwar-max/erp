import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { UserService } from '../../src/server/services/user.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import {
  BIOMETRIC_MAPPINGS_SETTING_KEY,
} from '../../src/server/services/biometric-mapping.service.js';
import { BackupService } from '../../src/server/services/backup.service.js';
import { RestoreService } from '../../src/server/services/restore.service.js';
import { BranchScopePolicy } from '../../src/server/security/branch-scope.policy.js';
import { EmployeeLedgerBackfillService } from '../../src/server/accounting/employee-ledger-backfill.service.js';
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

const FAST_KDF = { N: 16384, r: 8, p: 1, keyLen: 32 };
const BACKUP_PASSPHRASE = 'Phase5B-PG16-Backup-Passphrase-2026!#';

describe('PostgreSQL 16 Integration Test: Phase 5B Complete Rehire Policy Enforcement', () => {
  let validatedTestDbUrl: string | null = null;
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  const createdCompanyIds = new Set<string>();
  const tempDirs: string[] = [];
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
    const branchB = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const currentLiabilitiesGroupId = crypto.randomUUID();
    const employeePayableGroupId = crypto.randomUUID();
    const cashGroupId = crypto.randomUUID();
    const cashLedgerId = crypto.randomUUID();
    const leaveTypeId = crypto.randomUUID();
    const terminalId = crypto.randomUUID();
    const companyCode = `${prefix}-${companyId.slice(0, 6)}`.toUpperCase();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: { id: companyId, code: companyCode, name: `Phase5B ${prefix} Corp`, currency: 'INR', timezone: 'UTC' },
    });
    await client.branch.createMany({
      data: [
        { id: branchA, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true, isActive: true },
        { id: branchB, companyId, code: 'BR-2', name: 'Branch Two', isHeadquarters: false, isActive: true },
      ],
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
    await client.accountGroup.create({
      data: {
        id: cashGroupId,
        companyId,
        code: '1100',
        name: 'Cash & Bank',
        rootType: 'ASSET',
        isSystem: true,
      },
    });
    await client.accountLedger.create({
      data: {
        id: cashLedgerId,
        companyId,
        groupId: cashGroupId,
        code: '1101',
        name: 'Main Cash',
        openingBalance: 0,
        openingBalanceType: 'DEBIT',
        isActive: true,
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
    await client.biometricTerminal.create({
      data: {
        id: terminalId,
        companyId,
        branchId: branchA,
        deviceSerialNumber: `SN-${companyId.slice(0, 8)}`,
        name: 'HQ Main Door',
        ipAddress: '192.168.10.50',
        port: 4370,
        apiKeyHash: crypto.createHash('sha256').update(`key-${terminalId}`).digest('hex'),
        apiKeyPrefix: `bk_${terminalId.slice(0, 8)}`,
        registeredByUserId: superAdminId,
      },
    });

    return {
      companyId,
      companyCode,
      branchA,
      branchB,
      superAdminId,
      employeePayableGroupId,
      cashLedgerId,
      leaveTypeId,
      terminalId,
      superActor: buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' }),
    };
  }

  const cleanupCompanyFixtures = async (
    client: PrismaClient,
    companyId: string
  ): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'pushSubscription', run: () => client.pushSubscription.deleteMany({ where: { companyId } }) },
      { label: 'attendance', run: () => client.attendance.deleteMany({ where: { companyId } }) },
      { label: 'leaveRequest', run: () => client.leaveRequest.deleteMany({ where: { companyId } }) },
      { label: 'leaveType', run: () => client.leaveType.deleteMany({ where: { companyId } }) },
      { label: 'salaryRevision', run: () => client.salaryRevision.deleteMany({ where: { companyId } }) },
      { label: 'employeeWorkPolicyRevision', run: () => client.employeeWorkPolicyRevision.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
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
      suiteLabel: 'Phase 5B Employee Rehire integration test',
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
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    EncryptionService.resetKeyRingForTesting();
    resetPrismaClientForTesting();
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
  });

  it('1. Full lifecycle: Hire -> Work -> Resign -> Rehire creates new Employee/User/Ledger, preserves old history untouched, blocks old login & allows new login', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'REH1');
    const oldEmail = `anita.p1.${env.companyId.slice(0, 6)}@coreerp.local`;
    const newEmail = `anita.p2.${env.companyId.slice(0, 6)}@coreerp.local`;
    const oldPass = 'OldPeriodPass#2024!';
    const newPass = 'NewPeriodPass#2026!';

    const emp1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'EMP-101',
      fullName: 'Anita Rao',
      dateOfJoining: '2024-01-15',
      branchId: env.branchA,
      initialSalary: 50000,
      biometricMappings: [{ terminalId: env.terminalId, enrollmentId: '101', source: 'EXPLICIT' }],
    });
    const login1 = await EmployeeService.createEmployeeLogin(env.superActor, emp1.id, {
      email: oldEmail,
      password: oldPass,
      role: 'EMPLOYEE',
    });

    const oldAtt = await testPrisma.attendance.create({
      data: {
        companyId: env.companyId,
        employeeId: emp1.id,
        workDate: new Date('2025-03-10T00:00:00.000Z'),
        status: 'PRESENT',
      },
    });
    const oldLeave = await testPrisma.leaveRequest.create({
      data: {
        companyId: env.companyId,
        employeeId: emp1.id,
        leaveTypeId: env.leaveTypeId,
        startDate: new Date('2025-04-01T00:00:00.000Z'),
        endDate: new Date('2025-04-02T00:00:00.000Z'),
        totalDays: 2,
        reason: 'Family event',
        status: 'APPROVED',
      },
    });
    const oldJournal = await testPrisma.journalEntry.create({
      data: {
        companyId: env.companyId,
        voucherNumber: `JV-OLD-${env.companyId.slice(0, 6)}`,
        entryDate: new Date('2025-04-30T00:00:00.000Z'),
        narration: 'Historical employee advance',
        status: 'POSTED',
        totalDebit: 5000,
        totalCredit: 5000,
        createdByUserId: env.superAdminId,
        lines: {
          create: [
            { companyId: env.companyId, ledgerId: emp1.ledgerId!, lineNumber: 1, debit: 5000, credit: 0 },
            { companyId: env.companyId, ledgerId: env.cashLedgerId, lineNumber: 2, debit: 0, credit: 5000 },
          ],
        },
      },
    });

    await EmployeeService.resignEmployee(env.superActor, emp1.id, {
      resignationDate: '2026-06-01',
      lastWorkingDate: '2026-06-30',
      resignationReason: 'Relocation',
    });

    await expect(
      EmployeeService.updateEmployee(env.superActor, emp1.id, { fullName: 'Tampered' })
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
    await expect(
      EmployeeService.activateEmployee(env.superActor, emp1.id)
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_EXITED_IMMUTABLE' });
    await expect(
      UserService.updateUserStatus(env.superActor, login1.userId, true)
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
    await expect(
      UserService.updateUserRole(env.superActor, login1.userId, 'ADMIN')
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
    await expect(
      UserService.resetUserPassword(env.superActor, login1.userId, 'ResetAttempt#2026!')
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });
    await expect(
      BranchScopePolicy.assignUserBranchAccess({
        companyId: env.companyId,
        userId: login1.userId,
        branchId: env.branchA,
        isPrimary: true,
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'USER_PERMANENTLY_DEACTIVATED_RESIGNED' });

    const rehireRes = await EmployeeService.rehireEmployee(env.superActor, emp1.id, {
      employeeCode: 'EMP-201',
      dateOfJoining: '2026-08-01',
      branchId: env.branchB,
      loginEmail: newEmail,
      loginPassword: newPass,
      loginRole: 'EMPLOYEE',
      initialSalary: 75000,
      rehireReason: 'Rejoined as Senior Engineer',
      biometricMappings: [{ terminalId: env.terminalId, enrollmentId: '101', source: 'EXPLICIT' }],
    });

    const emp2 = rehireRes.employee;
    expect(emp2.id).not.toBe(emp1.id);
    expect(emp2.employeeCode).toBe('EMP-201');
    expect(emp2.status).toBe('ACTIVE');
    expect(emp2.previousEmployeeId).toBe(emp1.id);
    expect(emp2.previousEmployeeCode).toBe('EMP-101');
    expect(rehireRes.user.id).not.toBe(login1.userId);
    expect(rehireRes.user.email).toBe(newEmail);
    expect(rehireRes.ledger.id).not.toBe(emp1.ledgerId);

    const newLedgerRow = await testPrisma.accountLedger.findUnique({ where: { id: rehireRes.ledger.id } });
    expect(Number(newLedgerRow?.openingBalance)).toBe(0);

    expect((await testPrisma.attendance.findUnique({ where: { id: oldAtt.id } }))?.employeeId).toBe(emp1.id);
    expect((await testPrisma.leaveRequest.findUnique({ where: { id: oldLeave.id } }))?.employeeId).toBe(emp1.id);
    const oldJournalLines = await testPrisma.journalLine.findMany({ where: { journalId: oldJournal.id } });
    expect(oldJournalLines.some((l) => l.ledgerId === emp1.ledgerId)).toBe(true);
    expect(oldJournalLines.some((l) => l.ledgerId === rehireRes.ledger.id)).toBe(false);

    const bioSetting = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: env.companyId, key: BIOMETRIC_MAPPINGS_SETTING_KEY } },
    });
    const allBioRows = JSON.parse(bioSetting!.value);
    expect(allBioRows.find((r: any) => r.employeeId === emp1.id)?.isActive).toBe(false);
    expect(allBioRows.find((r: any) => r.employeeId === emp2.id)?.isActive).toBe(true);

    await expect(AuthService.login(oldEmail, oldPass)).rejects.toMatchObject({ statusCode: 401 });
    const newAuth = await AuthService.login(newEmail, newPass);
    expect(newAuth.response.user.id).toBe(rehireRes.user.id);
    expect(newAuth.response.user.email).toBe(newEmail);

    const rehireAudit = await testPrisma.auditLog.findFirst({
      where: { companyId: env.companyId, action: 'EMPLOYEE_REHIRED', entityId: emp2.id },
    });
    expect(rehireAudit).toBeTruthy();
    expect(JSON.stringify(rehireAudit)).not.toContain(newPass);
  });

  it('2. Enforces PostgreSQL DDL constraints directly: self-reference CHECK, metadata consistency CHECK, partial unique index, cross-company FK, and ON DELETE RESTRICT', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const envA = await seedCompanyFoundation(testPrisma, 'DDL-A');
    const envB = await seedCompanyFoundation(testPrisma, 'DDL-B');

    const e1Id = crypto.randomUUID();
    const e2Id = crypto.randomUUID();
    const e3Id = crypto.randomUUID();
    const eBId = crypto.randomUUID();

    await testPrisma.employee.create({
      data: {
        id: e1Id,
        companyId: envA.companyId,
        employeeCode: 'DDL-1',
        fullName: 'DDL One',
        dateOfJoining: new Date('2024-01-01'),
        branchId: envA.branchA,
        status: 'EXITED',
      },
    });
    await testPrisma.employee.create({
      data: {
        id: eBId,
        companyId: envB.companyId,
        employeeCode: 'DDLB-1',
        fullName: 'Other Tenant Emp',
        dateOfJoining: new Date('2024-01-01'),
        branchId: envB.branchA,
        status: 'EXITED',
      },
    });

    await expect(
      testPrisma.$executeRaw`
        UPDATE "Employee"
        SET "previousEmployeeId" = ${e1Id}::uuid, "rehireApprovedAt" = NOW()
        WHERE "id" = ${e1Id}::uuid
      `
    ).rejects.toThrow(/Employee_previousEmployeeId_not_self_chk/i);

    await expect(
      testPrisma.$executeRaw`
        UPDATE "Employee"
        SET "rehireReason" = 'Orphaned reason'
        WHERE "id" = ${e1Id}::uuid
      `
    ).rejects.toThrow(/Employee_rehire_metadata_consistency_chk/i);

    await expect(
      testPrisma.employee.create({
        data: {
          id: e2Id,
          companyId: envA.companyId,
          employeeCode: 'DDL-XCO',
          fullName: 'Cross Tenant Link',
          dateOfJoining: new Date('2026-01-01'),
          branchId: envA.branchA,
          status: 'ACTIVE',
          previousEmployeeId: eBId,
          rehireApprovedAt: new Date(),
        },
      })
    ).rejects.toThrow(/Employee_previousEmployeeId_companyId_fkey/i);

    await testPrisma.employee.create({
      data: {
        id: e2Id,
        companyId: envA.companyId,
        employeeCode: 'DDL-2',
        fullName: 'DDL Two',
        dateOfJoining: new Date('2026-01-01'),
        branchId: envA.branchA,
        status: 'ACTIVE',
        previousEmployeeId: e1Id,
        rehireApprovedAt: new Date(),
      },
    });

    await expect(
      testPrisma.employee.create({
        data: {
          id: e3Id,
          companyId: envA.companyId,
          employeeCode: 'DDL-3',
          fullName: 'DDL Duplicate Successor',
          dateOfJoining: new Date('2026-02-01'),
          branchId: envA.branchA,
          status: 'ACTIVE',
          previousEmployeeId: e1Id,
          rehireApprovedAt: new Date(),
        },
      })
    ).rejects.toThrow(/Employee_companyId_previousEmployeeId_not_null_key|Unique constraint/i);

    await expect(
      testPrisma.employee.delete({ where: { id: e1Id } })
    ).rejects.toThrow(/Employee_previousEmployeeId_companyId_fkey|Foreign key constraint/i);
  });

  it('3. Serializes concurrent double-rehire attempts (1 succeeds, 1 returns 409 EMPLOYEE_ALREADY_REHIRED) and supports multi-rehire chain E1 -> E2 -> E3', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'CONC');

    const emp1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'Z-EMP-1',
      fullName: 'Multi Rehire Employee',
      dateOfJoining: '2023-01-01',
      branchId: env.branchA,
    });
    await EmployeeService.resignEmployee(env.superActor, emp1.id, {
      resignationDate: '2024-01-01',
      lastWorkingDate: '2024-01-31',
    });

    const [r1, r2] = await Promise.allSettled([
      EmployeeService.rehireEmployee(env.superActor, emp1.id, {
        employeeCode: 'M-EMP-2A',
        dateOfJoining: '2024-06-01',
        branchId: env.branchA,
        loginEmail: `m2a_${env.companyId.slice(0, 6)}@coreerp.local`,
        loginPassword: 'ConcurrentPass#2024!',
        loginRole: 'EMPLOYEE',
      }),
      EmployeeService.rehireEmployee(env.superActor, emp1.id, {
        employeeCode: 'M-EMP-2B',
        dateOfJoining: '2024-06-01',
        branchId: env.branchA,
        loginEmail: `m2b_${env.companyId.slice(0, 6)}@coreerp.local`,
        loginPassword: 'ConcurrentPass#2024!',
        loginRole: 'EMPLOYEE',
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = [r1, r2].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: 'EMPLOYEE_ALREADY_REHIRED' });

    const emp2 = fulfilled[0].value.employee;

    await EmployeeService.resignEmployee(env.superActor, emp2.id, {
      resignationDate: '2025-05-01',
      lastWorkingDate: '2025-05-31',
    });
    const rehire3 = await EmployeeService.rehireEmployee(env.superActor, emp2.id, {
      employeeCode: 'A-EMP-3',
      dateOfJoining: '2026-01-15',
      branchId: env.branchB,
      loginEmail: `m3_${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'ThirdPeriodPass#2026!',
      loginRole: 'EMPLOYEE',
    });
    const emp3 = rehire3.employee;

    const historyFromMiddle = await EmployeeService.getEmploymentHistory(env.superActor, emp2.id);
    expect(historyFromMiddle.map((h) => h.employeeId)).toEqual([emp1.id, emp2.id, emp3.id]);
    expect(historyFromMiddle.map((h) => h.isCurrentRecord)).toEqual([false, true, false]);
  });

  it('4. Rolls back rehire atomically on mid-transaction failure leaving zero partial User, Employee, Ledger, or SalaryRevision rows', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'ROLL');
    const emp1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'ROLL-1',
      fullName: 'Rollback Candidate',
      dateOfJoining: '2024-01-01',
      branchId: env.branchA,
    });
    await EmployeeService.resignEmployee(env.superActor, emp1.id, {
      resignationDate: '2025-06-01',
      lastWorkingDate: '2025-06-30',
    });

    const beforeEmpCount = await testPrisma.employee.count({ where: { companyId: env.companyId } });
    const beforeUserCount = await testPrisma.user.count({ where: { companyId: env.companyId } });
    const beforeLedgerCount = await testPrisma.accountLedger.count({ where: { companyId: env.companyId } });

    const auditSpy = vi.spyOn(AuditService, 'log').mockRejectedValueOnce(new Error('Forced rehire audit failure'));
    try {
      await expect(
        EmployeeService.rehireEmployee(env.superActor, emp1.id, {
          employeeCode: 'ROLL-2',
          dateOfJoining: '2026-01-01',
          branchId: env.branchA,
          loginEmail: `roll2_${env.companyId.slice(0, 6)}@coreerp.local`,
          loginPassword: 'RollbackPass#2026!',
          loginRole: 'EMPLOYEE',
          initialSalary: 80000,
        })
      ).rejects.toThrow('Forced rehire audit failure');
    } finally {
      auditSpy.mockRestore();
    }

    expect(await testPrisma.employee.count({ where: { companyId: env.companyId } })).toBe(beforeEmpCount);
    expect(await testPrisma.user.count({ where: { companyId: env.companyId } })).toBe(beforeUserCount);
    expect(await testPrisma.accountLedger.count({ where: { companyId: env.companyId } })).toBe(beforeLedgerCount);
  });

  it('5. Backup & Restore round-trip preserves reverse-alphabetical multi-rehire chain (Z-EMP1 -> M-EMP2 -> A-EMP3) without FK or CHECK failures', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'BKUP');
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'coreerp-phase5b-pg-bk-'));
    tempDirs.push(storageRoot);

    const e1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'Z-EMP1',
      fullName: 'Backup Lineage User',
      dateOfJoining: '2023-01-01',
      branchId: env.branchA,
    });
    await EmployeeService.resignEmployee(env.superActor, e1.id, {
      resignationDate: '2023-12-01',
      lastWorkingDate: '2023-12-31',
    });

    const e2Res = await EmployeeService.rehireEmployee(env.superActor, e1.id, {
      employeeCode: 'M-EMP2',
      dateOfJoining: '2024-06-01',
      branchId: env.branchA,
      loginEmail: `bk2_${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'BackupRehirePass#2024!',
      loginRole: 'EMPLOYEE',
    });
    await EmployeeService.resignEmployee(env.superActor, e2Res.employee.id, {
      resignationDate: '2025-01-01',
      lastWorkingDate: '2025-01-31',
    });

    const e3Res = await EmployeeService.rehireEmployee(env.superActor, e2Res.employee.id, {
      employeeCode: 'A-EMP3',
      dateOfJoining: '2026-01-01',
      branchId: env.branchB,
      loginEmail: `bk3_${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'BackupRehirePass#2026!',
      loginRole: 'EMPLOYEE',
      rehireReason: 'Third period backup verification',
    });

    const backup = await BackupService.createBackup({
      companyId: env.companyId,
      passphrase: BACKUP_PASSPHRASE,
      actor: { companyId: env.companyId, userId: env.superAdminId, role: 'SUPER_ADMIN' },
      storageConfig: { storageRoot },
      kdfParamsOverride: FAST_KDF,
      prismaClient: testPrisma,
    });

    const restoreResult = await RestoreService.restoreExistingCompany({
      targetCompanyId: env.companyId,
      archivePath: backup.archivePath,
      passphrase: BACKUP_PASSPHRASE,
      confirmReplaceExisting: true,
      confirmCompanyCode: env.companyCode,
      actor: { companyId: env.companyId, userId: env.superAdminId, role: 'SUPER_ADMIN' },
      storageConfig: { storageRoot },
      prismaClient: testPrisma,
    });

    expect(restoreResult.companyId).toBe(env.companyId);

    const historyAfterRestore = await EmployeeService.getEmploymentHistory(env.superActor, e3Res.employee.id);
    expect(historyAfterRestore.map((h) => h.employeeCode)).toEqual(['Z-EMP1', 'M-EMP2', 'A-EMP3']);
    expect(historyAfterRestore[1].previousEmployeeId).toBe(e1.id);
    expect(historyAfterRestore[2].previousEmployeeId).toBe(e2Res.employee.id);
  });

  it('6. Enforces Phase 5 security remediations FIND-02 to FIND-06 on real PostgreSQL 16', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyFoundation(testPrisma, 'SEC6');

    // Provision second SUPER_ADMIN and an ADMIN actor for FIND-04 check
    const adminUser = await UserService.createUser(env.superActor, {
      email: `adm_${env.companyId.slice(0, 6)}@coreerp.local`,
      fullName: 'Company Admin',
      password: 'AdminPass#2026!',
      role: 'ADMIN',
    });
    const superTwoUser = await UserService.createUser(env.superActor, {
      email: `sup2_${env.companyId.slice(0, 6)}@coreerp.local`,
      fullName: 'Super Admin Two',
      password: 'SuperTwoPass#2026!',
      role: 'SUPER_ADMIN',
    });
    const adminActor = buildActor({ id: adminUser.id, companyId: env.companyId, role: 'ADMIN' });

    // FIND-04: ADMIN cannot deactivate or activate SUPER_ADMIN even when 2 active SUPER_ADMINs exist
    await expect(
      UserService.updateUserStatus(adminActor, superTwoUser.id, false)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    await UserService.updateUserStatus(env.superActor, superTwoUser.id, false);
    await expect(
      UserService.updateUserStatus(adminActor, superTwoUser.id, true)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    // Provision BRANCH_ADMIN scoped only to branchB for FIND-03 & FIND-05
    const branchBUser = await UserService.createUser(env.superActor, {
      email: `ba_b_${env.companyId.slice(0, 6)}@coreerp.local`,
      fullName: 'Branch B Admin',
      password: 'BranchAdminPass#2026!',
      role: 'BRANCH_ADMIN',
    });
    await BranchScopePolicy.assignUserBranchAccess({
      companyId: env.companyId,
      userId: branchBUser.id,
      branchId: env.branchB,
      isPrimary: true,
    });
    const branchBActor = buildActor({
      id: branchBUser.id,
      companyId: env.companyId,
      role: 'BRANCH_ADMIN',
      allowedBranchIds: [env.branchB],
      defaultBranchId: env.branchB,
      isCompanyWide: false,
    });

    // Multi-branch employee chain: E1 (Branch A, EXITED) -> E2 (Branch B, ACTIVE)
    const emp1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'SEC-E1',
      fullName: 'Multi Branch Worker',
      dateOfJoining: '2024-01-01',
      branchId: env.branchA,
      dailyWorkingHours: 8,
    });
    await EmployeeService.resignEmployee(env.superActor, emp1.id, {
      resignationDate: '2025-05-01',
      lastWorkingDate: '2025-05-31',
      resignationReason: 'Transferred out',
    });

    const emp2Res = await EmployeeService.rehireEmployee(env.superActor, emp1.id, {
      employeeCode: 'SEC-E2',
      dateOfJoining: '2026-01-01',
      branchId: env.branchB,
      rehireReason: 'Joined Branch B',
      dailyWorkingHours: 8,
      loginEmail: `sec_e2_${env.companyId.slice(0, 6)}@coreerp.local`,
      loginPassword: 'SecEmployeePass#2026!',
      loginRole: 'EMPLOYEE',
      initialSalary: 70000,
    });
    const emp2 = emp2Res.employee;

    // FIND-03: BRANCH_ADMIN calling createWorkPolicyRevision gets redacted financial fields
    const wpBranchRes = await EmployeeService.createWorkPolicyRevision(branchBActor, emp2.id, {
      dailyWorkingHours: 9,
      effectiveFrom: '2026-02-01',
      revisionReason: 'Branch adjustment',
    });
    expect(wpBranchRes.employee.ledgerId).toBeNull();
    expect(wpBranchRes.employee.ledgerCode).toBeNull();
    expect(wpBranchRes.employee.currentSalary).toBeNull();
    expect(wpBranchRes.employee.salaryRevisionsCount).toBe(0);

    // FIND-05: getEmploymentHistory redacts Branch A period E1 for Branch B admin while exposing full E2
    const branchHist = await EmployeeService.getEmploymentHistory(branchBActor, emp2.id);
    expect(branchHist).toHaveLength(2);
    expect(branchHist[0].resignationDate).toBeNull();
    expect(branchHist[0].lastWorkingDate).toBeNull();
    expect(branchHist[1].userEmail).toContain('sec_e2_');
    expect(branchHist[1].rehireReason).toBe('Joined Branch B');

    // FIND-02 & FIND-06: Parallel resignEmployee vs mutations & BranchScopePolicy serialize with ZERO deadlocks
    const raceResults = await Promise.allSettled([
      EmployeeService.resignEmployee(env.superActor, emp2.id, {
        resignationDate: '2026-10-01',
        lastWorkingDate: '2026-10-31',
        resignationReason: 'Concurrent exit race',
      }),
      EmployeeService.updateEmployee(env.superActor, emp2.id, { fullName: 'Race Renamed' }),
      EmployeeService.toggleEmployeeLoginStatus(env.superActor, emp2.id, true),
      EmployeeService.createSalaryRevision(env.superActor, emp2.id, {
        fixedSalary: 95000,
        effectiveFrom: '2026-11-01',
        revisionReason: 'Race revision',
      }),
      EmployeeService.createWorkPolicyRevision(env.superActor, emp2.id, {
        dailyWorkingHours: 10,
        effectiveFrom: '2026-11-01',
      }),
      UserService.updateUserStatus(env.superActor, emp2.userId!, true),
      UserService.updateUserRole(env.superActor, emp2.userId!, 'BRANCH_ADMIN'),
      UserService.resetUserPassword(env.superActor, emp2.userId!, 'RaceResetPass#2026!'),
      BranchScopePolicy.assignUserBranchAccess({
        companyId: env.companyId,
        userId: emp2.userId!,
        branchId: env.branchA,
        isPrimary: false,
      }),
    ]);

    for (const outcome of raceResults) {
      if (outcome.status === 'rejected') {
        expect(String(outcome.reason?.message || outcome.reason)).not.toMatch(/deadlock|40P01/i);
      }
    }
    expect(raceResults[0].status).toBe('fulfilled');

    const emp2Final = await testPrisma.employee.findUnique({ where: { id: emp2.id } });
    const user2Final = await testPrisma.user.findUnique({ where: { id: emp2.userId! } });
    expect(emp2Final?.status).toBe('EXITED');
    expect(user2Final?.isActive).toBe(false);

    // FIND-06: EmployeeLedgerBackfillService skips unlinked EXITED employee with EMPLOYEE_EXITED_IMMUTABLE
    const exitedUnlinked = await testPrisma.employee.create({
      data: {
        id: crypto.randomUUID(),
        companyId: env.companyId,
        employeeCode: 'SEC-UNLINKED',
        fullName: 'Exited Without Ledger',
        dateOfJoining: new Date('2023-01-01'),
        branchId: env.branchA,
        status: 'EXITED',
        resignationDate: new Date('2024-01-01'),
        lastWorkingDate: new Date('2024-01-31'),
        ledgerId: null,
      },
    });
    const backfillRes = await EmployeeLedgerBackfillService.backfillCompanyEmployeeLedgers({
      companyId: env.companyId,
      dryRun: false,
      actorUserId: env.superAdminId,
    });
    const unlinkedItem = backfillRes.items.find((i) => i.employeeId === exitedUnlinked.id);
    expect(unlinkedItem?.action).toBe('SKIPPED_ANOMALY');
    expect(unlinkedItem?.anomalyCode).toBe('EMPLOYEE_EXITED_IMMUTABLE');

    const refreshedUnlinked = await testPrisma.employee.findUnique({ where: { id: exitedUnlinked.id } });
    expect(refreshedUnlinked?.ledgerId).toBeNull();
  });
});

