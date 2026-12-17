import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
  verifyDatabaseUrlConsistency,
} from '../../src/server/db/client.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import {
  extractDbErrorCode,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  executeInPgSavepoint,
} from '../../src/server/db/tx-safety.js';
import { DOCUMENT_BRANDING_SNAPSHOT_PREFIX } from '../../src/shared/branding.js';
import type { AuthUser } from '../../src/shared/types.js';
import {
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
} from '../helpers/integration-fixture-manager.js';

/**
 * Real PostgreSQL 16 Concurrency & Integrity Integration Test Suite:
 * CoreERP Phase 1 Critical Defect Remediation (CRITICAL-1..3, HIGH-1..2)
 *
 * Scope & Safety:
 * 1. Strictly requires COREERP_INTEGRATION_TEST_MODE=true and TEST_DATABASE_URL pointing
 *    to isolated 'core_erp_integration_test' on localhost/127.0.0.1:5434.
 * 2. Requires migration 20261206030000_phase1_critical_integrity_safeguards to be applied
 *    on the isolated integration test database before execution.
 * 3. If integration mode is not enabled or port 5434 is unreachable, tests are genuinely
 *    marked SKIPPED via `ctx.skip(...)` with an explicit `[BLOCKED / NOT RUN]` reason.
 * 4. Seeds uniquely scoped per-test tenant fixtures and cleans up only test-owned records
 *    in strict foreign-key order during `afterAll`.
 */
