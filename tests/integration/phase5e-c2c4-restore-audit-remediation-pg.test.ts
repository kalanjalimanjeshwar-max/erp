import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  FinalSettlementOutcome,
  FinalSettlementStatus,
  PrismaClient,
  ReceiptStatus,
} from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  configureIntegrationPrismaClient,
  getPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { RestoreAccountingVerifier } from '../../src/server/services/restore-accounting-verifier.service.js';
import { verifyDatabaseConstraintParity } from '../../src/server/services/restore.service.js';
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

describe('PostgreSQL 16 Integration Test: Phase 5E-C2-C4 Security, Accounting & Restore Remediation', () => {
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
      suiteLabel: 'Phase 5E-C2-C4 Security, Accounting & Restore Remediation PG16 integration test',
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

  it('M-04: verifyDatabaseConstraintParity passes against live PostgreSQL 16 catalog (all Phase 5E indexes, 39 CHECK constraints, and 47 composite FKs)', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    await expect(
      testPrisma.$transaction(async (tx) => {
        await verifyDatabaseConstraintParity(tx, `pg16-c2c4-${crypto.randomUUID()}`);
      })
    ).resolves.toBeUndefined();
  });

  it('H-01, MED-01/02, M-01/02/03: verifies live PG16 direct PaymentVoucher RBAC/redaction and RestoreAccountingVerifier audit parity', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const companyId = crypto.randomUUID();
    const branch1Id = crypto.randomUUID();
    const branch2Id = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const approverId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const branchAdminId = crypto.randomUUID();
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

    await testPrisma.company.create({
      data: {
        id: companyId,
        code: `C2C4-${companyId.slice(0, 6)}`.toUpperCase(),
        name: 'Phase5EC2C4 Audit Remediation Corp',
        currency: 'USD',
        timezone: 'UTC',
      },
    });
    await testPrisma.branch.createMany({
      data: [
        { id: branch1Id, companyId, code: 'HQ', name: 'Headquarters', isHeadquarters: true, isActive: true },
        { id: branch2Id, companyId, code: 'BR2', name: 'Branch Two', isHeadquarters: false, isActive: true },
      ],
    });

    const passHash = await bcrypt.hash('Phase5EC2C4Pass#2026!', 10);
    await testPrisma.user.createMany({
      data: [
        { id: adminId, companyId, email: `admin_${adminId.slice(0, 8)}@coreerp.local`, fullName: 'Admin One', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: approverId, companyId, email: `approver_${approverId.slice(0, 8)}@coreerp.local`, fullName: 'Admin Two', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: superAdminId, companyId, email: `super_${superAdminId.slice(0, 8)}@coreerp.local`, fullName: 'Super Admin', passwordHash: passHash, role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1 },
        { id: branchAdminId, companyId, email: `ba_${branchAdminId.slice(0, 8)}@coreerp.local`, fullName: 'Branch Admin', passwordHash: passHash, role: 'BRANCH_ADMIN', isActive: true, tokenVersion: 1 },
      ],
    });
    await testPrisma.userBranchAccess.create({
      data: {
        companyId,
        userId: branchAdminId,
        branchId: branch1Id,
        isPrimary: true,
        isActive: true,
      },
    });

    await testPrisma.accountGroup.create({
      data: { id: liabGroupId, companyId, code: '2000', name: 'Current Liabilities', rootType: 'LIABILITY', isSystem: true },
    });
    await testPrisma.accountGroup.create({
      data: { id: empPayGroupId, companyId, code: '2100', name: 'Employee Payables', rootType: 'LIABILITY', parentGroupId: liabGroupId, isSystem: true },
    });
    await testPrisma.accountGroup.create({
      data: { id: assetGroupId, companyId, code: '1000', name: 'Current Assets', rootType: 'ASSET', isSystem: true },
    });
    await testPrisma.accountGroup.create({
      data: { id: expGroupId, companyId, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE', isSystem: true },
    });

    await testPrisma.accountLedger.createMany({
      data: [
        { id: bankLedgerId, companyId, branchId: branch1Id, groupId: assetGroupId, code: '1010', name: 'Branch 1 Bank', isActive: true, openingBalance: new Decimal('100000.0000'), openingBalanceType: 'DEBIT' },
        { id: expLedgerId, companyId, groupId: expGroupId, code: '5010', name: 'Salaries Expense', isActive: true },
        { id: payControlLedgerId, companyId, groupId: empPayGroupId, code: '2120', name: 'Salaries Payable Control', isActive: true },
        { id: recoverableLedgerId, companyId, branchId: branch1Id, groupId: assetGroupId, code: '1250', name: 'Employee Recoverables Control', isActive: true, paymentClassification: 'EMPLOYEE_RECOVERABLE' },
      ],
    });
    await testPrisma.companyBankAccount.create({
      data: {
        id: bankAccountId,
        companyId,
        branchId: branch1Id,
        bankName: 'HQ Operating Bank',
        accountHolderName: 'Phase5EC2C4 Corp',
        accountNumber: EncryptionService.encrypt(`C2C4-${companyId.slice(0, 8)}-001`),
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: true,
        isActive: true,
        ledgerId: bankLedgerId,
      },
    });
    await testPrisma.fiscalPeriod.create({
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
    await testPrisma.companySetting.createMany({
      data: [
        { companyId, key: 'PRORATION_POLICY', value: 'CALENDAR_DAYS' },
        { companyId, key: 'PAYROLL_EXPENSE_LEDGER_ID', value: expLedgerId },
        { companyId, key: 'PAYROLL_PAYABLE_LEDGER_ID', value: payControlLedgerId },
        { companyId, key: 'FINAL_SETTLEMENT_RECOVERABLE_LEDGER_ID', value: recoverableLedgerId },
      ],
    });

    const adminActor = buildActor({ id: adminId, companyId, role: 'ADMIN' });
    const approverActor = buildActor({ id: approverId, companyId, role: 'ADMIN' });
    const superActor = buildActor({ id: superAdminId, companyId, role: 'SUPER_ADMIN' });
    const branchAdminActor = buildActor({
      id: branchAdminId,
      companyId,
      role: 'BRANCH_ADMIN',
      allowedBranchIds: [branch1Id],
    });

    // Seed an exited employee + posted PAYABLE F&F settlement on Branch 1
    const emp1 = await EmployeeService.createEmployee(superActor, {
      employeeCode: 'C4-EMP1',
      fullName: 'C4 Payable Employee',
      email: 'c4emp1@coreerp.local',
      employmentType: 'FULL_TIME',
      branchId: branch1Id,
      dateOfJoining: '2025-01-01',
      initialSalary: '3100.00',
    });
    await testPrisma.employee.update({
      where: { id: emp1.id },
      data: {
        status: 'EXITED',
        resignationDate: new Date('2026-03-15T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
      },
    });
    const draftFs = await FinalSettlementService.createDraftSettlement(adminActor, { employeeId: emp1.id });
    await FinalSettlementService.calculateAndSaveSettlement(adminActor, draftFs.id, {});
    await FinalSettlementService.approveAccounts(approverActor, draftFs.id);
    const postedFs = await FinalSettlementService.postSettlement(superActor, draftFs.id, {
      postingDate: '2026-03-20',
      payrollExpenseLedgerId: expLedgerId,
    });
    const pv = await FinalSettlementService.createPayout(superActor, postedFs.id, {
      voucherDate: '2026-03-21',
      bankAccountId,
      amount: '200.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'C2-C4 H-01 payout',
    });

    // H-01 Part A: Revoke FINAL_SETTLEMENT permissions for ADMIN while keeping PAYMENT_VOUCHER permissions
    await testPrisma.rolePermission.createMany({
      data: [
        { companyId, role: 'ADMIN', module: 'FINAL_SETTLEMENT', action: 'VIEW', isGranted: false },
        { companyId, role: 'ADMIN', module: 'FINAL_SETTLEMENT', action: 'EDIT', isGranted: false },
        { companyId, role: 'ADMIN', module: 'FINAL_SETTLEMENT', action: 'APPROVE', isGranted: false },
      ],
    });

    await expect(
      PaymentVoucherService.updatePaymentVoucher(adminActor, pv.id, { narration: 'Bypass attempt' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });
    await expect(
      PaymentVoucherService.approvePaymentVoucher(approverActor, pv.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });
    await expect(
      PaymentVoucherService.getPaymentVoucherById(companyId, pv.id, undefined, adminActor)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });
    const adminList = await PaymentVoucherService.listPaymentVouchers(companyId, {}, adminActor);
    expect(adminList.some((v) => v.id === pv.id)).toBe(false);

    // H-01 Part B: BRANCH_ADMIN branch scope and financial redaction on direct GET endpoints
    await testPrisma.rolePermission.createMany({
      data: [
        { companyId, role: 'BRANCH_ADMIN', module: 'PAYMENT_VOUCHER', action: 'VIEW', isGranted: true },
        { companyId, role: 'BRANCH_ADMIN', module: 'FINAL_SETTLEMENT', action: 'VIEW', isGranted: true },
      ],
    });

    const baDetail = await PaymentVoucherService.getPaymentVoucherById(
      companyId,
      pv.id,
      undefined,
      branchAdminActor
    );
    expect(baDetail?.financialRedacted).toBe(true);
    expect(baDetail?.amount).toBeNull();
    expect(baDetail?.bankAccountId).toBeNull();
    expect(baDetail?.paymentFromLedgerId).toBeNull();

    // Seed a RECOVERABLE FinalSettlement + POSTED EmployeeRecoveryReceipt on Branch 1 for live verifier tests
    const emp2 = await EmployeeService.createEmployee(superActor, {
      employeeCode: 'C4-EMP2',
      fullName: 'C4 Recoverable Employee',
      email: 'c4emp2@coreerp.local',
      employmentType: 'FULL_TIME',
      branchId: branch1Id,
      dateOfJoining: '2025-01-01',
      initialSalary: '1000.00',
    });
    await testPrisma.employee.update({
      where: { id: emp2.id },
      data: {
        status: 'EXITED',
        resignationDate: new Date('2026-03-15T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
      },
    });
    const recJeId = crypto.randomUUID();
    const rcpJeId = crypto.randomUUID();
    const recFsId = crypto.randomUUID();
    const rcpId = crypto.randomUUID();
    await testPrisma.journalEntry.createMany({
      data: [
        {
          id: recJeId,
          companyId,
          branchId: branch1Id,
          fiscalPeriodId: openPeriodId,
          voucherNumber: 'JV-C4-REC-1',
          entryDate: new Date('2026-03-20T00:00:00.000Z'),
          narration: 'Recoverable F&F accrual',
          status: 'POSTED',
          totalDebit: new Decimal('500.0000'),
          totalCredit: new Decimal('500.0000'),
          createdByUserId: adminId,
          postedByUserId: superAdminId,
          postedAt: new Date('2026-03-20T10:00:00.000Z'),
        },
        {
          id: rcpJeId,
          companyId,
          branchId: branch1Id,
          fiscalPeriodId: openPeriodId,
          voucherNumber: 'JV-C4-RCP-1',
          entryDate: new Date('2026-03-21T00:00:00.000Z'),
          narration: 'Recovery receipt posting',
          status: 'POSTED',
          totalDebit: new Decimal('200.0000'),
          totalCredit: new Decimal('200.0000'),
          createdByUserId: adminId,
          postedByUserId: superAdminId,
          postedAt: new Date('2026-03-21T10:00:00.000Z'),
        },
      ],
    });
    await testPrisma.journalLine.createMany({
      data: [
        { companyId, branchId: branch1Id, journalId: recJeId, lineNumber: 1, ledgerId: recoverableLedgerId, debit: new Decimal('500.0000'), credit: new Decimal('0.0000') },
        { companyId, branchId: branch1Id, journalId: recJeId, lineNumber: 2, ledgerId: bankLedgerId, debit: new Decimal('0.0000'), credit: new Decimal('500.0000') },
        { companyId, branchId: branch1Id, journalId: rcpJeId, lineNumber: 1, ledgerId: bankLedgerId, debit: new Decimal('200.0000'), credit: new Decimal('0.0000') },
        { companyId, branchId: branch1Id, journalId: rcpJeId, lineNumber: 2, ledgerId: recoverableLedgerId, debit: new Decimal('0.0000'), credit: new Decimal('200.0000') },
      ],
    });
    await testPrisma.finalSettlement.create({
      data: {
        id: recFsId,
        companyId,
        branchId: branch1Id,
        settlementNumber: 'FNF-C4-REC-001',
        employeeId: emp2.id,
        status: FinalSettlementStatus.POSTED,
        outcome: FinalSettlementOutcome.RECOVERABLE,
        currency: 'USD',
        periodStartDate: new Date('2026-03-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
        settlementDate: new Date('2026-03-20T00:00:00.000Z'),
        postingDate: new Date('2026-03-20T00:00:00.000Z'),
        recoverableLedgerId,
        grossEarnings: new Decimal('0.0000'),
        totalDeductions: new Decimal('500.0000'),
        advanceRecoveryTotal: new Decimal('0.0000'),
        priorLedgerBalanceSnapshot: new Decimal('0.0000'),
        newEarningsTotal: new Decimal('0.0000'),
        newDeductionsTotal: new Decimal('500.0000'),
        netSettlementAmount: new Decimal('-500.0000'),
        netPayableAmount: new Decimal('0.0000'),
        settledPaidAmount: new Decimal('0.0000'),
        recoverableInitialAmount: new Decimal('500.0000'),
        recoverableCollectedAmount: new Decimal('200.0000'),
        recoverableWrittenOffAmount: new Decimal('0.0000'),
        recoverableRemainingAmount: new Decimal('300.0000'),
        journalEntryId: recJeId,
        createdByUserId: adminId,
        accountsApprovedByUserId: approverId,
        postedByUserId: superAdminId,
      },
    });
    await testPrisma.employeeRecoveryReceipt.create({
      data: {
        id: rcpId,
        companyId,
        branchId: branch1Id,
        receiptNumber: 'ERR-C4-001',
        receiptDate: new Date('2026-03-21T00:00:00.000Z'),
        employeeId: emp2.id,
        finalSettlementId: recFsId,
        currency: 'USD',
        amount: new Decimal('200.0000'),
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId,
        receivingLedgerId: bankLedgerId,
        recoverableLedgerId,
        journalEntryId: rcpJeId,
        status: ReceiptStatus.POSTED,
        createdByUserId: adminId,
      },
    });

    // Baseline live PG16 RestoreAccountingVerifier succeeds
    const validReport = await testPrisma.$transaction((tx) =>
      RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyId)
    );
    expect(validReport.verified).toBe(true);

    // M-01 / M-02 / M-03 / MED-01 / MED-02 live PG16 rollback checks
    await expect(
      testPrisma.$transaction(async (tx) => {
        await tx.employeeRecoveryReceipt.update({
          where: { id: rcpId },
          data: { branchId: branch2Id },
        });
        await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyId);
      })
    ).rejects.toThrow(/Cross-branch mismatch/);

    await expect(
      testPrisma.$transaction(async (tx) => {
        await tx.companyBankAccount.update({
          where: { id: bankAccountId },
          data: { ledgerId: null },
        });
        await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyId);
      })
    ).rejects.toThrow(/missing a mapped ledgerId/);

    await expect(
      testPrisma.$transaction(async (tx) => {
        await tx.finalSettlement.update({
          where: { id: recFsId },
          data: {
            recoverableCollectedAmount: new Decimal('100.0000'),
            recoverableRemainingAmount: new Decimal('400.0000'),
          },
        });
        await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyId);
      })
    ).rejects.toThrow(/recoverableCollectedAmount.*!= sum\(POSTED EmployeeRecoveryReceipt\.amount\)/);

    await expect(
      testPrisma.$transaction(async (tx) => {
        await tx.employeeRecoveryReceipt.update({
          where: { id: rcpId },
          data: { receiptDate: new Date('2026-03-19T00:00:00.000Z') },
        });
        await RestoreAccountingVerifier.verifyCompanyInTransaction(tx, companyId);
      })
    ).rejects.toThrow(/Decision D4/);
  }, 30000);
});
