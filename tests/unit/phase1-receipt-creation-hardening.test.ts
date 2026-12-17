import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { ReceiptController } from '../../src/server/controllers/receipt.controller.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    customer: { findUnique: vi.fn(), findMany: vi.fn() },
    companyBankAccount: { findMany: vi.fn() },
    accountLedger: { findUnique: vi.fn(), findFirst: vi.fn() },
    companySetting: { findUnique: vi.fn() },
    invoice: { findUnique: vi.fn(), update: vi.fn() },
    journalEntry: { findUnique: vi.fn() },
    customerReceipt: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
    },
    receiptAllocation: { create: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Workstream B & G: Receipt Creation Hardening, Idempotency & Calendar Dates', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const customerId = '22222222-2222-4222-8222-222222222222';
  const bankLedgerId = '33333333-3333-4333-8333-333333333333';
  const arLedgerId = '44444444-4444-4444-8444-444444444444';
  const expenseLedgerId = '55555555-5555-4555-8555-555555555555';
  const otherArLedgerId = '66666666-6666-4666-8666-666666666666';
  const invId1 = '77777777-7777-4777-8777-777777777771';
  const invId2 = '77777777-7777-4777-8777-777777777772';
  const journalId = '88888888-8888-4888-8888-888888888888';

  const actor: AuthUser = {
    id: '99999999-9999-4999-8999-999999999999',
    userId: '99999999-9999-4999-8999-999999999999',
    companyId,
    email: 'ar@coreerp.test',
    fullName: 'AR Specialist',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const makeHydratedReceipt = (id: string, overrides: Record<string, any> = {}) => ({
    id,
    companyId,
    receiptNumber: 'REC-2026-00001',
    receiptDate: new Date('2026-02-15T00:00:00.000Z'),
    customerId,
    customer: { name: 'Acme Corp' },
    company: { currency: 'USD' },
    amount: new Decimal('500.0000'),
    allocatedTotal: new Decimal('500.0000'),
    unallocatedAmount: new Decimal('0.0000'),
    paymentMethod: 'BANK_TRANSFER',
    referenceNumber: 'WIRE-01',
    receivingLedgerId: bankLedgerId,
    receivingLedger: { name: 'Main Bank' },
    receivableLedgerId: arLedgerId,
    receivableLedger: { name: 'Accounts Receivable' },
    journalEntryId: journalId,
    journalEntry: { voucherNumber: 'JV-2026-00001' },
    status: 'POSTED',
    notes: null,
    voidedAt: null,
    voidedByUser: null,
    voidReason: null,
    createdByUser: { fullName: actor.fullName },
    createdAt: new Date('2026-02-15T10:00:00.000Z'),
    allocations: [
      {
        id: 'alloc-1',
        receiptId: id,
        invoiceId: invId1,
        allocatedAmount: new Decimal('500.0000'),
        invoice: { invoiceNumber: 'INV-2026-00001', total: new Decimal('500.0000') },
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'REC-2026-00001',
      sequenceNumber: 1,
      prefix: 'REC',
      fiscalYear: '2026',
      documentType: 'RECEIPT',
      companyId,
      paddingZeros: 5,
    });

    (prisma.$queryRaw as any).mockResolvedValue([]);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-1' });
    (prisma.journalEntry.findUnique as any).mockResolvedValue(null);
    (prisma.customer.findMany as any).mockResolvedValue([]);
    (prisma.companyBankAccount.findMany as any).mockResolvedValue([
      {
        id: 'cba-bank-1',
        ledgerId: bankLedgerId,
        bankName: 'Main Bank Corp',
        accountHolderName: 'CoreERP Inc',
        accountType: 'CURRENT',
        isActive: true,
      },
    ]);
    (prisma.customer.findUnique as any).mockResolvedValue({
      id: customerId,
      companyId,
      name: 'Acme Corp',
      receivableLedgerId: arLedgerId,
    });
    (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
      if (where.id === bankLedgerId) {
        return {
          id: bankLedgerId,
          companyId,
          name: 'Main Bank',
          isActive: true,
          group: { name: 'Cash & Bank', rootType: 'ASSET' },
        };
      }
      if (where.id === arLedgerId) {
        return {
          id: arLedgerId,
          companyId,
          name: 'Accounts Receivable',
          isActive: true,
          group: { name: 'Current Assets', rootType: 'ASSET' },
        };
      }
      if (where.id === expenseLedgerId) {
        return {
          id: expenseLedgerId,
          companyId,
          name: 'Office Supplies',
          isActive: true,
          group: { name: 'Operating Expenses', rootType: 'EXPENSE' },
        };
      }
      if (where.id === otherArLedgerId) {
        return {
          id: otherArLedgerId,
          companyId,
          name: 'Trade Debtors Receivable',
          isActive: true,
          group: { name: 'Receivables', rootType: 'ASSET' },
        };
      }
      return null;
    });
    (prisma.invoice.findUnique as any).mockImplementation(async ({ where }: any) => {
      if (where.id === invId1) {
        return {
          id: invId1,
          companyId,
          customerId,
          invoiceNumber: 'INV-2026-00001',
          currency: 'USD',
          status: 'ISSUED',
          amountPaid: new Decimal('0.0000'),
          balanceDue: new Decimal('500.0000'),
        };
      }
      if (where.id === invId2) {
        return {
          id: invId2,
          companyId,
          customerId,
          invoiceNumber: 'INV-2026-00002',
          currency: 'USD',
          status: 'ISSUED',
          amountPaid: new Decimal('0.0000'),
          balanceDue: new Decimal('300.0000'),
        };
      }
      return null;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('propagates tx into JournalService.createJournal, locks invoices FOR UPDATE, and logs audit inside tx', async () => {
    const journalSpy = vi
      .spyOn(JournalService, 'createJournal')
      .mockResolvedValue({ id: journalId, voucherNumber: 'JV-2026-00001' } as any);
    const auditSpy = vi.spyOn(AuditService, 'log');

    let createdReceiptId = '';
    (prisma.customerReceipt.create as any).mockImplementation(async ({ data }: any) => {
      createdReceiptId = data.id;
      return { ...data };
    });
    (prisma.customerReceipt.findUnique as any).mockImplementation(async ({ where }: any) =>
      makeHydratedReceipt(where.id)
    );
    (prisma.receiptAllocation.create as any).mockResolvedValue({});
    (prisma.invoice.update as any).mockResolvedValue({});

    const res = await ReceiptService.createReceipt(
      actor,
      {
        receiptDate: '2026-02-15',
        customerId,
        amount: '500.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'client-rec-key-1',
        allocations: [{ invoiceId: invId1, amount: '500.0000' }],
      },
      'corr-rec-1'
    );

    expect(res.id).toBe(createdReceiptId);
    // 1 Invoice FOR UPDATE lock on invId1 + 2 AccountLedger FOR SHARE locks (AUDIT-NEW-3)
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
    const rawSqlCalls = (prisma.$queryRaw as any).mock.calls.map((c: any[]) =>
      Array.isArray(c[0]) ? c[0].join(' ') : String(c[0])
    );
    expect(rawSqlCalls.filter((s: string) => s.includes('FROM "Invoice"') && s.includes('FOR UPDATE'))).toHaveLength(1);
    expect(rawSqlCalls.filter((s: string) => s.includes('FROM "AccountLedger"') && s.includes('FOR SHARE'))).toHaveLength(2);
    expect(journalSpy).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({
        entryDate: '2026-02-15',
        idempotencyKey: 'RECEIPT:client-rec-key-1',
        autoPost: true,
      }),
      'corr-rec-1',
      prisma, // txClient propagated!
      expect.objectContaining({ source: 'RECEIPT', allowPayrollExpenseDebit: false })
    );
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CUSTOMER_RECEIPT_POST', entityId: createdReceiptId }),
      prisma
    );
  });

  it('rejects non-ASSET receiving ledger and Receivable/Debtor receiving ledger with HTTP 400', async () => {
    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15',
        customerId,
        amount: '100.0000',
        paymentMethod: 'CASH',
        receivingLedgerId: expenseLedgerId,
        allocations: [],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('active ASSET account'),
    });

    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15',
        customerId,
        amount: '100.0000',
        paymentMethod: 'CASH',
        receivingLedgerId: otherArLedgerId,
        allocations: [],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('cannot be a Receivable or Debtor account'),
    });

    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15',
        customerId,
        amount: '100.0000',
        paymentMethod: 'CASH',
        receivingLedgerId: arLedgerId,
        allocations: [],
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects duplicate invoiceId in allocations with HTTP 400 before DB transaction', async () => {
    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15',
        customerId,
        amount: '200.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedgerId,
        allocations: [
          { invoiceId: invId1, amount: '100.0000' },
          { invoiceId: invId1, amount: '100.0000' },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Duplicate allocation'),
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns existing receipt on idempotent replay with identical payload, and throws 409 IDEMPOTENCY_KEY_CONFLICT on different payload', async () => {
    const existingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const existingReceipt = makeHydratedReceipt(existingId);

    (prisma.journalEntry.findUnique as any).mockResolvedValue({
      id: journalId,
      companyId,
      idempotencyKey: 'RECEIPT:same-key',
    });
    (prisma.customerReceipt.findFirst as any).mockResolvedValue(existingReceipt);
    (prisma.customerReceipt.findUnique as any).mockResolvedValue(existingReceipt);

    // 1. Identical financial payload -> idempotent return
    const replayed = await ReceiptService.createReceipt(actor, {
      receiptDate: '2026-02-15',
      customerId,
      amount: '500.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'WIRE-01',
      receivingLedgerId: bankLedgerId,
      idempotencyKey: 'same-key',
      allocations: [{ invoiceId: invId1, amount: '500.0000' }],
    });
    expect(replayed.id).toBe(existingId);
    expect(prisma.customerReceipt.create).not.toHaveBeenCalled();

    // 2. Different financial payload (amount changed to 750) -> 409 IDEMPOTENCY_KEY_CONFLICT
    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15',
        customerId,
        amount: '750.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'same-key',
        allocations: [{ invoiceId: invId1, amount: '500.0000' }],
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
    });
  });

  it('enforces strict calendar-date parsing in createReceipt and exclusive next-day lt in listReceipts (Workstream G)', async () => {
    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-29', // invalid non-leap date
        customerId,
        amount: '100.0000',
        paymentMethod: 'CASH',
        receivingLedgerId: bankLedgerId,
        allocations: [],
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      ReceiptService.createReceipt(actor, {
        receiptDate: '2026-02-15T12:00:00Z',
        customerId,
        amount: '100.0000',
        paymentMethod: 'CASH',
        receivingLedgerId: bankLedgerId,
        allocations: [],
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    (prisma.customerReceipt.findMany as any).mockResolvedValue([]);
    await ReceiptService.listReceipts(companyId, {
      fromDate: '2026-02-10',
      toDate: '2026-02-15',
    });
    expect(prisma.customerReceipt.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId,
          receiptDate: {
            gte: new Date('2026-02-10T00:00:00.000Z'),
            lt: new Date('2026-02-16T00:00:00.000Z'),
          },
        }),
      })
    );

    await expect(
      ReceiptService.listReceipts(companyId, {
        fromDate: '2026-02-20',
        toDate: '2026-02-10',
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('ReceiptController forwards Idempotency-Key header and rejects header/body mismatch with 400', async () => {
    const createSpy = vi
      .spyOn(ReceiptService, 'createReceipt')
      .mockResolvedValue({ id: 'rec-1' } as any);

    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    await ReceiptController.create(
      {
        user: actor,
        headers: { 'idempotency-key': 'hdr-key-1', 'x-correlation-id': 'corr-1' },
        body: { amount: '100' },
      } as any,
      res
    );
    expect(createSpy).toHaveBeenCalledWith(
      actor,
      expect.objectContaining({ idempotencyKey: 'hdr-key-1' }),
      'corr-1'
    );
    expect(res.status).toHaveBeenCalledWith(201);

    const mismatchRes: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    await ReceiptController.create(
      {
        user: actor,
        headers: { 'idempotency-key': 'hdr-key-1' },
        body: { idempotencyKey: 'different-body-key', amount: '100' },
      } as any,
      mismatchRes
    );
    expect(mismatchRes.status).toHaveBeenCalledWith(400);
  });
});
