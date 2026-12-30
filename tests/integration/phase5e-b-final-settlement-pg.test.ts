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
import { FinalSettlementCalculationService } from '../../src/server/services/final-settlement-calculation.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5E-B Final Settlement Calculation Engine', () => {
  let validatedTestDbUrl: string | null = null;
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;

  const createdCompanyIds = new Set<string>();
  const originalBankKey = process.env.BANK_ENCRYPTION_KEY;

  const buildActor = (params: { id: string; companyId: string; role: Role }): AuthUser => ({
    id: params.id,
    userId: params.id,
    companyId: params.companyId,
    email: `${params.role.toLowerCase()}_${params.id.slice(0, 6)}@coreerp.local`,
    fullName: `${params.role} Actor`,
    role: params.role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds: [],
    defaultBranchId: null,
    isCompanyWide:
      params.role === 'SUPER_ADMIN' || params.role === 'ADMIN' || params.role === 'VICE_ADMIN',
  });

  async function seedFoundation(client: PrismaClient, prefix: string) {
    const companyId = crypto.randomUUID();
    const branchId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const approverId = crypto.randomUUID();
    const liabGroupId = crypto.randomUUID();
    const empPayGroupId = crypto.randomUUID();
    const assetGroupId = crypto.randomUUID();
    const expGroupId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const expLedgerId = crypto.randomUUID();
    const companyCode = `${prefix}-${companyId.slice(0, 6)}`.toUpperCase();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: companyCode,
        name: `Phase5EB ${prefix} Corp`,
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await client.branch.create({
      data: {
        id: branchId,
        companyId,
        code: 'HQ',
        name: 'Headquarters',
        isHeadquarters: true,
        isActive: true,
      },
    });

    const passHash = await bcrypt.hash('Phase5EBPass#2026!', 10);
    await client.user.createMany({
      data: [
        {
          id: superAdminId,
          companyId,
          email: `super_${superAdminId.slice(0, 8)}@coreerp.local`,
          fullName: 'Super Admin',
          passwordHash: passHash,
          role: 'SUPER_ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
        {
          id: approverId,
          companyId,
          email: `approver_${approverId.slice(0, 8)}@coreerp.local`,
          fullName: 'Approver Admin',
          passwordHash: passHash,
          role: 'ADMIN',
          isActive: true,
          tokenVersion: 1,
        },
      ],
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
      ],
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
      ],
    });

    return {
      companyId,
      branchId,
      superAdminId,
      approverId,
      assetGroupId,
      bankLedgerId,
      expLedgerId,
      superActor: buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' }),
      approverActor: buildActor({ id: approverId, companyId, role: 'ADMIN' }),
    };
  }

  const cleanupCompanyFixtures = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'notification', run: () => client.notification.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementAdvanceRecovery', run: () => client.finalSettlementAdvanceRecovery.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementLine', run: () => client.finalSettlementLine.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlement', run: () => client.finalSettlement.deleteMany({ where: { companyId } }) },
      { label: 'paymentVoucherLine', run: () => client.paymentVoucherLine.deleteMany({ where: { companyId } }) },
      { label: 'paymentVoucher', run: () => client.paymentVoucher.deleteMany({ where: { companyId } }) },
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
      suiteLabel: 'Phase 5E-B Final Settlement PG16 integration test',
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

  it('1. Calculates against real PostgreSQL schema, nets paired journal reversals to zero, isolates E1/E2/E3, and creates zero side effects', async (ctx: any) => {
    assertIntegrationDbReady(ctx, { isDbConnected: isDbConnected && Boolean(testPrisma), blockedReason: blockedReason || undefined });
    if (!testPrisma) return;

    const env = await seedFoundation(testPrisma, 'P5EB1');

    const e1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'E1-FF-01',
      fullName: 'Alice E1',
      dateOfJoining: '2025-01-01',
      branchId: env.branchId,
      initialSalary: 3000,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    });
    const e1Record = await testPrisma.employee.findUniqueOrThrow({ where: { id: e1.id } });
    expect(e1Record.ledgerId).toBeTruthy();

    // Post payable credit of 500.00 and a paired journal of 100.00 that is reversed => net ledger balance = +500.00
    await testPrisma.journalEntry.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'JV-EB-001',
        entryDate: new Date('2025-05-20T00:00:00.000Z'),
        narration: 'Prior unpaid payable',
        status: 'POSTED',
        totalDebit: new Decimal('500.0000'),
        totalCredit: new Decimal('500.0000'),
        postedAt: new Date(),
        postedByUserId: env.superAdminId,
        createdByUserId: env.superAdminId,
        lines: {
          create: [
            { companyId: env.companyId, ledgerId: env.expLedgerId, lineNumber: 1, debit: new Decimal('500.0000'), credit: new Decimal('0.0000') },
            { companyId: env.companyId, ledgerId: e1Record.ledgerId!, lineNumber: 2, debit: new Decimal('0.0000'), credit: new Decimal('500.0000') },
          ],
        },
      },
    });

    const jRevOrig = await testPrisma.journalEntry.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'JV-EB-002',
        entryDate: new Date('2025-05-21T00:00:00.000Z'),
        narration: 'To be reversed',
        status: 'POSTED',
        totalDebit: new Decimal('100.0000'),
        totalCredit: new Decimal('100.0000'),
        postedAt: new Date(),
        postedByUserId: env.superAdminId,
        createdByUserId: env.superAdminId,
        lines: {
          create: [
            { companyId: env.companyId, ledgerId: env.expLedgerId, lineNumber: 1, debit: new Decimal('100.0000'), credit: new Decimal('0.0000') },
            { companyId: env.companyId, ledgerId: e1Record.ledgerId!, lineNumber: 2, debit: new Decimal('0.0000'), credit: new Decimal('100.0000') },
          ],
        },
      },
    });
    await JournalService.reverseJournal(
      env.approverActor,
      jRevOrig.id,
      'Reverse test posting',
      'corr-p5eb-rev'
    );

    await EmployeeService.resignEmployee(env.superActor, e1.id, {
      resignationDate: '2025-06-01',
      lastWorkingDate: '2025-06-15',
      resignationReason: 'Personal',
    });

    // Rehire lineage E1 -> E2 -> E3 with distinct employment periods, salaries, and ledgers
    const rehire2 = await EmployeeService.rehireEmployee(env.superActor, e1.id, {
      employeeCode: 'E2-FF-02',
      dateOfJoining: '2025-07-01',
      branchId: env.branchId,
      loginEmail: `alice_e2_${env.companyId.slice(0, 8)}@coreerp.local`,
      loginPassword: 'Phase5EBRehireE2#2025!',
      loginRole: 'EMPLOYEE',
      initialSalary: 3100,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      rehireReason: 'Second employment period',
    });
    const e2Record = await testPrisma.employee.findUniqueOrThrow({ where: { id: rehire2.employee.id } });
    expect(e2Record.previousEmployeeId).toBe(e1.id);
    expect(e2Record.ledgerId).toBeTruthy();
    expect(e2Record.ledgerId).not.toBe(e1Record.ledgerId);

    // Prior unpaid payable of 200.00 strictly on E2's own ledger
    await testPrisma.journalEntry.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'JV-EB-E2-001',
        entryDate: new Date('2025-07-20T00:00:00.000Z'),
        narration: 'E2 prior unpaid payable',
        status: 'POSTED',
        totalDebit: new Decimal('200.0000'),
        totalCredit: new Decimal('200.0000'),
        postedAt: new Date(),
        postedByUserId: env.superAdminId,
        createdByUserId: env.superAdminId,
        lines: {
          create: [
            { companyId: env.companyId, ledgerId: env.expLedgerId, lineNumber: 1, debit: new Decimal('200.0000'), credit: new Decimal('0.0000') },
            { companyId: env.companyId, ledgerId: e2Record.ledgerId!, lineNumber: 2, debit: new Decimal('0.0000'), credit: new Decimal('200.0000') },
          ],
        },
      },
    });

    await EmployeeService.resignEmployee(env.superActor, e2Record.id, {
      resignationDate: '2025-08-01',
      lastWorkingDate: '2025-08-10',
      resignationReason: 'Relocation',
    });

    const rehire3 = await EmployeeService.rehireEmployee(env.superActor, e2Record.id, {
      employeeCode: 'E3-FF-03',
      dateOfJoining: '2025-09-01',
      branchId: env.branchId,
      loginEmail: `alice_e3_${env.companyId.slice(0, 8)}@coreerp.local`,
      loginPassword: 'Phase5EBRehireE3#2025!',
      loginRole: 'EMPLOYEE',
      initialSalary: 6000,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
      rehireReason: 'Third employment period',
    });
    const e3Record = await testPrisma.employee.findUniqueOrThrow({ where: { id: rehire3.employee.id } });
    expect(e3Record.previousEmployeeId).toBe(e2Record.id);
    expect(e3Record.ledgerId).toBeTruthy();
    expect(e3Record.ledgerId).not.toBe(e1Record.ledgerId);
    expect(e3Record.ledgerId).not.toBe(e2Record.ledgerId);

    await EmployeeService.resignEmployee(env.superActor, e3Record.id, {
      resignationDate: '2025-11-01',
      lastWorkingDate: '2025-11-15',
      resignationReason: 'Contract complete',
    });

    const journalCountBefore = await testPrisma.journalEntry.count({ where: { companyId: env.companyId } });
    const settlementCountBefore = await testPrisma.finalSettlement.count({ where: { companyId: env.companyId } });

    const resE1 = await FinalSettlementCalculationService.calculate(env.superActor, {
      employeeId: e1.id,
    });
    // E1: 15/30 * 3000 = 1500.00 + prior payable 500.00 + (100 - 100 paired reversal) = 2000.00
    expect(resE1.previousEmployeeId).toBeNull();
    expect(resE1.ledgerId).toBe(e1Record.ledgerId);
    expect(resE1.salaryComponents.formatted.proratedBasicSalary).toBe('1500.00');
    expect(resE1.ledgerSnapshot.formatted.payableBalance).toBe('500.00');
    expect(resE1.formatted.grossEarnings).toBe('2000.00');
    expect(resE1.formatted.netSettlementAmount).toBe('2000.00');
    expect(resE1.readOnly).toBe(true);
    expect(resE1.accountingSideEffects).toBe(false);

    const resE2 = await FinalSettlementCalculationService.calculate(env.superActor, {
      employeeId: e2Record.id,
    });
    // E2: 10/31 * 3100 = 1000.00 + E2-only prior payable 200.00 = 1200.00 (no E1 leakage)
    expect(resE2.previousEmployeeId).toBe(e1.id);
    expect(resE2.ledgerId).toBe(e2Record.ledgerId);
    expect(resE2.salaryComponents.formatted.proratedBasicSalary).toBe('1000.00');
    expect(resE2.ledgerSnapshot.formatted.payableBalance).toBe('200.00');
    expect(resE2.formatted.grossEarnings).toBe('1200.00');
    expect(resE2.formatted.netSettlementAmount).toBe('1200.00');
    expect(resE2.readOnly).toBe(true);
    expect(resE2.accountingSideEffects).toBe(false);

    const resE3 = await FinalSettlementCalculationService.calculate(env.superActor, {
      employeeId: e3Record.id,
    });
    // E3: 15/30 * 6000 = 3000.00 + 0.00 prior payable = 3000.00 (no E1 or E2 leakage)
    expect(resE3.previousEmployeeId).toBe(e2Record.id);
    expect(resE3.ledgerId).toBe(e3Record.ledgerId);
    expect(resE3.salaryComponents.formatted.proratedBasicSalary).toBe('3000.00');
    expect(resE3.ledgerSnapshot.formatted.payableBalance).toBe('0.00');
    expect(resE3.formatted.grossEarnings).toBe('3000.00');
    expect(resE3.formatted.netSettlementAmount).toBe('3000.00');
    expect(resE3.readOnly).toBe(true);
    expect(resE3.accountingSideEffects).toBe(false);

    expect(await testPrisma.journalEntry.count({ where: { companyId: env.companyId } })).toBe(journalCountBefore);
    expect(await testPrisma.finalSettlement.count({ where: { companyId: env.companyId } })).toBe(settlementCountBefore);
  });

  it('2. Rejects SALARY_EMPLOYEE voucher, isolates multi-employee voucher recovery, and runs concurrently with voucher posting without unresolved deadlock', async (ctx: any) => {
    assertIntegrationDbReady(ctx, { isDbConnected: isDbConnected && Boolean(testPrisma), blockedReason: blockedReason || undefined });
    if (!testPrisma) return;

    const env = await seedFoundation(testPrisma, 'P5EB2');

    const e1 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'E1-ADV-01',
      fullName: 'Bob E1',
      dateOfJoining: '2025-01-01',
      branchId: env.branchId,
      initialSalary: 3000,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    });
    const e2 = await EmployeeService.createEmployee(env.superActor, {
      employeeCode: 'E2-ADV-02',
      fullName: 'Carol E2',
      dateOfJoining: '2025-01-01',
      branchId: env.branchId,
      initialSalary: 3000,
      dailyWorkingHours: 8,
      monthlyLeaveAllowance: 4,
    });

    const e1Rec = await testPrisma.employee.findUniqueOrThrow({ where: { id: e1.id } });
    const e1AdvLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: env.companyId,
        groupId: env.assetGroupId,
        code: '1210-E1',
        name: 'Bob E1 Advance',
        employeeId: e1.id,
        paymentClassification: 'EMPLOYEE_ADVANCE',
        isActive: true,
      },
    });
    const e2AdvLedger = await testPrisma.accountLedger.create({
      data: {
        companyId: env.companyId,
        groupId: env.assetGroupId,
        code: '1210-E2',
        name: 'Carol E2 Advance',
        employeeId: e2.id,
        paymentClassification: 'EMPLOYEE_ADVANCE',
        isActive: true,
      },
    });

    const salaryPv = await testPrisma.paymentVoucher.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'PV-SAL-PG-1',
        voucherDate: new Date('2025-05-31T00:00:00.000Z'),
        category: 'SALARY_EMPLOYEE',
        paidToLedgerId: e1Rec.ledgerId!,
        paymentFromLedgerId: env.bankLedgerId,
        amount: new Decimal('500.0000'),
        narration: 'Ordinary salary payout',
        status: 'POSTED',
        createdByUserId: env.superAdminId,
      },
    });

    const sharedAdvPv = await testPrisma.paymentVoucher.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'PV-ADV-PG-1',
        voucherDate: new Date('2025-05-15T00:00:00.000Z'),
        category: 'EMPLOYEE_ADVANCE',
        paymentFromLedgerId: env.bankLedgerId,
        amount: new Decimal('1000.0000'),
        narration: 'Shared advance voucher',
        status: 'POSTED',
        createdByUserId: env.superAdminId,
        lines: {
          create: [
            { companyId: env.companyId, lineNumber: 1, ledgerId: e1AdvLedger.id, amount: new Decimal('300.0000') },
            { companyId: env.companyId, lineNumber: 2, ledgerId: e2AdvLedger.id, amount: new Decimal('700.0000') },
          ],
        },
      },
    });

    const postablePv = await testPrisma.paymentVoucher.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'PV-CONC-PG-1',
        voucherDate: new Date('2025-05-25T00:00:00.000Z'),
        category: 'EMPLOYEE_ADVANCE',
        paymentMethod: 'CASH',
        paidToLedgerId: e1AdvLedger.id,
        paymentFromLedgerId: env.bankLedgerId,
        amount: new Decimal('100.0000'),
        narration: 'Concurrency test voucher',
        status: 'APPROVED',
        createdByUserId: env.superAdminId,
        approvedByUserId: env.approverId,
        approvedAt: new Date(),
      },
    });

    const sameLedgerSalaryPv = await testPrisma.paymentVoucher.create({
      data: {
        companyId: env.companyId,
        voucherNumber: 'PV-CONC-LEDGER-1',
        voucherDate: new Date('2025-05-26T00:00:00.000Z'),
        category: 'SALARY_EMPLOYEE',
        paymentMethod: 'CASH',
        paidToLedgerId: e1Rec.ledgerId!,
        paymentFromLedgerId: env.bankLedgerId,
        amount: new Decimal('50.0000'),
        narration: 'Same-ledger concurrency test voucher',
        status: 'APPROVED',
        createdByUserId: env.superAdminId,
        approvedByUserId: env.approverId,
        approvedAt: new Date(),
      },
    });

    await EmployeeService.resignEmployee(env.superActor, e1.id, {
      resignationDate: '2025-06-01',
      lastWorkingDate: '2025-06-15',
      resignationReason: 'Personal',
    });

    // Reject ordinary SALARY_EMPLOYEE voucher
    await expect(
      FinalSettlementCalculationService.calculate(env.superActor, {
        employeeId: e1.id,
        selectedAdvanceRecoveries: [{ paymentVoucherId: salaryPv.id, recoveryAmount: '100.00' }],
      })
    ).rejects.toMatchObject({ statusCode: 400, errorCode: 'SALARY_VOUCHER_NOT_ADVANCE' });

    // Record E2's 700.00 recovery in DB; E1's 300.00 must remain available
    const e2Fs = await testPrisma.finalSettlement.create({
      data: {
        companyId: env.companyId,
        settlementNumber: 'FNF-E2-PG-1',
        employeeId: e2.id,
        status: 'DRAFT',
        outcome: 'ZERO',
        periodStartDate: new Date('2025-06-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2025-06-15T00:00:00.000Z'),
        settlementDate: new Date('2025-06-15T00:00:00.000Z'),
        createdByUserId: env.superAdminId,
      },
    });
    await testPrisma.finalSettlementAdvanceRecovery.create({
      data: {
        companyId: env.companyId,
        finalSettlementId: e2Fs.id,
        paymentVoucherId: sharedAdvPv.id,
        advanceLedgerId: e2AdvLedger.id,
        voucherAmountSnapshot: new Decimal('1000.0000'),
        recoveryAmount: new Decimal('700.0000'),
      },
    });

    const e1Calc = await FinalSettlementCalculationService.calculate(env.superActor, {
      employeeId: e1.id,
      selectedAdvanceRecoveries: [{ paymentVoucherId: sharedAdvPv.id, recoveryAmount: '300.00' }],
    });
    expect(e1Calc.formatted.advanceRecoveryTotal).toBe('300.00');
    expect(e1Calc.formatted.netSettlementAmount).toBe('1200.00');

    // Concurrent PaymentVoucher posting vs FinalSettlement calculation — must complete without unresolved 40P01 deadlock
    const [postOutcome, calcOutcome] = await Promise.allSettled([
      PaymentVoucherService.postPaymentVoucher(env.approverActor, postablePv.id, 'corr-p5eb-conc'),
      FinalSettlementCalculationService.calculate(env.superActor, {
        employeeId: e1.id,
        selectedAdvanceRecoveries: [{ paymentVoucherId: postablePv.id, recoveryAmount: '50.00' }],
      }),
    ]);

    expect(postOutcome.status).toBe('fulfilled');
    if (calcOutcome.status === 'rejected') {
      // Valid outcome if calc ran while voucher was still APPROVED (not POSTED) — must NOT be 40P01 deadlock!
      expect((calcOutcome.reason as any)?.code).not.toBe('40P01');
      expect((calcOutcome.reason as any)?.errorCode).toBe('ADVANCE_VOUCHER_NOT_POSTED');
    } else {
      expect(calcOutcome.value.formatted.advanceRecoveryTotal).toBe('50.00');
    }

    // Same-AccountLedger concurrency: PaymentVoucherService takes FOR UPDATE on e1Rec.ledgerId
    // while FinalSettlementCalculationService takes FOR SHARE on the exact same e1Rec.ledgerId row.
    const [sameLedgerPostOutcome, sameLedgerCalcOutcome] = await Promise.allSettled([
      PaymentVoucherService.postPaymentVoucher(env.approverActor, sameLedgerSalaryPv.id, 'corr-p5eb-same-ledger'),
      FinalSettlementCalculationService.calculate(env.superActor, {
        employeeId: e1.id,
      }),
    ]);

    expect(sameLedgerPostOutcome.status).toBe('fulfilled');
    expect(sameLedgerCalcOutcome.status).toBe('fulfilled');
    if (sameLedgerCalcOutcome.status === 'fulfilled') {
      // 1500.00 if calc snapshot began before voucher commit, or 1450.00 if after the 50.00 debit committed
      expect(['1450.00', '1500.00']).toContain(sameLedgerCalcOutcome.value.formatted.netSettlementAmount);
    }
  });
});
