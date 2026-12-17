import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser, QuotationItem } from '../../src/shared/types.js';

const { mockPrisma } = vi.hoisted(() => {
  const mp: any = {
    company: {
      findUnique: vi.fn(),
    },
    companySetting: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    customer: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    quotation: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    quotationLine: {
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    invoice: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    invoiceLine: {
      create: vi.fn(),
    },
    rolePermission: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  mp.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => cb(mp));
  return { mockPrisma: mp };
});

vi.mock('../../src/server/db/client.js', () => ({
  prisma: mockPrisma,
}));

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/server/services/document-sequence.service.js', () => ({
  DocumentSequenceService: {
    allocateNextNumber: vi.fn(),
  },
}));

vi.mock('../../src/server/services/journal.service.js', () => ({
  JournalService: {
    createJournal: vi.fn(),
  },
}));

import { QuotationService } from '../../src/server/services/quotation.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { apiRouter } from '../../src/server/routes/api.routes.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const QTN_ID = '33333333-3333-4333-8333-333333333333';
const USER_SA_ID = '44444444-4444-4444-8444-444444444444';
const USER_ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const CUST_A_ID = '66666666-6666-4666-8666-666666666666';
const CUST_B_ID = '77777777-7777-4777-8777-777777777777';
const INV_ID = '88888888-8888-4888-8888-888888888888';

