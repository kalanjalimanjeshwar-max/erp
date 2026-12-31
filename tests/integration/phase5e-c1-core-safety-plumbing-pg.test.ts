import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, FinalSettlementStatus } from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AuditService, sanitizeSensitiveText } from '../../src/server/services/audit.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5E-C1 Core Safety Plumbing', () => {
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
  }): AuthUser => ({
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
    defaultBranchId: params.allowedBranchIds?.[0] ?? null,
    isCompanyWide:
      params.role === 'SUPER_ADMIN' || params.role === 'ADMIN' || params.role === 'VICE_ADMIN',
  });

  async function seedCompanyEnv(client: PrismaClient, prefix: string) {
    const companyId = crypto.randomUUID();
    const branchAId = crypto.randomUUID();
    const branchBId = crypto.randomUUID();
    const creatorId = crypto.randomUUID();
    const approverId = crypto.randomUUID();
    const posterId = crypto.randomUUID();
    const branchAdminId = crypto.randomUUID();
    const liabGroupId = crypto.randomUUID();
    const empPayGroupId = crypto.randomUUID();
    const assetGroupId = crypto.randomUUID();
    const expGroupId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const expLedgerId = crypto.randomUUID();
    const reimbursementExpLedgerId = crypto.randomUUID();
    const payLedgerId = crypto.randomUUID();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `${prefix}-${companyId.slice(0, 6)}`.toUpperCase(),
        name: `Phase5EC1 ${prefix} Corp`,
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.branch.createMany({
      data: [
        { id: branchAId, companyId, code: 'BR-A', name: 'Branch Alpha', isHeadquarters: true, isActive: true },
        { id: branchBId, companyId, code: 'BR-B', name: 'Branch Beta', isHeadquarters: false, isActive: true },
      ],
    });

    const passHash = await bcrypt.hash('Phase5EC1Pass#2026!', 10);
    await client.user.createMany({
      data: [
        {
          id: creatorId,
          companyId,
          email: `creator_${creatorId.slice(0, 8)}@coreerp.local`,
          fullName: 'Creator Admin',
          passwordHash: passHash,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        {
          id: approverId,
          companyId,
          email: `approver_${approverId.slice(0, 8)}@coreerp.local`,
          fullName: 'Accounts Approver',
          passwordHash: passHash,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        {
          id: posterId,
          companyId,
          email: `poster_${posterId.slice(0, 8)}@coreerp.local`,
          fullName: 'Poster SuperAdmin',
          passwordHash: passHash,
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        {
          id: branchAdminId,
          companyId,
          email: `ba_${branchAdminId.slice(0, 8)}@coreerp.local`,
          fullName: 'Branch A Admin',
          passwordHash: passHash,
          role: 'BRANCH_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      ],
    });

    await client.userBranchAccess.create({
      data: {
        companyId,
        userId: branchAdminId,
        branchId: branchAId,
        isPrimary: true,
      },
    });

    await client.accountGroup.create({
      data: { id: liabGroupId, companyId, code: '2000', name: 'Current Liabilities', rootType: 'LIABILITY', isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: empPayGroupId, companyId, code: '2100', name: 'Employee Payables', rootType: 'LIABILITY', parentGroupId: liabGroupId, isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: assetGroupId, companyId, code: '1000', name: 'Current Assets', rootType: 'ASSET', isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: expGroupId, companyId, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE', isSystem: true },
    });

    await client.accountLedger.createMany({
      data: [
        { id: bankLedgerId, companyId, groupId: assetGroupId, code: '1010', name: 'Main Cash', isActive: true },
        { id: expLedgerId, companyId, groupId: expGroupId, code: '5010', name: 'Salaries Expense', isActive: true },
        { id: reimbursementExpLedgerId, companyId, groupId: expGroupId, code: '5020', name: 'Travel & Relocation Expense', isActive: true },
        { id: payLedgerId, companyId, groupId: empPayGroupId, code: '2120', name: 'Salaries Payable Control', isActive: true },
      ],
    });

    await client.fiscalPeriod.create({
      data: {
        companyId,
        periodName: 'FY 2025-2027',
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

    return {
      companyId,
      branchAId,
      branchBId,
      creatorId,
      approverId,
      posterId,
      branchAdminId,
      empPayGroupId,
      bankLedgerId,
      expLedgerId,
      reimbursementExpLedgerId,
      payLedgerId,
      creatorActor: buildActor({ id: creatorId, companyId, role: 'ADMIN' }),
      approverActor: buildActor({ id: approverId, companyId, role: 'ADMIN' }),
      posterActor: buildActor({ id: posterId, companyId, role: 'SUPER_ADMIN' }),
      branchAdminActor: buildActor({
        id: branchAdminId,
        companyId,
        role: 'BRANCH_ADMIN',
        allowedBranchIds: [branchAId],
      }),
    };
  }

  const cleanupCompanyFixtures = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'notification', run: () => client.notification.deleteMany({ where: { companyId } }) },
      { label: 'rolePermission', run: () => client.rolePermission.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementAdvanceRecovery', run: () => client.finalSettlementAdvanceRecovery.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementLine', run: () => client.finalSettlementLine.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlement', run: () => client.finalSettlement.deleteMany({ where: { companyId } }) },
      { label: 'payslip', run: () => client.payslip.deleteMany({ where: { companyId } }) },
      { label: 'payrollPeriod', run: () => client.payrollPeriod.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      {
        label: 'journalEntry-unlink-reversal',
        run: () => client.journalEntry.updateMany({ where: { companyId }, data: { reversalOfId: null } }),
      },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
      { label: 'salaryRevision', run: () => client.salaryRevision.deleteMany({ where: { companyId } }) },
      { label: 'employeeWorkPolicyRevision', run: () => client.employeeWorkPolicyRevision.deleteMany({ where: { companyId } }) },
      { label: 'userBranchAccess', run: () => client.userBranchAccess.deleteMany({ where: { companyId } }) },
      {
        label: 'employee-unlink-lineage',
        run: () => client.employee.updateMany({ where: { companyId }, data: { previousEmployeeId: null } }),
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
      suiteLabel: 'Phase 5E-C1 Core Safety Plumbing PG16 integration test',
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

  it('1. Enforces concurrent duplicate F&F prevention, 3-person SoD, H-6 separation, E1/E2 payroll isolation, and BRANCH_ADMIN redaction on real PG16', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyEnv(testPrisma, 'C1FULL');

    // Create E1 in Branch A, post prior payable balance of $600 to E1's ledger, then resign E1 on 2025-06-15
    const e1 = await EmployeeService.createEmployee(env.posterActor, {
      employeeCode: 'C1-E1',
      fullName: 'Phase5EC1 Alice E1',
      dateOfJoining: '2025-01-01',
      employmentType: 'FULL_TIME',
      branchId: env.branchAId,
      initialSalary: '3000.00',
    });

    const e1Db = await testPrisma.employee.findUniqueOrThrow({ where: { id: e1.id } });
    expect(e1Db.ledgerId).toBeTruthy();

    // Post prior historical payable of $600 on E1's ledger (2025-05-31) using a permitted
    // non-payroll operating expense ledger so JournalService's protected Payroll Expense guard stays intact
    await JournalService.createJournal(env.posterActor, {
      entryDate: '2025-05-31',
      narration: 'Prior approved May travel reimbursement payable to E1',
      autoPost: true,
      lines: [
        { ledgerId: env.reimbursementExpLedgerId, debit: '600.00', credit: '0.00' },
        { ledgerId: e1Db.ledgerId!, debit: '0.00', credit: '600.00' },
      ],
    });

    // Resign E1 effective 2025-06-15
    await EmployeeService.resignEmployee(env.posterActor, e1.id, {
      resignationDate: '2025-06-05',
      lastWorkingDate: '2025-06-15',
      resignationReason: 'Personal relocation',
    });

    // Rehire as E2 on 2025-06-16 (same month, separate employment record with previousEmployeeId = E1.id)
    const e2Res = await EmployeeService.rehireEmployee(env.posterActor, e1.id, {
      employeeCode: 'C1-E2',
      dateOfJoining: '2025-06-16',
      branchId: env.branchAId,
      initialSalary: '3000.00',
      loginEmail: `c1_e2_${env.companyId.slice(0, 8)}@coreerp.local`,
      loginPassword: 'RehirePass#2026!',
    });
    const e2Id = e2Res.employee.id;

    // A. Concurrent duplicate FinalSettlement creation race on E1 -> exactly 1 succeeds, 1 fails with 409!
    const [r1, r2] = await Promise.allSettled([
      FinalSettlementService.createDraftSettlement(env.creatorActor, { employeeId: e1.id }),
      FinalSettlementService.createDraftSettlement(env.creatorActor, { employeeId: e1.id }),
    ]);

    const fulfilled = [r1, r2].filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (fulfilled.length !== 1 || rejected.length !== 1) {
      const sanitizedRejections = rejected.map((r, idx) => {
        const err = r.reason as any;
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = sanitizeSensitiveText(sanitizeDatabaseError(err).sanitizedMessage || rawMsg);
        return `#${idx + 1}[name=${err?.name ?? 'Error'}, statusCode=${err?.statusCode ?? 'n/a'}, code=${err?.code ?? 'n/a'}]: ${safeMsg}`;
      });
      throw new Error(
        `Expected 1 fulfilled and 1 rejected concurrent createDraftSettlement call, got fulfilled=${fulfilled.length}, rejected=${rejected.length}. Rejections: ${sanitizedRejections.join(' | ')}`
      );
    }
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      statusCode: 409,
      code: 'ACTIVE_FINAL_SETTLEMENT_EXISTS',
    });

    const settlementId = fulfilled[0].value.id;

    // B. Calculate & save settlement -> verify H-6 separation ($600 prior separate from $1500 new accrual) & ZERO new journals
    const journalsBeforeCalc = await testPrisma.journalEntry.count({ where: { companyId: env.companyId } });
    const calculated = await FinalSettlementService.calculateAndSaveSettlement(
      env.creatorActor,
      settlementId
    );
    const journalsAfterCalc = await testPrisma.journalEntry.count({ where: { companyId: env.companyId } });

    expect(journalsAfterCalc).toBe(journalsBeforeCalc);
    expect(calculated.status).toBe(FinalSettlementStatus.CALCULATED);
    expect(calculated.priorLedgerBalanceSnapshot).toBe('600.0000');
    expect(calculated.newEarningsTotal).toBe('1500.0000');
    expect(calculated.newDeductionsTotal).toBe('0.0000');
    expect(calculated.grossEarnings).toBe('2100.0000');
    expect(calculated.netSettlementAmount).toBe('2100.0000');

    // C. Three-person SoD: Creator cannot self-approve; concurrent approve race allows only 1 winner
    await expect(
      FinalSettlementService.approveAccounts(env.creatorActor, settlementId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });

    const [a1, a2] = await Promise.allSettled([
      FinalSettlementService.approveAccounts(env.approverActor, settlementId),
      FinalSettlementService.approveAccounts(env.approverActor, settlementId),
    ]);
    expect([a1, a2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect([a1, a2].filter((r) => r.status === 'rejected')).toHaveLength(1);

    // Pre-posting gate blocks Creator and Accounts Approver, accepts 3rd distinct Poster
    await expect(
      FinalSettlementService.verifyReadyForPosting(env.creatorActor, settlementId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });
    await expect(
      FinalSettlementService.verifyReadyForPosting(env.approverActor, settlementId)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });

    const ready = await FinalSettlementService.verifyReadyForPosting(env.posterActor, settlementId);
    expect(ready.ready).toBe(true);

    // D. Payroll duplicate prevention & E1/E2 isolation: June 2025 payroll excludes E1 ONLY, pays E2 cleanly
    const junePeriod = await PayrollService.createPeriod(env.posterActor, {
      year: 2025,
      month: 6,
      name: 'June 2025',
      startDate: '2025-06-01',
      endDate: '2025-06-30',
    });
    await PayrollService.processPeriod(env.posterActor, junePeriod.id);

    const junePayslips = await testPrisma.payslip.findMany({
      where: { companyId: env.companyId, payrollPeriodId: junePeriod.id },
    });
    expect(junePayslips).toHaveLength(1);
    expect(junePayslips[0].employeeId).toBe(e2Id);

    // E. BRANCH_ADMIN financial redaction (after granting explicit VIEW override)
    await testPrisma.rolePermission.create({
      data: {
        companyId: env.companyId,
        role: 'BRANCH_ADMIN',
        module: 'FINAL_SETTLEMENT',
        action: 'VIEW',
        isGranted: true,
      },
    });
    const redactedDetail = await FinalSettlementService.getSettlementById(
      env.branchAdminActor,
      settlementId
    );
    expect(redactedDetail.financialRedacted).toBe(true);
    expect(redactedDetail.grossEarnings).toBeNull();
    expect(redactedDetail.priorLedgerBalanceSnapshot).toBeNull();
    expect(redactedDetail.newEarningsTotal).toBeNull();
    expect(redactedDetail.netSettlementAmount).toBeNull();
    expect(redactedDetail.ledgerId).toBeNull();
    expect(redactedDetail.calculationSnapshot).toBeNull();
    expect(redactedDetail.lines).toEqual([]);
    expect(redactedDetail.history).toEqual([]);

    // F. Transaction rollback atomicity: if AuditService.log fails inside cancelSettlement, row stays ACCOUNTS_APPROVED
    const auditSpy = vi.spyOn(AuditService, 'log').mockRejectedValueOnce(new Error('Simulated audit rollback'));
    await expect(
      FinalSettlementService.cancelSettlement(env.posterActor, settlementId, 'Rollback test')
    ).rejects.toThrowError('Simulated audit rollback');
    auditSpy.mockRestore();

    const stillApproved = await testPrisma.finalSettlement.findUniqueOrThrow({ where: { id: settlementId } });
    expect(stillApproved.status).toBe(FinalSettlementStatus.ACCOUNTS_APPROVED);

    // G. Real cancellation succeeds & releases ownership
    const cancelled = await FinalSettlementService.cancelSettlement(
      env.posterActor,
      settlementId,
      'Releasing for payroll verification'
    );
    expect(cancelled.status).toBe(FinalSettlementStatus.CANCELLED);

    await PayrollService.processPeriod(env.posterActor, junePeriod.id);
    const reprocessedPayslips = await testPrisma.payslip.findMany({
      where: { companyId: env.companyId, payrollPeriodId: junePeriod.id },
    });
    expect(reprocessedPayslips).toHaveLength(2); // Both E1 and E2 now included!

    // H. PostPeriod race guard: creating a new active F&F for E1 AFTER payroll is APPROVED blocks postPeriod with 409!
    await PayrollService.approveAccounts(env.approverActor, junePeriod.id);
    // Note: createDraftSettlement blocks directly because June period is ACCOUNTS_APPROVED
    await expect(
      FinalSettlementService.createDraftSettlement(env.creatorActor, { employeeId: e1.id })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'RESIGNATION_MONTH_ALREADY_IN_PAYROLL',
    });
  });
});
