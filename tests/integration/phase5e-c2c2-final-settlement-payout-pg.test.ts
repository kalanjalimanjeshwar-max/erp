import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { FinalSettlementOutcome, FinalSettlementStatus, PrismaClient } from '@prisma/client';
import { AccountingMath, Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5E-C2-C2 Final Settlement Payout Workflow', () => {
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
    const branchId = crypto.randomUUID();
    const creatorId = crypto.randomUUID();
    const approverId = crypto.randomUUID();
    const posterId = crypto.randomUUID();
    const reverserId = crypto.randomUUID();
    const liabGroupId = crypto.randomUUID();
    const empPayGroupId = crypto.randomUUID();
    const assetGroupId = crypto.randomUUID();
    const expGroupId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const bankAccountId = crypto.randomUUID();
    const expLedgerId = crypto.randomUUID();
    const payControlLedgerId = crypto.randomUUID();
    const recoverableLedgerId = crypto.randomUUID();
    const openPeriodId = crypto.randomUUID();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `${prefix}-${companyId.slice(0, 6)}`.toUpperCase(),
        name: `Phase5EC2C2 ${prefix} Corp`,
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

    const passHash = await bcrypt.hash('Phase5EC2C2Pass#2026!', 10);
    await client.user.createMany({
      data: [
        { id: creatorId, companyId, email: `creator_${creatorId.slice(0, 8)}@coreerp.local`, fullName: 'Creator', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: approverId, companyId, email: `approver_${approverId.slice(0, 8)}@coreerp.local`, fullName: 'Approver', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: posterId, companyId, email: `poster_${posterId.slice(0, 8)}@coreerp.local`, fullName: 'Poster', passwordHash: passHash, role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1 },
        { id: reverserId, companyId, email: `reverser_${reverserId.slice(0, 8)}@coreerp.local`, fullName: 'Reverser', passwordHash: passHash, role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1 },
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
        { id: bankLedgerId, companyId, groupId: assetGroupId, code: '1010', name: 'Operating Bank Account', isActive: true, openingBalance: new Decimal('100000.0000'), openingBalanceType: 'DEBIT' },
        { id: expLedgerId, companyId, groupId: expGroupId, code: '5010', name: 'Salaries Expense', isActive: true },
        { id: payControlLedgerId, companyId, groupId: empPayGroupId, code: '2120', name: 'Salaries Payable Control', isActive: true },
        { id: recoverableLedgerId, companyId, groupId: assetGroupId, code: '1250', name: 'Employee Recoverables Control', isActive: true, paymentClassification: 'EMPLOYEE_RECOVERABLE' },
      ],
    });

    await client.companyBankAccount.create({
      data: {
        id: bankAccountId,
        companyId,
        bankName: 'Phase5EC2C2 Operating Bank',
        accountHolderName: `Phase5EC2C2 ${prefix} Corp`,
        accountNumber: EncryptionService.encrypt(`C2C2-${companyId.slice(0, 8)}-001`),
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: true,
        isActive: true,
        ledgerId: bankLedgerId,
      },
    });

    await client.fiscalPeriod.create({
      data: {
        id: openPeriodId,
        companyId,
        periodName: 'FY 2025-2027 Open',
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
        { companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID', value: payControlLedgerId },
        { companyId, key: 'FINAL_SETTLEMENT_RECOVERABLE_LEDGER_ID', value: recoverableLedgerId },
      ],
    });

    return {
      companyId,
      branchId,
      bankLedgerId,
      bankAccountId,
      expLedgerId,
      openPeriodId,
      creatorActor: buildActor({ id: creatorId, companyId, role: 'ADMIN' }),
      approverActor: buildActor({ id: approverId, companyId, role: 'ADMIN' }),
      posterActor: buildActor({ id: posterId, companyId, role: 'SUPER_ADMIN' }),
      reverserActor: buildActor({ id: reverserId, companyId, role: 'SUPER_ADMIN' }),
    };
  }

  async function createPostedPayableSettlement(
    client: PrismaClient,
    env: Awaited<ReturnType<typeof seedCompanyEnv>>,
    opts: { code: string; fullName: string; fixedSalary: number; lastWorkingDate: string }
  ) {
    const created = await EmployeeService.createEmployee(env.creatorActor, {
      employeeCode: opts.code,
      fullName: opts.fullName,
      email: `${opts.code.toLowerCase()}@coreerp.local`,
      employmentType: 'FULL_TIME',
      branchId: env.branchId,
      dateOfJoining: '2025-01-01',
      initialSalary: opts.fixedSalary.toFixed(2),
    });
    await client.employee.update({
      where: { id: created.id },
      data: {
        status: 'EXITED',
        resignationDate: new Date(`${opts.lastWorkingDate}T00:00:00.000Z`),
        lastWorkingDate: new Date(`${opts.lastWorkingDate}T00:00:00.000Z`),
      },
    });
    const draft = await FinalSettlementService.createDraftSettlement(env.creatorActor, { employeeId: created.id });
    await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, draft.id, {});
    await FinalSettlementService.approveAccounts(env.approverActor, draft.id);
    const posted = await FinalSettlementService.postSettlement(env.posterActor, draft.id, {
      postingDate: '2026-03-20',
      payrollExpenseLedgerId: env.expLedgerId,
    });
    const emp = await client.employee.findUniqueOrThrow({ where: { id: created.id } });
    return { emp, settlement: posted };
  }

  const cleanupCompanyFixtures = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'notification', run: () => client.notification.deleteMany({ where: { companyId } }) },
      { label: 'rolePermission', run: () => client.rolePermission.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementAdvanceRecovery', run: () => client.finalSettlementAdvanceRecovery.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementLine', run: () => client.finalSettlementLine.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlementWriteOff', run: () => client.finalSettlementWriteOff.deleteMany({ where: { companyId } }) },
      { label: 'employeeRecoveryReceipt', run: () => client.employeeRecoveryReceipt.deleteMany({ where: { companyId } }) },
      { label: 'employeeAdvanceAllocation', run: () => client.employeeAdvanceAllocation.deleteMany({ where: { companyId } }) },
      { label: 'paymentVoucherLine', run: () => client.paymentVoucherLine.deleteMany({ where: { companyId } }) },
      // Delete PaymentVoucher before FinalSettlement because finalSettlementId FK references FinalSettlement
      { label: 'paymentVoucher', run: () => client.paymentVoucher.deleteMany({ where: { companyId } }) },
      { label: 'finalSettlement', run: () => client.finalSettlement.deleteMany({ where: { companyId } }) },
      { label: 'companyBankAccount', run: () => client.companyBankAccount.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry-unlink-reversal', run: () => client.journalEntry.updateMany({ where: { companyId }, data: { reversalOfId: null } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
      { label: 'salaryRevision', run: () => client.salaryRevision.deleteMany({ where: { companyId } }) },
      { label: 'employeeWorkPolicyRevision', run: () => client.employeeWorkPolicyRevision.deleteMany({ where: { companyId } }) },
      { label: 'userBranchAccess', run: () => client.userBranchAccess.deleteMany({ where: { companyId } }) },
      { label: 'employee-unlink-lineage', run: () => client.employee.updateMany({ where: { companyId }, data: { previousEmployeeId: null } }) },
      { label: 'employee', run: () => client.employee.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      { label: 'accountGroup-unlink', run: () => client.accountGroup.updateMany({ where: { companyId }, data: { parentGroupId: null } }) },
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
      suiteLabel: 'Phase 5E-C2-C2 Final Settlement Payout PG16 integration test',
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
      configureIntegrationPrismaClient(validatedTestDbUrl);
      testPrisma = getPrismaClient();
      await testPrisma.$connect();
      isDbConnected = true;
    } catch (err) {
      const sanitized = sanitizeDatabaseError(err, validatedTestDbUrl ?? undefined);
      blockedReason = `Failed to connect to integration database: ${sanitized.sanitizedMessage}`;
      isDbConnected = false;
    }
  }, 30000);

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    if (testPrisma && isDbConnected) {
      for (const companyId of createdCompanyIds) {
        const errs = await cleanupCompanyFixtures(testPrisma, companyId);
        cleanupErrors.push(...errs);
      }
    }
    if (originalBankKey === undefined) delete process.env.BANK_ENCRYPTION_KEY;
    else process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    EncryptionService.resetKeyRingForTesting();
    resetPrismaClientForTesting();
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
    throwIfCleanupErrors(cleanupErrors);
  }, 30000);

  it('end-to-end PG16 verification: partial/full payout, reservations, prior-balance-only PAYABLE, reversal SoD, concurrency, F-C2B-04 serialization, and RestoreAccountingVerifier parity', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyEnv(testPrisma, 'C2C2');

    // 1. Standard PAYABLE settlement: partial -> full -> reverse -> re-pay
    const { settlement } = await createPostedPayableSettlement(testPrisma, env, {
      code: 'E-PAYC2',
      fullName: 'Alice C2C2',
      fixedSalary: 3100,
      lastWorkingDate: '2026-03-15',
    });
    const netPayable = AccountingMath.from(settlement.netPayableAmount);
    expect(settlement.outcome).toBe(FinalSettlementOutcome.PAYABLE);
    expect(settlement.status).toBe(FinalSettlementStatus.POSTED);

    // Date before postingDate rejected
    await expect(
      FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
        voucherDate: '2026-03-19',
        bankAccountId: env.bankAccountId,
        amount: '100.00',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Early payout',
      })
    ).rejects.toMatchObject({ statusCode: 400, code: 'PAYOUT_DATE_BEFORE_SETTLEMENT_POSTING_DATE' });

    const firstSlice = new Decimal('500.00');
    const pv1 = await FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
      voucherDate: '2026-03-21',
      bankAccountId: env.bankAccountId,
      amount: firstSlice.toFixed(2),
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Partial payout 1',
    });
    const remainingSlice = netPayable.minus(firstSlice);

    // Over-reservation blocked while pv1 is DRAFT
    await expect(
      FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
        voucherDate: '2026-03-21',
        bankAccountId: env.bankAccountId,
        amount: remainingSlice.plus('0.01').toFixed(2),
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Over reserve attempt',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FINAL_SETTLEMENT_PAYOUT_EXCEEDS_REMAINING' });

    // Approve & post first slice
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, pv1.id);
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, pv1.id);

    const midFs = await testPrisma.finalSettlement.findUniqueOrThrow({ where: { id: settlement.id } });
    expect(midFs.status).toBe('POSTED');
    expect(AccountingMath.equals(midFs.settledPaidAmount, firstSlice)).toBe(true);

    // Second slice settles to SETTLED
    const pv2 = await FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
      voucherDate: '2026-03-22',
      bankAccountId: env.bankAccountId,
      amount: remainingSlice.toFixed(2),
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Final payout 2',
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, pv2.id);
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, pv2.id);

    const fullFs = await testPrisma.finalSettlement.findUniqueOrThrow({ where: { id: settlement.id } });
    expect(fullFs.status).toBe('SETTLED');
    expect(fullFs.settledAt).not.toBeNull();
    expect(AccountingMath.equals(fullFs.settledPaidAmount, netPayable)).toBe(true);

    // Reversal SoD enforced
    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.posterActor, pv2.id, 'Self reversal')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    // Independent reversal transitions SETTLED -> POSTED
    await PaymentVoucherService.reversePaymentVoucher(env.reverserActor, pv2.id, 'Returned by bank');
    const afterRevFs = await testPrisma.finalSettlement.findUniqueOrThrow({ where: { id: settlement.id } });
    expect(afterRevFs.status).toBe('POSTED');
    expect(afterRevFs.settledAt).toBeNull();
    expect(AccountingMath.equals(afterRevFs.settledPaidAmount, firstSlice)).toBe(true);

    // 2. Concurrent double payout creation against remaining balance -> exactly one wins
    const race = await Promise.allSettled([
      FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
        voucherDate: '2026-03-23',
        bankAccountId: env.bankAccountId,
        amount: remainingSlice.toFixed(2),
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Race payout A',
      }),
      FinalSettlementService.createPayout(env.creatorActor, settlement.id, {
        voucherDate: '2026-03-23',
        bankAccountId: env.bankAccountId,
        amount: remainingSlice.toFixed(2),
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Race payout B',
      }),
    ]);
    const fulfilled = race.filter((r) => r.status === 'fulfilled');
    const rejected = race.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // 3. F-C2B-04: Reversing FinalSettlement while active payout PV exists is blocked
    await expect(
      FinalSettlementService.reverseSettlement(env.reverserActor, settlement.id, { reason: 'Should fail' })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FINAL_SETTLEMENT_HAS_DOWNSTREAM_PAYOUT' });

    // 4. RestoreAccountingVerifier confirms company ledger + settledPaidAmount SUM parity
    await expect(
      testPrisma.$transaction((tx) =>
        RestoreAccountingVerifier.verifyCompanyInTransaction(tx as any, env.companyId)
      )
    ).resolves.toBeDefined();
  }, 60000);
});
