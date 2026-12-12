import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { BillingController } from '../../src/server/controllers/billing.controller.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    companySetting: { findUnique: vi.fn() },
    accountLedger: { findFirst: vi.fn(), findUnique: vi.fn() },
    invoice: { findUnique: vi.fn(), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Workstream C: Invoice Issue Hardening & VOID Rejection', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const invoiceId = '22222222-2222-4222-8222-222222222222';
  const arLedgerId = '33333333-3333-4333-8333-333333333333';
  const revLedgerId = '44444444-4444-4444-8444-444444444444';
  const taxLedgerId = '55555555-5555-4555-8555-555555555555';
  const journalId = '66666666-6666-4666-8666-666666666666';

  const actor: AuthUser = {
    id: '99999999-9999-4999-8999-999999999999',
    userId: '99999999-9999-4999-8999-999999999999',
    companyId,
    email: 'billing@coreerp.test',
    fullName: 'Billing Manager',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const makeDraftInvoice = (overrides: Record<string, any> = {}) => ({
    id: invoiceId,
    companyId,
    invoiceNumber: 'INV-2026-00010',
    customerName: 'Acme Corp',
    customer: { receivableLedgerId: arLedgerId },
    invoiceDate: new Date('2026-02-15T00:00:00.000Z'),
    dueDate: new Date('2026-03-15T00:00:00.000Z'),
    status: 'DRAFT',
    currency: 'USD',
    subtotal: new Decimal('1000.0000'),
    discountTotal: new Decimal('0.0000'),
    taxTotal: new Decimal('100.0000'),
    total: new Decimal('1100.0000'),
    amountPaid: new Decimal('0.0000'),
    balanceDue: new Decimal('1100.0000'),
    journalEntryId: null,
    lines: [],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(CompanyService, 'isSalesInvoiceEnabled').mockResolvedValue(true);
    vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(BillingService, 'getInvoiceById').mockResolvedValue({
      id: invoiceId,
      status: 'ISSUED',
      journalEntryId: journalId,
    } as any);

    (prisma.$queryRaw as any).mockResolvedValue([{ id: invoiceId }]);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-1' });
    (prisma.companySetting.findUnique as any).mockImplementation(async ({ where }: any) => {
      const key = where?.companyId_key?.key;
      if (key === 'DEFAULT_REVENUE_LEDGER_ID') return { value: revLedgerId };
      if (key === 'DEFAULT_TAX_PAYABLE_LEDGER_ID') return { value: taxLedgerId };
      return null;
    });
    (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => ({
      id: where.id,
      companyId,
      isActive: true,
      name: 'Active Ledger',
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('locks invoice FOR UPDATE, propagates tx with INVOICE_ISSUE:<id> key, updates conditionally DRAFT->ISSUED, and logs audit in tx', async () => {
    const journalSpy = vi
      .spyOn(JournalService, 'createJournal')
      .mockResolvedValue({ id: journalId, voucherNumber: 'JV-2026-00010' } as any);
    const auditSpy = vi.spyOn(AuditService, 'log');

    (prisma.invoice.findUnique as any).mockResolvedValue(makeDraftInvoice());
    (prisma.invoice.updateMany as any).mockResolvedValue({ count: 1 });

    const result = await BillingService.issueInvoice(actor, invoiceId, {}, 'corr-iss-1');

    expect(result.status).toBe('ISSUED');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(journalSpy).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({
        entryDate: '2026-02-15',
        idempotencyKey: `INVOICE_ISSUE:${invoiceId}`,
        autoPost: true,
      }),
      'corr-iss-1',
      prisma, // tx propagated!
      expect.objectContaining({ source: 'BILLING', allowPayrollExpenseDebit: false })
    );
    expect(prisma.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: invoiceId, companyId, status: 'DRAFT' },
        data: expect.objectContaining({ status: 'ISSUED', journalEntryId: journalId }),
      })
    );
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'INVOICE_ISSUE', entityId: invoiceId }),
      prisma
    );
  });

  it('rejects issuing a VOID invoice with HTTP 400 (Approved Decision #6)', async () => {
    const journalSpy = vi.spyOn(JournalService, 'createJournal');
    (prisma.invoice.findUnique as any).mockResolvedValue(makeDraftInvoice({ status: 'VOID' }));

    await expect(BillingService.issueInvoice(actor, invoiceId)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Cannot issue void invoice'),
    });
    expect(journalSpy).not.toHaveBeenCalled();
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
  });

  it('returns cleanly without creating another journal when invoice is already ISSUED, PARTIALLY_PAID, or PAID', async () => {
    const journalSpy = vi.spyOn(JournalService, 'createJournal');

    for (const status of ['ISSUED', 'PARTIALLY_PAID', 'PAID']) {
      (prisma.invoice.findUnique as any).mockResolvedValue(makeDraftInvoice({ status }));
      const res = await BillingService.issueInvoice(actor, invoiceId);
      expect(res.id).toBe(invoiceId);
    }

    expect(journalSpy).not.toHaveBeenCalled();
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
  });

  it('throws 409 Conflict when conditional DRAFT -> ISSUED update matches 0 rows', async () => {
    vi.spyOn(JournalService, 'createJournal').mockResolvedValue({ id: journalId } as any);
    (prisma.invoice.findUnique as any).mockResolvedValue(makeDraftInvoice());
    (prisma.invoice.updateMany as any).mockResolvedValue({ count: 0 });

    await expect(BillingService.issueInvoice(actor, invoiceId)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('BillingController.issue forwards Idempotency-Key header and rejects header/body mismatch with 400', async () => {
    const issueSpy = vi
      .spyOn(BillingService, 'issueInvoice')
      .mockResolvedValue({ id: invoiceId, status: 'ISSUED' } as any);

    const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await BillingController.issue(
      {
        user: actor,
        params: { id: invoiceId },
        headers: { 'idempotency-key': 'inv-key-1', 'x-correlation-id': 'corr-2' },
        body: {},
      } as any,
      res
    );

    expect(issueSpy).toHaveBeenCalledWith(
      actor,
      invoiceId,
      expect.objectContaining({ idempotencyKey: 'inv-key-1' }),
      'corr-2'
    );

    const badRes: any = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    await BillingController.issue(
      {
        user: actor,
        params: { id: invoiceId },
        headers: { 'idempotency-key': 'inv-key-1' },
        body: { idempotencyKey: 'other-key' },
      } as any,
      badRes
    );
    expect(badRes.status).toHaveBeenCalledWith(400);
  });
});
