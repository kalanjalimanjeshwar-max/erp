/**
 * CoreERP Batch 6: Receipt, Contra, and Journal Hardening
 * PostgreSQL 16 Live Integration & Concurrency Tests
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL targeting isolated localhost:5434/core_erp_integration_test with
 *    DATABASE_URL completely unset.
 * 2. Never connects to production, development, or unit-test databases.
 * 3. Uses configureIntegrationPrismaClient(), verifies PostgreSQL major version 16, and
 *    verifies current_database() === 'core_erp_integration_test' (fail-closed).
 * 4. Marks tests as BLOCKED / NOT RUN when integration mode or port 5434 is absent/unreachable.
 * 5. Creates uniquely generated, test-owned fixtures per run and cleans up all owned rows in
 *    explicit foreign-key-safe order.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import type { AuthUser } from '../../src/shared/types.js';
import {
  checkTcpPortReachable,
  disconnectIntegrationClients,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

describe('PostgreSQL 16 Integration Test: Batch 6 Receipt, Contra & Journal Hardening', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  const createdCompanyIds = new Set<string>();

  interface Batch6Tenant {
    companyId: string;
    adminActor: AuthUser;
    clerkActor: AuthUser;
    cashLedgerId: string;
    mappedBankLedgerId: string;
    unmappedBankLedgerId: string;
    inactiveBankLedgerId: string;
    equipmentLedgerId: string;
    classifiedCashLedgerId: string;
    arLedgerId: string;
    expenseLedgerId: string;
    customerId: string;
  }

  const cleanupCompany = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      { label: 'rolePermission', run: () => client.rolePermission.deleteMany({ where: { companyId } }) },
      { label: 'companySetting', run: () => client.companySetting.deleteMany({ where: { companyId } }) },
      { label: 'receiptAllocation', run: () => client.receiptAllocation.deleteMany({ where: { companyId } }) },
      { label: 'customerReceipt', run: () => client.customerReceipt.deleteMany({ where: { companyId } }) },
      { label: 'invoiceLine', run: () => client.invoiceLine.deleteMany({ where: { invoice: { companyId } } }) },
      { label: 'invoice', run: () => client.invoice.deleteMany({ where: { companyId } }) },
      { label: 'customer', run: () => client.customer.deleteMany({ where: { companyId } }) },
      { label: 'companyBankAccount', run: () => client.companyBankAccount.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'fiscalPeriod', run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      { label: 'accountGroup', run: () => client.accountGroup.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ]);

  const seedBatch6Tenant = async (client: PrismaClient, label: string): Promise<Batch6Tenant> => {
    const companyId = crypto.randomUUID();
    const adminUserId = crypto.randomUUID();
    const clerkUserId = crypto.randomUUID();
    const shortId = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `B6-${shortId}`,
        name: `Batch6 ${label}`,
        legalName: `Batch6 ${label} Corp`,
        currency: 'USD',
        timezone: 'UTC',
      },
    });

    await client.user.createMany({
      data: [
        {
          id: adminUserId,
          companyId,
          email: `b6-admin-${shortId}@coreerp.local`,
          fullName: 'Batch6 Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'ADMIN',
          isActive: true,
        },
        {
          id: clerkUserId,
          companyId,
          email: `b6-clerk-${shortId}@coreerp.local`,
          fullName: 'Batch6 Clerk',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'VICE_ADMIN',
          isActive: true,
        },
      ],
    });

    // Explicitly deny RECEIPT:APPROVE for VICE_ADMIN in this tenant
    await client.rolePermission.create({
      data: {
        companyId,
        role: 'VICE_ADMIN',
        module: 'RECEIPT',
        action: 'APPROVE',
        isGranted: false,
      },
    });

    const assetGroupId = crypto.randomUUID();
    const expenseGroupId = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: assetGroupId, companyId, code: '1000', name: 'Current Assets', rootType: 'ASSET', isSystem: true },
        { id: expenseGroupId, companyId, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE', isSystem: true },
      ],
    });

    const cashLedgerId = crypto.randomUUID();
    const mappedBankLedgerId = crypto.randomUUID();
    const unmappedBankLedgerId = crypto.randomUUID();
    const inactiveBankLedgerId = crypto.randomUUID();
    const equipmentLedgerId = crypto.randomUUID();
    const classifiedCashLedgerId = crypto.randomUUID();
    const arLedgerId = crypto.randomUUID();
    const expenseLedgerId = crypto.randomUUID();

    await client.accountLedger.createMany({
      data: [
        {
          id: cashLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1010',
          name: 'Main Cash Box',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: mappedBankLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1020',
          name: 'Operating Bank Account',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: unmappedBankLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1021',
          name: 'Unmapped Legacy Bank Account',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: inactiveBankLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1022',
          name: 'Inactive Mapped Bank Account',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: equipmentLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1500',
          name: 'Office Equipment',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: classifiedCashLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1015',
          name: 'Petty Cash Classified',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
          paymentClassification: 'OPERATING_EXPENSE',
        },
        {
          id: arLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1200',
          name: 'Accounts Receivable',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: expenseLedgerId,
          companyId,
          groupId: expenseGroupId,
          code: '5010',
          name: 'Office Rent Expense',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
      ],
    });

    await client.companyBankAccount.createMany({
      data: [
        {
          companyId,
          bankName: 'Primary Operating Bank',
          accountHolderName: `Batch6 ${label} Corp`,
          accountNumber: `B6-ACT-${shortId}`,
          accountType: 'CURRENT',
          currency: 'USD',
          isDefault: false,
          isActive: true,
          ledgerId: mappedBankLedgerId,
        },
        {
          companyId,
          bankName: 'Closed Old Bank',
          accountHolderName: `Batch6 ${label} Corp`,
          accountNumber: `B6-INACT-${shortId}`,
          accountType: 'CURRENT',
          currency: 'USD',
          isDefault: false,
          isActive: false,
          ledgerId: inactiveBankLedgerId,
        },
      ],
    });

    const customerId = crypto.randomUUID();
    await client.customer.create({
      data: {
        id: customerId,
        companyId,
        code: `CUST-${shortId}`,
        name: `Batch6 Customer ${shortId}`,
        receivableLedgerId: arLedgerId,
        currency: 'USD',
        isActive: true,
      },
    });

    const adminActor: AuthUser = {
      id: adminUserId,
      userId: adminUserId,
      companyId,
      email: `b6-admin-${shortId}@coreerp.local`,
      fullName: 'Batch6 Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const clerkActor: AuthUser = {
      id: clerkUserId,
      userId: clerkUserId,
      companyId,
      email: `b6-clerk-${shortId}@coreerp.local`,
      fullName: 'Batch6 Clerk',
      role: 'VICE_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    return {
      companyId,
      adminActor,
      clerkActor,
      cashLedgerId,
      mappedBankLedgerId,
      unmappedBankLedgerId,
      inactiveBankLedgerId,
      equipmentLedgerId,
      classifiedCashLedgerId,
      arLedgerId,
      expenseLedgerId,
      customerId,
    };
  };

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Batch 6 Receipt/Contra/Journal PostgreSQL 16 integration test',
    });

    if (target.status === 'blocked') {
      blockedReason = target.reason;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    const probe = await checkTcpPortReachable(target.host, target.port);
    if (!probe.reachable) {
      blockedReason =
        `[BLOCKED / NOT RUN] PostgreSQL 16 integration database is unreachable at ${target.host}:${target.port} ` +
        `(${probe.code || 'UNREACHABLE'}).`;
      console.warn(`\n${blockedReason}\n`);
      return;
    }

    testPrisma = configureIntegrationPrismaClient(target.cleanedUrl);
    await testPrisma.$connect();
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(process.env.COREERP_INTEGRATION_TEST_MODE).toBe('true');

    const versionResult = await testPrisma.$queryRawUnsafe<Array<{ version: string }>>(
      'SELECT version();'
    );
    if (!/PostgreSQL\s+16\b/i.test(versionResult[0]?.version || '')) {
      throw new Error('[SECURITY FATAL] Integration test requires PostgreSQL major version 16.');
    }

    const dbRows = await testPrisma.$queryRawUnsafe<Array<{ db_name: string }>>(
      'SELECT current_database() AS db_name;'
    );
    if (dbRows[0]?.db_name !== INTEGRATION_TEST_DB_NAME) {
      throw new Error(
        `[SECURITY FATAL] Integration client connected to unexpected database "${dbRows[0]?.db_name || 'unknown'}".`
      );
    }

    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected) {
        for (const companyId of createdCompanyIds) {
          cleanupErrors.push(...(await cleanupCompany(testPrisma, companyId)));
        }
      }
    } finally {
      const disconnectErrors = await disconnectIntegrationClients([
        { label: 'testPrisma', client: testPrisma },
      ]);
      cleanupErrors.push(...disconnectErrors);
      await resetPrismaClientForTesting();
    }
    throwIfCleanupErrors(cleanupErrors);
  });

  it('H1 + Receipt RBAC + Search: enforces strict Cash/active-mapped-Bank eligibility, service-boundary RECEIPT:APPROVE on void, and reference/notes search on live PG16', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedBatch6Tenant(testPrisma, 'ReceiptH1');

    // 1. Eligible receiving ledgers provisions the company Default Cash Ledger ("Cash")
    //    and returns ONLY [defaultCashLedgerId, cashLedgerId, mappedBankLedgerId]
    //    while strictly excluding unmapped/inactive banks, equipment, classified cash, AR, and expenses.
    const eligible = await ReceiptService.getEligibleReceivingLedgers(tenant.companyId);
    expect(eligible.defaultCashLedgerId).toBeTruthy();
    const defaultCash = eligible.cashLedgers.find((l) => l.id === eligible.defaultCashLedgerId);
    expect(defaultCash).toMatchObject({
      name: 'Cash',
      category: 'CASH',
      rootType: 'ASSET',
      isDefaultCash: true,
    });
    expect(eligible.cashLedgers[0]?.id).toBe(eligible.defaultCashLedgerId);

    const eligibleIds = eligible.ledgers.map((l) => l.id).sort();
    expect(eligibleIds).toEqual(
      [eligible.defaultCashLedgerId!, tenant.cashLedgerId, tenant.mappedBankLedgerId].sort()
    );

    for (const excludedId of [
      tenant.unmappedBankLedgerId,
      tenant.inactiveBankLedgerId,
      tenant.equipmentLedgerId,
      tenant.classifiedCashLedgerId,
      tenant.arLedgerId,
      tenant.expenseLedgerId,
    ]) {
      expect(eligibleIds).not.toContain(excludedId);
    }

    const defaultCashSetting = await testPrisma.companySetting.findUnique({
      where: {
        companyId_key: {
          companyId: tenant.companyId,
          key: 'DEFAULT_CASH_LEDGER_ID',
        },
      },
    });
    expect(defaultCashSetting?.value).toBe(eligible.defaultCashLedgerId);

    // 2. Rejects unmapped bank, inactive bank, equipment, and payment-classified cash ledgers
    for (const badLedgerId of [
      tenant.unmappedBankLedgerId,
      tenant.inactiveBankLedgerId,
      tenant.equipmentLedgerId,
      tenant.classifiedCashLedgerId,
    ]) {
      await expect(
        ReceiptService.createReceipt(tenant.adminActor, {
          receiptDate: '2026-06-15',
          customerId: tenant.customerId,
          amount: '100.0000',
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: badLedgerId,
          allocations: [],
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    }

    // 3. Succeeds on active mapped bank ledger and preserves reference/notes for search
    const receipt = await ReceiptService.createReceipt(tenant.adminActor, {
      receiptDate: '2026-06-15',
      customerId: tenant.customerId,
      amount: '450.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-B6-9090',
      notes: 'Advance retainer batch6',
      receivingLedgerId: tenant.mappedBankLedgerId,
      idempotencyKey: 'b6-rct-key-1',
      allocations: [],
    });

    expect(receipt.unallocatedAmount).toBe('450.0000');

    const byRef = await ReceiptService.listReceipts(tenant.companyId, { search: 'UTR-B6-9090' });
    expect(byRef.map((r) => r.id)).toContain(receipt.id);

    const byNotes = await ReceiptService.listReceipts(tenant.companyId, { search: 'retainer batch6' });
    expect(byNotes.map((r) => r.id)).toContain(receipt.id);

    // 4. Service-boundary RBAC: clerkActor with RECEIPT:APPROVE=false denied with 403
    await expect(
      ReceiptService.voidReceipt(tenant.clerkActor, receipt.id, 'Unauthorized void attempt')
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    // 5. Admin with RECEIPT:APPROVE voids cleanly
    const voided = await ReceiptService.voidReceipt(
      tenant.adminActor,
      receipt.id,
      'Authorized reversal'
    );
    expect(voided.status).toBe('VOID');
  });

  it('Contra Concurrency Locking & Reversal Lineage: concurrent opposite-direction Contra creations avoid deadlocks and reversal hydrates bidirectional voucher lineage', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedBatch6Tenant(testPrisma, 'ContraLocks');

    // Execute two concurrent opposite-direction Contra entries simultaneously
    const [cv1, cv2] = await Promise.all([
      ContraService.createContraEntry(tenant.adminActor, {
        entryDate: '2026-06-15',
        sourceLedgerId: tenant.cashLedgerId,
        destinationLedgerId: tenant.mappedBankLedgerId,
        amount: '300.0000',
        contraType: 'CASH_TO_BANK',
        autoPost: true,
        idempotencyKey: 'b6-cv-concurrent-1',
      }),
      ContraService.createContraEntry(tenant.adminActor, {
        entryDate: '2026-06-15',
        sourceLedgerId: tenant.mappedBankLedgerId,
        destinationLedgerId: tenant.cashLedgerId,
        amount: '150.0000',
        contraType: 'BANK_TO_CASH',
        autoPost: true,
        idempotencyKey: 'b6-cv-concurrent-2',
      }),
    ]);

    expect(cv1.status).toBe('POSTED');
    expect(cv2.status).toBe('POSTED');

    // Reverse cv1 and verify bidirectional voucher lineage on list & detail endpoints
    const { original, reversal } = await ContraService.reverseContraEntry(
      tenant.adminActor,
      cv1.id,
      'Audit test reversal'
    );

    const listed = await ContraService.listContraEntries(tenant.companyId);
    const listedOrig = listed.find((c) => c.id === original.id);
    const listedRev = listed.find((c) => c.id === reversal.id);

    expect(listedOrig?.reversedByVoucherNumber).toBe(reversal.voucherNumber);
    expect(listedOrig?.reversalOfVoucherNumber).toBeNull();
    expect(listedRev?.reversalOfVoucherNumber).toBe(original.voucherNumber);
    expect(listedRev?.reversedByVoucherNumber).toBeNull();
  });

  it('Journal H3 autoPost, NULL-safe MANUAL sourceModule filtering, reference search, lineage, and cross-tenant isolation on live PG16', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenantA = await seedBatch6Tenant(testPrisma, 'JournalA');
    const tenantB = await seedBatch6Tenant(testPrisma, 'JournalB');

    // 1. Create a manual journal with NO idempotencyKey (NULL in PostgreSQL) and autoPost: true (H3)
    const manualNullKey = await JournalService.createJournal(tenantA.adminActor, {
      entryDate: '2026-06-15',
      reference: 'RENT-REF-2026',
      narration: 'Manual journal with null idempotency key',
      autoPost: true,
      lines: [
        { ledgerId: tenantA.expenseLedgerId, debit: '200.0000', credit: '0.0000' },
        { ledgerId: tenantA.cashLedgerId, debit: '0.0000', credit: '200.0000' },
      ],
    });
    expect(manualNullKey.status).toBe('POSTED');
    expect(manualNullKey.sourceModule).toBe('MANUAL');
    expect(manualNullKey.isReversibleDirectly).toBe(true);

    // 2. Create a Contra voucher in the same tenant to confirm sourceModule isolation
    const contra = await ContraService.createContraEntry(tenantA.adminActor, {
      entryDate: '2026-06-15',
      sourceLedgerId: tenantA.cashLedgerId,
      destinationLedgerId: tenantA.mappedBankLedgerId,
      amount: '50.0000',
      contraType: 'CASH_TO_BANK',
      autoPost: true,
      idempotencyKey: 'b6-jv-contra-1',
    });

    // 3. Filter sourceModule='MANUAL' MUST return manualNullKey (proving SQL NULL safety!) and exclude contra
    const manualOnly = await JournalService.listJournals(tenantA.companyId, {
      sourceModule: 'MANUAL',
    });
    expect(manualOnly.map((j) => j.id)).toContain(manualNullKey.id);
    expect(manualOnly.map((j) => j.id)).not.toContain(contra.id);

    // 4. Filter sourceModule='CONTRA' returns contra and excludes manualNullKey
    const contraOnly = await JournalService.listJournals(tenantA.companyId, {
      sourceModule: 'CONTRA',
    });
    expect(contraOnly.map((j) => j.id)).toContain(contra.id);
    expect(contraOnly.map((j) => j.id)).not.toContain(manualNullKey.id);

    // 5. Search by reference matches manualNullKey
    const byReference = await JournalService.listJournals(tenantA.companyId, {
      search: 'RENT-REF-2026',
    });
    expect(byReference.map((j) => j.id)).toEqual([manualNullKey.id]);

    // 6. Reverse manualNullKey and verify lineage + isReversibleDirectly flags
    const revResult = await JournalService.reverseJournal(
      tenantA.adminActor,
      manualNullKey.id,
      'Reversing rent entry'
    );
    const hydratedOrig = await JournalService.getJournalById(tenantA.companyId, manualNullKey.id);
    const hydratedRev = await JournalService.getJournalById(tenantA.companyId, revResult.reversal.id);

    expect(hydratedOrig.reversedByVoucherNumber).toBe(revResult.reversal.voucherNumber);
    expect(hydratedOrig.isReversibleDirectly).toBe(false);
    expect(hydratedRev.reversalOfVoucherNumber).toBe(manualNullKey.voucherNumber);
    expect(hydratedRev.isReversibleDirectly).toBe(false);

    // 7. Tenant isolation: tenantB cannot read tenantA's journal or contra
    await expect(
      JournalService.getJournalById(tenantB.companyId, manualNullKey.id)
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      ContraService.getContraEntryById(tenantB.companyId, contra.id)
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
