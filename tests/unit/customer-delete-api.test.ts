import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';

describe('Customer Safe Delete API — RBAC, Tenant Isolation, Dependency & Concurrency Tests', () => {
  const app = createApp();

  const COMPANY_A_ID = '11111111-1111-4111-8111-111111111111';
  const COMPANY_B_ID = '99999999-9999-4999-8999-999999999999';
  const USER_ID = '22222222-2222-4222-8222-222222222222';
  const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';
  const SHARED_AR_LEDGER_ID = '44444444-4444-4444-8444-444444444444';
  const DEDICATED_LEDGER_ID = '55555555-5555-4555-8555-555555555555';

  beforeEach(() => {
    installUnitPrismaGuard();
    AuthService.resetRateLimitsForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    AuthService.resetRateLimitsForTesting();
  });

  function createAuthToken(overrides: Partial<{
    userId: string;
    companyId: string;
    email: string;
    role: 'SUPER_ADMIN' | 'ADMIN' | 'VICE_ADMIN' | 'EMPLOYEE';
    tokenVersion: number;
  }> = {}) {
    const payload = {
      userId: USER_ID,
      companyId: COMPANY_A_ID,
      email: 'user@companya.local',
      role: 'ADMIN' as const,
      tokenVersion: 1,
      ...overrides,
    };

    vi.spyOn(prisma.user, 'findUnique').mockImplementation((async (args: any) => {
      if (args?.where?.id === payload.userId) {
        return {
          id: payload.userId,
          companyId: payload.companyId,
          email: payload.email,
          fullName: 'Test User',
          role: payload.role,
          isActive: true,
          tokenVersion: payload.tokenVersion,
          lastLoginAt: new Date('2026-01-15T09:00:00.000Z'),
        } as any;
      }
      return null;
    }) as any);

    return AuthService.generateSessionToken(payload);
  }

  function mockRoleOverrides(overrides: Record<string, boolean | null>) {
    vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async (args: any) => {
      const key = args?.where?.companyId_role_module_action;
      if (!key) return null;
      const lookupKey = `${key.role}:${key.module}:${key.action}`;
      if (Object.prototype.hasOwnProperty.call(overrides, lookupKey)) {
        const val = overrides[lookupKey];
        return val === null ? null : ({ isGranted: val } as any);
      }
      return null;
    }) as any);
  }

  interface MockTxOptions {
    customer?: {
      id: string;
      companyId: string;
      code: string;
      name: string;
      email: string | null;
      taxId: string | null;
      receivableLedgerId: string | null;
      isActive: boolean;
    } | null;
    invoices?: number;
    receipts?: number;
    receiptAllocations?: number;
    quotations?: number;
    journalEntries?: number;
    sharedArManualJournals?: number;
    defaultArLedgerId?: string | null;
    otherCustomersUsingLedger?: number;
    ledger?: {
      id: string;
      companyId: string;
      name: string;
      openingBalance: string;
    } | null;
    autoArLedger?: {
      id: string;
      companyId: string;
      name: string;
    } | null;
    dedicatedJournalLines?: number;
    deleteCount?: number;
    deleteError?: Error;
  }

  function setupTransactionMock(opts: MockTxOptions = {}) {
    const customerRecord =
      opts.customer === undefined
        ? {
            id: CUSTOMER_ID,
            companyId: COMPANY_A_ID,
            code: 'CUST-0001',
            name: 'Acme Services Ltd',
            email: 'billing@acme.local',
            taxId: '29ABCDE1234F1Z5',
            receivableLedgerId: null,
            isActive: true,
          }
        : opts.customer;

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue(customerRecord ? [{ id: customerRecord.id }] : []),
      customer: {
        findUnique: vi.fn().mockResolvedValue(customerRecord),
        count: vi.fn().mockResolvedValue(opts.otherCustomersUsingLedger ?? 0),
        deleteMany: opts.deleteError
          ? vi.fn().mockRejectedValue(opts.deleteError)
          : vi.fn().mockResolvedValue({ count: opts.deleteCount ?? 1 }),
      },
      invoice: {
        count: vi.fn().mockResolvedValue(opts.invoices ?? 0),
      },
      customerReceipt: {
        count: vi.fn().mockResolvedValue(opts.receipts ?? 0),
      },
      receiptAllocation: {
        count: vi.fn().mockResolvedValue(opts.receiptAllocations ?? 0),
      },
      quotation: {
        count: vi.fn().mockResolvedValue(opts.quotations ?? 0),
      },
      journalEntry: {
        count: vi.fn().mockImplementation(async (args: any) => {
          if (args?.where?.invoices?.none) {
            return opts.sharedArManualJournals ?? 0;
          }
          return opts.journalEntries ?? 0;
        }),
      },
      journalLine: {
        count: vi.fn().mockResolvedValue(opts.dedicatedJournalLines ?? 0),
      },
      accountLedger: {
        findUnique: vi.fn().mockResolvedValue(opts.ledger ?? null),
        findFirst: vi.fn().mockResolvedValue(opts.autoArLedger ?? null),
      },
      companySetting: {
        findUnique: vi.fn().mockResolvedValue(
          opts.defaultArLedgerId ? { value: opts.defaultArLedgerId } : null
        ),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };

    const transactionSpy = vi
      .spyOn(prisma, '$transaction')
      .mockImplementation((async (fn: any) => fn(tx)) as any);
    const auditSpy = vi.spyOn(AuditService, 'log');

    return { tx, transactionSpy, auditSpy };
  }

  it('1. allows deletion when user has CUSTOMER CREATE permission (even without CUSTOMER EDIT)', async () => {
    const token = createAuthToken({ role: 'VICE_ADMIN' });
    mockRoleOverrides({
      'VICE_ADMIN:CUSTOMER:CREATE': true,
      'VICE_ADMIN:CUSTOMER:EDIT': false,
    });
    const { tx, auditSpy } = setupTransactionMock();

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      deletedCustomerId: CUSTOMER_ID,
      code: 'CUST-0001',
      name: 'Acme Services Ltd',
      message: 'Customer "Acme Services Ltd" (CUST-0001) was permanently deleted.',
    });
    expect(tx.customer.deleteMany).toHaveBeenCalledWith({
      where: { id: CUSTOMER_ID, companyId: COMPANY_A_ID },
    });
    expect(tx.companySetting.deleteMany).toHaveBeenCalledWith({
      where: { companyId: COMPANY_A_ID, key: `CUSTOMER_META:${CUSTOMER_ID}` },
    });
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: COMPANY_A_ID,
        userId: USER_ID,
        action: 'CUSTOMER_DELETE',
        entity: 'Customer',
        entityId: CUSTOMER_ID,
      }),
      tx
    );
  });

  it('2. allows deletion when user has CUSTOMER EDIT permission (even without CUSTOMER CREATE)', async () => {
    const token = createAuthToken({ role: 'VICE_ADMIN' });
    mockRoleOverrides({
      'VICE_ADMIN:CUSTOMER:CREATE': false,
      'VICE_ADMIN:CUSTOMER:EDIT': true,
    });
    const { tx } = setupTransactionMock();

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.deletedCustomerId).toBe(CUSTOMER_ID);
    expect(tx.customer.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('3. rejects CUSTOMER VIEW-only user (VICE_ADMIN default) with HTTP 403', async () => {
    const token = createAuthToken({ role: 'VICE_ADMIN' });
    mockRoleOverrides({});
    const { transactionSpy } = setupTransactionMock();

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    expect(res.body.error.message).toContain('CUSTOMER:CREATE or CUSTOMER:EDIT');
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('3b. rejects ADMIN when both CUSTOMER CREATE and CUSTOMER EDIT are explicitly revoked via company override', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({
      'ADMIN:CUSTOMER:CREATE': false,
      'ADMIN:CUSTOMER:EDIT': false,
    });
    const { transactionSpy } = setupTransactionMock();

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('4. rejects unauthenticated user with HTTP 401', async () => {
    const { transactionSpy } = setupTransactionMock();

    const res = await request(app).delete(`/api/customers/${CUSTOMER_ID}`);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it('5. rejects cross-company customer deletion with HTTP 404 and performs no mutation', async () => {
    const token = createAuthToken({ role: 'ADMIN', companyId: COMPANY_A_ID });
    mockRoleOverrides({});
    const { tx, auditSpy } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_B_ID,
        code: 'CUST-B1',
        name: 'Other Tenant Customer',
        email: null,
        taxId: null,
        receivableLedgerId: null,
        isActive: true,
      },
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('CUSTOMER_NOT_FOUND');
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('6. blocks permanent deletion when customer has sales invoices and offers deactivation hint', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx, auditSpy } = setupTransactionMock({ invoices: 2 });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain('2 sales invoices');
    expect(res.body.error.message).toContain('deactivate');
    expect(res.body.error.details.dependencies.invoices).toBe(2);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('7. blocks permanent deletion when customer has receipts/payments', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({ receipts: 1 });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain('1 customer receipt');
    expect(res.body.error.details.dependencies.receipts).toBe(1);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8a. blocks permanent deletion when customer has linked accounting journal entries', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({ journalEntries: 3 });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain('3 accounting journal entries');
    expect(res.body.error.details.dependencies.journalEntries).toBe(3);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8b. blocks permanent deletion when customer has a dedicated receivable ledger with journal lines', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_A_ID,
        code: 'CUST-0001',
        name: 'Acme Services Ltd',
        email: null,
        taxId: null,
        receivableLedgerId: DEDICATED_LEDGER_ID,
        isActive: true,
      },
      defaultArLedgerId: SHARED_AR_LEDGER_ID,
      otherCustomersUsingLedger: 0,
      ledger: {
        id: DEDICATED_LEDGER_ID,
        companyId: COMPANY_A_ID,
        name: 'AR - Acme Services Ltd',
        openingBalance: '0.0000',
      },
      dedicatedJournalLines: 2,
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain('2 accounting journal entries');
    expect(res.body.error.details.dependencies.ledgerReferences).toBe(1);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8c. blocks permanent deletion when customer has linked quotations', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({ quotations: 1 });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain('1 quotation');
    expect(res.body.error.details.dependencies.quotations).toBe(1);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8d. checks prefixed references and free-text narration for customer code/id within tenant scope', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({ journalEntries: 1 });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(tx.journalEntry.count).toHaveBeenCalledWith({
      where: {
        companyId: COMPANY_A_ID,
        OR: expect.arrayContaining([
          { invoices: { some: { customerId: CUSTOMER_ID } } },
          { receipts: { some: { customerId: CUSTOMER_ID } } },
          { reference: { contains: 'CUST-0001', mode: 'insensitive' } },
          { narration: { contains: 'CUST-0001', mode: 'insensitive' } },
          { reference: { contains: CUSTOMER_ID, mode: 'insensitive' } },
          { narration: { contains: CUSTOMER_ID, mode: 'insensitive' } },
        ]),
      },
    });
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8e. conservatively blocks deletion when unattributed manual journals exist on the shared AR ledger', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx, auditSpy } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_A_ID,
        code: 'CUST-0002',
        name: 'Shared AR Customer',
        email: null,
        taxId: null,
        receivableLedgerId: SHARED_AR_LEDGER_ID,
        isActive: true,
      },
      defaultArLedgerId: SHARED_AR_LEDGER_ID,
      otherCustomersUsingLedger: 5,
      ledger: {
        id: SHARED_AR_LEDGER_ID,
        companyId: COMPANY_A_ID,
        name: 'Accounts Receivable',
        openingBalance: '10000.0000',
      },
      journalEntries: 0,
      sharedArManualJournals: 2,
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain(
      '2 unattributed manual journal entries on the shared Accounts Receivable ledger'
    );
    expect(res.body.error.details.dependencies.journalEntries).toBe(2);
    expect(res.body.error.details.dependencies.sharedArManualJournals).toBe(2);
    expect(tx.journalEntry.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        companyId: COMPANY_A_ID,
        invoices: { none: {} },
        receipts: { none: {} },
        payslips: { none: {} },
        expenseClaims: { none: {} },
        expensePaymentClaims: { none: {} },
        lines: {
          some: {
            companyId: COMPANY_A_ID,
            ledgerId: SHARED_AR_LEDGER_ID,
          },
        },
        NOT: {
          OR: expect.any(Array),
        },
      }),
    });
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
  });

  it('8f. blocks deletion via company default/shared AR ledger when customer receivableLedgerId is null and respects tenant isolation', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_A_ID,
        code: 'CUST-0003',
        name: 'Implicit Shared AR Customer',
        email: null,
        taxId: null,
        receivableLedgerId: null,
        isActive: true,
      },
      defaultArLedgerId: SHARED_AR_LEDGER_ID,
      ledger: {
        id: SHARED_AR_LEDGER_ID,
        companyId: COMPANY_A_ID,
        name: 'Accounts Receivable',
        openingBalance: '0.0000',
      },
      sharedArManualJournals: 1,
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).toContain(
      '1 unattributed manual journal entry on the shared Accounts Receivable ledger'
    );
    expect(res.body.error.details.dependencies.sharedArManualJournals).toBe(1);
    expect(tx.customer.deleteMany).not.toHaveBeenCalled();
  });

  it('8g. ignores a default AR ledger belonging to another company (strict tenant isolation)', async () => {
    const token = createAuthToken({ role: 'ADMIN', companyId: COMPANY_A_ID });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_A_ID,
        code: 'CUST-0004',
        name: 'Tenant Isolated Customer',
        email: null,
        taxId: null,
        receivableLedgerId: null,
        isActive: true,
      },
      defaultArLedgerId: SHARED_AR_LEDGER_ID,
      ledger: {
        id: SHARED_AR_LEDGER_ID,
        companyId: COMPANY_B_ID,
        name: 'Accounts Receivable',
        openingBalance: '0.0000',
      },
      sharedArManualJournals: 5,
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(tx.journalEntry.count).toHaveBeenCalledTimes(1);
    expect(tx.customer.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('9. allows deletion for a customer with no protected dependencies even if linked to shared company Accounts Receivable ledger', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const { tx } = setupTransactionMock({
      customer: {
        id: CUSTOMER_ID,
        companyId: COMPANY_A_ID,
        code: 'CUST-0002',
        name: 'Clean Prospect Corp',
        email: 'clean@prospect.local',
        taxId: null,
        receivableLedgerId: SHARED_AR_LEDGER_ID,
        isActive: true,
      },
      defaultArLedgerId: SHARED_AR_LEDGER_ID,
      otherCustomersUsingLedger: 4,
      ledger: {
        id: SHARED_AR_LEDGER_ID,
        companyId: COMPANY_A_ID,
        name: 'Accounts Receivable',
        openingBalance: '50000.0000',
      },
      dedicatedJournalLines: 99,
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(tx.journalLine.count).not.toHaveBeenCalled();
    expect(tx.customer.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('10a. handles concurrent deletion requests safely (first succeeds 200, second gets clean 404 without duplicate audit log)', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});

    let alreadyDeleted = false;
    const txFactory = () => ({
      $queryRaw: vi.fn().mockResolvedValue([{ id: CUSTOMER_ID }]),
      customer: {
        findUnique: vi.fn().mockResolvedValue({
          id: CUSTOMER_ID,
          companyId: COMPANY_A_ID,
          code: 'CUST-RACE',
          name: 'Race Customer',
          email: null,
          taxId: null,
          receivableLedgerId: null,
          isActive: true,
        }),
        count: vi.fn().mockResolvedValue(0),
        deleteMany: vi.fn().mockImplementation(async () => {
          if (alreadyDeleted) {
            return { count: 0 };
          }
          alreadyDeleted = true;
          return { count: 1 };
        }),
      },
      invoice: { count: vi.fn().mockResolvedValue(0) },
      customerReceipt: { count: vi.fn().mockResolvedValue(0) },
      receiptAllocation: { count: vi.fn().mockResolvedValue(0) },
      quotation: { count: vi.fn().mockResolvedValue(0) },
      journalEntry: { count: vi.fn().mockResolvedValue(0) },
      journalLine: { count: vi.fn().mockResolvedValue(0) },
      accountLedger: { findUnique: vi.fn().mockResolvedValue(null) },
      companySetting: {
        findUnique: vi.fn().mockResolvedValue(null),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-race-1' }) },
    });

    vi.spyOn(prisma, '$transaction').mockImplementation((async (fn: any) => fn(txFactory())) as any);
    const auditSpy = vi.spyOn(AuditService, 'log');

    const [res1, res2] = await Promise.all([
      request(app).delete(`/api/customers/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`),
      request(app).delete(`/api/customers/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 404]);
    expect(auditSpy).toHaveBeenCalledTimes(1);
  });

  it('10b. converts concurrent Prisma FK restriction (P2003) into clean sanitized HTTP 409 without exposing DB details', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const fkError = Object.assign(
      new Error('Foreign key constraint failed on the field: `Invoice_customerId_fkey` (table public.Invoice)'),
      { code: 'P2003' }
    );
    setupTransactionMock({ deleteError: fkError });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_BLOCKED');
    expect(res.body.error.message).not.toContain('Invoice_customerId_fkey');
    expect(res.body.error.message).not.toContain('public.Invoice');
  });

  it('10c. sanitizes unexpected internal database errors so SQL/connection details are never leaked', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    setupTransactionMock({
      deleteError: new Error('postgresql://coreerp:supersecret@db.internal:5432/prod syntax error at relation "Customer"'),
    });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('CUSTOMER_DELETE_FAILED');
    expect(res.body.error.message).toBe(
      'Unable to delete customer due to an unexpected error. Please try again later.'
    );
    expect(res.body.error.message).not.toContain('supersecret');
    expect(res.body.error.message).not.toContain('db.internal');
  });

  it('10d. maps Prisma write conflict (P2034) to retryable HTTP 409 CUSTOMER_CONCURRENT_CONFLICT (not CUSTOMER_DELETE_BLOCKED)', async () => {
    const token = createAuthToken({ role: 'ADMIN' });
    mockRoleOverrides({});
    const conflictErr = Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), {
      code: 'P2034',
    });
    setupTransactionMock({ deleteError: conflictErr });

    const res = await request(app)
      .delete(`/api/customers/${CUSTOMER_ID}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CUSTOMER_CONCURRENT_CONFLICT');
    expect(res.body.error.message).toContain('concurrent request');
  });
});
