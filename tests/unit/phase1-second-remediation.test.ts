import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import {
  extractDbErrorCode,
  isPgUniqueViolation,
  isRetryablePgTransactionError,
  executeInPgSavepoint,
} from '../../src/server/db/tx-safety.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { QuotationService } from '../../src/server/services/quotation.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: { findUnique: vi.fn() },
    companySetting: { findUnique: vi.fn(), upsert: vi.fn() },
    rolePermission: { findUnique: vi.fn() },
    companyBankAccount: { findMany: vi.fn() },
    customer: { findUnique: vi.fn(), findMany: vi.fn() },
    employee: { findUnique: vi.fn(), findFirst: vi.fn() },
    accountLedger: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    fiscalPeriod: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    invoice: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    invoiceLine: { create: vi.fn() },
    quotation: { findUnique: vi.fn(), create: vi.fn() },
    quotationLine: { create: vi.fn() },
    journalEntry: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    customerReceipt: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    paymentVoucher: { findFirst: vi.fn(), count: vi.fn() },
    receiptAllocation: { create: vi.fn(), count: vi.fn() },
    expenseClaim: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
    expenseClaimEvent: { create: vi.fn() },
    expenseAttachment: { findMany: vi.fn(), updateMany: vi.fn() },
    payrollPeriod: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    payrollEntry: { findMany: vi.fn() },
    payslip: { findFirst: vi.fn(), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Second Remediation (HIGH-A, HIGH-B, HIGH-C, MEDIUM-A, MEDIUM-B, MEDIUM-C)', () => {
  const companyId = '11111111-1111-1111-1111-111111111111';
  const customerId = '22222222-2222-2222-2222-222222222222';
  const bankLedgerId = '33333333-3333-3333-3333-333333333333';
  const cashLedgerId = '44444444-4444-4444-4444-444444444444';
  const arLedgerId = '55555555-5555-5555-5555-555555555555';
  const expenseLedgerId = '66666666-6666-6666-6666-666666666666';
  const invoiceId = '0194f3a2-7c9d-7b31-8a10-2c4e6f8a0b12';
  const receiptId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const journalId = '00000000-0000-0000-0000-000000000001';
  const reversalJournalId = '00000000-0000-0000-0000-000000000002';
  const employeeId = '77777777-7777-7777-7777-777777777777';
  const periodAId = '88888888-8888-8888-8888-888888888881';
  const periodBId = '88888888-8888-8888-8888-888888888882';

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

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.rolePermission.findUnique as any).mockResolvedValue(null);
    (prisma.customer.findMany as any).mockResolvedValue([]);
    (prisma.companyBankAccount.findMany as any).mockImplementation(async ({ where }: any) => {
      if (where?.companyId !== companyId) return [];
      return [
        {
          id: 'cba-bank-1',
          ledgerId: bankLedgerId,
          bankName: 'Operating Bank',
          accountHolderName: 'CoreERP Test',
          accountType: 'CURRENT',
        },
      ];
    });
    (prisma.$queryRaw as any).mockResolvedValue([]);
    (prisma.$executeRawUnsafe as any).mockResolvedValue(0);
    (prisma.$transaction as any).mockImplementation(async (cb: any) =>
      typeof cb === 'function' ? cb(prisma) : cb
    );
    (prisma.company.findUnique as any).mockResolvedValue({
      id: companyId,
      fiscalYearStartMonth: 1,
      currency: 'USD',
    });
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue(null);
    (prisma.fiscalPeriod.findUnique as any).mockResolvedValue(null);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-1' });
    (prisma.paymentVoucher.findFirst as any).mockResolvedValue(null);
    (prisma.paymentVoucher.count as any).mockResolvedValue(0);
    (prisma.expenseClaim.findFirst as any).mockResolvedValue(null);
    (prisma.invoice.findFirst as any).mockResolvedValue(null);
    (prisma.customerReceipt.findFirst as any).mockResolvedValue(null);
    (prisma.payslip.findFirst as any).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // HIGH-A: Prisma PostgreSQL SQLSTATE Extraction (P2010 + meta.code)
  // =========================================================================
  describe('HIGH-A: Prisma PostgreSQL SQLSTATE extraction', () => {
    it('unwraps err.meta.code for Prisma $queryRaw P2010 errors while preserving direct Prisma codes P2002 / P2034', () => {
      // Prisma $queryRaw wrapping PostgreSQL 23505
      const rawUnique = {
        code: 'P2010',
        meta: { code: '23505', message: 'duplicate key value violates unique constraint' },
        message: 'Raw query failed. Code: `23505`.',
      };
      expect(extractDbErrorCode(rawUnique)).toBe('23505');
      expect(isPgUniqueViolation(rawUnique)).toBe(true);
      expect(isRetryablePgTransactionError(rawUnique)).toBe(false);

      // Prisma $queryRaw wrapping PostgreSQL 40001 with non-English message
      const rawSerialization = {
        code: 'P2010',
        meta: { code: '40001', message: 'erreur de sérialisation' },
        message: 'Raw query failed',
      };
      expect(extractDbErrorCode(rawSerialization)).toBe('40001');
      expect(isRetryablePgTransactionError(rawSerialization)).toBe(true);
      expect(isPgUniqueViolation(rawSerialization)).toBe(false);

      // Prisma $queryRaw wrapping PostgreSQL 40P01 with non-English message
      const rawDeadlock = {
        code: 'P2010',
        meta: { code: '40P01', message: 'Verklemmung erkannt' },
        message: 'Raw query failed',
      };
      expect(extractDbErrorCode(rawDeadlock)).toBe('40P01');
      expect(isRetryablePgTransactionError(rawDeadlock)).toBe(true);

      // Driver adapter nested originalCode inside P2010
      const driverAdapterSerialization = {
        code: 'P2010',
        meta: { driverAdapterError: { cause: { originalCode: '40001' } } },
        message: 'Raw query failed',
      };
      expect(extractDbErrorCode(driverAdapterSerialization)).toBe('40001');
      expect(isRetryablePgTransactionError(driverAdapterSerialization)).toBe(true);

      // Direct Prisma codes P2002 & P2034 remain preserved
      const prismaUnique = { code: 'P2002', meta: { target: ['idempotencyKey'] } };
      expect(extractDbErrorCode(prismaUnique)).toBe('P2002');
      expect(isPgUniqueViolation(prismaUnique)).toBe(true);
      expect(isRetryablePgTransactionError(prismaUnique)).toBe(false);

      const prismaWriteConflict = { code: 'P2034', message: 'Transaction failed due to write conflict' };
      expect(extractDbErrorCode(prismaWriteConflict)).toBe('P2034');
      expect(isRetryablePgTransactionError(prismaWriteConflict)).toBe(true);

      // Direct pg SQLSTATE codes
      expect(isPgUniqueViolation({ code: '23505' })).toBe(true);
      expect(isRetryablePgTransactionError({ code: '40001' })).toBe(true);
      expect(isRetryablePgTransactionError({ code: '40P01' })).toBe(true);
    });

    it('does NOT misclassify a non-retryable structured SQLSTATE even if the message contains English retry keywords', () => {
      const stringTruncationWithNoise = {
        code: 'P2010',
        meta: { code: '22001' },
        message: 'deadlock detected in column comment value too long',
      };
      expect(extractDbErrorCode(stringTruncationWithNoise)).toBe('22001');
      expect(isRetryablePgTransactionError(stringTruncationWithNoise)).toBe(false);
      expect(isPgUniqueViolation(stringTruncationWithNoise)).toBe(false);
    });

    it('DocumentSequenceService retries Prisma P2010(meta.code=23505) inside SAVEPOINT and propagates P2010(meta.code=40001) immediately', async () => {
      let spAttempts = 0;
      const execCalls: string[] = [];
      const mockTxUnique: any = {
        $executeRawUnsafe: vi.fn(async (sql: string) => {
          execCalls.push(sql);
        }),
        $queryRaw: vi.fn(async () => {
          spAttempts++;
          if (spAttempts === 1) {
            throw Object.assign(new Error('Raw query failed'), {
              code: 'P2010',
              meta: { code: '23505', message: 'clé dupliquée' },
            });
          }
          return [
            {
              id: 'seq-1',
              companyId,
              documentType: 'INVOICE',
              prefix: 'INV',
              fiscalYear: '2026',
              lastNumber: 12,
              paddingZeros: 5,
            },
          ];
        }),
      };

      const res = await DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
        tx: mockTxUnique,
        fiscalYear: '2026',
        maxRetries: 3,
      });
      expect(spAttempts).toBe(2);
      expect(res.formattedNumber).toBe('INV-2026-00012');
      expect(execCalls).toEqual([
        'SAVEPOINT coreerp_doc_seq_upsert',
        'ROLLBACK TO SAVEPOINT coreerp_doc_seq_upsert',
        'RELEASE SAVEPOINT coreerp_doc_seq_upsert',
        'SAVEPOINT coreerp_doc_seq_upsert',
        'RELEASE SAVEPOINT coreerp_doc_seq_upsert',
      ]);

      // P2010 wrapping 40001 MUST NOT roll back savepoint or retry inside caller tx
      let serAttempts = 0;
      const serExecCalls: string[] = [];
      const mockTxSerialization: any = {
        $executeRawUnsafe: vi.fn(async (sql: string) => {
          serExecCalls.push(sql);
        }),
        $queryRaw: vi.fn(async () => {
          serAttempts++;
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001', message: 'erreur de sérialisation' },
          });
        }),
      };

      await expect(
        DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
          tx: mockTxSerialization,
          fiscalYear: '2026',
          maxRetries: 3,
        })
      ).rejects.toMatchObject({ code: 'P2010', meta: { code: '40001' } });
      expect(serAttempts).toBe(1);
      expect(serExecCalls).toEqual(['SAVEPOINT coreerp_doc_seq_upsert']);

      // executeInPgSavepoint directly marks P2010 + 40P01 as rolledBack: false
      const spOutcome = await executeInPgSavepoint(mockTxSerialization, 'test_sp', async () => {
        throw Object.assign(new Error('Raw query failed'), {
          code: 'P2010',
          meta: { code: '40P01' },
        });
      });
      expect(spOutcome.ok).toBe(false);
      expect(spOutcome.rolledBack).toBe(false);
    });
  });

  // =========================================================================
  // HIGH-B: Concurrent Full-Payment Receipt Idempotency
  // =========================================================================
  describe('HIGH-B: Concurrent full-payment & partial/unallocated Receipt idempotency', () => {
    const setupReceiptMocks = (invoiceStateAfterLock: {
      status: string;
      amountPaid: string;
      balanceDue: string;
    }, committedReceiptAmount = '1000.0000', committedAllocAmount = '1000.0000') => {
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null as any);
      const seqSpy = vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'REC-2026-00002',
        sequenceNumber: 2,
        prefix: 'REC',
        fiscalYear: '2026',
        documentType: 'RECEIPT',
        companyId,
        paddingZeros: 5,
      });

      const committedReceipt: any = {
        id: receiptId,
        companyId,
        receiptNumber: 'REC-2026-00001',
        receiptDate: new Date('2026-06-05T00:00:00.000Z'),
        customerId,
        customer: { name: 'Acme Corp' },
        company: { currency: 'USD' },
        amount: new Decimal(committedReceiptAmount),
        allocatedTotal: new Decimal(committedAllocAmount),
        unallocatedAmount: new Decimal(committedReceiptAmount).minus(new Decimal(committedAllocAmount)),
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-FULL-01',
        receivingLedgerId: bankLedgerId,
        receivingLedger: { name: 'Operating Bank' },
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
        createdAt: new Date('2026-06-05T10:00:00.000Z'),
        allocations:
          Number(committedAllocAmount) > 0
            ? [
                {
                  id: 'alloc-1',
                  receiptId,
                  invoiceId,
                  allocatedAmount: new Decimal(committedAllocAmount),
                  invoice: { invoiceNumber: 'INV-2026-00001', total: new Decimal('1000.0000') },
                },
              ]
            : [],
      };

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
            name: 'Operating Bank',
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
        return null;
      });
      (prisma.invoice.findUnique as any).mockResolvedValue({
        id: invoiceId,
        companyId,
        customerId,
        invoiceNumber: 'INV-2026-00001',
        currency: 'USD',
        status: invoiceStateAfterLock.status,
        amountPaid: new Decimal(invoiceStateAfterLock.amountPaid),
        balanceDue: new Decimal(invoiceStateAfterLock.balanceDue),
      });
      (prisma.customerReceipt.findFirst as any).mockResolvedValue(committedReceipt);
      (prisma.customerReceipt.findUnique as any).mockResolvedValue(committedReceipt);

      return { seqSpy, committedReceipt };
    };

    it('replays existing receipt R1 (no HTTP 400, no sequence allocation) when concurrent full-payment Tx2 wakes up on a now-PAID invoice', async () => {
      const { seqSpy } = setupReceiptMocks({
        status: 'PAID',
        amountPaid: '1000.0000',
        balanceDue: '0.0000',
      });

      // Pre-lock findUnique -> null (Tx1 not yet committed); post-lock findUnique -> Tx1's journal
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:full-pay-key' });

      const replayed = await ReceiptService.createReceipt(actor, {
        receiptDate: '2026-06-05',
        customerId,
        amount: '1000.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-FULL-01',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'full-pay-key',
        allocations: [{ invoiceId, amount: '1000.0000' }],
      });

      expect(replayed.id).toBe(receiptId);
      expect(replayed.receiptNumber).toBe('REC-2026-00001');
      // Invoice FOR UPDATE lock MUST have been acquired before post-lock idempotency re-check
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      // Invoice status/balance was never even queried because post-lock idempotency resolved first
      expect(prisma.invoice.findUnique).not.toHaveBeenCalled();
      expect(seqSpy).not.toHaveBeenCalled();
      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });

    it('rejects concurrent full-payment replay with mutated payload with 409 IDEMPOTENCY_KEY_CONFLICT instead of HTTP 400 PAID error', async () => {
      const { seqSpy } = setupReceiptMocks({
        status: 'PAID',
        amountPaid: '1000.0000',
        balanceDue: '0.0000',
      });

      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:full-pay-key' });

      await expect(
        ReceiptService.createReceipt(actor, {
          receiptDate: '2026-06-05',
          customerId,
          amount: '900.0000', // mutated amount!
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: bankLedgerId,
          idempotencyKey: 'full-pay-key',
          allocations: [{ invoiceId, amount: '900.0000' }],
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });

      expect(seqSpy).not.toHaveBeenCalled();
      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
    });

    it('replays existing receipt R1 cleanly when concurrent partial payment exceeds remaining balance after Tx1 commits', async () => {
      // Invoice 1000: Tx1 paid 600 -> remaining balanceDue = 400. Tx2 also requested 600 with same key.
      const { seqSpy } = setupReceiptMocks(
        {
          status: 'PARTIALLY_PAID',
          amountPaid: '600.0000',
          balanceDue: '400.0000',
        },
        '600.0000',
        '600.0000'
      );

      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:partial-key' });

      const replayed = await ReceiptService.createReceipt(actor, {
        receiptDate: '2026-06-05',
        customerId,
        amount: '600.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-FULL-01',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'partial-key',
        allocations: [{ invoiceId, amount: '600.0000' }],
      });

      expect(replayed.id).toBe(receiptId);
      expect(seqSpy).not.toHaveBeenCalled();
      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
    });

    it('handles concurrent unallocated receipt (allocations: []) via journal uniqueness rollback + outer recovery', async () => {
      const { seqSpy } = setupReceiptMocks(
        { status: 'ISSUED', amountPaid: '0.0000', balanceDue: '1000.0000' },
        '250.0000',
        '0.0000'
      );

      // No invoice locks taken for allocations: [].
      // 1st findUnique (pre-lock): null
      // JournalService.createJournal hits existing journal inside txClient -> throws 409 IDEMPOTENCY_JOURNAL_EXISTS
      // Outer catch calls resolveExistingByIdempotencyKey -> 3rd findUnique returns journalId
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:unalloc-key' })
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:unalloc-key' });

      const replayed = await ReceiptService.createReceipt(actor, {
        receiptDate: '2026-06-05',
        customerId,
        amount: '250.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-FULL-01',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'unalloc-key',
        allocations: [],
      });

      expect(replayed.id).toBe(receiptId);
      // No Invoice FOR UPDATE locks taken for allocations: []; 2 AccountLedger FOR SHARE locks acquired (AUDIT-NEW-3)
      const rawSqlCalls = (prisma.$queryRaw as any).mock.calls.map((c: any[]) =>
        Array.isArray(c[0]) ? c[0].join(' ') : String(c[0])
      );
      expect(rawSqlCalls.filter((s: string) => s.includes('FROM "Invoice"') && s.includes('FOR UPDATE'))).toHaveLength(0);
      expect(rawSqlCalls.filter((s: string) => s.includes('FROM "AccountLedger"') && s.includes('FOR SHARE'))).toHaveLength(2);
      // Sequence call happened inside rolled-back tx before JournalService threw, no receipt created
      expect(seqSpy).toHaveBeenCalledTimes(1);
      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // HIGH-C: Complete Outer Retry Coverage & Removal of ExpenseClaim count+1 Fallback
  // =========================================================================
  describe('HIGH-C: Outer transaction retry coverage & ExpenseClaim sequence failure propagation', () => {
    it('ExpenseClaimService.allocateClaimNumber & createClaim propagate sequence failure without calling prisma.expenseClaim.count', async () => {
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockRejectedValueOnce(
        Object.assign(new Error('[FISCAL_YEAR_LOOKUP_FAILED] DB down'), {
          statusCode: 500,
          code: 'FISCAL_YEAR_LOOKUP_FAILED',
        })
      );

      await expect(
        ExpenseClaimService.allocateClaimNumber(companyId, '2026-06-15', prisma)
      ).rejects.toMatchObject({ code: 'FISCAL_YEAR_LOOKUP_FAILED' });

      expect(prisma.expenseClaim.count).not.toHaveBeenCalled();
    });

    it('ExpenseClaimService.createClaim retries outer $transaction on Prisma P2010(40001) and does NOT fall back to count+1', async () => {
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      (prisma.employee.findFirst as any).mockResolvedValue({
        id: employeeId,
        companyId,
        fullName: 'Alice Worker',
        employeeCode: 'EMP-001',
        department: 'Engineering',
      });
      (prisma.accountLedger.findFirst as any).mockResolvedValue({
        id: expenseLedgerId,
        companyId,
        name: 'Travel Expense',
        isActive: true,
        group: { rootType: 'EXPENSE' },
      });

      let seqAttempts = 0;
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        seqAttempts++;
        if (seqAttempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return {
          formattedNumber: 'EXP-2026-00001',
          sequenceNumber: 1,
          prefix: 'EXP',
          fiscalYear: '2026',
          documentType: 'EXPENSE_CLAIM',
          companyId,
          paddingZeros: 5,
        };
      });

      const createdClaim: any = {
        id: 'claim-1',
        companyId,
        claimNumber: 'EXP-2026-00001',
        employeeId,
        title: 'Client flight',
        description: null,
        originalExpenseDate: new Date('2026-06-15T00:00:00.000Z'),
        currency: 'USD',
        totalAmount: new Decimal('150.0000'),
        status: 'DRAFT',
        lines: [],
        attachments: [],
        events: [],
        employee: { id: employeeId, fullName: 'Alice Worker', employeeCode: 'EMP-001', department: 'Engineering' },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      (prisma.expenseClaim.create as any).mockResolvedValue(createdClaim);
      (prisma.expenseClaimEvent.create as any).mockResolvedValue({ id: 'ev-1' });
      (prisma.expenseClaim.findUnique as any).mockResolvedValue(createdClaim);

      const res = await ExpenseClaimService.createClaim(actor, {
        title: 'Client flight',
        originalExpenseDate: '2026-06-15',
        lines: [
          {
            category: 'TRAVEL',
            description: 'Flight ticket',
            expenseDate: '2026-06-15',
            amount: 150,
            expenseLedgerId,
          },
        ],
      });

      expect(res.claimNumber).toBe('EXP-2026-00001');
      expect(seqAttempts).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(prisma.expenseClaim.count).not.toHaveBeenCalled();
    });

    it('QuotationService.createQuotation retries outer $transaction on Prisma P2010(40P01)', async () => {
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(QuotationService, 'getQuotationById').mockResolvedValue({
        id: 'qtn-1',
        quotationNumber: 'QTN-2026-00001',
      } as any);

      let attempts = 0;
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40P01' },
          });
        }
        return {
          formattedNumber: 'QTN-2026-00001',
          sequenceNumber: 1,
          prefix: 'QTN',
          fiscalYear: '2026',
          documentType: 'QUOTATION',
          companyId,
          paddingZeros: 5,
        };
      });

      (prisma.quotation.create as any).mockResolvedValue({
        id: 'qtn-1',
        quotationNumber: 'QTN-2026-00001',
      });
      (prisma.quotationLine.create as any).mockResolvedValue({ id: 'ql-1' });

      const result = await QuotationService.createQuotation(actor, {
        customerName: 'Acme Corp',
        quotationDate: '2026-06-15',
        validUntilDate: '2026-07-15',
        lines: [
          {
            itemDescription: 'Consulting',
            quantity: '1',
            unitPrice: '500.00',
          },
        ],
      });

      expect(result.quotationNumber).toBe('QTN-2026-00001');
      expect(attempts).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('BillingService.createInvoice retries outer $transaction on Prisma P2010(40001)', async () => {
      vi.spyOn(CompanyService, 'isSalesInvoiceEnabled').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(BillingService, 'getInvoiceById').mockResolvedValue({
        id: invoiceId,
        invoiceNumber: 'INV-2026-00001',
      } as any);

      let attempts = 0;
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return {
          formattedNumber: 'INV-2026-00001',
          sequenceNumber: 1,
          prefix: 'INV',
          fiscalYear: '2026',
          documentType: 'INVOICE',
          companyId,
          paddingZeros: 5,
        };
      });

      (prisma.invoice.create as any).mockResolvedValue({
        id: invoiceId,
        invoiceNumber: 'INV-2026-00001',
      });
      (prisma.invoiceLine.create as any).mockResolvedValue({ id: 'il-1' });

      const result = await BillingService.createInvoice(actor, {
        customerName: 'Acme Corp',
        invoiceDate: '2026-06-15',
        dueDate: '2026-07-15',
        lines: [
          {
            itemDescription: 'License',
            quantity: '2',
            unitPrice: '100.00',
          },
        ],
      });

      expect(result.invoiceNumber).toBe('INV-2026-00001');
      expect(attempts).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('JournalService.reverseJournal retries standalone outer $transaction on Prisma P2010(40001)', async () => {
      vi.spyOn(JournalService, 'getJournalById').mockResolvedValue({
        id: reversalJournalId,
        voucherNumber: 'JV-2026-00002',
      } as any);

      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: journalId,
        companyId,
        voucherNumber: 'JV-2026-00001',
        entryDate: new Date('2026-06-10T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Original entry',
        reference: 'REF-1',
        status: 'POSTED',
        totalDebit: new Decimal('500.0000'),
        totalCredit: new Decimal('500.0000'),
        lines: [
          {
            ledgerId: bankLedgerId,
            debit: new Decimal('500.0000'),
            credit: new Decimal('0.0000'),
            description: 'Dr Bank',
          },
          {
            ledgerId: cashLedgerId,
            debit: new Decimal('0.0000'),
            credit: new Decimal('500.0000'),
            description: 'Cr Cash',
          },
        ],
      });

      let attempts = 0;
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return {
          formattedNumber: 'JV-2026-00002',
          sequenceNumber: 2,
          prefix: 'JV',
          fiscalYear: '2026',
          documentType: 'JOURNAL_VOUCHER',
          companyId,
          paddingZeros: 5,
        };
      });

      (prisma.journalEntry.create as any).mockResolvedValue({
        id: reversalJournalId,
        voucherNumber: 'JV-2026-00002',
      });
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 1 });

      const reversed = await JournalService.reverseJournal(actor, journalId, 'Correction');
      expect(reversed.reversal.id).toBe(reversalJournalId);
      expect(attempts).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('ContraService.reverseContraEntry retries outer $transaction on 40P01 deadlock', async () => {
      const originalContra: any = {
        id: journalId,
        companyId,
        voucherNumber: 'CV-2026-0001',
        entryDate: new Date('2026-06-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Cash deposit',
        reference: 'DEP-1',
        status: 'POSTED',
        totalDebit: new Decimal('300.0000'),
        totalCredit: new Decimal('300.0000'),
        createdByUser: { fullName: actor.fullName },
        postedByUser: { fullName: actor.fullName },
        reversedByUser: null,
        createdAt: new Date('2026-06-15T10:00:00.000Z'),
        lines: [
          {
            id: 'l1',
            ledgerId: bankLedgerId,
            lineNumber: 1,
            debit: new Decimal('300.0000'),
            credit: new Decimal('0.0000'),
            description: 'Dr Bank',
            ledger: { code: '1020', name: 'Bank' },
          },
          {
            id: 'l2',
            ledgerId: cashLedgerId,
            lineNumber: 2,
            debit: new Decimal('0.0000'),
            credit: new Decimal('300.0000'),
            description: 'Cr Cash',
            ledger: { code: '1010', name: 'Cash' },
          },
        ],
      };

      const reversalContra: any = {
        ...originalContra,
        id: reversalJournalId,
        voucherNumber: 'CV-2026-0002',
        createdByUser: { fullName: actor.fullName },
        postedByUser: { fullName: actor.fullName },
        reversedByUser: null,
        createdAt: new Date(),
      };

      (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where?.id === reversalJournalId) return reversalContra;
        return originalContra;
      });

      let attempts = 0;
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40P01' },
          });
        }
        return {
          formattedNumber: 'CV-2026-0002',
          sequenceNumber: 2,
          prefix: 'CV',
          fiscalYear: '2026',
          documentType: 'CONTRA_VOUCHER',
          companyId,
          paddingZeros: 4,
        };
      });

      (prisma.journalEntry.create as any).mockResolvedValue(reversalContra);
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 1 });

      const reversed = await ContraService.reverseContraEntry(actor, journalId, 'Reversed deposit');
      expect(reversed.reversal.id).toBe(reversalJournalId);
      expect(attempts).toBe(2);
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    });

    it('ReceiptService.voidReceipt & BillingService.voidInvoice & PayrollService.postPayroll retry outer $transaction on 40001', async () => {
      // 1. ReceiptService.voidReceipt
      let voidReceiptAttempts = 0;
      (prisma.$transaction as any).mockImplementation(async (cb: any) => {
        voidReceiptAttempts++;
        if (voidReceiptAttempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return cb(prisma);
      });
      (prisma.customerReceipt.findUnique as any).mockResolvedValue({
        id: receiptId,
        companyId,
        receiptNumber: 'REC-2026-00001',
        status: 'POSTED',
        journalEntryId: journalId,
        allocations: [],
      });
      vi.spyOn(JournalService, 'reverseJournal').mockResolvedValue({ id: reversalJournalId } as any);
      (prisma.customerReceipt.updateMany as any).mockResolvedValue({ count: 1 });
      vi.spyOn(ReceiptService, 'getReceiptById').mockResolvedValue({
        id: receiptId,
        status: 'VOIDED',
      } as any);

      const voidedRec = await ReceiptService.voidReceipt(actor, receiptId, 'Duplicate receipt');
      expect(voidedRec.status).toBe('VOIDED');
      expect(voidReceiptAttempts).toBe(2);

      // 2. BillingService.voidInvoice
      let voidInvAttempts = 0;
      (prisma.$transaction as any).mockImplementation(async (cb: any) => {
        voidInvAttempts++;
        if (voidInvAttempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return cb(prisma);
      });
      (prisma.invoice.findUnique as any).mockResolvedValue({
        id: invoiceId,
        companyId,
        invoiceNumber: 'INV-2026-00001',
        status: 'ISSUED',
        amountPaid: new Decimal('0.0000'),
        journalEntryId: journalId,
      });
      (prisma.receiptAllocation.count as any).mockResolvedValue(0);
      (prisma.invoice.updateMany as any).mockResolvedValue({ count: 1 });
      vi.spyOn(BillingService, 'getInvoiceById').mockResolvedValue({
        id: invoiceId,
        status: 'VOIDED',
      } as any);

      const voidedInv = await BillingService.voidInvoice(actor, invoiceId, 'Cancelled order');
      expect(voidedInv.status).toBe('VOIDED');
      expect(voidInvAttempts).toBe(2);

      // 3. PayrollService.postPayroll
      const payrollPeriodId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      let payrollAttempts = 0;
      (prisma.$transaction as any).mockImplementation(async (cb: any) => {
        payrollAttempts++;
        if (payrollAttempts === 1) {
          throw Object.assign(new Error('Raw query failed'), {
            code: 'P2010',
            meta: { code: '40001' },
          });
        }
        return cb(prisma);
      });
      const approvedPeriod: any = {
        id: payrollPeriodId,
        companyId,
        name: 'January 2026',
        year: 2026,
        month: 1,
        status: 'ACCOUNTS_APPROVED',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        endDate: new Date('2026-01-31T00:00:00.000Z'),
        hrApprovedByUserId: '11111111-1111-4111-8111-111111111112',
        accountsApprovedByUserId: '11111111-1111-4111-8111-111111111113',
        payslips: [
          {
            id: 'ps-1',
            employeeId,
            grossSalary: new Decimal('5000.0000'),
            deductions: new Decimal('0.0000'),
            netSalary: new Decimal('5000.0000'),
            employee: {
              id: employeeId,
              fullName: 'Alice',
              employeeCode: 'EMP-1',
              department: 'Eng',
              ledgerId: null,
            },
          },
        ],
      };
      (prisma.payrollPeriod.findUnique as any).mockResolvedValue(approvedPeriod);
      vi.spyOn(PayrollService as any, 'assertMonthEndedForPayroll').mockResolvedValue({
        companyTimezone: 'UTC',
        asOfDate: '2026-02-01',
      });
      vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValue({
        expenseLedgerId,
        payableLedgerId: bankLedgerId,
        deductionsLedgerId: null,
      });
      (prisma.accountLedger.findUnique as any).mockResolvedValue({
        id: expenseLedgerId,
        companyId,
        name: 'Salaries & Wages',
        isActive: true,
        paymentClassification: null,
        group: { rootType: 'EXPENSE' },
      });
      (prisma.accountLedger.findMany as any).mockResolvedValue([
        {
          id: expenseLedgerId,
          companyId,
          name: 'Salaries & Wages',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'EXPENSE' },
        },
        {
          id: bankLedgerId,
          companyId,
          name: 'Payroll Payable',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        },
      ]);
      vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: journalId,
        voucherNumber: 'JV-2026-00010',
      } as any);
      (prisma.payrollPeriod.updateMany as any).mockResolvedValue({ count: 1 });
      vi.spyOn(PayrollService, 'getPeriodById').mockResolvedValue({
        id: payrollPeriodId,
        status: 'POSTED',
      } as any);

      const postedPayroll = await PayrollService.postPeriod(actor, payrollPeriodId);
      expect(postedPayroll.status).toBe('POSTED');
      expect(payrollAttempts).toBe(2);
    });
  });

  // =========================================================================
  // MEDIUM-A: Journal & Contra Idempotency Comparison Hardening
  // =========================================================================
  describe('MEDIUM-A: Journal & Contra idempotency payload strictness', () => {
    it('JournalService rejects DRAFT vs POSTED mismatch in both directions', async () => {
      const baseJournal: any = {
        id: journalId,
        companyId,
        voucherNumber: 'JV-2026-00001',
        idempotencyKey: 'jv-status-key',
        entryDate: '2026-06-10',
        fiscalPeriodId: null,
        narration: 'Accrual entry',
        reference: 'ACC-01',
        status: 'DRAFT',
        totalDebit: '500.0000',
        totalCredit: '500.0000',
        lines: [
          { ledgerId: bankLedgerId, debit: '500.0000', credit: '0.0000', description: 'Line A' },
          { ledgerId: cashLedgerId, debit: '0.0000', credit: '500.0000', description: 'Line B' },
        ],
      };

      (prisma.journalEntry.findUnique as any).mockResolvedValue({ id: journalId });

      // Existing DRAFT vs replay autoPost: true -> 409
      vi.spyOn(JournalService, 'getJournalById').mockResolvedValueOnce(baseJournal);
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Accrual entry',
          reference: 'ACC-01',
          idempotencyKey: 'jv-status-key',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '500.0000', credit: '0.0000', description: 'Line A' },
            { ledgerId: cashLedgerId, debit: '0.0000', credit: '500.0000', description: 'Line B' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Existing POSTED vs replay autoPost: false (omitted) -> 409
      vi.spyOn(JournalService, 'getJournalById').mockResolvedValueOnce({
        ...baseJournal,
        status: 'POSTED',
      });
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Accrual entry',
          reference: 'ACC-01',
          idempotencyKey: 'jv-status-key',
          autoPost: false,
          lines: [
            { ledgerId: bankLedgerId, debit: '500.0000', credit: '0.0000', description: 'Line A' },
            { ledgerId: cashLedgerId, debit: '0.0000', credit: '500.0000', description: 'Line B' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    it('JournalService resolves omitted fiscalPeriodId canonically and detects reference/narration/line-description changes while tolerating harmless formatting differences', async () => {
      const existingJournal: any = {
        id: journalId,
        companyId,
        voucherNumber: 'JV-2026-00001',
        idempotencyKey: 'jv-canon-key',
        entryDate: '2026-06-10',
        fiscalPeriodId: periodAId,
        narration: 'Monthly rent',
        reference: 'RENT-06',
        status: 'POSTED',
        totalDebit: '1000.0000',
        totalCredit: '1000.0000',
        lines: [
          { ledgerId: bankLedgerId, debit: '1000.0000', credit: '0.0000', description: 'Bank debit' },
          { ledgerId: cashLedgerId, debit: '0.0000', credit: '1000.0000', description: null },
        ],
      };

      (prisma.journalEntry.findUnique as any).mockResolvedValue({ id: journalId });
      vi.spyOn(JournalService, 'getJournalById').mockResolvedValue(existingJournal);

      // Covering period for 2026-06-10 is periodAId -> omitted fiscalPeriodId matches!
      // Also tests harmless whitespace, empty string vs null description, '1000' vs '1000.0000', reordered lines.
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([{ id: periodAId }]);
      const replayed = await JournalService.createJournal(actor, {
        entryDate: '2026-06-10',
        narration: '  Monthly rent  ',
        reference: '  RENT-06 ',
        idempotencyKey: 'jv-canon-key',
        autoPost: true,
        lines: [
          { ledgerId: cashLedgerId, debit: '0', credit: '1000', description: '   ' },
          { ledgerId: bankLedgerId, debit: '1000.00', credit: '0', description: ' Bank debit ' },
        ],
      });
      expect(replayed.id).toBe(journalId);

      // Omitted fiscalPeriodId now resolves to periodBId (mismatch vs existing periodAId) -> 409
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([{ id: periodBId }]);
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Monthly rent',
          reference: 'RENT-06',
          idempotencyKey: 'jv-canon-key',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1000', credit: '0', description: 'Bank debit' },
            { ledgerId: cashLedgerId, debit: '0', credit: '1000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Restore matching periodAId; verify reference mismatch -> 409
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([{ id: periodAId }]);
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Monthly rent',
          reference: 'RENT-07',
          idempotencyKey: 'jv-canon-key',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1000', credit: '0', description: 'Bank debit' },
            { ledgerId: cashLedgerId, debit: '0', credit: '1000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Narration mismatch -> 409
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Different narration',
          reference: 'RENT-06',
          idempotencyKey: 'jv-canon-key',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1000', credit: '0', description: 'Bank debit' },
            { ledgerId: cashLedgerId, debit: '0', credit: '1000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Line description mismatch -> 409
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Monthly rent',
          reference: 'RENT-06',
          idempotencyKey: 'jv-canon-key',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1000', credit: '0', description: 'Changed desc' },
            { ledgerId: cashLedgerId, debit: '0', credit: '1000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    it('ContraService enforces DRAFT vs POSTED, canonical fiscalPeriodId, reference, and narration on replay (while accepting default generated narration when omitted)', async () => {
      const existingContra: any = {
        id: journalId,
        companyId,
        voucherNumber: 'CV-2026-0001',
        idempotencyKey: 'cv-strict-key',
        entryDate: new Date('2026-06-15T00:00:00.000Z'),
        fiscalPeriodId: periodAId,
        narration: 'Internal Contra Transfer (CASH TO BANK): Cash on Hand to Operating Bank',
        reference: 'DEP-001',
        status: 'POSTED',
        totalDebit: '500.0000',
        totalCredit: '500.0000',
        createdByUser: { fullName: actor.fullName },
        postedByUser: { fullName: actor.fullName },
        reversedByUser: null,
        createdAt: new Date('2026-06-15T10:00:00.000Z'),
        lines: [
          {
            id: 'l1',
            ledgerId: bankLedgerId,
            lineNumber: 1,
            debit: '500.0000',
            credit: '0.0000',
            ledger: { code: '1020', name: 'Operating Bank' },
          },
          {
            id: 'l2',
            ledgerId: cashLedgerId,
            lineNumber: 2,
            debit: '0.0000',
            credit: '500.0000',
            ledger: { code: '1010', name: 'Cash on Hand' },
          },
        ],
      };

      (prisma.journalEntry.findUnique as any).mockResolvedValue(existingContra);
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([{ id: periodAId }]);

      // 1. Identical replay with omitted narration (matches auto-generated default) & omitted fiscalPeriodId -> succeeds
      const replayed = await ContraService.createContraEntry(actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: cashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '500',
        reference: '  DEP-001  ',
        autoPost: true,
        idempotencyKey: 'cv-strict-key',
      });
      expect(replayed.id).toBe(journalId);

      // 2. DRAFT replay (autoPost: false) against existing POSTED contra -> 409
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500',
          reference: 'DEP-001',
          autoPost: false,
          idempotencyKey: 'cv-strict-key',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // 3. Different reference -> 409
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500',
          reference: 'DEP-999',
          autoPost: true,
          idempotencyKey: 'cv-strict-key',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // 4. Explicit narration differing from existing -> 409
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500',
          reference: 'DEP-001',
          narration: 'Custom memo',
          autoPost: true,
          idempotencyKey: 'cv-strict-key',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // 5. Different fiscal period -> 409
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([{ id: periodBId }]);
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500',
          reference: 'DEP-001',
          autoPost: true,
          idempotencyKey: 'cv-strict-key',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });
  });

  // =========================================================================
  // MEDIUM-B: ContraService txClient Idempotency Parity with JournalService
  // =========================================================================
  describe('MEDIUM-B: ContraService.createContraEntry txClient idempotency guard', () => {
    it('throws 409 IDEMPOTENCY_JOURNAL_EXISTS when an existing contra is found inside a caller-managed txClient', async () => {
      const callerTx: any = {
        journalEntry: {
          findUnique: vi.fn().mockResolvedValue({
            id: journalId,
            companyId,
            voucherNumber: 'CV-2026-0001',
            idempotencyKey: 'cv-tx-key',
          }),
          create: vi.fn(),
        },
      };

      await expect(
        ContraService.createContraEntry(
          actor,
          {
            entryDate: '2026-06-15',
            sourceLedgerId: cashLedgerId,
            destinationLedgerId: bankLedgerId,
            amount: '500.0000',
            autoPost: true,
            idempotencyKey: 'cv-tx-key',
          },
          'corr-tx-1',
          callerTx
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_JOURNAL_EXISTS',
      });

      expect(callerTx.journalEntry.create).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // MEDIUM-C: DocumentSequenceService Fiscal Year Start Month Lookup Failure
  // =========================================================================
  describe('MEDIUM-C: DocumentSequenceService fiscalYearStartMonth lookup handling', () => {
    const mockUpsertReturningFy = (txObj: any) => {
      txObj.$queryRaw = vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...values: any[]) => {
        // values order: companyId, documentType, prefix, fiscalYear, paddingZeros
        const fy = String(values[3]);
        return [
          {
            id: 'seq-1',
            companyId,
            documentType: 'INVOICE',
            prefix: 'INV',
            fiscalYear: fy,
            lastNumber: 1,
            paddingZeros: 5,
          },
        ];
      });
    };

    it('uses company fiscalYearStartMonth (e.g. April=4: March -> prev FY, April -> current FY) and defaults to 1 only when unconfigured (null)', async () => {
      // April-March company: March 2026 -> FY 2025; April 2026 -> FY 2026
      const aprilTx: any = {
        company: { findUnique: vi.fn().mockResolvedValue({ fiscalYearStartMonth: 4 }) },
      };
      mockUpsertReturningFy(aprilTx);

      const marchRes = await DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
        tx: aprilTx,
        date: '2026-03-25',
      });
      expect(marchRes.fiscalYear).toBe('2025');
      expect(marchRes.formattedNumber).toBe('INV-2025-00001');

      const aprilRes = await DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
        tx: aprilTx,
        date: '2026-04-01',
      });
      expect(aprilRes.fiscalYear).toBe('2026');
      expect(aprilRes.formattedNumber).toBe('INV-2026-00001');

      // Legitimately unconfigured fiscalYearStartMonth (null) -> defaults to January (month 1)
      const unconfiguredTx: any = {
        company: { findUnique: vi.fn().mockResolvedValue({ fiscalYearStartMonth: null }) },
      };
      mockUpsertReturningFy(unconfiguredTx);

      const janDefaultRes = await DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
        tx: unconfiguredTx,
        date: '2026-02-15',
      });
      expect(janDefaultRes.fiscalYear).toBe('2026');
    });

    it('does NOT silently fall back to January on DB lookup failure in caller-tx or standalone mode; throws FISCAL_YEAR_LOOKUP_FAILED and never allocates a sequence', async () => {
      // Caller-managed tx failure (non-retryable DB error)
      const failingTx: any = {
        company: {
          findUnique: vi.fn().mockRejectedValue(new Error('connection terminated unexpectedly')),
        },
        $queryRaw: vi.fn(),
        $executeRawUnsafe: vi.fn(),
      };

      await expect(
        DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
          tx: failingTx,
          date: '2026-03-15',
        })
      ).rejects.toMatchObject({
        statusCode: 500,
        code: 'FISCAL_YEAR_LOOKUP_FAILED',
      });
      expect(failingTx.$queryRaw).not.toHaveBeenCalled();

      // Standalone failure (non-retryable DB error)
      (prisma.company.findUnique as any).mockRejectedValueOnce(new Error('permission denied for table Company'));
      await expect(
        DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
          date: '2026-03-15',
        })
      ).rejects.toMatchObject({
        statusCode: 500,
        code: 'FISCAL_YEAR_LOOKUP_FAILED',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('propagates retryable PostgreSQL 40001 / P2010(40001) lookup errors directly so outer transaction retry can recover', async () => {
      const serializationTx: any = {
        company: {
          findUnique: vi.fn().mockRejectedValue(
            Object.assign(new Error('Raw query failed'), {
              code: 'P2010',
              meta: { code: '40001' },
            })
          ),
        },
        $queryRaw: vi.fn(),
      };

      await expect(
        DocumentSequenceService.allocateNextNumber(companyId, 'INVOICE', {
          tx: serializationTx,
          date: '2026-03-15',
        })
      ).rejects.toMatchObject({
        code: 'P2010',
        meta: { code: '40001' },
      });
      expect(serializationTx.$queryRaw).not.toHaveBeenCalled();
    });
  });
});
