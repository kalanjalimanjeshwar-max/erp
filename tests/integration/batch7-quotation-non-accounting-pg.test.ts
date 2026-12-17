/**
 * CoreERP Batch 7: Non-Accounting Quotation Hardening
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

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import {
  configureIntegrationPrismaClient,
  resetPrismaClientForTesting,
} from '../../src/server/db/client.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { QuotationService } from '../../src/server/services/quotation.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { CustomerService } from '../../src/server/services/customer.service.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser, QuotationItem } from '../../src/shared/types.js';
import {
  checkTcpPortReachable,
  disconnectIntegrationClients,
  INTEGRATION_TEST_DB_NAME,
  runOwnedCleanupSteps,
  throwIfCleanupErrors,
  validateIntegrationDatabaseTarget,
} from '../helpers/integration-fixture-manager.js';

describe('PostgreSQL 16 Integration Test: Batch 7 Non-Accounting Quotation Hardening', () => {
  let blockedReason: string | null = null;
  let isDbConnected = false;
  let testPrisma: PrismaClient | null = null;
  const createdCompanyIds = new Set<string>();

  interface Batch7Tenant {
    companyId: string;
    superAdminActor: AuthUser;
    adminActor: AuthUser;
    activeCustomerId: string;
    inactiveCustomerId: string;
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
      { label: 'quotationLine', run: () => client.quotationLine.deleteMany({ where: { quotation: { companyId } } }) },
      { label: 'quotation', run: () => client.quotation.deleteMany({ where: { companyId } }) },
      { label: 'customer', run: () => client.customer.deleteMany({ where: { companyId } }) },
      { label: 'journalLine', run: () => client.journalLine.deleteMany({ where: { companyId } }) },
      { label: 'journalEntry', run: () => client.journalEntry.deleteMany({ where: { companyId } }) },
      { label: 'documentNumberSequence', run: () => client.documentNumberSequence.deleteMany({ where: { companyId } }) },
      { label: 'accountLedger', run: () => client.accountLedger.deleteMany({ where: { companyId } }) },
      { label: 'accountGroup', run: () => client.accountGroup.deleteMany({ where: { companyId } }) },
      { label: 'user', run: () => client.user.deleteMany({ where: { companyId } }) },
      { label: 'company', run: () => client.company.deleteMany({ where: { id: companyId } }) },
    ]);

  const seedBatch7Tenant = async (client: PrismaClient, label: string): Promise<Batch7Tenant> => {
    const companyId = crypto.randomUUID();
    const superAdminId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const shortId = companyId.slice(0, 8);
    createdCompanyIds.add(companyId);

    await client.company.create({
      data: {
        id: companyId,
        code: `B7-${shortId}`,
        name: `Batch7 ${label}`,
        legalName: `Batch7 ${label} Corp`,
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

    await client.user.createMany({
      data: [
        {
          id: superAdminId,
          companyId,
          email: `b7-sa-${shortId}@coreerp.local`,
          fullName: 'Batch7 SuperAdmin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'SUPER_ADMIN',
          isActive: true,
        },
        {
          id: adminId,
          companyId,
          email: `b7-admin-${shortId}@coreerp.local`,
          fullName: 'Batch7 Admin',
          passwordHash: '$2a$10$abcdefghijklmnopqrstuuNOPASSWORDHASHFORTESTONLY123456',
          role: 'ADMIN',
          isActive: true,
        },
      ],
    });

    const assetGroupId = crypto.randomUUID();
    await client.accountGroup.create({
      data: {
        id: assetGroupId,
        companyId,
        code: '1000',
        name: 'Current Assets',
        rootType: 'ASSET',
        isSystem: true,
      },
    });

    const arLedgerId = crypto.randomUUID();
    await client.accountLedger.create({
      data: {
        id: arLedgerId,
        companyId,
        groupId: assetGroupId,
        code: '1200',
        name: 'Accounts Receivable',
        currency: 'USD',
        isActive: true,
        openingBalanceType: 'DEBIT',
      },
    });

    const activeCustomerId = crypto.randomUUID();
    const inactiveCustomerId = crypto.randomUUID();
    await client.customer.createMany({
      data: [
        {
          id: activeCustomerId,
          companyId,
          code: `ACT-${shortId}`,
          name: `Active Customer ${shortId}`,
          taxId: `GST-ACT-${shortId}`,
          paymentTermsDays: 14,
          receivableLedgerId: arLedgerId,
          currency: 'USD',
          isActive: true,
        },
        {
          id: inactiveCustomerId,
          companyId,
          code: `INA-${shortId}`,
          name: `Inactive Customer ${shortId}`,
          receivableLedgerId: arLedgerId,
          currency: 'USD',
          isActive: false,
        },
      ],
    });

    const superAdminActor: AuthUser = {
      id: superAdminId,
      userId: superAdminId,
      companyId,
      email: `b7-sa-${shortId}@coreerp.local`,
      fullName: 'Batch7 SuperAdmin',
      role: 'SUPER_ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const adminActor: AuthUser = {
      id: adminId,
      userId: adminId,
      companyId,
      email: `b7-admin-${shortId}@coreerp.local`,
      fullName: 'Batch7 Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    return {
      companyId,
      superAdminActor,
      adminActor,
      activeCustomerId,
      inactiveCustomerId,
    };
  };

  async function captureAccountingSnapshot(client: PrismaClient, companyId: string) {
    const [journals, journalLines, receipts, allocations, paymentVouchers, ledgers, ledgerSums] =
      await Promise.all([
        client.journalEntry.count({ where: { companyId } }),
        client.journalLine.count({ where: { companyId } }),
        client.customerReceipt.count({ where: { companyId } }),
        client.receiptAllocation.count({ where: { companyId } }),
        client.paymentVoucher.count({ where: { companyId } }),
        client.accountLedger.findMany({
          where: { companyId },
          orderBy: { id: 'asc' },
          select: {
            id: true,
            code: true,
            isActive: true,
            openingBalance: true,
            openingBalanceType: true,
            updatedAt: true,
          },
        }),
        client.journalLine.groupBy({
          by: ['ledgerId'],
          where: { companyId },
          _sum: { debit: true, credit: true },
        }),
      ]);

    const sumsByLedger = new Map<string, { debit: Decimal; credit: Decimal }>();
    for (const row of ledgerSums) {
      sumsByLedger.set(row.ledgerId, {
        debit: new Decimal(row._sum.debit?.toString() || '0'),
        credit: new Decimal(row._sum.credit?.toString() || '0'),
      });
    }

    const accountLedgers = ledgers.map((l) => {
      const opening = new Decimal(l.openingBalance.toString());
      const signedOpening = l.openingBalanceType === 'DEBIT' ? opening : opening.negated();
      const sums = sumsByLedger.get(l.id) || { debit: new Decimal(0), credit: new Decimal(0) };
      const currentNetBalance = signedOpening.plus(sums.debit).minus(sums.credit).toFixed(4);
      return {
        id: l.id,
        code: l.code,
        isActive: l.isActive,
        openingBalance: opening.toFixed(4),
        openingBalanceType: l.openingBalanceType,
        currentDebitTotal: sums.debit.toFixed(4),
        currentCreditTotal: sums.credit.toFixed(4),
        currentNetBalance,
        updatedAt: l.updatedAt.toISOString(),
      };
    });

    return {
      journals,
      journalLines,
      receipts,
      allocations,
      paymentVouchers,
      accountLedgerCount: ledgers.length,
      accountLedgers,
    };
  }

  beforeAll(async () => {
    const target = validateIntegrationDatabaseTarget({
      integrationMode: process.env.COREERP_INTEGRATION_TEST_MODE,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      databaseUrl: process.env.DATABASE_URL,
      suiteLabel: 'Batch 7 Non-Accounting Quotation PostgreSQL 16 integration test',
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

  const requirePg16 = (): PrismaClient => {
    if (!isDbConnected || !testPrisma) {
      throw new Error(blockedReason || '[BLOCKED / NOT RUN] PostgreSQL 16 integration DB is unavailable.');
    }
    return testPrisma;
  };

  it('persists walk-in customerTaxId, enforces customer ownership/active checks, and deduplicates concurrent create with same idempotencyKey', async () => {
    const client = requirePg16();
    const tenantA = await seedBatch7Tenant(client, 'IdemA');
    const tenantB = await seedBatch7Tenant(client, 'IdemB');
    const beforeAcctA = await captureAccountingSnapshot(client, tenantA.companyId);

    // Cross-tenant customer rejected with 404 (no cross-tenant disclosure)
    await expect(
      QuotationService.createQuotation(tenantA.adminActor, {
        customerId: tenantB.activeCustomerId,
        customerName: 'Tenant B Customer',
        quotationDate: '2026-12-01',
        validUntilDate: '2026-12-15',
        lines: [{ itemDescription: 'Cross tenant', quantity: '1', unitPrice: '100' }],
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    // Inactive customer rejected with 400
    await expect(
      QuotationService.createQuotation(tenantA.adminActor, {
        customerId: tenantA.inactiveCustomerId,
        customerName: 'Inactive Customer',
        quotationDate: '2026-12-01',
        validUntilDate: '2026-12-15',
        lines: [{ itemDescription: 'Inactive', quantity: '1', unitPrice: '100' }],
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    // Concurrent create with same idempotencyKey -> single persisted quotation
    const idemKey = `b7-create-${crypto.randomUUID()}`;
    const payload = {
      customerName: 'Walk-In Studio',
      customerTaxId: 'TAX-WALKIN-PG16',
      quotationDate: '2026-12-01',
      validUntilDate: '2026-12-20',
      lines: [
        {
          itemDescription: 'Video Mastering',
          quantity: '2',
          unitPrice: '450.50',
          discountAmount: '1.00',
          taxRate: '10',
        },
      ],
    };

    const [r1, r2] = await Promise.all([
      QuotationService.createQuotation(tenantA.adminActor, payload, undefined, idemKey),
      QuotationService.createQuotation(tenantA.adminActor, payload, undefined, idemKey),
    ]);

    expect(r1.id).toBe(r2.id);
    expect(r1.quotationNumber).toBe(r2.quotationNumber);
    expect(r1.customerTaxId).toBe('TAX-WALKIN-PG16');
    expect(r1.total).toBe('990.0000');

    const count = await client.quotation.count({ where: { companyId: tenantA.companyId } });
    expect(count).toBe(1);

    const afterAcctA = await captureAccountingSnapshot(client, tenantA.companyId);
    expect(afterAcctA).toEqual(beforeAcctA);
  });

  it('enforces soft delete rules on PG16: preserves row/lines/numbering/customer guard, excludes from list/detail/edit/status/convert/export, and rejects non-DRAFT', async () => {
    const client = requirePg16();
    const tenant = await seedBatch7Tenant(client, 'SoftDelete');
    const beforeAcct = await captureAccountingSnapshot(client, tenant.companyId);

    // Create linked customer quotation Q1
    const q1 = await QuotationService.createQuotation(tenant.adminActor, {
      customerId: tenant.activeCustomerId,
      customerName: 'Active Customer',
      quotationDate: '2026-12-02',
      validUntilDate: '2026-12-20',
      lines: [{ itemDescription: 'Phase 1 Design', quantity: '1', unitPrice: '500', taxRate: '10' }],
    });

    // Soft-delete Q1 while DRAFT
    const delRes = await QuotationService.softDeleteQuotation(tenant.superAdminActor, q1.id);
    expect(delRes.id).toBe(q1.id);
    expect(delRes.deletedAt).toBeTruthy();

    // Row + lines remain in DB with deletedAt and deletedByUserId set
    const dbRow = await client.quotation.findUnique({
      where: { id: q1.id },
      include: { lines: true },
    });
    expect(dbRow).not.toBeNull();
    expect(dbRow?.deletedAt).not.toBeNull();
    expect(dbRow?.deletedByUserId).toBe(tenant.superAdminActor.userId);
    expect(dbRow?.lines).toHaveLength(1);

    // Audit log written
    const audit = await client.auditLog.findFirst({
      where: {
        companyId: tenant.companyId,
        action: 'QUOTATION_SOFT_DELETE',
        entityId: q1.id,
      },
    });
    expect(audit).not.toBeNull();

    // Excluded from list/search/status/date filters
    const listAll = await QuotationService.listQuotations(tenant.companyId, {});
    const listSearch = await QuotationService.listQuotations(tenant.companyId, {
      search: q1.quotationNumber,
      status: 'DRAFT',
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
    });
    expect(listAll.map((x) => x.id)).not.toContain(q1.id);
    expect(listSearch).toHaveLength(0);

    // Detail, edit, status, convert, PDF/DOCX export all return 404
    await expect(QuotationService.getQuotationById(tenant.companyId, q1.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      QuotationService.updateQuotation(tenant.adminActor, q1.id, { notes: 'Should fail' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      QuotationService.updateStatus(tenant.adminActor, q1.id, 'SENT')
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      BillingService.convertQuotationToInvoice(tenant.adminActor, q1.id)
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      DocumentExportService.exportDocument(
        tenant.adminActor,
        { document: { type: 'QUOTATION', data: q1 } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      DocumentExportService.exportDocument(
        tenant.adminActor,
        { document: { type: 'QUOTATION', data: q1 } },
        'docx'
      )
    ).rejects.toMatchObject({ statusCode: 404 });

    // Customer delete guard still blocks deleting customer referenced by historical soft-deleted quotation
    await expect(
      CustomerService.deleteCustomer(tenant.superAdminActor, tenant.activeCustomerId)
    ).rejects.toMatchObject({ statusCode: 409 });

    // Numbering is NOT reused when creating next quotation Q2
    const q2 = await QuotationService.createQuotation(tenant.adminActor, {
      customerName: 'Second Quote Customer',
      quotationDate: '2026-12-03',
      validUntilDate: '2026-12-20',
      lines: [{ itemDescription: 'Phase 2', quantity: '1', unitPrice: '200' }],
    });
    expect(q2.quotationNumber).not.toBe(q1.quotationNumber);

    // Move Q2 to SENT -> soft delete must be rejected; SENT -> DRAFT -> edit works
    await QuotationService.updateStatus(tenant.adminActor, q2.id, 'SENT');
    await expect(
      QuotationService.softDeleteQuotation(tenant.superAdminActor, q2.id)
    ).rejects.toMatchObject({ statusCode: 400 });

    const returned = await QuotationService.updateStatus(tenant.adminActor, q2.id, 'DRAFT');
    expect(returned.status).toBe('DRAFT');
    const edited = await QuotationService.updateQuotation(tenant.adminActor, q2.id, {
      notes: 'Corrected after SENT -> DRAFT',
    });
    expect(edited.notes).toBe('Corrected after SENT -> DRAFT');

    const afterAcct = await captureAccountingSnapshot(client, tenant.companyId);
    expect(afterAcct).toEqual(beforeAcct);
  });

  it('enforces ACCEPTED-only conversion, permanent 1-to-1 after VOID, concurrent convert race safety, authoritative export, and zero accounting delta', async () => {
    const client = requirePg16();
    const tenant = await seedBatch7Tenant(client, 'ConvertRace');
    const otherTenant = await seedBatch7Tenant(client, 'OtherTenant');
    const beforeAcct = await captureAccountingSnapshot(client, tenant.companyId);

    const q = await QuotationService.createQuotation(tenant.adminActor, {
      customerId: tenant.activeCustomerId,
      customerName: 'Active Customer',
      quotationDate: '2024-12-01',
      validUntilDate: '2025-01-01', // valid date range whose validity date is in the past -> still convertible when manually ACCEPTED (Q5)
      documentTitle: 'PROPOSAL QUOTATION',
      lines: [
        {
          itemDescription: 'Retainer Package',
          quantity: '4',
          unitPrice: '250.00',
          discountAmount: '0',
          taxRate: '10',
        },
      ],
    });

    // DRAFT and SENT cannot be converted (Q3)
    await expect(
      BillingService.convertQuotationToInvoice(tenant.adminActor, q.id)
    ).rejects.toMatchObject({ statusCode: 400 });

    await QuotationService.updateStatus(tenant.adminActor, q.id, 'SENT');
    await expect(
      BillingService.convertQuotationToInvoice(tenant.adminActor, q.id)
    ).rejects.toMatchObject({ statusCode: 400 });

    // Authoritative export ignores tampered client payload and blocks cross-tenant at DB ownership layer
    const tampered: QuotationItem = {
      ...q,
      quotationNumber: 'TAMPERED-000',
      customerName: 'HACKER',
      total: '0.01',
    };
    const pdfRes = await DocumentExportService.exportDocument(
      tenant.adminActor,
      { document: { type: 'QUOTATION', data: tampered } },
      'pdf'
    );
    expect(pdfRes.fileName).toContain(q.quotationNumber);
    expect(pdfRes.fileName).not.toContain('TAMPERED-000');

    // Forge payload companyId to match attacker's own companyId so it bypasses the preliminary
    // payload companyId check and reaches the authoritative database tenant ownership check.
    const forgedCrossTenantPayload: QuotationItem = {
      ...q,
      companyId: otherTenant.companyId,
    };
    await expect(
      DocumentExportService.exportDocument(
        otherTenant.adminActor,
        { document: { type: 'QUOTATION', data: forgedCrossTenantPayload } },
        'pdf'
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      DocumentExportService.exportDocument(
        otherTenant.adminActor,
        { document: { type: 'QUOTATION', data: forgedCrossTenantPayload } },
        'docx'
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Accept quotation, then race 2 concurrent conversions without idempotency key
    await QuotationService.updateStatus(tenant.adminActor, q.id, 'ACCEPTED');

    const [c1, c2] = await Promise.allSettled([
      BillingService.convertQuotationToInvoice(tenant.adminActor, q.id),
      BillingService.convertQuotationToInvoice(tenant.adminActor, q.id),
    ]);

    const fulfilled = [c1, c2].filter((r) => r.status === 'fulfilled') as Array<
      PromiseFulfilledResult<Awaited<ReturnType<typeof BillingService.convertQuotationToInvoice>>>
    >;
    const rejected = [c1, c2].filter((r) => r.status === 'rejected') as Array<PromiseRejectedResult>;

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as { statusCode?: number }).statusCode).toBe(409);

    const createdInvoice = fulfilled[0].value;
    expect(createdInvoice.status).toBe('DRAFT');
    expect(createdInvoice.documentTitle).toBeNull();
    expect(createdInvoice.customerTaxId).toContain('GST-ACT-');

    // Verify customer's 14-day paymentTermsDays used for dueDate
    const invDateMs = new Date(`${createdInvoice.invoiceDate}T00:00:00.000Z`).getTime();
    const dueDateMs = new Date(`${createdInvoice.dueDate}T00:00:00.000Z`).getTime();
    expect(Math.round((dueDateMs - invDateMs) / (24 * 60 * 60 * 1000))).toBe(14);

    // Exactly 1 invoice linked to this quotation in PostgreSQL
    const invCount = await client.invoice.count({ where: { quotationId: q.id } });
    expect(invCount).toBe(1);

    // Even if the linked invoice becomes VOID, permanent 1-to-1 conversion (Q4) still blocks reconversion
    await client.invoice.update({
      where: { id: createdInvoice.id },
      data: { status: 'VOID', voidedAt: new Date(), voidReason: 'Test void' },
    });
    await expect(
      BillingService.convertQuotationToInvoice(tenant.adminActor, q.id)
    ).rejects.toMatchObject({ statusCode: 409 });

    // Converted quotation cannot be edited, status-changed, or soft-deleted
    await expect(
      QuotationService.updateStatus(tenant.adminActor, q.id, 'CANCELLED')
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      QuotationService.softDeleteQuotation(tenant.superAdminActor, q.id)
    ).rejects.toMatchObject({ statusCode: 409 });

    // Zero accounting side effects across the entire quotation lifecycle
    const afterAcct = await captureAccountingSnapshot(client, tenant.companyId);
    expect(afterAcct).toEqual(beforeAcct);
  });

  it('serializes concurrent Soft Delete vs Status Change and Soft Delete vs Edit on the same DRAFT via FOR UPDATE without corrupt state', async () => {
    const client = requirePg16();
    const tenant = await seedBatch7Tenant(client, 'DeleteRace');

    const qRace1 = await QuotationService.createQuotation(tenant.adminActor, {
      customerName: 'Race Delete vs Sent',
      quotationDate: '2026-12-04',
      validUntilDate: '2026-12-20',
      lines: [{ itemDescription: 'Item A', quantity: '1', unitPrice: '100' }],
    });

    const [delOutcome, statusOutcome] = await Promise.allSettled([
      QuotationService.softDeleteQuotation(tenant.superAdminActor, qRace1.id),
      QuotationService.updateStatus(tenant.adminActor, qRace1.id, 'SENT'),
    ]);

    // Exactly one wins, the other fails cleanly with 400 or 404; never both SENT and deletedAt != null
    const dbRace1 = await client.quotation.findUnique({ where: { id: qRace1.id } });
    expect(dbRace1).not.toBeNull();
    const bothSucceeded = delOutcome.status === 'fulfilled' && statusOutcome.status === 'fulfilled';
    expect(bothSucceeded).toBe(false);
    expect(!(dbRace1!.status === 'SENT' && dbRace1!.deletedAt !== null)).toBe(true);

    // Concurrent Soft Delete vs Edit on another DRAFT
    const qRace2 = await QuotationService.createQuotation(tenant.adminActor, {
      customerName: 'Race Delete vs Edit',
      quotationDate: '2026-12-04',
      validUntilDate: '2026-12-20',
      lines: [{ itemDescription: 'Item B', quantity: '1', unitPrice: '200' }],
    });

    await Promise.allSettled([
      QuotationService.softDeleteQuotation(tenant.superAdminActor, qRace2.id),
      QuotationService.updateQuotation(tenant.adminActor, qRace2.id, { notes: 'Concurrent edit' }),
    ]);

    // Either edit ran first then soft-delete hid it, or soft-delete ran first and edit failed with 404.
    // In both cases, the row is cleanly soft-deleted and excluded from active lists.
    const dbRace2 = await client.quotation.findUnique({ where: { id: qRace2.id } });
    expect(dbRace2?.deletedAt).not.toBeNull();
  });

  it('enforces PostgreSQL conversion idempotency key replay (sequential & concurrent) and rejects cross-quotation key reuse', async () => {
    const client = requirePg16();
    const tenant = await seedBatch7Tenant(client, 'ConvIdem');
    const beforeAcct = await captureAccountingSnapshot(client, tenant.companyId);

    const q1 = await QuotationService.createQuotation(tenant.adminActor, {
      customerId: tenant.activeCustomerId,
      customerName: 'Active Customer',
      quotationDate: '2026-12-01',
      validUntilDate: '2026-12-20',
      lines: [
        { itemDescription: 'Milestone 1', quantity: '2', unitPrice: '300.00', taxRate: '10' },
        { itemDescription: 'Milestone 2', quantity: '1', unitPrice: '400.00', taxRate: '10' },
      ],
    });
    await QuotationService.updateStatus(tenant.adminActor, q1.id, 'SENT');
    await QuotationService.updateStatus(tenant.adminActor, q1.id, 'ACCEPTED');

    const q2 = await QuotationService.createQuotation(tenant.adminActor, {
      customerId: tenant.activeCustomerId,
      customerName: 'Active Customer',
      quotationDate: '2026-12-02',
      validUntilDate: '2026-12-20',
      lines: [{ itemDescription: 'Separate Work', quantity: '1', unitPrice: '250.00', taxRate: '10' }],
    });
    await QuotationService.updateStatus(tenant.adminActor, q2.id, 'SENT');
    await QuotationService.updateStatus(tenant.adminActor, q2.id, 'ACCEPTED');

    const convKey = `b7-conv-idem-${crypto.randomUUID()}`;

    // Concurrent conversion with the same conversionIdempotencyKey -> returns exact same invoice
    const [convA, convB] = await Promise.all([
      BillingService.convertQuotationToInvoice(tenant.adminActor, q1.id, undefined, convKey),
      BillingService.convertQuotationToInvoice(tenant.adminActor, q1.id, undefined, convKey),
    ]);
    expect(convA.id).toBe(convB.id);
    expect(convA.invoiceNumber).toBe(convB.invoiceNumber);

    // Sequential retry with the exact same key -> returns same invoice, no duplicate rows
    const convReplay = await BillingService.convertQuotationToInvoice(
      tenant.adminActor,
      q1.id,
      undefined,
      convKey
    );
    expect(convReplay.id).toBe(convA.id);
    expect(convReplay.invoiceNumber).toBe(convA.invoiceNumber);

    const q1Invoices = await client.invoice.count({ where: { quotationId: q1.id } });
    const q1InvoiceLines = await client.invoiceLine.count({ where: { invoiceId: convA.id } });
    expect(q1Invoices).toBe(1);
    expect(q1InvoiceLines).toBe(2);

    // Cross-quotation reuse of the same conversionIdempotencyKey -> rejected with 409
    await expect(
      BillingService.convertQuotationToInvoice(tenant.adminActor, q2.id, undefined, convKey)
    ).rejects.toMatchObject({ statusCode: 409 });

    const q2Invoices = await client.invoice.count({ where: { quotationId: q2.id } });
    const dbQ2 = await client.quotation.findUnique({ where: { id: q2.id } });
    expect(q2Invoices).toBe(0);
    expect(dbQ2?.convertedToInvoiceId).toBeNull();
    expect(dbQ2?.conversionIdempotencyKey).toBeNull();

    const afterAcct = await captureAccountingSnapshot(client, tenant.companyId);
    expect(afterAcct).toEqual(beforeAcct);
  });

  it('rolls back PostgreSQL transactions cleanly on mid-transaction failure during conversion, edit, and soft delete with zero partial writes', async () => {
    const client = requirePg16();
    const tenant = await seedBatch7Tenant(client, 'TxRollback');
    const beforeAcct = await captureAccountingSnapshot(client, tenant.companyId);

    // 1. Conversion rollback: force failure on AuditService.log after invoice, invoiceLines, and quotation.update run inside tx
    const qConvert = await QuotationService.createQuotation(tenant.adminActor, {
      customerId: tenant.activeCustomerId,
      customerName: 'Active Customer',
      quotationDate: '2026-12-05',
      validUntilDate: '2026-12-25',
      lines: [
        { itemDescription: 'Line 1 Rollback Test', quantity: '1', unitPrice: '500.00', taxRate: '10' },
        { itemDescription: 'Line 2 Rollback Test', quantity: '2', unitPrice: '125.00', taxRate: '10' },
      ],
    });
    await QuotationService.updateStatus(tenant.adminActor, qConvert.id, 'SENT');
    await QuotationService.updateStatus(tenant.adminActor, qConvert.id, 'ACCEPTED');

    const [invCountBefore, invLineCountBefore, auditCountBefore] = await Promise.all([
      client.invoice.count({ where: { companyId: tenant.companyId } }),
      client.invoiceLine.count({ where: { invoice: { companyId: tenant.companyId } } }),
      client.auditLog.count({ where: { companyId: tenant.companyId } }),
    ]);

    const convertAuditSpy = vi
      .spyOn(AuditService, 'log')
      .mockRejectedValueOnce(new Error('Simulated mid-transaction audit failure during conversion'));
    try {
      await expect(
        BillingService.convertQuotationToInvoice(
          tenant.adminActor,
          qConvert.id,
          undefined,
          `b7-rb-conv-${crypto.randomUUID()}`
        )
      ).rejects.toThrow('Simulated mid-transaction audit failure during conversion');
    } finally {
      convertAuditSpy.mockRestore();
    }

    const [invCountAfter, invLineCountAfter, auditCountAfter, qConvertAfter] = await Promise.all([
      client.invoice.count({ where: { companyId: tenant.companyId } }),
      client.invoiceLine.count({ where: { invoice: { companyId: tenant.companyId } } }),
      client.auditLog.count({ where: { companyId: tenant.companyId } }),
      client.quotation.findUnique({ where: { id: qConvert.id } }),
    ]);

    expect(invCountAfter).toBe(invCountBefore);
    expect(invLineCountAfter).toBe(invLineCountBefore);
    expect(auditCountAfter).toBe(auditCountBefore);
    expect(qConvertAfter?.convertedToInvoiceId).toBeNull();
    expect(qConvertAfter?.conversionIdempotencyKey).toBeNull();

    // 2. Draft edit & soft-delete rollback: force failure on AuditService.log after DB updates inside tx
    const qDraft = await QuotationService.createQuotation(tenant.adminActor, {
      customerName: 'Draft Rollback Client',
      quotationDate: '2026-12-06',
      validUntilDate: '2026-12-26',
      notes: 'Original immutable note before failed edit',
      lines: [{ itemDescription: 'Original Line', quantity: '1', unitPrice: '100.00', taxRate: '0' }],
    });

    const auditCountBeforeDraftOps = await client.auditLog.count({
      where: { companyId: tenant.companyId },
    });

    const editAuditSpy = vi
      .spyOn(AuditService, 'log')
      .mockRejectedValueOnce(new Error('Simulated mid-transaction audit failure during edit'));
    try {
      await expect(
        QuotationService.updateQuotation(tenant.adminActor, qDraft.id, {
          notes: 'Mutated note that must roll back',
          lines: [{ itemDescription: 'Replaced Line', quantity: '5', unitPrice: '999.00', taxRate: '18' }],
        })
      ).rejects.toThrow('Simulated mid-transaction audit failure during edit');
    } finally {
      editAuditSpy.mockRestore();
    }

    const qDraftAfterFailedEdit = await client.quotation.findUnique({
      where: { id: qDraft.id },
      include: { lines: true },
    });
    expect(qDraftAfterFailedEdit?.notes).toBe('Original immutable note before failed edit');
    expect(qDraftAfterFailedEdit?.lines).toHaveLength(1);
    expect(qDraftAfterFailedEdit?.lines[0].itemDescription).toBe('Original Line');
    expect(await client.auditLog.count({ where: { companyId: tenant.companyId } })).toBe(
      auditCountBeforeDraftOps
    );

    const deleteAuditSpy = vi
      .spyOn(AuditService, 'log')
      .mockRejectedValueOnce(new Error('Simulated mid-transaction audit failure during soft delete'));
    try {
      await expect(
        QuotationService.softDeleteQuotation(tenant.superAdminActor, qDraft.id)
      ).rejects.toThrow('Simulated mid-transaction audit failure during soft delete');
    } finally {
      deleteAuditSpy.mockRestore();
    }

    const qDraftAfterFailedDelete = await client.quotation.findUnique({ where: { id: qDraft.id } });
    expect(qDraftAfterFailedDelete?.deletedAt).toBeNull();
    expect(qDraftAfterFailedDelete?.deletedByUserId).toBeNull();
    expect(await client.auditLog.count({ where: { companyId: tenant.companyId } })).toBe(
      auditCountBeforeDraftOps
    );

    const afterAcct = await captureAccountingSnapshot(client, tenant.companyId);
    expect(afterAcct).toEqual(beforeAcct);
  });
});
