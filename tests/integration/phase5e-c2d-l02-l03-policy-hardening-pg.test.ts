import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  FinalSettlementOutcome,
  FinalSettlementStatus,
  PaymentMethod,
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

describe('PostgreSQL 16 Integration Test: Phase 5E-C2-D Policy Hardening (L-02 & L-03)', () => {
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
    allowedBranchIds: [],
    defaultBranchId: null,
    isCompanyWide: true,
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
      suiteLabel: 'Phase 5E-C2-D Policy Hardening (L-02 & L-03) PG16 integration test',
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

  async function seedCompanyEnv(client: PrismaClient) {
    const companyId = crypto.randomUUID();
    createdCompanyIds.add(companyId);

    const branchId = crypto.randomUUID();
    const makerId = crypto.randomUUID();
    const approverId = crypto.randomUUID();
    const posterId = crypto.randomUUID();
    const reverserId = crypto.randomUUID();
    const assetGroupId = crypto.randomUUID();
    const liabGroupId = crypto.randomUUID();
    const empPayGroupId = crypto.randomUUID();
    const expGroupId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const clearingLedgerId = crypto.randomUUID();
    const cashLedgerId = crypto.randomUUID();
    const recoverableLedgerId = crypto.randomUUID();
    const expLedgerId = crypto.randomUUID();
    const payControlLedgerId = crypto.randomUUID();
    const vendorLedgerId = crypto.randomUUID();
    const bankAccountId = crypto.randomUUID();
    const periodId = crypto.randomUUID();

    const passHash = await bcrypt.hash('TestPass123!', 4);

    await client.company.create({
      data: {
        id: companyId,
        code: `C2D-${companyId.slice(0, 6).toUpperCase()}`,
        name: `C2D Policy Corp ${companyId.slice(0, 6)}`,
        currency: 'USD',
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
    await client.user.createMany({
      data: [
        { id: makerId, companyId, email: `maker_${makerId.slice(0, 8)}@coreerp.local`, fullName: 'Maker', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: approverId, companyId, email: `approver_${approverId.slice(0, 8)}@coreerp.local`, fullName: 'Approver', passwordHash: passHash, role: 'ADMIN', isActive: true, tokenVersion: 1 },
        { id: posterId, companyId, email: `poster_${posterId.slice(0, 8)}@coreerp.local`, fullName: 'Poster', passwordHash: passHash, role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1 },
        { id: reverserId, companyId, email: `reverser_${reverserId.slice(0, 8)}@coreerp.local`, fullName: 'Reverser', passwordHash: passHash, role: 'SUPER_ADMIN', isActive: true, tokenVersion: 1 },
      ],
    });
    await client.accountGroup.create({
      data: { id: assetGroupId, companyId, code: '1000', name: 'Current Assets', rootType: 'ASSET', isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: liabGroupId, companyId, code: '2000', name: 'Current Liabilities', rootType: 'LIABILITY', isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: empPayGroupId, companyId, code: '2100', name: 'Employee Payables', rootType: 'LIABILITY', parentGroupId: liabGroupId, isSystem: true },
    });
    await client.accountGroup.create({
      data: { id: expGroupId, companyId, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE', isSystem: true },
    });
    await client.accountLedger.createMany({
      data: [
        { id: bankLedgerId, companyId, branchId, groupId: assetGroupId, code: '1010', name: 'Operating Bank', openingBalance: new Decimal('50000.0000'), openingBalanceType: 'DEBIT', isActive: true },
        { id: clearingLedgerId, companyId, branchId, groupId: assetGroupId, code: '1015', name: 'Unidentified Bank Receipts Clearing', openingBalance: new Decimal('0.0000'), openingBalanceType: 'DEBIT', isActive: true },
        { id: cashLedgerId, companyId, branchId, groupId: assetGroupId, code: '1005', name: 'Cash on Hand', openingBalance: new Decimal('0.0000'), openingBalanceType: 'DEBIT', isActive: true },
        { id: recoverableLedgerId, companyId, branchId, groupId: assetGroupId, code: '1250', name: 'Employee Recoverable', openingBalance: new Decimal('0.0000'), openingBalanceType: 'DEBIT', paymentClassification: 'EMPLOYEE_RECOVERABLE', isActive: true },
        { id: expLedgerId, companyId, branchId, groupId: expGroupId, code: '5010', name: 'Salaries Expense', isActive: true },
        { id: payControlLedgerId, companyId, branchId, groupId: empPayGroupId, code: '2120', name: 'Salaries Payable Control', isActive: true },
        { id: vendorLedgerId, companyId, branchId, groupId: liabGroupId, code: '2201', name: 'General Vendor', openingBalance: new Decimal('1000.0000'), openingBalanceType: 'CREDIT', paymentClassification: 'SUPPLIER_PAYABLE', isActive: true },
      ],
    });
    await client.companyBankAccount.create({
      data: {
        id: bankAccountId,
        companyId,
        branchId,
        ledgerId: bankLedgerId,
        bankName: 'First Bank',
        accountHolderName: `C2D ${companyId.slice(0, 6)} Corp`,
        accountNumber: EncryptionService.encrypt(`C2D-${companyId.slice(0, 8)}-001`),
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: true,
        isActive: true,
      },
    });
    await client.fiscalPeriod.create({
      data: {
        id: periodId,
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

    const makerActor = buildActor({ id: makerId, companyId, role: 'ADMIN' });
    const approverActor = buildActor({ id: approverId, companyId, role: 'ADMIN' });
    const posterActor = buildActor({ id: posterId, companyId, role: 'SUPER_ADMIN' });
    const reverserActor = buildActor({ id: reverserId, companyId, role: 'SUPER_ADMIN' });

    const employee = await EmployeeService.createEmployee(posterActor, {
      employeeCode: `E-${companyId.slice(0, 6)}`,
      fullName: 'Jordan Vance',
      email: `jordan_${companyId.slice(0, 6)}@coreerp.local`,
      employmentType: 'FULL_TIME',
      branchId,
      dateOfJoining: '2025-01-01',
      initialSalary: '3100.00',
    });
    await client.employee.update({
      where: { id: employee.id },
      data: {
        status: 'EXITED',
        resignationDate: new Date('2026-03-15T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
      },
    });

    return {
      companyId,
      branchId,
      makerId,
      approverId,
      posterId,
      reverserId,
      bankLedgerId,
      clearingLedgerId,
      cashLedgerId,
      recoverableLedgerId,
      expLedgerId,
      empPayableLedgerId: employee.ledgerId!,
      vendorLedgerId,
      bankAccountId,
      periodId,
      employeeId: employee.id,
      makerActor,
      approverActor,
      posterActor,
      reverserActor,
    };
  }

  it('verifies PostgreSQL 16 catalog parity with all 43 Phase 5E CHECK constraints validated (including L-02 and L-03)', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    await expect(
      testPrisma.$transaction(async (tx) => {
        await verifyDatabaseConstraintParity(tx, `pg16-c2d-${crypto.randomUUID()}`);
      })
    ).resolves.toBeUndefined();
  });

  it('L-02: enforces EmployeeRecoveryReceipt_cash_no_bank_chk and EmployeeRecoveryReceipt_bank_identification_chk on live PostgreSQL 16', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyEnv(testPrisma);
    const fsId = crypto.randomUUID();
    const jeFsId = crypto.randomUUID();
    const jeRcp1Id = crypto.randomUUID();
    const jeRcp2Id = crypto.randomUUID();
    const jeRcpChequeId = crypto.randomUUID();

    // Seed POSTED RECOVERABLE FinalSettlement ($600 recoverable)
    await testPrisma.journalEntry.create({
      data: {
        id: jeFsId,
        companyId: env.companyId,
        branchId: env.branchId,
        fiscalPeriodId: env.periodId,
        voucherNumber: `JV-FNF-${fsId.slice(0, 6)}`,
        entryDate: new Date('2026-03-20T00:00:00.000Z'),
        narration: 'F&F Recoverable',
        status: 'POSTED',
        totalDebit: new Decimal('600.0000'),
        totalCredit: new Decimal('600.0000'),
        createdByUserId: env.makerId,
        postedByUserId: env.posterId,
        postedAt: new Date('2026-03-20T10:00:00.000Z'),
        lines: {
          create: [
            { companyId: env.companyId, ledgerId: env.recoverableLedgerId, lineNumber: 1, debit: new Decimal('600.0000'), credit: new Decimal('0.0000') },
            { companyId: env.companyId, ledgerId: env.empPayableLedgerId, lineNumber: 2, debit: new Decimal('0.0000'), credit: new Decimal('600.0000') },
          ],
        },
      },
    });
    await testPrisma.finalSettlement.create({
      data: {
        id: fsId,
        companyId: env.companyId,
        branchId: env.branchId,
        settlementNumber: `FNF-2026-${fsId.slice(0, 6)}`,
        employeeId: env.employeeId,
        periodStartDate: new Date('2026-03-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
        settlementDate: new Date('2026-03-20T00:00:00.000Z'),
        postingDate: new Date('2026-03-20T00:00:00.000Z'),
        currency: 'USD',
        priorLedgerBalanceSnapshot: new Decimal('0.0000'),
        newEarningsTotal: new Decimal('0.0000'),
        newDeductionsTotal: new Decimal('600.0000'),
        totalDeductions: new Decimal('600.0000'),
        netSettlementAmount: new Decimal('-600.0000'),
        netPayableAmount: new Decimal('0.0000'),
        settledPaidAmount: new Decimal('0.0000'),
        recoverableInitialAmount: new Decimal('600.0000'),
        recoverableCollectedAmount: new Decimal('600.0000'),
        recoverableWrittenOffAmount: new Decimal('0.0000'),
        recoverableRemainingAmount: new Decimal('0.0000'),
        outcome: FinalSettlementOutcome.RECOVERABLE,
        status: FinalSettlementStatus.SETTLED,
        settledAt: new Date('2026-03-25T10:00:00.000Z'),
        fiscalPeriodId: env.periodId,
        employeePayableLedgerId: env.empPayableLedgerId,
        recoverableLedgerId: env.recoverableLedgerId,
        journalEntryId: jeFsId,
        createdByUserId: env.makerId,
        accountsApprovedByUserId: env.approverId,
        postedByUserId: env.posterId,
      },
    });

    // Seed 3 balanced recovery journals ($250 unidentified with UTR, $200 unidentified without UTR, $150 CHEQUE unchanged)
    for (const [jeId, vNum, amt, drLedger] of [
      [jeRcp1Id, `JV-ERR1-${fsId.slice(0, 6)}`, '250.0000', env.clearingLedgerId],
      [jeRcp2Id, `JV-ERR2-${fsId.slice(0, 6)}`, '200.0000', env.clearingLedgerId],
      [jeRcpChequeId, `JV-ERR3-${fsId.slice(0, 6)}`, '150.0000', env.clearingLedgerId],
    ] as const) {
      await testPrisma.journalEntry.create({
        data: {
          id: jeId,
          companyId: env.companyId,
          branchId: env.branchId,
          fiscalPeriodId: env.periodId,
          voucherNumber: vNum,
          entryDate: new Date('2026-03-25T00:00:00.000Z'),
          narration: 'Recovery Receipt',
          status: 'POSTED',
          totalDebit: new Decimal(amt),
          totalCredit: new Decimal(amt),
          createdByUserId: env.makerId,
          postedByUserId: env.approverId,
          postedAt: new Date('2026-03-25T10:00:00.000Z'),
          lines: {
            create: [
              { companyId: env.companyId, ledgerId: drLedger, lineNumber: 1, debit: new Decimal(amt), credit: new Decimal('0.0000') },
              { companyId: env.companyId, ledgerId: env.recoverableLedgerId, lineNumber: 2, debit: new Decimal('0.0000'), credit: new Decimal(amt) },
            ],
          },
        },
      });
    }

    // Valid L-02 cases succeed in PG16
    await testPrisma.employeeRecoveryReceipt.create({
      data: {
        companyId: env.companyId,
        branchId: env.branchId,
        receiptNumber: `ERR-U1-${fsId.slice(0, 6)}`,
        receiptDate: new Date('2026-03-25T00:00:00.000Z'),
        employeeId: env.employeeId,
        finalSettlementId: fsId,
        currency: 'USD',
        amount: new Decimal('250.0000'),
        paymentMethod: PaymentMethod.BANK_TRANSFER,
        referenceNumber: 'UTR-PG16-998877',
        bankAccountId: null,
        bankAccountUnidentified: true,
        counterpartyName: 'Jordan Vance / ICICI Bank',
        unidentifiedBankExplanation: 'Receiving company bank account not listed on wire advice; parked in clearing ledger.',
        receivingLedgerId: env.clearingLedgerId,
        recoverableLedgerId: env.recoverableLedgerId,
        journalEntryId: jeRcp1Id,
        status: ReceiptStatus.POSTED,
        createdByUserId: env.makerId,
      },
    });
    await testPrisma.employeeRecoveryReceipt.create({
      data: {
        companyId: env.companyId,
        branchId: env.branchId,
        receiptNumber: `ERR-U2-${fsId.slice(0, 6)}`,
        receiptDate: new Date('2026-03-25T00:00:00.000Z'),
        employeeId: env.employeeId,
        finalSettlementId: fsId,
        currency: 'USD',
        amount: new Decimal('200.0000'),
        paymentMethod: PaymentMethod.BANK_TRANSFER,
        referenceNumber: null,
        bankAccountId: null,
        bankAccountUnidentified: true,
        counterpartyName: 'Jordan Vance',
        unidentifiedBankExplanation: 'Counterparty transferred without UTR or destination bank details.',
        receivingLedgerId: env.clearingLedgerId,
        recoverableLedgerId: env.recoverableLedgerId,
        journalEntryId: jeRcp2Id,
        status: ReceiptStatus.POSTED,
        createdByUserId: env.makerId,
      },
    });
    await testPrisma.employeeRecoveryReceipt.create({
      data: {
        companyId: env.companyId,
        branchId: env.branchId,
        receiptNumber: `ERR-CHQ-${fsId.slice(0, 6)}`,
        receiptDate: new Date('2026-03-25T00:00:00.000Z'),
        employeeId: env.employeeId,
        finalSettlementId: fsId,
        currency: 'USD',
        amount: new Decimal('150.0000'),
        paymentMethod: PaymentMethod.CHEQUE,
        referenceNumber: 'CHQ-10021',
        bankAccountId: null,
        bankAccountUnidentified: false,
        counterpartyName: null,
        unidentifiedBankExplanation: null,
        receivingLedgerId: env.clearingLedgerId,
        recoverableLedgerId: env.recoverableLedgerId,
        journalEntryId: jeRcpChequeId,
        status: ReceiptStatus.POSTED,
        createdByUserId: env.makerId,
      },
    });

    // Live RestoreAccountingVerifier passes cleanly
    await expect(
      testPrisma.$transaction((tx) =>
        RestoreAccountingVerifier.verifyCompanyInTransaction(tx, env.companyId)
      )
    ).resolves.toBeDefined();

    // Verify both L-02 CHECK constraints independently via pg_constraint catalog definitions
    // so test coverage never depends on PostgreSQL's CHECK evaluation order when a row violates both.
    const l02Constraints = await testPrisma.$queryRaw<
      Array<{ conname: string; convalidated: boolean; def: string }>
    >`
      SELECT c.conname, c.convalidated, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      INNER JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = current_schema()
        AND c.conname IN (
          'EmployeeRecoveryReceipt_cash_no_bank_chk',
          'EmployeeRecoveryReceipt_bank_identification_chk'
        )
    `;
    const l02DefByName = new Map(l02Constraints.map((r) => [r.conname, r]));
    const cashNoBankConstraint = l02DefByName.get('EmployeeRecoveryReceipt_cash_no_bank_chk');
    const bankIdentConstraint = l02DefByName.get('EmployeeRecoveryReceipt_bank_identification_chk');
    expect(cashNoBankConstraint?.convalidated).toBe(true);
    expect(cashNoBankConstraint?.def).toMatch(/CASH/i);
    expect(cashNoBankConstraint?.def).toMatch(/bankAccountId.*IS NULL/i);
    expect(cashNoBankConstraint?.def).toMatch(/bankAccountUnidentified.*=\s*false/i);
    expect(bankIdentConstraint?.convalidated).toBe(true);
    expect(bankIdentConstraint?.def).toMatch(/BANK_TRANSFER/i);
    expect(bankIdentConstraint?.def).toMatch(/counterpartyName/i);
    expect(bankIdentConstraint?.def).toMatch(/unidentifiedBankExplanation/i);

    // Negative DB CHECK constraint enforcement (PostgreSQL 23514)
    const assertPgCheckRejected = async (
      suffix: string,
      overrides: Record<string, unknown>,
      expectedChecks: string | readonly string[]
    ) => {
      const jeId = crypto.randomUUID();
      await testPrisma!.journalEntry.create({
        data: {
          id: jeId,
          companyId: env.companyId,
          branchId: env.branchId,
          fiscalPeriodId: env.periodId,
          voucherNumber: `JV-BAD-${suffix}-${jeId.slice(0, 4)}`,
          entryDate: new Date('2026-03-25T00:00:00.000Z'),
          narration: 'Temp bad check',
          status: 'POSTED',
          createdByUserId: env.makerId,
        },
      });
      const allowed = Array.isArray(expectedChecks) ? expectedChecks : [expectedChecks];
      const pattern = new RegExp(`(${allowed.join('|')})`);
      try {
        await expect(
          testPrisma!.employeeRecoveryReceipt.create({
            data: {
              companyId: env.companyId,
              branchId: env.branchId,
              receiptNumber: `ERR-BAD-${suffix}-${fsId.slice(0, 4)}`,
              receiptDate: new Date('2026-03-25T00:00:00.000Z'),
              employeeId: env.employeeId,
              finalSettlementId: fsId,
              currency: 'USD',
              amount: new Decimal('10.0000'),
              paymentMethod: PaymentMethod.BANK_TRANSFER,
              bankAccountId: null,
              bankAccountUnidentified: true,
              counterpartyName: 'Jordan Vance',
              unidentifiedBankExplanation: 'Unidentified account.',
              receivingLedgerId: env.clearingLedgerId,
              recoverableLedgerId: env.recoverableLedgerId,
              journalEntryId: jeId,
              status: ReceiptStatus.POSTED,
              createdByUserId: env.makerId,
              ...overrides,
            } as any,
          })
        ).rejects.toThrow(pattern);
      } finally {
        await testPrisma!.journalEntry.delete({ where: { id: jeId } });
      }
    };

    await assertPgCheckRejected('BT_NULL_FALSE', { bankAccountId: null, bankAccountUnidentified: false, unidentifiedBankExplanation: null }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('BT_BLANK_CP', { counterpartyName: '   ' }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('BT_BLANK_EXP', { unidentifiedBankExplanation: '   ' }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('BT_BOTH_SET', { bankAccountId: env.bankAccountId, bankAccountUnidentified: true, receivingLedgerId: env.bankLedgerId }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('BT_ID_STALE_EXP', { bankAccountId: env.bankAccountId, bankAccountUnidentified: false, unidentifiedBankExplanation: 'Stale reason', receivingLedgerId: env.bankLedgerId }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    // Uniquely violates EmployeeRecoveryReceipt_cash_no_bank_chk
    await assertPgCheckRejected('CASH_BANK', { paymentMethod: PaymentMethod.CASH, bankAccountId: env.bankAccountId, bankAccountUnidentified: false, unidentifiedBankExplanation: null, receivingLedgerId: env.bankLedgerId }, 'EmployeeRecoveryReceipt_cash_no_bank_chk');
    // Violates BOTH L-02 constraints (PostgreSQL evaluates CHECK constraints alphabetically, so do not assert a single order)
    await assertPgCheckRejected('CASH_UNID', { paymentMethod: PaymentMethod.CASH, bankAccountId: null, bankAccountUnidentified: true, receivingLedgerId: env.cashLedgerId }, ['EmployeeRecoveryReceipt_cash_no_bank_chk', 'EmployeeRecoveryReceipt_bank_identification_chk']);
    await assertPgCheckRejected('CHQ_UNID', { paymentMethod: PaymentMethod.CHEQUE, bankAccountId: null, bankAccountUnidentified: true }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('CC_UNID', { paymentMethod: PaymentMethod.CREDIT_CARD, bankAccountId: null, bankAccountUnidentified: true }, 'EmployeeRecoveryReceipt_bank_identification_chk');
    await assertPgCheckRejected('OTHER_UNID', { paymentMethod: PaymentMethod.OTHER, bankAccountId: null, bankAccountUnidentified: true }, 'EmployeeRecoveryReceipt_bank_identification_chk');
  }, 60000);

  it('L-03: enforces strict three-person F&F payout reversal SoD in runtime service and PostgreSQL 16 CHECK constraints while preserving non-F&F vouchers', async (ctx: any) => {
    assertIntegrationDbReady(ctx, {
      isDbConnected: isDbConnected && Boolean(testPrisma),
      blockedReason: blockedReason || undefined,
    });
    if (!testPrisma) return;

    const env = await seedCompanyEnv(testPrisma);
    const draftFs = await FinalSettlementService.createDraftSettlement(env.makerActor, {
      employeeId: env.employeeId,
    });
    await FinalSettlementService.calculateAndSaveSettlement(env.makerActor, draftFs.id, {});
    await FinalSettlementService.approveAccounts(env.approverActor, draftFs.id);
    const postedFs = await FinalSettlementService.postSettlement(env.posterActor, draftFs.id, {
      postingDate: '2026-03-20',
      payrollExpenseLedgerId: env.expLedgerId,
    });

    // 1. 3-person flow: Maker creates, Maker blocked from posting, Approver approves & posts, Maker & Approver/Poster blocked from reversing, Poster (3rd user) reverses
    const pv1 = await FinalSettlementService.createPayout(env.makerActor, postedFs.id, {
      voucherDate: '2026-03-25',
      bankAccountId: env.bankAccountId,
      amount: '400.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Partial F&F payout 1',
      idempotencyKey: `c2d-pv1-${postedFs.id.slice(0, 8)}`,
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, pv1.id);

    await expect(
      PaymentVoucherService.postPaymentVoucher(env.makerActor, pv1.id)
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    await PaymentVoucherService.postPaymentVoucher(env.approverActor, pv1.id);

    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.makerActor, pv1.id, 'Maker reversal attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });
    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.approverActor, pv1.id, 'Approver/Poster reversal attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    await PaymentVoucherService.reversePaymentVoucher(env.posterActor, pv1.id, 'Returned bank transfer');

    // Direct DB CHECK guard prevents tampering reversedByUserId or postedByUserId to violate L-03
    await expect(
      testPrisma.paymentVoucher.update({
        where: { id: pv1.id },
        data: { reversedByUserId: env.makerId },
      })
    ).rejects.toThrow(/PaymentVoucher_fnf_reversal_sod_chk/);
    await expect(
      testPrisma.paymentVoucher.update({
        where: { id: pv1.id },
        data: { reversedByUserId: env.approverId },
      })
    ).rejects.toThrow(/PaymentVoucher_fnf_reversal_sod_chk/);
    await expect(
      testPrisma.paymentVoucher.update({
        where: { id: pv1.id },
        data: { postedByUserId: env.makerId },
      })
    ).rejects.toThrow(/PaymentVoucher_fnf_post_sod_chk/);

    // 2. 4-person flow: Maker creates, Approver approves, Poster posts -> Maker, Approver, Poster all blocked; Reverser (4th user) reverses
    const pv2 = await FinalSettlementService.createPayout(env.makerActor, postedFs.id, {
      voucherDate: '2026-03-25',
      bankAccountId: env.bankAccountId,
      amount: '500.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Partial F&F payout 2',
      idempotencyKey: `c2d-pv2-${postedFs.id.slice(0, 8)}`,
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, pv2.id);
    await PaymentVoucherService.postPaymentVoucher(env.posterActor, pv2.id);

    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.makerActor, pv2.id, 'Maker attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });
    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.approverActor, pv2.id, 'Approver attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });
    await expect(
      PaymentVoucherService.reversePaymentVoucher(env.posterActor, pv2.id, 'Poster attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FOUR_EYES_VIOLATION' });

    await PaymentVoucherService.reversePaymentVoucher(env.reverserActor, pv2.id, 'Bank rejection 2');

    // 3. Non-F&F PaymentVoucher workflow remains unchanged (Maker can post after approval and reverse)
    const nonFnfPv = await PaymentVoucherService.createPaymentVoucher(env.makerActor, {
      voucherDate: '2026-03-25',
      category: 'SUPPLIER_VENDOR',
      paidToLedgerId: env.vendorLedgerId,
      bankAccountId: env.bankAccountId,
      amount: '100.00',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Non-F&F vendor payment',
    });
    await PaymentVoucherService.approvePaymentVoucher(env.approverActor, nonFnfPv.id);
    await PaymentVoucherService.postPaymentVoucher(env.makerActor, nonFnfPv.id);
    const reversedNonFnf = await PaymentVoucherService.reversePaymentVoucher(
      env.makerActor,
      nonFnfPv.id,
      'Non-F&F reversal unchanged'
    );
    expect(reversedNonFnf.status).toBe('REVERSED');

    // 4. Full company RestoreAccountingVerifier passes against live PG16
    await expect(
      testPrisma.$transaction((tx) =>
        RestoreAccountingVerifier.verifyCompanyInTransaction(tx, env.companyId)
      )
    ).resolves.toBeDefined();
  }, 60000);
});