describe('PostgreSQL 16 Integration Test: Phase 1 Critical Defect Remediation Concurrency', () => {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim().replace(/^["']|["']$/g, '');
  const isIntegrationMode = process.env.COREERP_INTEGRATION_TEST_MODE === 'true';
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  const createdCompanyIds = new Set<string>();

  interface SeededTenant {
    companyId: string;
    userId: string;
    actor: AuthUser;
    cashLedgerId: string;
    bankLedgerId: string;
    arLedgerId: string;
    revenueLedgerId: string;
    customerId: string;
  }

  const checkPortReachable = (host: string, port: number, timeoutMs = 1500): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const finish = (ok: boolean) => {
        if (!settled) {
          settled = true;
          socket.destroy();
          resolve(ok);
        }
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
      socket.connect(port, host);
    });

  const cleanupCompany = async (client: PrismaClient, companyId: string): Promise<string[]> =>
    runOwnedCleanupSteps(`companyId=${companyId}`, [
      { label: 'auditLog', run: () => client.auditLog.deleteMany({ where: { companyId } }) },
      {
        label: 'notificationUserState',
        run: () => client.notificationUserState.deleteMany({ where: { companyId } }),
      },
      {
        label: 'notification',
        run: () => client.notification.deleteMany({ where: { companyId } }),
      },
      {
        label: 'companySetting',
        run: () => client.companySetting.deleteMany({ where: { companyId } }),
      },
      {
        label: 'receiptAllocation',
        run: () => client.receiptAllocation.deleteMany({ where: { companyId } }),
      },
      {
        label: 'customerReceipt',
        run: () => client.customerReceipt.deleteMany({ where: { companyId } }),
      },
      {
        label: 'invoiceLine',
        run: () => client.invoiceLine.deleteMany({ where: { invoice: { companyId } } }),
      },
      { label: 'invoice', run: () => client.invoice.deleteMany({ where: { companyId } }) },
      { label: 'customer', run: () => client.customer.deleteMany({ where: { companyId } }) },
      {
        label: 'companyBankAccount',
        run: () => client.companyBankAccount.deleteMany({ where: { companyId } }),
      },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      {
        label: 'journalEntry',
        run: () => client.journalEntry.deleteMany({ where: { companyId } }),
      },
      {
        label: 'fiscalPeriod',
        run: () => client.fiscalPeriod.deleteMany({ where: { companyId } }),
      },
      {
        label: 'documentNumberSequence',
        run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }),
      },
      {
        label: 'accountLedger',
        run: () => client.accountLedger.deleteMany({ where: { companyId } }),
      },
      {
        label: 'accountGroup',
        run: () => client.accountGroup.deleteMany({ where: { companyId } }),
      },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ]);

  const seedTenant = async (
    client: PrismaClient,
    label: string,
    explicitCompanyId?: string
  ): Promise<SeededTenant> => {
    const companyId = explicitCompanyId || crypto.randomUUID();
    const userId = crypto.randomUUID();
    const shortId = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `CR-${shortId}`,
        name: `CritRem ${label}`,
        legalName: `CritRem ${label} Corp`,
        currency: 'USD',
        timezone: 'UTC',
      },
    });

    await client.companySetting.create({
      data: {
        companyId,
        key: 'SALES_INVOICE_ENABLED',
        value: 'true',
      },
    });

    await client.user.create({
      data: {
        id: userId,
        companyId,
        email: `cr-${userId.slice(0, 8)}@coreerp.local`,
        fullName: 'Phase1 Controller',
        passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
        role: 'SUPER_ADMIN',
        isActive: true,
      },
    });

    const assetGroupId = crypto.randomUUID();
    const incomeGroupId = crypto.randomUUID();
    await client.accountGroup.createMany({
      data: [
        { id: assetGroupId, companyId, code: '1000', name: 'Current Assets', rootType: 'ASSET', isSystem: true },
        { id: incomeGroupId, companyId, code: '4000', name: 'Operating Revenue', rootType: 'INCOME', isSystem: true },
      ],
    });

    const cashLedgerId = crypto.randomUUID();
    const bankLedgerId = crypto.randomUUID();
    const arLedgerId = crypto.randomUUID();
    const revenueLedgerId = crypto.randomUUID();

    await client.accountLedger.createMany({
      data: [
        {
          id: cashLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1010',
          name: 'Cash On Hand',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
        },
        {
          id: bankLedgerId,
          companyId,
          groupId: assetGroupId,
          code: '1020',
          name: 'Operating Bank Account',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'DEBIT',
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
          id: revenueLedgerId,
          companyId,
          groupId: incomeGroupId,
          code: '4010',
          name: 'Sales Revenue',
          currency: 'USD',
          isActive: true,
          openingBalanceType: 'CREDIT',
        },
      ],
    });

    await client.companyBankAccount.create({
      data: {
        companyId,
        bankName: 'CritRem Operating Bank',
        accountHolderName: `CritRem ${label} Corp`,
        accountNumber: `CR-${shortId}-001`,
        accountType: 'CURRENT',
        currency: 'USD',
        isDefault: false,
        isActive: true,
        ledgerId: bankLedgerId,
      },
    });

    const customerId = crypto.randomUUID();
    await client.customer.create({
      data: {
        id: customerId,
        companyId,
        code: `CUST-${shortId}`,
        name: `Test Customer ${shortId}`,
        receivableLedgerId: arLedgerId,
        currency: 'USD',
        isActive: true,
      },
    });

    const actor: AuthUser = {
      id: userId,
      userId,
      companyId,
      email: `cr-${userId.slice(0, 8)}@coreerp.local`,
      fullName: 'Phase1 Controller',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    return {
      companyId,
      userId,
      actor,
      cashLedgerId,
      bankLedgerId,
      arLedgerId,
      revenueLedgerId,
      customerId,
    };
  };

  beforeAll(async () => {
    if (!isIntegrationMode) {
      blockedReason = '[BLOCKED / NOT RUN] COREERP_INTEGRATION_TEST_MODE is not set to "true".';
      return;
    }
    if (!testDbUrl) {
      blockedReason = '[BLOCKED / NOT RUN] TEST_DATABASE_URL is missing.';
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(testDbUrl);
    } catch {
      blockedReason = '[BLOCKED / NOT RUN] TEST_DATABASE_URL is malformed.';
      return;
    }

    const host = parsed.hostname;
    const port = Number(parsed.port || '5432');
    const dbName = parsed.pathname.replace(/^\//, '');
    if (!['localhost', '127.0.0.1'].includes(host) || port !== 5434 || dbName !== 'core_erp_integration_test') {
      blockedReason = `[BLOCKED / NOT RUN] Safety guard rejected non-isolated DB target ${host}:${port}/${dbName}.`;
      return;
    }

    const reachable = await checkPortReachable(host, port);
    if (!reachable) {
      blockedReason = `[BLOCKED / NOT RUN] Isolated PostgreSQL 16 test database at ${host}:${port} is unreachable.`;
      return;
    }

    verifyDatabaseUrlConsistency(testDbUrl);
    testPrisma = configureIntegrationPrismaClient(testDbUrl);
    await testPrisma.$connect();
    isDbConnected = true;
  });

  afterAll(async () => {
    const cleanupErrors: string[] = [];
    try {
      if (testPrisma && isDbConnected) {
        for (const companyId of createdCompanyIds) {
          const tenantErrors = await cleanupCompany(testPrisma, companyId);
          cleanupErrors.push(...tenantErrors);
        }
      }
    } finally {
      if (testPrisma && isDbConnected) {
        try {
          await testPrisma.$disconnect();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          cleanupErrors.push(`testPrisma.$disconnect failed: ${message}`);
        }
        resetPrismaClientForTesting();
      }
    }

    throwIfCleanupErrors(cleanupErrors, 'phase1-critical-remediation-concurrency');
  });

  it('1. CRITICAL-1: Receipt creation and Invoice issuance persist 66-char branding snapshot keys and audit logs in same tx without 22001/25P02 abort', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'SnapKey');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Snapshot Customer',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [
        {
          itemDescription: 'Advisory Retainer',
          quantity: '1',
          unitPrice: '1000.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });

    const issued = await BillingService.issueInvoice(tenant.actor, inv.id);
    expect(issued.status).toBe('ISSUED');

    const invoiceSnapshotKey = `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:${inv.id}`;
    expect(invoiceSnapshotKey.length).toBe(66);
    const invSnapRow = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: tenant.companyId, key: invoiceSnapshotKey } },
    });
    expect(invSnapRow).not.toBeNull();

    const receipt = await ReceiptService.createReceipt(tenant.actor, {
      customerId: tenant.customerId,
      receiptDate: '2026-06-05',
      amount: '400.0000',
      paymentMethod: 'BANK_TRANSFER',
      receivingLedgerId: tenant.bankLedgerId,
      idempotencyKey: `snap-rec-${inv.id}`,
      allocations: [{ invoiceId: inv.id, amount: '400.0000' }],
    });

    const receiptSnapshotKey = `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}RECEIPT:${receipt.id}`;
    expect(receiptSnapshotKey.length).toBe(66);
    const recSnapRow = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: tenant.companyId, key: receiptSnapshotKey } },
    });
    expect(recSnapRow).not.toBeNull();

    const auditCount = await testPrisma.auditLog.count({
      where: { companyId: tenant.companyId, entityId: receipt.id, action: 'CUSTOMER_RECEIPT_POST' },
    });
    expect(auditCount).toBe(1);
  });

  it('2. CRITICAL-2 (Same Key, Same Payload): Concurrent duplicate Receipt creation allocates invoice ONCE and produces exactly 1 Receipt + 1 Journal', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'DupRecSame');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Race Customer',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [
        {
          itemDescription: 'Platform Subscription',
          quantity: '1',
          unitPrice: '1000.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });
    await BillingService.issueInvoice(tenant.actor, inv.id);

    const sharedKey = `same-payload-${inv.id}`;
    const payload = {
      customerId: tenant.customerId,
      receiptDate: '2026-06-06',
      amount: '400.0000',
      paymentMethod: 'BANK_TRANSFER' as const,
      receivingLedgerId: tenant.bankLedgerId,
      idempotencyKey: sharedKey,
      allocations: [{ invoiceId: inv.id, amount: '400.0000' }],
    };

    const [r1, r2] = await Promise.all([
      ReceiptService.createReceipt(tenant.actor, payload),
      ReceiptService.createReceipt(tenant.actor, payload),
    ]);

    expect(r1.id).toBe(r2.id);

    const receipts = await testPrisma.customerReceipt.findMany({
      where: { companyId: tenant.companyId },
    });
    expect(receipts).toHaveLength(1);

    const allocations = await testPrisma.receiptAllocation.findMany({
      where: { companyId: tenant.companyId, invoiceId: inv.id },
    });
    expect(allocations).toHaveLength(1);

    const freshInv = await testPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(Number(freshInv?.amountPaid)).toBe(400);
    expect(Number(freshInv?.balanceDue)).toBe(600);
    expect(freshInv?.status).toBe('PARTIALLY_PAID');
  });

  it('3. CRITICAL-2 (Same Key, Conflicting Payload): Concurrent Receipt race with mutated amount creates 1 Receipt and rejects conflict with 409 IDEMPOTENCY_KEY_CONFLICT', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'DupRecDiff');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Conflict Customer',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [
        {
          itemDescription: 'Implementation Fee',
          quantity: '1',
          unitPrice: '1000.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });
    await BillingService.issueInvoice(tenant.actor, inv.id);

    const sharedKey = `conflict-payload-${inv.id}`;
    const [resA, resB] = await Promise.allSettled([
      ReceiptService.createReceipt(tenant.actor, {
        customerId: tenant.customerId,
        receiptDate: '2026-06-07',
        amount: '400.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: tenant.bankLedgerId,
        idempotencyKey: sharedKey,
        allocations: [{ invoiceId: inv.id, amount: '400.0000' }],
      }),
      ReceiptService.createReceipt(tenant.actor, {
        customerId: tenant.customerId,
        receiptDate: '2026-06-07',
        amount: '500.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: tenant.bankLedgerId,
        idempotencyKey: sharedKey,
        allocations: [{ invoiceId: inv.id, amount: '500.0000' }],
      }),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
    });

    const receipts = await testPrisma.customerReceipt.findMany({
      where: { companyId: tenant.companyId },
    });
    expect(receipts).toHaveLength(1);
  });

  it('4. CRITICAL-2 (Partial Unique Indexes): DB enforces 1:1 non-null journalEntryId on CustomerReceipt & Invoice while allowing multiple NULL draft invoices', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'PartialIdx');

    // Multiple DRAFT invoices with journalEntryId = NULL must succeed
    const d1 = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Draft 1',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [{ itemDescription: 'Item 1', quantity: '1', unitPrice: '100.0000', revenueLedgerId: tenant.revenueLedgerId }],
    });
    const d2 = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Draft 2',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [{ itemDescription: 'Item 2', quantity: '1', unitPrice: '100.0000', revenueLedgerId: tenant.revenueLedgerId }],
    });
    expect(d1.journalEntryId).toBeNull();
    expect(d2.journalEntryId).toBeNull();

    // Issuing d1 assigns journalEntryId J1; manually attempting to point d2 to J1 must fail with P2002
    const issuedD1 = await BillingService.issueInvoice(tenant.actor, d1.id);
    expect(issuedD1.journalEntryId).toBeTruthy();

    await expect(
      testPrisma.invoice.update({
        where: { id: d2.id },
        data: { journalEntryId: issuedD1.journalEntryId },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('5. HIGH-1: Concurrent Contra & Journal idempotency recovery returns identical replay and rejects mutated payload with 409 IDEMPOTENCY_KEY_CONFLICT', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'ContraIdemp');
    const contraKey = `contra-race-${tenant.companyId}`;

    const [c1, c2] = await Promise.all([
      ContraService.createContraEntry(tenant.actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: tenant.cashLedgerId,
        destinationLedgerId: tenant.bankLedgerId,
        amount: '250.0000',
        idempotencyKey: contraKey,
        autoPost: true,
      }),
      ContraService.createContraEntry(tenant.actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: tenant.cashLedgerId,
        destinationLedgerId: tenant.bankLedgerId,
        amount: '250.0000',
        idempotencyKey: contraKey,
        autoPost: true,
      }),
    ]);

    expect(c1.id).toBe(c2.id);

    await expect(
      ContraService.createContraEntry(tenant.actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: tenant.cashLedgerId,
        destinationLedgerId: tenant.bankLedgerId,
        amount: '999.0000',
        idempotencyKey: contraKey,
        autoPost: true,
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
    });

    const jvKey = `jv-race-${tenant.companyId}`;
    const [j1, j2] = await Promise.all([
      JournalService.createJournal(tenant.actor, {
        entryDate: '2026-06-16',
        narration: 'Concurrent JV',
        idempotencyKey: jvKey,
        autoPost: true,
        lines: [
          { ledgerId: tenant.bankLedgerId, debit: '125.0000', credit: '0.0000' },
          { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '125.0000' },
        ],
      }),
      JournalService.createJournal(tenant.actor, {
        entryDate: '2026-06-16',
        narration: 'Concurrent JV',
        idempotencyKey: jvKey,
        autoPost: true,
        lines: [
          { ledgerId: tenant.bankLedgerId, debit: '125.0000', credit: '0.0000' },
          { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '125.0000' },
        ],
      }),
    ]);

    expect(j1.id).toBe(j2.id);

    await expect(
      JournalService.createJournal(tenant.actor, {
        entryDate: '2026-06-16',
        narration: 'Concurrent JV mutated',
        idempotencyKey: jvKey,
        autoPost: true,
        lines: [
          { ledgerId: tenant.bankLedgerId, debit: '225.0000', credit: '0.0000' },
          { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '225.0000' },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
    });
  });

  it('6. HIGH-2: Deterministic non-RFC4122 PostgreSQL UUID company & sequence allocation work with fail-closed FOR UPDATE locking', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    // Use a valid PostgreSQL UUID that fails strict RFC-4122 v1-v5 version/variant regex
    const nonRfc4122CompanyId = `0194f3a2-${crypto.randomBytes(2).toString('hex')}-7b31-0a10-${crypto.randomBytes(6).toString('hex')}`;
    const tenant = await seedTenant(testPrisma, 'SeededUuid', nonRfc4122CompanyId);

    const seq = await DocumentSequenceService.allocateNextNumber(tenant.companyId, 'RECEIPT', {
      fiscalYear: '2026',
    });
    expect(seq.formattedNumber).toBe('REC-2026-00001');

    const journal = await JournalService.createJournal(tenant.actor, {
      entryDate: '2026-06-18',
      narration: 'Non-v4 UUID tenant journal',
      autoPost: false,
      lines: [
        { ledgerId: tenant.bankLedgerId, debit: '50.0000', credit: '0.0000' },
        { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '50.0000' },
      ],
    });
    const posted = await JournalService.postJournal(tenant.actor, journal.id);
    expect(posted.status).toBe('POSTED');
  });

  it('7. HIGH-B & LOW-1: Concurrent full-invoice-payment Receipt replay returns single receipt without HTTP 400 and rejects conflicting payload (amount, referenceNumber, or notes) with 409', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'FullPayRace');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Full Pay Customer',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [
        {
          itemDescription: 'Annual License',
          quantity: '1',
          unitPrice: '1000.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });
    await BillingService.issueInvoice(tenant.actor, inv.id);

    const fullPayKey = `full-pay-${inv.id}`;
    const fullPayPayload = {
      customerId: tenant.customerId,
      receiptDate: '2026-06-10',
      amount: '1000.0000',
      paymentMethod: 'BANK_TRANSFER' as const,
      receivingLedgerId: tenant.bankLedgerId,
      referenceNumber: 'UTR-FULL-1000',
      notes: 'Full invoice settlement',
      idempotencyKey: fullPayKey,
      allocations: [{ invoiceId: inv.id, amount: '1000.0000' }],
    };

    // Two concurrent full-payment requests with identical idempotencyKey must both resolve to the SAME receipt (no 400 PAID error)
    const [r1, r2] = await Promise.all([
      ReceiptService.createReceipt(tenant.actor, fullPayPayload),
      ReceiptService.createReceipt(tenant.actor, fullPayPayload),
    ]);
    expect(r1.id).toBe(r2.id);

    const freshInv = await testPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(freshInv?.status).toBe('PAID');
    expect(Number(freshInv?.balanceDue)).toBe(0);

    // Replaying the same key with mutated referenceNumber or notes must return 409 IDEMPOTENCY_KEY_CONFLICT (not 400 PAID)
    await expect(
      ReceiptService.createReceipt(tenant.actor, {
        ...fullPayPayload,
        referenceNumber: 'UTR-MUTATED',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

    await expect(
      ReceiptService.createReceipt(tenant.actor, {
        ...fullPayPayload,
        notes: 'Mutated receipt note',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
  });

  it('8. HIGH-A: Prisma $executeRaw P2010 wrapping real PostgreSQL SQLSTATE 23505 and retryable 40001/40P01 extraction', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'RawSqlstate');
    const dupKey = `RAW_DUP_${tenant.companyId.slice(0, 8)}`;

    await testPrisma.companySetting.create({
      data: { companyId: tenant.companyId, key: dupKey, value: 'v1' },
    });

    // Trigger genuine PostgreSQL 23505 via $executeRaw so Prisma wraps it as P2010 + meta.code = '23505'
    let capturedUniqueErr: any = null;
    try {
      await testPrisma.$executeRaw`
        INSERT INTO "CompanySetting" ("id", "companyId", "key", "value", "updatedAt")
        VALUES (${crypto.randomUUID()}::uuid, ${tenant.companyId}::uuid, ${dupKey}, 'v2', NOW())
      `;
    } catch (err) {
      capturedUniqueErr = err;
    }
    expect(capturedUniqueErr).toBeTruthy();
    expect(capturedUniqueErr.code).toBe('P2010');
    expect(extractDbErrorCode(capturedUniqueErr)).toBe('23505');
    expect(isPgUniqueViolation(capturedUniqueErr)).toBe(true);
    expect(isRetryablePgTransactionError(capturedUniqueErr)).toBe(false);

    // Trigger genuine PostgreSQL SQLSTATE 40001 and 40P01 via RAISE EXCEPTION USING ERRCODE
    for (const sqlstate of ['40001', '40P01'] as const) {
      let capturedRetryableErr: any = null;
      try {
        await testPrisma.$executeRawUnsafe(
          `DO $$ BEGIN RAISE EXCEPTION 'simulated concurrency conflict' USING ERRCODE = '${sqlstate}'; END $$;`
        );
      } catch (err) {
        capturedRetryableErr = err;
      }
      expect(capturedRetryableErr).toBeTruthy();
      expect(capturedRetryableErr.code).toBe('P2010');
      expect(extractDbErrorCode(capturedRetryableErr)).toBe(sqlstate);
      expect(isRetryablePgTransactionError(capturedRetryableErr)).toBe(true);
      expect(isPgUniqueViolation(capturedRetryableErr)).toBe(false);
    }
  });

  it('9. MEDIUM-A & LOW-4: Real PostgreSQL SAVEPOINT rollback keeps outer tx usable, and fiscal-year lookup propagates non-retryable vs retryable errors', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'SavepointFy');
    const survivingKey = `SP_SURVIVE_${tenant.companyId.slice(0, 8)}`;

    // 9a. Real PG savepoint rollback allows subsequent queries inside the SAME outer transaction
    await testPrisma.$transaction(async (tx) => {
      const outcome = await executeInPgSavepoint(tx, 'coreerp_pg_test_sp', async () => {
        await tx.$executeRawUnsafe(
          `DO $$ BEGIN RAISE EXCEPTION 'recoverable check error' USING ERRCODE = '22001'; END $$;`
        );
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.rolledBack).toBe(true);

      // Outer transaction MUST remain healthy (no 25P02 aborted transaction state)
      await tx.companySetting.upsert({
        where: { companyId_key: { companyId: tenant.companyId, key: survivingKey } },
        create: { companyId: tenant.companyId, key: survivingKey, value: 'outer-ok' },
        update: { value: 'outer-ok' },
      });
    });

    const saved = await testPrisma.companySetting.findUnique({
      where: { companyId_key: { companyId: tenant.companyId, key: survivingKey } },
    });
    expect(saved?.value).toBe('outer-ok');

    // 9b. Fiscal-year lookup non-retryable failure returns FISCAL_YEAR_LOOKUP_FAILED (no silent Jan fallback)
    const failingNonRetryableTx: any = {
      company: {
        findUnique: async () => {
          throw new Error('simulated non-retryable lookup failure');
        },
      },
    };
    await expect(
      DocumentSequenceService.allocateNextNumber(tenant.companyId, 'JOURNAL_VOUCHER', {
        date: new Date('2026-03-15T00:00:00.000Z'),
        tx: failingNonRetryableTx,
      })
    ).rejects.toMatchObject({ statusCode: 500, code: 'FISCAL_YEAR_LOOKUP_FAILED' });

    // 9c. Fiscal-year lookup retryable 40001/40P01 propagates directly (not wrapped as 500)
    for (const sqlstate of ['40001', '40P01'] as const) {
      const failingRetryableTx: any = {
        company: {
          findUnique: async () => {
            throw { code: 'P2010', meta: { code: sqlstate }, message: 'retryable lookup conflict' };
          },
        },
      };
      await expect(
        DocumentSequenceService.allocateNextNumber(tenant.companyId, 'JOURNAL_VOUCHER', {
          date: new Date('2026-03-15T00:00:00.000Z'),
          tx: failingRetryableTx,
        })
      ).rejects.toMatchObject({ code: 'P2010', meta: { code: sqlstate } });
    }
  });

  it('10. MEDIUM-1 & MEDIUM-2: Journal & Contra voucher numbers follow April-March fiscalYearStartMonth and group-classified CASH Contra replays cleanly', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'FyBoundary');
    await testPrisma.company.update({
      where: { id: tenant.companyId },
      data: { fiscalYearStartMonth: 4 },
    });

    // Create a CASH group with an ambiguous ledger name (MEDIUM-1)
    const cashGroupId = crypto.randomUUID();
    const ambiguousCashLedgerId = crypto.randomUUID();
    await testPrisma.accountGroup.create({
      data: {
        id: cashGroupId,
        companyId: tenant.companyId,
        code: '1015',
        name: 'Cash in Hand',
        rootType: 'ASSET',
        isSystem: false,
      },
    });
    await testPrisma.accountLedger.create({
      data: {
        id: ambiguousCashLedgerId,
        companyId: tenant.companyId,
        groupId: cashGroupId,
        code: '1016',
        name: 'Head Office Counter',
        currency: 'USD',
        isActive: true,
        openingBalanceType: 'DEBIT',
      },
    });

    // 2026-03-15 under April-March FY -> FY 2025
    const jvMarch = await JournalService.createJournal(tenant.actor, {
      entryDate: '2026-03-15',
      narration: 'March JV in April-March FY',
      autoPost: true,
      lines: [
        { ledgerId: tenant.bankLedgerId, debit: '100.0000', credit: '0.0000' },
        { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '100.0000' },
      ],
    });
    expect(jvMarch.voucherNumber).toBe('JV-2025-00001');

    // 2026-04-01 under April-March FY -> FY 2026
    const jvApril = await JournalService.createJournal(tenant.actor, {
      entryDate: '2026-04-01',
      narration: 'April JV in April-March FY',
      autoPost: true,
      lines: [
        { ledgerId: tenant.bankLedgerId, debit: '100.0000', credit: '0.0000' },
        { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '100.0000' },
      ],
    });
    expect(jvApril.voucherNumber).toBe('JV-2026-00001');

    // Contra on 2026-03-15 -> CV-2025-0001 with omitted narration + ambiguous CASH ledger name
    const contraKey = `fy-contra-${tenant.companyId}`;
    const cvMarch = await ContraService.createContraEntry(tenant.actor, {
      entryDate: '2026-03-15',
      sourceLedgerId: ambiguousCashLedgerId,
      destinationLedgerId: tenant.bankLedgerId,
      amount: '300.0000',
      idempotencyKey: contraKey,
      autoPost: true,
    });
    expect(cvMarch.voucherNumber).toBe('CV-2025-0001');
    expect(cvMarch.contraType).toBe('CASH_TO_BANK');

    // Exact replay with omitted narration must succeed (not 409)
    const cvMarchReplay = await ContraService.createContraEntry(tenant.actor, {
      entryDate: '2026-03-15',
      sourceLedgerId: ambiguousCashLedgerId,
      destinationLedgerId: tenant.bankLedgerId,
      amount: '300.0000',
      idempotencyKey: contraKey,
      autoPost: true,
    });
    expect(cvMarchReplay.id).toBe(cvMarch.id);

    // Contra on 2026-04-01 -> CV-2026-0001
    const cvApril = await ContraService.createContraEntry(tenant.actor, {
      entryDate: '2026-04-01',
      sourceLedgerId: ambiguousCashLedgerId,
      destinationLedgerId: tenant.bankLedgerId,
      amount: '150.0000',
      autoPost: true,
    });
    expect(cvApril.voucherNumber).toBe('CV-2026-0001');
  });
});

