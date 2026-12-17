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
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';
import type { AuthUser } from '../../src/shared/types.js';
import {
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
} from '../helpers/integration-fixture-manager.js';

/**
 * Real PostgreSQL 16 Integration Test Suite:
 * CoreERP Phase 1 Accounting Integrity Hardening (Workstreams A–G)
 *
 * Scope & Safety:
 * 1. Dedicated Test Database: Strictly requires COREERP_INTEGRATION_TEST_MODE=true and
 *    TEST_DATABASE_URL pointing to isolated 'core_erp_integration_test' on localhost/127.0.0.1:5434.
 * 2. Never connects to operational/development (5432) or standard unit-test (5433) databases.
 * 3. If integration mode is not enabled, TEST_DATABASE_URL is missing, or port 5434 is unreachable,
 *    marks tests genuinely SKIPPED via `ctx.skip(...)` with an explicit `[BLOCKED / NOT RUN]` note.
 * 4. Seeds uniquely scoped per-test tenant fixtures and cleans up only test-owned records in
 *    strict foreign-key order during `afterAll`.
 */
describe('PostgreSQL 16 Integration Test: Phase 1 Accounting Integrity Hardening (Workstreams A–G)', () => {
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

  const seedTenant = async (client: PrismaClient, label: string): Promise<SeededTenant> => {
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const shortId = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `P1-${shortId}`,
        name: `Phase1 ${label}`,
        legalName: `Phase1 ${label} Corp`,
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
        email: `p1-${userId.slice(0, 8)}@coreerp.local`,
        fullName: 'Phase1 Admin',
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
        bankName: 'Phase1 Operating Bank',
        accountHolderName: `Phase1 ${label} Corp`,
        accountNumber: `P1-${shortId}-001`,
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
      email: `p1-${userId.slice(0, 8)}@coreerp.local`,
      fullName: 'Phase1 Admin',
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

    EncryptionService.resetKeyRingForTesting();
    EncryptionService.registerKey(
      'k1',
      Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex'),
      true
    );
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

    throwIfCleanupErrors(cleanupErrors, 'phase1-accounting-atomicity');
  });

  it('1. Concurrent invoice allocation race prevents overpayment and leaves consistent balances', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'ReceiptRace');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Test Customer',
      invoiceDate: '2026-06-01',
      dueDate: '2026-06-30',
      lines: [
        {
          itemDescription: 'Consulting',
          quantity: '1',
          unitPrice: '500.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });
    await BillingService.issueInvoice(tenant.actor, inv.id);

    const [r1, r2] = await Promise.allSettled([
      ReceiptService.createReceipt(tenant.actor, {
        customerId: tenant.customerId,
        receiptDate: '2026-06-05',
        amount: '350.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: tenant.bankLedgerId,
        idempotencyKey: `race-1-${inv.id}`,
        allocations: [{ invoiceId: inv.id, amount: '350.0000' }],
      }),
      ReceiptService.createReceipt(tenant.actor, {
        customerId: tenant.customerId,
        receiptDate: '2026-06-05',
        amount: '350.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: tenant.bankLedgerId,
        idempotencyKey: `race-2-${inv.id}`,
        allocations: [{ invoiceId: inv.id, amount: '350.0000' }],
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const freshInv = await testPrisma.invoice.findUnique({ where: { id: inv.id } });
    expect(Number(freshInv?.amountPaid)).toBe(350);
    expect(Number(freshInv?.balanceDue)).toBe(150);
    expect(freshInv?.status).toBe('PARTIALLY_PAID');
  });

  it('2. Concurrent duplicate invoice issue posts exactly one journal and VOID invoice issue returns 400', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'InvoiceIssue');
    const inv = await BillingService.createInvoice(tenant.actor, {
      customerId: tenant.customerId,
      customerName: 'Test Customer',
      invoiceDate: '2026-06-10',
      dueDate: '2026-07-10',
      lines: [
        {
          itemDescription: 'Annual License',
          quantity: '1',
          unitPrice: '1000.0000',
          revenueLedgerId: tenant.revenueLedgerId,
        },
      ],
    });

    const results = await Promise.allSettled([
      BillingService.issueInvoice(tenant.actor, inv.id),
      BillingService.issueInvoice(tenant.actor, inv.id),
    ]);
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);

    const journals = await testPrisma.journalEntry.findMany({
      where: { companyId: tenant.companyId, idempotencyKey: `INVOICE_ISSUE:${inv.id}` },
    });
    expect(journals).toHaveLength(1);

    await BillingService.voidInvoice(tenant.actor, inv.id, 'Customer cancelled order');
    await expect(BillingService.issueInvoice(tenant.actor, inv.id)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('3. Concurrent journal reversal allows only one reversal and rejects duplicate with 409', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'JournalRev');
    const journal = await JournalService.createJournal(tenant.actor, {
      entryDate: '2026-06-12',
      narration: 'Cash deposit',
      autoPost: true,
      lines: [
        { ledgerId: tenant.bankLedgerId, debit: '250.0000', credit: '0.0000' },
        { ledgerId: tenant.cashLedgerId, debit: '0.0000', credit: '250.0000' },
      ],
    });

    const [rev1, rev2] = await Promise.allSettled([
      JournalService.reverseJournal(tenant.actor, journal.id, 'Duplicate check 1'),
      JournalService.reverseJournal(tenant.actor, journal.id, 'Duplicate check 2'),
    ]);

    const fulfilled = [rev1, rev2].filter((r) => r.status === 'fulfilled');
    const rejected = [rev1, rev2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const revEntries = await testPrisma.journalEntry.findMany({
      where: { companyId: tenant.companyId, reversalOfId: journal.id },
    });
    expect(revEntries).toHaveLength(1);
  });

  it('4. Concurrent Contra Voucher numbering via DocumentSequenceService allocates unique sequential CV-YYYY-0001 numbers', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'ContraSeq');
    const created = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        ContraService.createContraEntry(tenant.actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: tenant.cashLedgerId,
          destinationLedgerId: tenant.bankLedgerId,
          amount: '100.0000',
          narration: `Concurrent transfer ${idx + 1}`,
          autoPost: true,
        })
      )
    );

    const voucherNumbers = created.map((c) => c.voucherNumber).sort();
    expect(new Set(voucherNumbers).size).toBe(5);
    expect(voucherNumbers).toEqual([
      'CV-2026-0001',
      'CV-2026-0002',
      'CV-2026-0003',
      'CV-2026-0004',
      'CV-2026-0005',
    ]);
  });

  it('5. Many-to-one CompanyBankAccount to AccountLedger mapping persists cleanly in PostgreSQL', async (ctx) => {
    if (!isDbConnected || !testPrisma) {
      ctx.skip(blockedReason || '[BLOCKED / NOT RUN]');
      return;
    }

    const tenant = await seedTenant(testPrisma, 'BankMapping');
    const b1 = await CompanyBankAccountService.createBankAccount(tenant.actor, {
      bankName: 'Primary Treasury Bank',
      accountHolderName: 'Phase1 Corp',
      accountNumber: '111122223333',
      currency: 'USD',
      isDefault: true,
      ledgerId: tenant.bankLedgerId,
    });
    const b2 = await CompanyBankAccountService.createBankAccount(tenant.actor, {
      bankName: 'Secondary Payroll Bank',
      accountHolderName: 'Phase1 Corp',
      accountNumber: '444455556666',
      currency: 'USD',
      ledgerId: tenant.bankLedgerId,
    });

    expect(b1.ledgerId).toBe(tenant.bankLedgerId);
    expect(b2.ledgerId).toBe(tenant.bankLedgerId);
    expect(b1.ledgerCode).toBe('1020');
    expect(b2.ledgerName).toBe('Operating Bank Account');
  });
});
