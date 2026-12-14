import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import {
  JournalService,
  createTrustedInternalJournalContext,
} from '../../src/server/services/journal.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: {
      findUnique: vi.fn(),
    },
    fiscalPeriod: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    journalEntry: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    customerReceipt: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    invoice: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    receiptAllocation: {
      count: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    rolePermission: {
      findUnique: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Workstream D: Journal Reversal & Receipt/Invoice Void Atomicity', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const journalId = '22222222-2222-4222-8222-222222222222';
  const reversalId = '33333333-3333-4333-8333-333333333333';
  const receiptId = '44444444-4444-4444-8444-444444444444';
  const invoiceIdA = '55555555-5555-4555-8555-555555555555';
  const invoiceIdB = '66666666-6666-4666-8666-666666666666';

  const actor: AuthUser = {
    id: '99999999-9999-4999-8999-999999999999',
    userId: '99999999-9999-4999-8999-999999999999',
    companyId,
    email: 'controller@coreerp.test',
    fullName: 'Financial Controller',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const makePostedJournal = (overrides: Record<string, any> = {}) => ({
    id: journalId,
    companyId,
    voucherNumber: 'JV-2026-00010',
    idempotencyKey: null,
    entryDate: new Date('2026-02-10T00:00:00.000Z'),
    fiscalPeriodId: null,
    narration: 'Posted entry',
    reference: 'REF-1',
    status: 'POSTED',
    totalDebit: new Decimal('500.0000'),
    totalCredit: new Decimal('500.0000'),
    postedAt: new Date('2026-02-10T10:00:00.000Z'),
    postedByUserId: actor.id,
    reversedAt: null,
    reversedByUserId: null,
    reversalOfId: null,
    createdByUserId: actor.id,
    createdAt: new Date('2026-02-10T10:00:00.000Z'),
    createdByUser: { fullName: actor.fullName },
    postedByUser: { fullName: actor.fullName },
    reversedByUser: null,
    lines: [
      {
        id: 'l1',
        ledgerId: 'ldr-1',
        lineNumber: 1,
        debit: new Decimal('500.0000'),
        credit: new Decimal('0.0000'),
        description: 'Dr',
        ledger: { code: '1010', name: 'Bank' },
      },
      {
        id: 'l2',
        ledgerId: 'ldr-2',
        lineNumber: 2,
        debit: new Decimal('0.0000'),
        credit: new Decimal('500.0000'),
        description: 'Cr',
        ledger: { code: '1100', name: 'Accounts Receivable' },
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.$queryRaw as any).mockResolvedValue([]);
    (prisma.company.findUnique as any).mockResolvedValue({ id: companyId, timezone: 'UTC' });
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-1' });
    (prisma.rolePermission.findUnique as any).mockResolvedValue(null);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'JV-2026-00011',
      sequenceNumber: 11,
      prefix: 'JV',
      fiscalYear: '2026',
      documentType: 'JOURNAL_VOUCHER',
      companyId,
      paddingZeros: 5,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. JournalService.reverseJournal', () => {
    it('participates in caller txClient, sets deterministic JOURNAL_REV idempotencyKey, and logs audit inside tx', async () => {
      const customTx: any = {
        ...prisma,
        $queryRaw: vi.fn().mockResolvedValue([{ id: journalId }]),
        journalEntry: {
          findUnique: vi
            .fn()
            .mockResolvedValueOnce(makePostedJournal())
            .mockResolvedValueOnce(makePostedJournal({ status: 'REVERSED', reversedAt: new Date() }))
            .mockResolvedValueOnce(
              makePostedJournal({
                id: reversalId,
                voucherNumber: 'JV-2026-00011',
                idempotencyKey: `JOURNAL_REV:${journalId}`,
                reversalOfId: journalId,
              })
            ),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          create: vi.fn().mockResolvedValue({
            id: reversalId,
            voucherNumber: 'JV-2026-00011',
          }),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({ id: 'aud-tx' }),
        },
      };

      const auditSpy = vi.spyOn(AuditService, 'log');

      const res = await JournalService.reverseJournal(
        actor,
        journalId,
        'Voided receipt',
        'corr-rev-1',
        customTx,
        createTrustedInternalJournalContext('RECEIPT')
      );

      // Must NOT start a nested prisma.$transaction when txClient is supplied
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(customTx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(customTx.journalEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: journalId, companyId, status: 'POSTED' },
        })
      );
      expect(customTx.journalEntry.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            idempotencyKey: `JOURNAL_REV:${journalId}`,
            reversalOfId: journalId,
          }),
        })
      );
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'JOURNAL_REVERSED', entityId: journalId }),
        customTx
      );
      expect(res.original.status).toBe('REVERSED');
      expect(res.reversal.id).toBe(reversalId);
    });

    it('rejects reversal when reversal date falls in a CLOSED/LOCKED fiscal period', async () => {
      (prisma.journalEntry.findUnique as any).mockResolvedValue(makePostedJournal());
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([
        {
          id: 'p-closed',
          companyId,
          periodName: 'Closed Current Month',
          startDate: new Date('2020-01-01T00:00:00.000Z'),
          endDate: new Date('2030-12-31T00:00:00.000Z'),
          status: 'CLOSED',
          isLocked: true,
        },
      ]);

      await expect(JournalService.reverseJournal(actor, journalId, 'Closed period test')).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('closed fiscal period'),
      });
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();
    });

    it('returns 409 Conflict on concurrent double-reversal race', async () => {
      (prisma.journalEntry.findUnique as any).mockResolvedValue(makePostedJournal());
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 0 });

      await expect(JournalService.reverseJournal(actor, journalId, 'Race test')).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('already reversed'),
      });
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();
    });
  });

  describe('2. ReceiptService.voidReceipt Atomicity', () => {
    it('passes tx to JournalService.reverseJournal, locks receipt and sorted invoices, restores fresh balances, and logs audit in tx', async () => {
      const reverseSpy = vi
        .spyOn(JournalService, 'reverseJournal')
        .mockResolvedValue({ original: {} as any, reversal: {} as any });
      const auditSpy = vi.spyOn(AuditService, 'log');

      (prisma.customerReceipt.findUnique as any)
        .mockResolvedValueOnce({
          id: receiptId,
          companyId,
          receiptNumber: 'REC-2026-00001',
          status: 'POSTED',
          journalEntryId: journalId,
          allocations: [
            // Intentionally unsorted to verify sorted locking
            { id: 'alloc-b', invoiceId: invoiceIdB, allocatedAmount: new Decimal('200.0000') },
            { id: 'alloc-a', invoiceId: invoiceIdA, allocatedAmount: new Decimal('300.0000') },
          ],
        })
        .mockResolvedValueOnce({
          id: receiptId,
          companyId,
          receiptNumber: 'REC-2026-00001',
          receiptDate: new Date('2026-02-10T00:00:00.000Z'),
          customerId: 'cust-1',
          customer: { name: 'Acme' },
          company: { currency: 'USD' },
          amount: new Decimal('500.0000'),
          allocatedTotal: new Decimal('500.0000'),
          unallocatedAmount: new Decimal('0.0000'),
          paymentMethod: 'BANK_TRANSFER',
          referenceNumber: null,
          receivingLedgerId: 'ldr-1',
          receivingLedger: { name: 'Bank' },
          receivableLedgerId: 'ldr-2',
          receivableLedger: { name: 'AR' },
          journalEntryId: journalId,
          journalEntry: { voucherNumber: 'JV-2026-00010' },
          status: 'VOID',
          notes: null,
          voidedAt: new Date(),
          voidedByUser: { fullName: actor.fullName },
          voidReason: 'Bounced check',
          createdByUser: { fullName: actor.fullName },
          createdAt: new Date(),
          allocations: [],
        });

      (prisma.customerReceipt.updateMany as any).mockResolvedValue({ count: 1 });

      // Fresh locked invoices inside tx
      (prisma.invoice.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where.id === invoiceIdA) {
          return {
            id: invoiceIdA,
            companyId,
            invoiceNumber: 'INV-2026-00001',
            amountPaid: new Decimal('300.0000'),
            balanceDue: new Decimal('0.0000'),
            status: 'PAID',
          };
        }
        if (where.id === invoiceIdB) {
          return {
            id: invoiceIdB,
            companyId,
            invoiceNumber: 'INV-2026-00002',
            amountPaid: new Decimal('500.0000'), // Another receipt paid 300, this receipt paid 200
            balanceDue: new Decimal('500.0000'),
            status: 'PARTIALLY_PAID',
          };
        }
        return null;
      });
      (prisma.invoice.update as any).mockResolvedValue({});

      const result = await ReceiptService.voidReceipt(actor, receiptId, 'Bounced check', 'corr-void-r1');

      expect(result.status).toBe('VOID');
      // 1 receipt lock + 2 invoice locks = 3 FOR UPDATE queries
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
      // JournalService.reverseJournal MUST receive tx as 5th argument and trusted internal context as 6th
      expect(reverseSpy).toHaveBeenCalledWith(
        actor,
        journalId,
        expect.stringContaining('REC-2026-00001'),
        'corr-void-r1',
        prisma,
        createTrustedInternalJournalContext('RECEIPT')
      );
      // Invoice A restored to ISSUED (0 paid, 300 due); Invoice B restored to PARTIALLY_PAID (300 paid, 700 due)
      expect(prisma.invoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: invoiceIdA },
          data: expect.objectContaining({ status: 'ISSUED' }),
        })
      );
      expect(prisma.invoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: invoiceIdB },
          data: expect.objectContaining({ status: 'PARTIALLY_PAID' }),
        })
      );
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'CUSTOMER_RECEIPT_VOID', entityId: receiptId }),
        prisma
      );
    });

    it('rejects concurrent double-void of receipt with 409 Conflict without reversing journal', async () => {
      const reverseSpy = vi.spyOn(JournalService, 'reverseJournal');
      (prisma.customerReceipt.findUnique as any).mockResolvedValue({
        id: receiptId,
        companyId,
        receiptNumber: 'REC-2026-00001',
        status: 'POSTED',
        journalEntryId: journalId,
        allocations: [],
      });
      (prisma.customerReceipt.updateMany as any).mockResolvedValue({ count: 0 });

      await expect(ReceiptService.voidReceipt(actor, receiptId, 'Duplicate void')).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(reverseSpy).not.toHaveBeenCalled();
    });
  });

  describe('3. BillingService.voidInvoice Atomicity', () => {
    it('blocks voiding an invoice when active POSTED receipt allocations exist under lock', async () => {
      (prisma.invoice.findUnique as any).mockResolvedValue({
        id: invoiceIdA,
        companyId,
        invoiceNumber: 'INV-2026-00001',
        currency: 'USD',
        status: 'ISSUED',
        amountPaid: new Decimal('0.0000'),
        journalEntryId: journalId,
      });
      (prisma.receiptAllocation.count as any).mockResolvedValue(1);

      await expect(BillingService.voidInvoice(actor, invoiceIdA, 'Attempt void')).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('active posted receipt allocations'),
      });
      expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
    });

    it('passes tx to JournalService.reverseJournal and writes audit log in same transaction', async () => {
      const reverseSpy = vi
        .spyOn(JournalService, 'reverseJournal')
        .mockResolvedValue({ original: {} as any, reversal: {} as any });
      const auditSpy = vi.spyOn(AuditService, 'log');
      const getInvoiceSpy = vi
        .spyOn(BillingService, 'getInvoiceById')
        .mockResolvedValue({ id: invoiceIdA, status: 'VOID' } as any);

      (prisma.invoice.findUnique as any).mockResolvedValue({
        id: invoiceIdA,
        companyId,
        invoiceNumber: 'INV-2026-00001',
        currency: 'USD',
        status: 'ISSUED',
        amountPaid: new Decimal('0.0000'),
        journalEntryId: journalId,
      });
      (prisma.receiptAllocation.count as any).mockResolvedValue(0);
      (prisma.invoice.updateMany as any).mockResolvedValue({ count: 1 });

      const result = await BillingService.voidInvoice(actor, invoiceIdA, 'Entered in error', 'corr-void-i1');

      expect(result.status).toBe('VOID');
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(reverseSpy).toHaveBeenCalledWith(
        actor,
        journalId,
        expect.stringContaining('INV-2026-00001'),
        'corr-void-i1',
        prisma,
        createTrustedInternalJournalContext('BILLING')
      );
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'INVOICE_VOID', entityId: invoiceIdA }),
        prisma
      );
      expect(getInvoiceSpy).toHaveBeenCalledWith(companyId, invoiceIdA);
    });
  });
});