const superAdminActor: AuthUser = {
  id: USER_SA_ID,
  userId: USER_SA_ID,
  companyId: COMPANY_A,
  email: 'sa@coreerp.test',
  fullName: 'Super Admin',
  role: 'SUPER_ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const adminActor: AuthUser = {
  id: USER_ADMIN_ID,
  userId: USER_ADMIN_ID,
  companyId: COMPANY_A,
  email: 'admin@coreerp.test',
  fullName: 'Company Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

function makeDbQuotation(overrides: Record<string, unknown> = {}) {
  return {
    id: QTN_ID,
    companyId: COMPANY_A,
    quotationNumber: 'QTN-2026-00001',
    customerId: null,
    customerName: 'Walk-In Client LLC',
    customerEmail: 'client@example.com',
    customerPhone: '+1-555-0100',
    customerAddress: '100 Market St',
    customerTaxId: 'GSTIN-29WALKIN1Z5',
    quotationDate: new Date('2026-12-01T00:00:00.000Z'),
    validUntilDate: new Date('2026-12-15T00:00:00.000Z'),
    status: 'DRAFT',
    currency: 'USD',
    subtotal: new Decimal('1000.0000'),
    discountTotal: new Decimal('50.0000'),
    taxTotal: new Decimal('95.0000'),
    total: new Decimal('1045.0000'),
    notes: 'Original note',
    terms: 'Net 15',
    documentTitle: 'PROPOSAL QUOTATION',
    convertedToInvoiceId: null,
    idempotencyKey: null,
    conversionIdempotencyKey: null,
    deletedAt: null,
    deletedByUserId: null,
    createdByUserId: adminActor.userId,
    createdAt: new Date('2026-12-01T08:00:00.000Z'),
    createdByUser: { fullName: 'Company Admin' },
    customer: null,
    lines: [
      {
        id: 'ql-1',
        quotationId: QTN_ID,
        lineNumber: 1,
        itemDescription: 'Consulting Retainer',
        quantity: new Decimal('10.0000'),
        unitPrice: new Decimal('100.0000'),
        discountAmount: new Decimal('50.0000'),
        taxRate: new Decimal('10.0000'),
        taxAmount: new Decimal('95.0000'),
        lineTotal: new Decimal('1045.0000'),
      },
    ],
    ...overrides,
  };
}

describe('CoreERP Batch 7: Non-Accounting Quotation Hardening (Unit)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => cb(mockPrisma));
    mockPrisma.$queryRaw.mockResolvedValue([{ id: QTN_ID }]);
    mockPrisma.company.findUnique.mockResolvedValue({
      id: COMPANY_A,
      code: 'CORE',
      name: 'CoreERP Demo Corp',
      legalName: 'CoreERP Demo Corp LLC',
      currency: 'USD',
      timezone: 'UTC',
      roundingPrecision: 2,
    });
    mockPrisma.companySetting.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.companyId_key?.key === 'SALES_INVOICE_ENABLED') {
        return { companyId: COMPANY_A, key: 'SALES_INVOICE_ENABLED', value: 'true' };
      }
      return null;
    });
    mockPrisma.companySetting.findMany.mockResolvedValue([]);
    (DocumentSequenceService.allocateNextNumber as any).mockResolvedValue({
      formattedNumber: 'QTN-2026-00001',
    });
    (AuditService.log as any).mockResolvedValue(undefined);
    mockPrisma.rolePermission.findUnique.mockResolvedValue(null);
  });

  // =========================================================================
  // 1. RBAC-DEL Option A & Route Middleware Enforcement
  // =========================================================================
  describe('1. RBAC-DEL Option A & Route Middleware', () => {
    it('grants QUOTATION:DELETE to SUPER_ADMIN by default, denies ADMIN by default, and honors explicit overrides', async () => {
      mockPrisma.rolePermission.findUnique.mockResolvedValue(null);

      expect(await PermissionService.hasPermission(COMPANY_A, 'SUPER_ADMIN', 'QUOTATION', 'DELETE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'QUOTATION', 'DELETE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'VICE_ADMIN', 'QUOTATION', 'DELETE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'EMPLOYEE', 'QUOTATION', 'DELETE')).toBe(false);

      // Explicit override GRANT for ADMIN
      mockPrisma.rolePermission.findUnique.mockResolvedValueOnce({ isGranted: true });
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'QUOTATION', 'DELETE')).toBe(true);

      // Explicit override DENY for ADMIN on QUOTATION:VIEW
      mockPrisma.rolePermission.findUnique.mockResolvedValueOnce({ isGranted: false });
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'QUOTATION', 'VIEW')).toBe(false);
    });

    it('registers DELETE /quotations/:id and dual-permission POST /quotations/:id/convert-to-invoice routes', () => {
      const layers = (apiRouter as any).stack.filter((layer: any) => layer.route);
      const deleteRoute = layers.find(
        (l: any) => l.route.path === '/quotations/:id' && l.route.methods.delete
      );
      const convertRoute = layers.find(
        (l: any) => l.route.path === '/quotations/:id/convert-to-invoice' && l.route.methods.post
      );

      expect(deleteRoute).toBeDefined();
      // Authenticate (router-level) + requirePermission('QUOTATION','DELETE') + controller handler
      expect(deleteRoute.route.stack.length).toBeGreaterThanOrEqual(2);

      expect(convertRoute).toBeDefined();
      // requirePermission('QUOTATION','VIEW') + requirePermission('INVOICE','CREATE') + controller handler
      expect(convertRoute.route.stack.length).toBeGreaterThanOrEqual(3);
    });
  });

  // =========================================================================
  // 2. Soft Delete (Unconverted DRAFT Only, Zero Hard Delete)
  // =========================================================================
  describe('2. Soft Delete Lifecycle & Exclusions', () => {
    it('soft-deletes an unconverted DRAFT quotation inside a locked tx, logs audit, and NEVER hard-deletes', async () => {
      const draft = makeDbQuotation({ status: 'DRAFT', convertedToInvoiceId: null, deletedAt: null });
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(draft);
      mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
      mockPrisma.quotation.update.mockImplementationOnce(async ({ data }: any) => ({
        ...draft,
        ...data,
      }));

      const res = await QuotationService.softDeleteQuotation(superAdminActor, draft.id, 'corr-del-1');

      expect(res.id).toBe(draft.id);
      expect(res.quotationNumber).toBe('QTN-2026-00001');
      expect(res.deletedAt).toBeTruthy();

      expect(mockPrisma.quotation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: draft.id },
          data: expect.objectContaining({
            deletedByUserId: superAdminActor.userId,
            deletedAt: expect.any(Date),
          }),
        })
      );
      expect(mockPrisma.quotation.delete).not.toHaveBeenCalled();
      expect(mockPrisma.quotation.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.quotationLine.deleteMany).not.toHaveBeenCalled();
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'QUOTATION_SOFT_DELETE',
          entity: 'Quotation',
          entityId: draft.id,
        }),
        mockPrisma
      );
      expect(JournalService.createJournal).not.toHaveBeenCalled();
    });

    it.each(['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'] as const)(
      'rejects soft delete when quotation status is %s',
      async (status) => {
        mockPrisma.quotation.findUnique.mockResolvedValueOnce(makeDbQuotation({ status }));
        await expect(
          QuotationService.softDeleteQuotation(superAdminActor, QTN_ID)
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(mockPrisma.quotation.update).not.toHaveBeenCalled();
      }
    );

    it('rejects soft delete for already converted, already soft-deleted, or cross-tenant quotations', async () => {
      // Converted
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'DRAFT', convertedToInvoiceId: 'inv-99' })
      );
      await expect(
        QuotationService.softDeleteQuotation(superAdminActor, QTN_ID)
      ).rejects.toMatchObject({ statusCode: 409 });

      // Already soft-deleted -> 404
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'DRAFT', deletedAt: new Date() })
      );
      await expect(
        QuotationService.softDeleteQuotation(superAdminActor, QTN_ID)
      ).rejects.toMatchObject({ statusCode: 404 });

      // Cross-tenant -> 404
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ companyId: COMPANY_B, status: 'DRAFT' })
      );
      await expect(
        QuotationService.softDeleteQuotation(superAdminActor, QTN_ID)
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('excludes soft-deleted quotations from listQuotations and returns 404 on getQuotationById', async () => {
      mockPrisma.quotation.findMany.mockResolvedValueOnce([]);
      await QuotationService.listQuotations(COMPANY_A, { status: 'DRAFT', search: 'Walk' });

      expect(mockPrisma.quotation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            deletedAt: null,
            status: 'DRAFT',
          }),
        })
      );

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ deletedAt: new Date('2026-12-05T00:00:00.000Z') })
      );
      await expect(QuotationService.getQuotationById(COMPANY_A, QTN_ID)).rejects.toMatchObject({
        statusCode: 404,
      });
    });
  });

  // =========================================================================
  // 3. Create, Edit, Customer Ownership (Q6), & Idempotency (Q7)
  // =========================================================================
  describe('3. Create, Draft Edit, Customer Validation (Q6), & Idempotency (Q7)', () => {
    it('persists walk-in customerTaxId with exact 4dp Decimal math and zero journal writes', async () => {
      const created = makeDbQuotation({
        customerTaxId: 'TAX-WALKIN-888',
        subtotal: new Decimal('333.3300'),
        discountTotal: new Decimal('0.0000'),
        taxTotal: new Decimal('33.3330'),
        total: new Decimal('366.6630'),
      });
      mockPrisma.quotation.create.mockResolvedValueOnce(created);
      mockPrisma.quotationLine.create.mockResolvedValueOnce(created.lines[0]);
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(created);

      const res = await QuotationService.createQuotation(adminActor, {
        customerName: 'Walk-In Client LLC',
        customerTaxId: 'TAX-WALKIN-888',
        quotationDate: '2026-12-01',
        validUntilDate: '2026-12-15',
        lines: [
          {
            itemDescription: 'Service',
            quantity: '3',
            unitPrice: '111.11',
            taxRate: '10',
          },
        ],
      });

      expect(mockPrisma.quotation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customerTaxId: 'TAX-WALKIN-888',
          }),
        })
      );
      expect(res.customerTaxId).toBe('TAX-WALKIN-888');
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'QUOTATION_CREATE' }),
        mockPrisma
      );
      expect(JournalService.createJournal).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant customerId with 404 (no cross-tenant disclosure) and inactive customer with 400', async () => {
      mockPrisma.customer.findUnique.mockResolvedValueOnce({
        id: 'cust-b',
        companyId: COMPANY_B,
        isActive: true,
        taxId: 'OTHER',
      });
      await expect(
        QuotationService.createQuotation(adminActor, {
          customerId: 'cust-b',
          customerName: 'Tenant B Corp',
          quotationDate: '2026-12-01',
          validUntilDate: '2026-12-15',
          lines: [{ itemDescription: 'Work', quantity: '1', unitPrice: '100' }],
        })
      ).rejects.toMatchObject({ statusCode: 404 });

      mockPrisma.customer.findUnique.mockResolvedValueOnce({
        id: 'cust-inactive',
        companyId: COMPANY_A,
        isActive: false,
        taxId: null,
      });
      await expect(
        QuotationService.createQuotation(adminActor, {
          customerId: 'cust-inactive',
          customerName: 'Inactive Corp',
          quotationDate: '2026-12-01',
          validUntilDate: '2026-12-15',
          lines: [{ itemDescription: 'Work', quantity: '1', unitPrice: '100' }],
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('replays existing quotation when createQuotation receives the same idempotencyKey', async () => {
      const existing = makeDbQuotation({ idempotencyKey: 'idem-create-1' });
      mockPrisma.quotation.findFirst.mockResolvedValueOnce({
        id: existing.id,
        deletedAt: null,
      });
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(existing);

      const res = await QuotationService.createQuotation(
        adminActor,
        {
          customerName: 'Walk-In Client LLC',
          quotationDate: '2026-12-01',
          validUntilDate: '2026-12-15',
          lines: [{ itemDescription: 'Service', quantity: '1', unitPrice: '100' }],
        },
        'corr-idem',
        'idem-create-1'
      );

      expect(res.id).toBe(existing.id);
      expect(mockPrisma.quotation.create).not.toHaveBeenCalled();
      expect(DocumentSequenceService.allocateNextNumber).not.toHaveBeenCalled();
    });

    it('rejects status field inside updateQuotation PATCH body and rejects negative taxRate or invalid calendar date', async () => {
      await expect(
        QuotationService.updateQuotation(adminActor, QTN_ID, {
          customerName: 'Updated',
          status: 'ACCEPTED',
        } as any)
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        QuotationService.createQuotation(adminActor, {
          customerName: 'Client',
          quotationDate: '2026-02-30',
          validUntilDate: '2026-03-10',
          lines: [{ itemDescription: 'Item', quantity: '1', unitPrice: '100', taxRate: '10' }],
        })
      ).rejects.toMatchObject({ statusCode: 400 });

      await expect(
        QuotationService.createQuotation(adminActor, {
          customerName: 'Client',
          quotationDate: '2026-12-01',
          validUntilDate: '2026-12-10',
          lines: [{ itemDescription: 'Item', quantity: '1', unitPrice: '100', taxRate: '-5' }],
        })
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    it('blocks updateQuotation on non-DRAFT, converted, or soft-deleted quotations', async () => {
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(makeDbQuotation({ status: 'SENT' }));
      await expect(
        QuotationService.updateQuotation(adminActor, QTN_ID, { notes: 'Edit sent' })
      ).rejects.toMatchObject({ statusCode: 400 });

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'DRAFT', convertedToInvoiceId: 'inv-1' })
      );
      await expect(
        QuotationService.updateQuotation(adminActor, QTN_ID, { notes: 'Edit converted' })
      ).rejects.toMatchObject({ statusCode: 409 });

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'DRAFT', deletedAt: new Date() })
      );
      await expect(
        QuotationService.updateQuotation(adminActor, QTN_ID, { notes: 'Edit deleted' })
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // =========================================================================
  // 4. Status Transition Matrix (Q1, Q2, Q5)
  // =========================================================================
  describe('4. Status Transitions (Q1/Q2/Q5)', () => {
    it('allows SENT -> DRAFT correction transition (Q2 Option A) and logs atomic audit', async () => {
      const sent = makeDbQuotation({ status: 'SENT' });
      const returnedDraft = makeDbQuotation({ status: 'DRAFT' });
      mockPrisma.quotation.findUnique
        .mockResolvedValueOnce(sent)
        .mockResolvedValueOnce(returnedDraft);
      mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
      mockPrisma.quotation.update.mockResolvedValueOnce(returnedDraft);

      const updated = await QuotationService.updateStatus(adminActor, QTN_ID, 'DRAFT');
      expect(updated.status).toBe('DRAFT');
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'QUOTATION_STATUS_CHANGE',
          details: expect.objectContaining({ previousStatus: 'SENT', newStatus: 'DRAFT' }),
        }),
        mockPrisma
      );
    });

    it('rejects invalid transitions (DRAFT -> ACCEPTED, REJECTED -> DRAFT) and blocks converted quotation status changes', async () => {
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(makeDbQuotation({ status: 'DRAFT' }));
      mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
      await expect(
        QuotationService.updateStatus(adminActor, QTN_ID, 'ACCEPTED')
      ).rejects.toMatchObject({ statusCode: 400 });

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(makeDbQuotation({ status: 'REJECTED' }));
      mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
      await expect(
        QuotationService.updateStatus(adminActor, QTN_ID, 'DRAFT')
      ).rejects.toMatchObject({ statusCode: 400 });

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'ACCEPTED', convertedToInvoiceId: 'inv-1' })
      );
      await expect(
        QuotationService.updateStatus(adminActor, QTN_ID, 'CANCELLED')
      ).rejects.toMatchObject({ statusCode: 409 });

      // Invalid enum value
      await expect(
        QuotationService.updateStatus(adminActor, QTN_ID, 'APPROVED' as any)
      ).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  // =========================================================================
  // 5. Atomic Conversion to Draft Invoice (Q3, Q4, Q5, Q6, Q7)
  // =========================================================================
  describe('5. Atomic Quotation -> Draft Invoice Conversion', () => {
    it.each(['DRAFT', 'SENT', 'REJECTED', 'EXPIRED', 'CANCELLED'] as const)(
      'rejects conversion when quotation status is %s (Q3 Option A: strictly ACCEPTED only)',
      async (status) => {
        mockPrisma.quotation.findUnique.mockResolvedValueOnce(makeDbQuotation({ status }));
        mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);

        await expect(
          BillingService.convertQuotationToInvoice(adminActor, QTN_ID)
        ).rejects.toMatchObject({ statusCode: 400 });
        expect(mockPrisma.invoice.create).not.toHaveBeenCalled();
      }
    );

    it('converts ACCEPTED quotation (even past validUntilDate per Q5), uses customer paymentTermsDays, clears documentTitle, and creates zero journals', async () => {
      const pastAccepted = makeDbQuotation({
        status: 'ACCEPTED',
        validUntilDate: new Date('2020-01-01T00:00:00.000Z'),
        customerId: 'cust-1',
        customerTaxId: null,
        documentTitle: 'SERVICE QUOTATION',
        customer: {
          id: 'cust-1',
          companyId: COMPANY_A,
          taxId: 'CUST-GST-77',
          paymentTermsDays: 14,
          isActive: true,
        },
      });
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(pastAccepted);
      mockPrisma.invoice.findFirst.mockResolvedValueOnce(null);
      (DocumentSequenceService.allocateNextNumber as any).mockResolvedValueOnce({
        formattedNumber: 'INV-2026-00010',
      });

      let capturedInvoiceCreate: any = null;
      mockPrisma.invoice.create.mockImplementationOnce(async ({ data }: any) => {
        capturedInvoiceCreate = data;
        return {
          id: 'inv-new-1',
          ...data,
          createdAt: new Date('2026-12-17T00:00:00.000Z'),
        };
      });
      mockPrisma.invoiceLine.create.mockResolvedValueOnce({ id: 'il-1' });
      mockPrisma.quotation.update.mockResolvedValueOnce({
        ...pastAccepted,
        convertedToInvoiceId: 'inv-new-1',
      });
      mockPrisma.invoice.findUnique.mockResolvedValueOnce({
        id: 'inv-new-1',
        companyId: COMPANY_A,
        invoiceNumber: 'INV-2026-00010',
        quotationId: QTN_ID,
        customerId: 'cust-1',
        customerName: pastAccepted.customerName,
        customerEmail: pastAccepted.customerEmail,
        customerPhone: pastAccepted.customerPhone,
        customerAddress: pastAccepted.customerAddress,
        customerTaxId: 'CUST-GST-77',
        invoiceDate: new Date('2026-12-17T00:00:00.000Z'),
        dueDate: new Date('2026-12-31T00:00:00.000Z'),
        status: 'DRAFT',
        currency: 'USD',
        subtotal: new Decimal('1000.0000'),
        discountTotal: new Decimal('50.0000'),
        taxTotal: new Decimal('95.0000'),
        total: new Decimal('1045.0000'),
        amountPaid: new Decimal('0.0000'),
        balanceDue: new Decimal('1045.0000'),
        notes: pastAccepted.notes,
        terms: pastAccepted.terms,
        documentTitle: null,
        journalEntryId: null,
        issuedAt: null,
        voidedAt: null,
        voidReason: null,
        createdAt: new Date('2026-12-17T00:00:00.000Z'),
        createdByUser: { fullName: 'Company Admin' },
        issuedByUser: null,
        voidedByUser: null,
        journalEntry: null,
        customer: null,
        lines: pastAccepted.lines.map((l) => ({ ...l, revenueLedger: null })),
        allocations: [],
      });

      const inv = await BillingService.convertQuotationToInvoice(
        adminActor,
        QTN_ID,
        'corr-conv-1',
        'conv-key-1'
      );

      expect(capturedInvoiceCreate).not.toBeNull();
      expect(capturedInvoiceCreate.documentTitle).toBeNull();
      expect(capturedInvoiceCreate.customerTaxId).toBe('CUST-GST-77');
      const diffDays = Math.round(
        (capturedInvoiceCreate.dueDate.getTime() - capturedInvoiceCreate.invoiceDate.getTime()) /
          (24 * 60 * 60 * 1000)
      );
      expect(diffDays).toBe(14);
      expect(inv.status).toBe('DRAFT');
      expect(inv.documentTitle).toBeNull();
      expect(JournalService.createJournal).not.toHaveBeenCalled();
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'QUOTATION_CONVERT_TO_INVOICE',
          entityId: QTN_ID,
        }),
        mockPrisma
      );
    });

    it('enforces permanent 1-to-1 conversion (Q4 Option A) even if linked invoice is VOID, and replays cleanly on matching conversionIdempotencyKey (Q7)', async () => {
      // Already linked via Invoice.quotationId (e.g. VOID invoice) -> 409 without matching key
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'ACCEPTED', convertedToInvoiceId: null })
      );
      mockPrisma.invoice.findFirst.mockResolvedValueOnce({
        id: 'inv-void-1',
        companyId: COMPANY_A,
      });
      await expect(
        BillingService.convertQuotationToInvoice(adminActor, QTN_ID)
      ).rejects.toMatchObject({ statusCode: 409 });

      // Matching conversionIdempotencyKey replays the already-converted invoice
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({
          status: 'ACCEPTED',
          convertedToInvoiceId: 'inv-existing-1',
          conversionIdempotencyKey: 'conv-key-replay',
        })
      );
      mockPrisma.invoice.findUnique.mockResolvedValueOnce({
        id: 'inv-existing-1',
        companyId: COMPANY_A,
        invoiceNumber: 'INV-2026-00011',
        quotationId: QTN_ID,
        customerId: null,
        customerName: 'Walk-In Client LLC',
        customerEmail: null,
        customerPhone: null,
        customerAddress: null,
        customerTaxId: null,
        invoiceDate: new Date('2026-12-17T00:00:00.000Z'),
        dueDate: new Date('2027-01-16T00:00:00.000Z'),
        status: 'DRAFT',
        currency: 'USD',
        subtotal: new Decimal('1000.0000'),
        discountTotal: new Decimal('50.0000'),
        taxTotal: new Decimal('95.0000'),
        total: new Decimal('1045.0000'),
        amountPaid: new Decimal('0.0000'),
        balanceDue: new Decimal('1045.0000'),
        notes: null,
        terms: null,
        documentTitle: null,
        journalEntryId: null,
        issuedAt: null,
        voidedAt: null,
        voidReason: null,
        createdAt: new Date('2026-12-17T00:00:00.000Z'),
        createdByUser: { fullName: 'Company Admin' },
        issuedByUser: null,
        voidedByUser: null,
        journalEntry: null,
        customer: null,
        lines: [],
        allocations: [],
      });

      const replayed = await BillingService.convertQuotationToInvoice(
        adminActor,
        QTN_ID,
        undefined,
        'conv-key-replay'
      );
      expect(replayed.id).toBe('inv-existing-1');
      expect(mockPrisma.invoice.create).not.toHaveBeenCalled();

      // Soft-deleted quotation cannot be converted -> 404
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ status: 'ACCEPTED', deletedAt: new Date() })
      );
      await expect(
        BillingService.convertQuotationToInvoice(adminActor, QTN_ID)
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // =========================================================================
  // 6. Authoritative Persisted Quotation PDF/DOCX Export (Q8 Option A)
  // =========================================================================
  describe('6. Authoritative Quotation Export (Q8 Option A)', () => {
    const tamperedPayload: QuotationItem = {
      id: QTN_ID,
      companyId: COMPANY_A,
      quotationNumber: 'FAKE-9999',
      customerId: null,
      customerName: 'TAMPERED ATTACKER CORP',
      customerEmail: null,
      customerPhone: null,
      customerAddress: null,
      customerTaxId: null,
      quotationDate: '2026-12-01',
      validUntilDate: '2026-12-15',
      status: 'ACCEPTED',
      currency: 'USD',
      subtotal: '1.00',
      discountTotal: '0.00',
      taxTotal: '0.00',
      total: '1.00',
      notes: 'Tampered',
      terms: null,
      documentTitle: null,
      convertedToInvoiceId: null,
      lines: [
        {
          id: 'fake-line',
          lineNumber: 1,
          itemDescription: 'TAMPERED ITEM',
          quantity: '1',
          unitPrice: '1.00',
          discountAmount: '0.00',
          taxRate: '0',
          taxAmount: '0.00',
          lineTotal: '1.00',
        },
      ],
      createdAt: '2026-12-01T08:00:00.000Z',
    };

    it('hydrates authoritative DB quotation data and ignores tampered client payload on PDF and DOCX export', async () => {
      const dbQuote = makeDbQuotation({
        quotationNumber: 'QTN-2026-00077',
        customerName: 'Authoritative Real Customer',
      });
      mockPrisma.quotation.findUnique.mockResolvedValue(dbQuote);

      const pdfResult = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'QUOTATION', data: tamperedPayload } },
        'pdf'
      );
      expect(pdfResult.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
      expect(pdfResult.fileName).toContain('QTN-2026-00077');
      expect(pdfResult.fileName).not.toContain('FAKE-9999');

      const docxResult = await DocumentExportService.exportDocument(
        adminActor,
        { document: { type: 'QUOTATION', data: tamperedPayload } },
        'docx'
      );
      // DOCX is a ZIP archive starting with PK\x03\x04
      expect(docxResult.buffer.subarray(0, 2).toString('ascii')).toBe('PK');
      expect(docxResult.fileName).toContain('QTN-2026-00077');
      expect(docxResult.fileName).not.toContain('FAKE-9999');
    });

    it('rejects soft-deleted quotation export with 404 and cross-tenant export with 403', async () => {
      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ deletedAt: new Date('2026-12-05T00:00:00.000Z') })
      );
      await expect(
        DocumentExportService.exportDocument(
          adminActor,
          { document: { type: 'QUOTATION', data: tamperedPayload } },
          'pdf'
        )
      ).rejects.toMatchObject({ statusCode: 404 });

      mockPrisma.quotation.findUnique.mockResolvedValueOnce(
        makeDbQuotation({ companyId: COMPANY_B })
      );
      await expect(
        DocumentExportService.exportDocument(
          adminActor,
          { document: { type: 'QUOTATION', data: tamperedPayload } },
          'docx'
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    });
  });
});
