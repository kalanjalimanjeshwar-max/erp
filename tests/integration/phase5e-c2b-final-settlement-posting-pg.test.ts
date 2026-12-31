import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  EmployeeAdvanceAllocationStatus,
  FinalSettlementOutcome,
  FinalSettlementStatus,
  PrismaClient,
} from '@prisma/client';
import { AccountingMath, Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { EmployeeAdvanceAllocationService } from '../../src/server/services/employee-advance-allocation.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5E-C2-B Final Settlement Posting & Reversal Safety', () => {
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

  async function computeLiveEmployeePayableBalance(
    client: PrismaClient,
    companyId: string,
    ledgerId: string
  ): Promise<Decimal> {
    const ledger = await client.accountLedger.findUniqueOrThrow({ where: { id: ledgerId } });
    const lines = await client.journalLine.findMany({
      where: {
        companyId,
        ledgerId,
        journal: { companyId, status: { in: ['POSTED', 'REVERSED'] } },
      },
      select: { debit: true, credit: true },
    });
    const opening = AccountingMath.from(ledger.openingBalance || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    let totalDr = ledger.openingBalanceType === 'DEBIT' ? opening : new Decimal(0);
    let totalCr = ledger.openingBalanceType === 'CREDIT' ? opening : new Decimal(0);
    for (const l of lines) {
      totalDr = totalDr.plus(AccountingMath.from(l.debit || 0));
      totalCr = totalCr.plus(AccountingMath.from(l.credit || 0));
    }
    return totalCr.minus(totalDr).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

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
    const travelExpLedgerId = crypto.randomUUID();
    const payControlLedgerId = crypto.randomUUID();
    const pooledAdvLedgerId = crypto.randomUUID();
    const recoverableLedgerId = crypto.randomUUID();
    const openPeriodId = crypto.randomUUID();
    const closedPeriodId = crypto.randomUUID();

    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `${prefix}-${companyId.slice(0, 6)}`.toUpperCase(),
        name: `Phase5EC2B ${prefix} Corp`,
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

    const passHash = await bcrypt.hash('Phase5EC2BPass#2026!', 10);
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
          fullName: 'Approver Admin',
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
          id: reverserId,
          companyId,
          email: `reverser_${reverserId.slice(0, 8)}@coreerp.local`,
          fullName: 'Reverser SuperAdmin',
          passwordHash: passHash,
          role: 'SUPER_ADMIN',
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
        { id: bankLedgerId, companyId, groupId: assetGroupId, code: '1010', name: 'Operating Bank Account', isActive: true, openingBalance: new Decimal('50000.0000'), openingBalanceType: 'DEBIT' },
        { id: expLedgerId, companyId, groupId: expGroupId, code: '5010', name: 'Salaries Expense', isActive: true },
        { id: travelExpLedgerId, companyId, groupId: expGroupId, code: '5020', name: 'Travel & Relocation Expense', isActive: true },
        { id: payControlLedgerId, companyId, groupId: empPayGroupId, code: '2120', name: 'Salaries Payable Control', isActive: true },
        { id: pooledAdvLedgerId, companyId, groupId: assetGroupId, code: '1240', name: 'Staff Salary Advances', isActive: true, paymentClassification: 'EMPLOYEE_ADVANCE' },
        { id: recoverableLedgerId, companyId, groupId: assetGroupId, code: '1250', name: 'Employee Recoverables Control', isActive: true, paymentClassification: 'EMPLOYEE_RECOVERABLE' },
      ],
    });

    await client.companyBankAccount.create({
      data: {
        id: bankAccountId,
        companyId,
        bankName: 'Phase5EC2B Operating Bank',
        accountHolderName: `Phase5EC2B ${prefix} Corp`,
        accountNumber: EncryptionService.encrypt(`C2B-${companyId.slice(0, 8)}-001`),
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: true,
        isActive: true,
        ledgerId: bankLedgerId,
      },
    });

    await client.fiscalPeriod.createMany({
      data: [
        {
          id: closedPeriodId,
          companyId,
          periodName: 'FY 2024 Closed',
          fiscalYear: 2024,
          periodNumber: 1,
          startDate: new Date('2024-01-01T00:00:00.000Z'),
          endDate: new Date('2024-12-31T00:00:00.000Z'),
          status: 'CLOSED',
          isLocked: true,
        },
        {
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
      ],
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
      travelExpLedgerId,
      pooledAdvLedgerId,
      recoverableLedgerId,
      openPeriodId,
      closedPeriodId,
      creatorActor: buildActor({ id: creatorId, companyId, role: 'ADMIN' }),
      approverActor: buildActor({ id: approverId, companyId, role: 'ADMIN' }),
      posterActor: buildActor({ id: posterId, companyId, role: 'SUPER_ADMIN' }),
      reverserActor: buildActor({ id: reverserId, companyId, role: 'SUPER_ADMIN' }),
    };
  }

  async function createExitedEmployee(
    client: PrismaClient,
    env: Awaited<ReturnType<typeof seedCompanyEnv>>,
    opts: {
      code: string;
      fullName: string;
      fixedSalary: number;
      dateOfJoining: string;
      lastWorkingDate: string;
    }
  ) {
    const created = await EmployeeService.createEmployee(env.creatorActor, {
      employeeCode: opts.code,
      fullName: opts.fullName,
      email: `${opts.code.toLowerCase()}@coreerp.local`,
      employmentType: 'FULL_TIME',
      branchId: env.branchId,
      dateOfJoining: opts.dateOfJoining,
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

    const emp = await client.employee.findUniqueOrThrow({ where: { id: created.id } });
    return emp;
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
      { label: 'finalSettlement', run: () => client.finalSettlement.deleteMany({ where: { companyId } }) },
      { label: 'employeeAdvanceAllocation', run: () => client.employeeAdvanceAllocation.deleteMany({ where: { companyId } }) },
      { label: 'paymentVoucherLine', run: () => client.paymentVoucherLine.deleteMany({ where: { companyId } }) },
      { label: 'paymentVoucher', run: () => client.paymentVoucher.deleteMany({ where: { companyId } }) },
      { label: 'companyBankAccount', run: () => client.companyBankAccount.deleteMany({ where: { companyId } }) },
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
      suiteLabel: 'Phase 5E-C2-B Final Settlement Posting PG16 integration test',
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
    if (originalBankKey === undefined) {
      delete process.env.BANK_ENCRYPTION_KEY;
    } else {
      process.env.BANK_ENCRYPTION_KEY = originalBankKey;
    }
    EncryptionService.resetKeyRingForTesting();
    resetPrismaClientForTesting();
    await disconnectIntegrationClients([{ label: 'testPrisma', client: testPrisma }]);
    throwIfCleanupErrors(cleanupErrors);
  }, 30000);

  it('end-to-end PG16 verification: PAYABLE (H-6 + pooled advance allocation), RECOVERABLE, Pure ZERO, Activity-offsetting ZERO, Prior-balance-only PAYABLE, drift, closed period, concurrency, bypasses, and reversal restoration', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyEnv(testPrisma, 'C2B');

    // =========================================================================
    // 1. PAYABLE with H-6 prior credit balance + pooled EmployeeAdvanceAllocation
    // =========================================================================
    const empPayable = await createExitedEmployee(testPrisma, env, {
      code: 'E-PAY1',
      fullName: 'Alice Payable',
      fixedSalary: 3100, // March 2026 has 31 days -> 15 days = 1500.00
      dateOfJoining: '2025-01-01',
      lastWorkingDate: '2026-03-15',
    });

    // Establish prior unpaid credit balance of $500 using permitted non-payroll Travel & Relocation Expense
    await JournalService.createJournal(env.creatorActor, {
      entryDate: '2026-02-28',
      narration: 'Prior approved travel reimbursement owed to Alice',
      autoPost: true,
      lines: [
        { ledgerId: env.travelExpLedgerId, debit: '500.0000', credit: '0.0000', description: 'Relocation reimbursement' },
        { ledgerId: empPayable.ledgerId!, debit: '0.0000', credit: '500.0000', description: 'Credit employee payable' },
      ],
    });

    // Create & post a pooled Employee Advance Payment Voucher of $800 and allocate $600 to Alice
    const advPv = await PaymentVoucherService.createPaymentVoucher(env.creatorActor, {
      voucherDate: '2026-03-05',
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: env.pooledAdvLedgerId,
      bankAccountId: env.bankAccountId,
      paymentMethod: 'BANK_TRANSFER',
      amount: '800.0000',
      narration: 'Pooled salary advance disbursement',
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, advPv.id, 'Approved');
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, advPv.id);

    const alloc = await EmployeeAdvanceAllocationService.createAllocation(env.creatorActor, {
      paymentVoucherId: advPv.id,
      employeeId: empPayable.id,
      allocatedAmount: '600.0000',
      notes: 'Alice advance share',
    });
    await EmployeeAdvanceAllocationService.approveAllocation(env.approverActor, alloc.id, 'Approved');

    // Create, calculate (recovering $400 of $600 allocation), approve, and post Final Settlement
    const fnfPay = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empPayable.id,
    });
    const calcPay = await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, fnfPay.id, {
      selectedAdvanceRecoveries: [
        {
          paymentVoucherId: advPv.id,
          advanceAllocationId: alloc.id,
          recoveryAmount: '400.0000',
          notes: 'Recover $400 of $600 advance',
        },
      ],
    });
    // Expected: prior 500 + newEarnings 1500 - advanceRecovery 400 = 1600 PAYABLE
    expect(calcPay.outcome).toBe('PAYABLE');
    expect(calcPay.netPayableAmount).toBe('1600.0000');

    await FinalSettlementService.approveAccounts(env.approverActor, fnfPay.id, 'Accounts OK');

    // Closed FiscalPeriod must fail atomically (no journal, no allocation mutation)
    await expect(
      FinalSettlementService.postSettlement(env.posterActor, fnfPay.id, {
        postingDate: '2024-06-15',
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    const allocAfterClosedFail = await testPrisma.employeeAdvanceAllocation.findUniqueOrThrow({
      where: { id: alloc.id },
    });
    expect(allocAfterClosedFail.status).toBe(EmployeeAdvanceAllocationStatus.APPROVED);
    expect(AccountingMath.from(allocAfterClosedFail.recoveredAmount).toFixed(4)).toBe('0.0000');

    // Concurrent posting test: exactly 1 succeeds, 1 rejects with 409
    const postRace = await Promise.allSettled([
      FinalSettlementService.postSettlement(env.posterActor, fnfPay.id, { postingDate: '2026-03-20' }),
      FinalSettlementService.postSettlement(env.posterActor, fnfPay.id, { postingDate: '2026-03-20' }),
    ]);
    const postFulfilled = postRace.filter((r) => r.status === 'fulfilled');
    const postRejected = postRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(postFulfilled).toHaveLength(1);
    expect(postRejected).toHaveLength(1);
    expect((postRejected[0].reason as any)?.statusCode).toBe(409);

    const postedPay = (postFulfilled[0] as PromiseFulfilledResult<any>).value;
    expect(postedPay.status).toBe(FinalSettlementStatus.POSTED);
    expect(postedPay.journalEntryId).toBeTruthy();

    // Verify Employee Main Ledger closing balance === 1600.00 (500 prior + 1100 net credit)
    const liveBalAfterPayPost = await computeLiveEmployeePayableBalance(
      testPrisma,
      env.companyId,
      empPayable.ledgerId!
    );
    expect(liveBalAfterPayPost.toFixed(2)).toBe('1600.00');

    // Verify EmployeeAdvanceAllocation updated atomically to PARTIALLY_RECOVERED (400 recovered, 200 remaining)
    const allocAfterPost = await testPrisma.employeeAdvanceAllocation.findUniqueOrThrow({
      where: { id: alloc.id },
    });
    expect(allocAfterPost.status).toBe(EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED);
    expect(AccountingMath.from(allocAfterPost.recoveredAmount).toFixed(4)).toBe('400.0000');
    expect(AccountingMath.from(allocAfterPost.remainingAmount).toFixed(4)).toBe('200.0000');

    // Verify direct General Journal reversal bypass is blocked with 409 SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN
    await expect(
      JournalService.reverseJournal(env.reverserActor, postedPay.journalEntryId, 'Direct bypass')
    ).rejects.toMatchObject({ statusCode: 409, code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN' });

    // Verify PaymentVoucher reversal is blocked while active FinalSettlementAdvanceRecovery exists
    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.reverserActor, advPv.id, 'Bypass PV reversal')
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_VOUCHER_HAS_ACTIVE_FINAL_SETTLEMENT_RECOVERY',
    });

    // Verify Reversal SoD (poster cannot self-reverse)
    await expect(
      FinalSettlementService.reverseSettlement(env.posterActor, fnfPay.id, { reason: 'Self reverse' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_REVERSAL_SOD_VIOLATION' });

    // Concurrent reversal test: exactly 1 succeeds, 1 rejects with 409
    const revRace = await Promise.allSettled([
      FinalSettlementService.reverseSettlement(env.reverserActor, fnfPay.id, { reason: 'Correction needed' }),
      FinalSettlementService.reverseSettlement(env.reverserActor, fnfPay.id, { reason: 'Correction needed' }),
    ]);
    const revFulfilled = revRace.filter((r) => r.status === 'fulfilled');
    const revRejected = revRace.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(revFulfilled).toHaveLength(1);
    expect(revRejected).toHaveLength(1);
    expect((revRejected[0].reason as any)?.statusCode).toBe(409);

    // Verify Employee Main Ledger restored back to prior 500.00 and Advance Allocation restored to APPROVED (0 recovered, 600 remaining)
    const liveBalAfterRev = await computeLiveEmployeePayableBalance(
      testPrisma,
      env.companyId,
      empPayable.ledgerId!
    );
    expect(liveBalAfterRev.toFixed(2)).toBe('500.00');

    const allocAfterRev = await testPrisma.employeeAdvanceAllocation.findUniqueOrThrow({
      where: { id: alloc.id },
    });
    expect(allocAfterRev.status).toBe(EmployeeAdvanceAllocationStatus.APPROVED);
    expect(AccountingMath.from(allocAfterRev.recoveredAmount).toFixed(4)).toBe('0.0000');
    expect(AccountingMath.from(allocAfterRev.remainingAmount).toFixed(4)).toBe('600.0000');

    // Verify replacement Final Settlement can now be created for the same employee after reversal
    const replacement = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empPayable.id,
    });
    expect(replacement.status).toBe(FinalSettlementStatus.DRAFT);
    await FinalSettlementService.cancelSettlement(env.creatorActor, replacement.id, 'Cleanup');

    // =========================================================================
    // 2. RECOVERABLE outcome (EMPLOYEE_RECOVERABLE debit, Employee Main Ledger closes to 0.00)
    // =========================================================================
    const empRec = await createExitedEmployee(testPrisma, env, {
      code: 'E-REC1',
      fullName: 'Bob Recoverable',
      fixedSalary: 3100, // 5 days in March = 500.00
      dateOfJoining: '2025-01-01',
      lastWorkingDate: '2026-03-05',
    });

    const advPv2 = await PaymentVoucherService.createPaymentVoucher(env.creatorActor, {
      voucherDate: '2026-03-02',
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: env.pooledAdvLedgerId,
      bankAccountId: env.bankAccountId,
      paymentMethod: 'BANK_TRANSFER',
      amount: '900.0000',
      narration: 'Advance for Bob',
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, advPv2.id, 'Approved');
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, advPv2.id);

    const alloc2 = await EmployeeAdvanceAllocationService.createAllocation(env.creatorActor, {
      paymentVoucherId: advPv2.id,
      employeeId: empRec.id,
      allocatedAmount: '900.0000',
    });
    await EmployeeAdvanceAllocationService.approveAllocation(env.approverActor, alloc2.id, 'Approved');

    const fnfRec = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empRec.id,
    });
    await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, fnfRec.id, {
      selectedAdvanceRecoveries: [
        { paymentVoucherId: advPv2.id, advanceAllocationId: alloc2.id, recoveryAmount: '900.0000' },
      ],
    });
    await FinalSettlementService.approveAccounts(env.approverActor, fnfRec.id, 'OK');
    const postedRec = await FinalSettlementService.postSettlement(env.posterActor, fnfRec.id, {
      postingDate: '2026-03-21',
    });
    expect(postedRec.status).toBe(FinalSettlementStatus.POSTED);
    expect(postedRec.outcome).toBe(FinalSettlementOutcome.RECOVERABLE);
    expect(postedRec.recoverableLedgerId).toBe(env.recoverableLedgerId);

    const bobEmpBal = await computeLiveEmployeePayableBalance(testPrisma, env.companyId, empRec.ledgerId!);
    expect(bobEmpBal.toFixed(2)).toBe('0.00');

    // =========================================================================
    // 3. Pure ZERO -> SETTLED directly (no journal, non-reversible)
    // =========================================================================
    const empPureZero = await createExitedEmployee(testPrisma, env, {
      code: 'E-ZER1',
      fullName: 'Cara Zero',
      fixedSalary: 0,
      dateOfJoining: '2025-01-01',
      lastWorkingDate: '2026-03-10',
    });
    const fnfZero = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empPureZero.id,
    });
    await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, fnfZero.id, {});
    await FinalSettlementService.approveAccounts(env.approverActor, fnfZero.id, 'OK');
    const postedZero = await FinalSettlementService.postSettlement(env.posterActor, fnfZero.id, {
      postingDate: '2026-03-21',
    });
    expect(postedZero.status).toBe(FinalSettlementStatus.SETTLED);
    expect(postedZero.journalEntryId).toBeNull();

    await expect(
      FinalSettlementService.reverseSettlement(env.reverserActor, fnfZero.id, { reason: 'Try reverse' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE' });

    // =========================================================================
    // 4. Activity-offsetting ZERO -> creates balanced journal & transitions to POSTED
    // =========================================================================
    const empActZero = await createExitedEmployee(testPrisma, env, {
      code: 'E-AZ1',
      fullName: 'Dan ActivityZero',
      fixedSalary: 3100, // 10 days = 1000.00
      dateOfJoining: '2025-01-01',
      lastWorkingDate: '2026-03-10',
    });
    const advPv3 = await PaymentVoucherService.createPaymentVoucher(env.creatorActor, {
      voucherDate: '2026-03-02',
      category: 'EMPLOYEE_ADVANCE',
      paidToLedgerId: env.pooledAdvLedgerId,
      bankAccountId: env.bankAccountId,
      paymentMethod: 'BANK_TRANSFER',
      amount: '1000.0000',
      narration: 'Advance for Dan',
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, advPv3.id, 'Approved');
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, advPv3.id);

    const alloc3 = await EmployeeAdvanceAllocationService.createAllocation(env.creatorActor, {
      paymentVoucherId: advPv3.id,
      employeeId: empActZero.id,
      allocatedAmount: '1000.0000',
    });
    await EmployeeAdvanceAllocationService.approveAllocation(env.approverActor, alloc3.id, 'Approved');

    const fnfActZero = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empActZero.id,
    });
    await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, fnfActZero.id, {
      selectedAdvanceRecoveries: [
        { paymentVoucherId: advPv3.id, advanceAllocationId: alloc3.id, recoveryAmount: '1000.0000' },
      ],
    });
    await FinalSettlementService.approveAccounts(env.approverActor, fnfActZero.id, 'OK');
    const postedActZero = await FinalSettlementService.postSettlement(env.posterActor, fnfActZero.id, {
      postingDate: '2026-03-21',
    });
    expect(postedActZero.status).toBe(FinalSettlementStatus.POSTED);
    expect(postedActZero.journalEntryId).toBeTruthy();

    // =========================================================================
    // 5. Prior-balance-only PAYABLE (no journal) + Live Balance Drift Check
    // =========================================================================
    const empPriorOnly = await createExitedEmployee(testPrisma, env, {
      code: 'E-PRI1',
      fullName: 'Eve PriorOnly',
      fixedSalary: 0,
      dateOfJoining: '2025-01-01',
      lastWorkingDate: '2026-03-10',
    });

    await JournalService.createJournal(env.creatorActor, {
      entryDate: '2026-02-28',
      narration: 'Prior approved reimbursement for Eve',
      autoPost: true,
      lines: [
        { ledgerId: env.travelExpLedgerId, debit: '350.0000', credit: '0.0000', description: 'Travel' },
        { ledgerId: empPriorOnly.ledgerId!, debit: '0.0000', credit: '350.0000', description: 'Owed to Eve' },
      ],
    });

    const fnfPrior = await FinalSettlementService.createDraftSettlement(env.creatorActor, {
      employeeId: empPriorOnly.id,
    });
    await FinalSettlementService.calculateAndSaveSettlement(env.creatorActor, fnfPrior.id, {});
    await FinalSettlementService.approveAccounts(env.approverActor, fnfPrior.id, 'OK');

    // Trigger balance drift via an extra $50 journal after approval
    const driftJournal = await JournalService.createJournal(env.creatorActor, {
      entryDate: '2026-03-12',
      narration: 'Late expense credit causing drift',
      autoPost: true,
      lines: [
        { ledgerId: env.travelExpLedgerId, debit: '50.0000', credit: '0.0000', description: 'Late travel' },
        { ledgerId: empPriorOnly.ledgerId!, debit: '0.0000', credit: '50.0000', description: 'Late credit' },
      ],
    });

    await expect(
      FinalSettlementService.postSettlement(env.posterActor, fnfPrior.id, { postingDate: '2026-03-21' })
    ).rejects.toMatchObject({ statusCode: 409, code: 'EMPLOYEE_LEDGER_BALANCE_DRIFT' });

    // Reverse the drift journal so balance returns to 350.00, then post Prior-balance-only PAYABLE without journal
    await JournalService.reverseJournal(env.reverserActor, driftJournal.id, 'Remove late drift');

    const postedPrior = await FinalSettlementService.postSettlement(env.posterActor, fnfPrior.id, {
      postingDate: '2026-03-21',
    });
    expect(postedPrior.status).toBe(FinalSettlementStatus.POSTED);
    expect(postedPrior.journalEntryId).toBeNull();

    // Reverse Prior-balance-only PAYABLE cleanly (no reversal journal)
    const reversedPrior = await FinalSettlementService.reverseSettlement(
      env.reverserActor,
      fnfPrior.id,
      { reason: 'Reversing prior-balance-only PAYABLE' }
    );
    expect(reversedPrior.status).toBe(FinalSettlementStatus.REVERSED);
    expect(reversedPrior.reversalJournalEntryId).toBeNull();

    // =========================================================================
    // 6. Phase 5E-C2-B Audit Hardening Checks (F-C2B-01, F-C2B-02, F-C2B-03)
    // =========================================================================

    // F-C2B-01: PostgreSQL CHECK rejects no-journal ZERO settlement with non-zero priorLedgerBalanceSnapshot
    await expect(
      testPrisma.$executeRaw`
        UPDATE "FinalSettlement"
        SET "priorLedgerBalanceSnapshot" = 50.0000
        WHERE "id" = ${fnfZero.id}::uuid
      `
    ).rejects.toThrow(/FinalSettlement_posted_journal_chk/);

    // F-C2B-02: PostgreSQL CHECK rejects REVERSED settlement with NULL or self reversedByUserId
    await expect(
      testPrisma.$executeRaw`
        UPDATE "FinalSettlement"
        SET "reversedByUserId" = NULL
        WHERE "id" = ${fnfPrior.id}::uuid
      `
    ).rejects.toThrow(/FinalSettlement_reversed_actor_sod_chk/);

    await expect(
      testPrisma.$executeRaw`
        UPDATE "FinalSettlement"
        SET "reversedByUserId" = "postedByUserId"
        WHERE "id" = ${fnfPrior.id}::uuid
      `
    ).rejects.toThrow(/FinalSettlement_reversed_actor_sod_chk/);

    // F-C2B-03: Direct JournalService.postJournal blocks FNF_POST: draft journal
    const fnfDraftJournal = await testPrisma.journalEntry.create({
      data: {
        companyId: env.companyId,
        voucherNumber: `JV-FNF-DRAFT-${Date.now()}`,
        entryDate: new Date('2026-03-21T00:00:00.000Z'),
        narration: 'Synthetic FNF draft bypass probe',
        status: 'DRAFT',
        idempotencyKey: `FNF_POST:probe-${Date.now()}`,
        totalDebit: '10.0000',
        totalCredit: '10.0000',
        createdByUserId: env.creatorActor.id,
        lines: {
          create: [
            {
              companyId: env.companyId,
              ledgerId: env.travelExpLedgerId,
              lineNumber: 1,
              debit: '10.0000',
              credit: '0.0000',
              description: 'Debit probe',
            },
            {
              companyId: env.companyId,
              ledgerId: env.bankLedgerId,
              lineNumber: 2,
              debit: '0.0000',
              credit: '10.0000',
              description: 'Credit probe',
            },
          ],
        },
      },
    });
    await expect(
      JournalService.postJournal(env.posterActor, fnfDraftJournal.id)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'SUBLEDGER_LINKED_VOUCHER',
    });
  }, 60000);
});
