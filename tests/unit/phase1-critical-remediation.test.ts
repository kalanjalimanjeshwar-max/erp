import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '../../src/server/db/client.js';
import {
  isCanonicalUuid,
  lockAccountingRowForUpdate,
  runWithPgTransactionRetry,
} from '../../src/server/db/tx-safety.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DOCUMENT_BRANDING_SNAPSHOT_PREFIX } from '../../src/shared/branding.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: { findUnique: vi.fn() },
    companySetting: { findUnique: vi.fn(), upsert: vi.fn() },
    rolePermission: { findUnique: vi.fn() },
    companyBankAccount: { findMany: vi.fn() },
    customer: { findUnique: vi.fn(), findMany: vi.fn() },
    accountLedger: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    fiscalPeriod: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    invoice: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    journalEntry: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    customerReceipt: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    receiptAllocation: { create: vi.fn(), count: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Critical Defect Remediation (CRITICAL-1..3, HIGH-1..2)', () => {
  const companyId = '11111111-1111-1111-1111-111111111111'; // non-RFC4122 deterministic PG UUID!
  const customerId = '22222222-2222-2222-2222-222222222222';
  const bankLedgerId = '33333333-3333-3333-3333-333333333333';
  const cashLedgerId = '44444444-4444-4444-4444-444444444444';
  const arLedgerId = '55555555-5555-5555-5555-555555555555';
  const invoiceId = '0194f3a2-7c9d-7b31-8a10-2c4e6f8a0b12'; // UUIDv7!
  const journalId = '00000000-0000-0000-0000-000000000001'; // deterministic low UUID!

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
    (prisma.$queryRaw as any).mockResolvedValue([]);
    (prisma.$executeRawUnsafe as any).mockResolvedValue(0);
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-1' });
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
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // CRITICAL-1: CompanySetting.key VARCHAR(128) & SAVEPOINT-isolated snapshot
  // =========================================================================
  describe('CRITICAL-1: BrandingAssetService.captureDocumentSnapshot & CompanySetting.key width', () => {
    it('widens CompanySetting.key to VARCHAR(128) in prisma/schema.prisma so RECEIPT/INVOICE/QUOTATION snapshot keys fit cleanly', () => {
      const schemaPath = path.resolve(import.meta.dirname, '../../prisma/schema.prisma');
      const schemaContent = fs.readFileSync(schemaPath, 'utf-8');
      const companySettingBlock = schemaContent.match(/model CompanySetting \{[\s\S]*?\}/);
      expect(companySettingBlock).not.toBeNull();
      expect(companySettingBlock![0]).toMatch(/key\s+String\s+@db\.VarChar\(128\)/);

      const receiptKey = `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}RECEIPT:${invoiceId}`;
      const invoiceKey = `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}INVOICE:${invoiceId}`;
      const quotationKey = `${DOCUMENT_BRANDING_SNAPSHOT_PREFIX}QUOTATION:${invoiceId}`;

      expect(receiptKey.length).toBe(66);
      expect(invoiceKey.length).toBe(66);
      expect(quotationKey.length).toBe(68);
      expect(quotationKey.length).toBeLessThanOrEqual(128);
    });

    it('isolates captureDocumentSnapshot in a PostgreSQL SAVEPOINT when tx is supplied and rolls back cleanly without aborting outer tx', async () => {
      const sqlStatements: string[] = [];
      const mockTx: any = {
        $executeRawUnsafe: vi.fn(async (sql: string) => {
          sqlStatements.push(sql);
        }),
        company: {
          findUnique: vi.fn().mockResolvedValue({
            id: companyId,
            name: 'CoreERP Inc',
            defaultDocumentLanguage: 'en',
          }),
        },
        companySetting: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockRejectedValue(
            Object.assign(new Error('value too long for type character varying(64)'), {
              code: '22001',
            })
          ),
        },
      };

      const res = await BrandingAssetService.captureDocumentSnapshot(
        companyId,
        'RECEIPT',
        invoiceId,
        mockTx
      );

      expect(res).toBeNull();
      expect(sqlStatements).toEqual([
        'SAVEPOINT coreerp_branding_snapshot',
        'ROLLBACK TO SAVEPOINT coreerp_branding_snapshot',
        'RELEASE SAVEPOINT coreerp_branding_snapshot',
      ]);
    });

    it('rethrows DB errors when tx lacks savepoint recovery instead of silently continuing on an aborted transaction', async () => {
      const mockTxWithoutSavepoint: any = {
        company: {
          findUnique: vi.fn().mockResolvedValue({
            id: companyId,
            name: 'CoreERP Inc',
            defaultDocumentLanguage: 'en',
          }),
        },
        companySetting: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn().mockRejectedValue(
            Object.assign(new Error('simulated DB write error'), { code: '22001' })
          ),
        },
      };

      await expect(
        BrandingAssetService.captureDocumentSnapshot(
          companyId,
          'RECEIPT',
          invoiceId,
          mockTxWithoutSavepoint
        )
      ).rejects.toMatchObject({ code: '22001' });
    });

    it('skips cleanly before touching SQL when snapshot key exceeds 128 characters', async () => {
      const mockTx: any = {
        $executeRawUnsafe: vi.fn(),
        companySetting: { findUnique: vi.fn(), upsert: vi.fn() },
      };
      const hugeId = 'x'.repeat(120);
      const res = await BrandingAssetService.captureDocumentSnapshot(
        companyId,
        'RECEIPT',
        hugeId,
        mockTx
      );
      expect(res).toBeNull();
      expect(mockTx.$executeRawUnsafe).not.toHaveBeenCalled();
      expect(mockTx.companySetting.findUnique).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // CRITICAL-2: Concurrent Duplicate Receipt & Double-Allocation Race
  // =========================================================================
  describe('CRITICAL-2: Concurrent Duplicate Receipt & Double-Allocation Protection', () => {
    it('JournalService.createJournal rejects an existing committed journal inside a caller txClient with IDEMPOTENCY_JOURNAL_EXISTS instead of silently returning it', async () => {
      const callerTx: any = {
        journalEntry: {
          findUnique: vi.fn().mockResolvedValue({
            id: journalId,
            companyId,
            idempotencyKey: 'RECEIPT:dup-key-1',
          }),
          create: vi.fn(),
        },
      };

      await expect(
        JournalService.createJournal(
          actor,
          {
            entryDate: '2026-06-05',
            narration: 'Duplicate receipt journal',
            idempotencyKey: 'RECEIPT:dup-key-1',
            autoPost: true,
            lines: [
              { ledgerId: bankLedgerId, debit: '400.0000', credit: '0.0000' },
              { ledgerId: arLedgerId, debit: '0.0000', credit: '400.0000' },
            ],
          },
          'corr-1',
          callerTx
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_JOURNAL_EXISTS',
      });

      expect(callerTx.journalEntry.create).not.toHaveBeenCalled();
    });

    it('prevents duplicate CustomerReceipt and double invoice allocation when Tx2 wakes up after Tx1 commits under READ COMMITTED', async () => {
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null as any);
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'REC-2026-00002',
        sequenceNumber: 2,
        prefix: 'REC',
        fiscalYear: '2026',
        documentType: 'RECEIPT',
        companyId,
        paddingZeros: 5,
      });

      const committedReceiptId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const committedReceipt = {
        id: committedReceiptId,
        companyId,
        receiptNumber: 'REC-2026-00001',
        receiptDate: new Date('2026-06-05T00:00:00.000Z'),
        customerId,
        customer: { name: 'Acme Corp' },
        company: { currency: 'USD' },
        amount: new Decimal('400.0000'),
        allocatedTotal: new Decimal('400.0000'),
        unallocatedAmount: new Decimal('0.0000'),
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-01',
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
        allocations: [
          {
            id: 'alloc-1',
            receiptId: committedReceiptId,
            invoiceId,
            allocatedAmount: new Decimal('400.0000'),
            invoice: { invoiceNumber: 'INV-2026-00001', total: new Decimal('1000.0000') },
          },
        ],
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
      // Invoice balance after Tx1 committed 400 out of 1000 -> 600 still available!
      (prisma.invoice.findUnique as any).mockResolvedValue({
        id: invoiceId,
        companyId,
        customerId,
        invoiceNumber: 'INV-2026-00001',
        currency: 'USD',
        status: 'PARTIALLY_PAID',
        amountPaid: new Decimal('400.0000'),
        balanceDue: new Decimal('600.0000'),
      });

      // Simulate READ COMMITTED timeline for Tx2:
      // 1st findUnique (initial check before Invoice FOR UPDATE): null (Tx1 uncommitted)
      // 2nd findUnique (post-lock idempotency re-check after Invoice FOR UPDATE woke up): sees Tx1's J1!
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:same-key' });

      (prisma.customerReceipt.findFirst as any).mockResolvedValue(committedReceipt);
      (prisma.customerReceipt.findUnique as any).mockResolvedValue(committedReceipt);

      // 1. Identical payload on Tx2 -> post-lock re-check returns R1 immediately, ZERO sequence / receipt / allocation!
      const replayed = await ReceiptService.createReceipt(actor, {
        receiptDate: '2026-06-05',
        customerId,
        amount: '400.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: 'WIRE-01',
        receivingLedgerId: bankLedgerId,
        idempotencyKey: 'same-key',
        allocations: [{ invoiceId, amount: '400.0000' }],
      });

      expect(replayed.id).toBe(committedReceiptId);
      expect(DocumentSequenceService.allocateNextNumber).not.toHaveBeenCalled();
      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
      expect(prisma.receiptAllocation.create).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();

      // 2. Different financial payload (amount 500 vs committed 400) on Tx2 -> 409 IDEMPOTENCY_KEY_CONFLICT!
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId, companyId, idempotencyKey: 'RECEIPT:same-key' });

      await expect(
        ReceiptService.createReceipt(actor, {
          receiptDate: '2026-06-05',
          customerId,
          amount: '500.0000',
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: bankLedgerId,
          idempotencyKey: 'same-key',
          allocations: [{ invoiceId, amount: '500.0000' }],
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });

      expect(prisma.customerReceipt.create).not.toHaveBeenCalled();
      expect(prisma.receiptAllocation.create).not.toHaveBeenCalled();
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // CRITICAL-3: Outer Transaction Retry Boundary
  // =========================================================================
  describe('CRITICAL-3: Outer PostgreSQL Transaction Retry Helper', () => {
    it('retries outer transaction on 40001 / 40P01 / P2034 and does not retry HTTP 400 domain errors', async () => {
      let attempts = 0;
      const value = await runWithPgTransactionRetry(
        async () => {
          attempts++;
          if (attempts === 1) {
            throw Object.assign(new Error('could not serialize access'), { code: '40001' });
          }
          if (attempts === 2) {
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
          return 'ok';
        },
        { maxRetries: 3, baseDelayMs: 1 }
      );
      expect(value).toBe('ok');
      expect(attempts).toBe(3);

      let domainAttempts = 0;
      await expect(
        runWithPgTransactionRetry(
          async () => {
            domainAttempts++;
            throw Object.assign(new Error('Validation failed'), { statusCode: 400 });
          },
          { maxRetries: 3, baseDelayMs: 1 }
        )
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(domainAttempts).toBe(1);
    });
  });

  // =========================================================================
  // HIGH-1: Journal & Contra Idempotency Payload Verification + Contra P2002
  // =========================================================================
  describe('HIGH-1: Journal & Contra Idempotency Payload Verification & Concurrent Contra Recovery', () => {
    it('JournalService.createJournal returns existing journal on identical replay and rejects mutated payload with 409 IDEMPOTENCY_KEY_CONFLICT (both in-tx and P2002)', async () => {
      const existingJournalItem: any = {
        id: journalId,
        companyId,
        voucherNumber: 'JV-2026-00001',
        idempotencyKey: 'jv-key-1',
        entryDate: '2026-06-10',
        fiscalPeriodId: null,
        narration: 'Rent payment',
        reference: 'RENT-06',
        status: 'POSTED',
        totalDebit: '1000.0000',
        totalCredit: '1000.0000',
        lines: [
          { ledgerId: bankLedgerId, debit: '1000.0000', credit: '0.0000' },
          { ledgerId: cashLedgerId, debit: '0.0000', credit: '1000.0000' },
        ],
      };

      vi.spyOn(JournalService, 'getJournalById').mockResolvedValue(existingJournalItem);
      (prisma.journalEntry.findUnique as any).mockResolvedValue({ id: journalId });

      // 1. Identical financial payload -> returns existing cleanly
      const replayed = await JournalService.createJournal(actor, {
        entryDate: '2026-06-10',
        narration: 'Rent payment',
        reference: 'RENT-06',
        idempotencyKey: 'jv-key-1',
        autoPost: true,
        lines: [
          { ledgerId: bankLedgerId, debit: '1000.0000', credit: '0.0000' },
          { ledgerId: cashLedgerId, debit: '0.0000', credit: '1000.0000' },
        ],
      });
      expect(replayed.id).toBe(journalId);

      // 2. Changed amount -> 409 IDEMPOTENCY_KEY_CONFLICT
      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-10',
          narration: 'Rent payment',
          reference: 'RENT-06',
          idempotencyKey: 'jv-key-1',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1500.0000', credit: '0.0000' },
            { ledgerId: cashLedgerId, debit: '0.0000', credit: '1500.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // 3. Concurrent P2002 race with changed date -> 409 IDEMPOTENCY_KEY_CONFLICT
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: journalId });
      (prisma.accountLedger.findMany as any).mockResolvedValue([
        { id: bankLedgerId, companyId, name: 'Bank', isActive: true },
        { id: cashLedgerId, companyId, name: 'Cash', isActive: true },
      ]);
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'JV-2026-00002',
        sequenceNumber: 2,
        prefix: 'JV',
        fiscalYear: '2026',
        documentType: 'JOURNAL_VOUCHER',
        companyId,
        paddingZeros: 5,
      });
      (prisma.journalEntry.create as any).mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      await expect(
        JournalService.createJournal(actor, {
          entryDate: '2026-06-11', // different date!
          narration: 'Rent payment',
          idempotencyKey: 'jv-key-1',
          autoPost: true,
          lines: [
            { ledgerId: bankLedgerId, debit: '1000.0000', credit: '0.0000' },
            { ledgerId: cashLedgerId, debit: '0.0000', credit: '1000.0000' },
          ],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });

    it('ContraService.createContraEntry verifies idempotency payload inside $transaction and recovers cleanly from concurrent P2002', async () => {
      const existingContra: any = {
        id: journalId,
        companyId,
        voucherNumber: 'CV-2026-0001',
        idempotencyKey: 'cv-key-1',
        entryDate: new Date('2026-06-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Cash deposit',
        reference: null,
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

      // 1. In-tx mismatch (different amount 750 vs 500) -> 409 IDEMPOTENCY_KEY_CONFLICT
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(existingContra);
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '750.0000',
          idempotencyKey: 'cv-key-1',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
      // Must have run inside $transaction!
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);

      // 2. Concurrent P2002 race with identical payload -> recovers cleanly!
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingContra);
      (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where.id === cashLedgerId) {
          return {
            id: cashLedgerId,
            companyId,
            name: 'Cash on Hand',
            isActive: true,
            group: { name: 'Cash & Bank', rootType: 'ASSET' },
          };
        }
        if (where.id === bankLedgerId) {
          return {
            id: bankLedgerId,
            companyId,
            name: 'Operating Bank',
            isActive: true,
            group: { name: 'Cash & Bank', rootType: 'ASSET' },
          };
        }
        return null;
      });
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'CV-2026-0002',
        sequenceNumber: 2,
        prefix: 'CV',
        fiscalYear: '2026',
        documentType: 'CONTRA_VOUCHER',
        companyId,
        paddingZeros: 4,
      });
      (prisma.journalEntry.create as any).mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      const recovered = await ContraService.createContraEntry(actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: cashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '500.0000',
        narration: 'Cash deposit',
        autoPost: true,
        idempotencyKey: 'cv-key-1',
      });
      expect(recovered.id).toBe(journalId);
      expect(recovered.voucherNumber).toBe('CV-2026-0001');

      // 3. Concurrent P2002 race where existing key belonged to a non-contra JV -> 409 IDEMPOTENCY_KEY_CONFLICT!
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...existingContra, voucherNumber: 'JV-2026-0001' });
      (prisma.journalEntry.create as any).mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      );

      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: cashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500.0000',
          narration: 'Cash deposit',
          autoPost: true,
          idempotencyKey: 'cv-key-1',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });
  });

  // =========================================================================
  // HIGH-2: Canonical PostgreSQL UUID Validation & Fail-Closed Row Locking
  // =========================================================================
  describe('HIGH-2: Canonical PostgreSQL UUID Validation & Fail-Closed Row Locking', () => {
    it('accepts all valid PostgreSQL UUIDs (v4, v7, nil, seeded deterministic) and rejects malformed IDs', () => {
      expect(isCanonicalUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true); // v4
      expect(isCanonicalUuid('0194f3a2-7c9d-7b31-8a10-2c4e6f8a0b12')).toBe(true); // v7
      expect(isCanonicalUuid('00000000-0000-0000-0000-000000000000')).toBe(true); // nil
      expect(isCanonicalUuid('11111111-1111-1111-1111-111111111111')).toBe(true); // deterministic seeded
      expect(isCanonicalUuid('ABCDEF01-2345-6789-ABCD-EF0123456789')).toBe(true); // uppercase hex

      expect(isCanonicalUuid('not-a-uuid')).toBe(false);
      expect(isCanonicalUuid('11111111-1111-1111-1111-11111111111g')).toBe(false);
      expect(isCanonicalUuid('')).toBe(false);
      expect(JournalService.isValidUuid('0194f3a2-7c9d-7b31-8a10-2c4e6f8a0b12')).toBe(true);
      expect(JournalService.isValidUuid('11111111-1111-1111-1111-111111111111')).toBe(true);
    });

    it('fails closed with HTTP 400 INVALID_UUID instead of silently skipping FOR UPDATE when $queryRaw is present', async () => {
      const mockTx = { $queryRaw: vi.fn().mockResolvedValue([]) };

      // Valid non-RFC4122 seeded + v7 UUIDs MUST execute FOR UPDATE
      await lockAccountingRowForUpdate(mockTx, 'Invoice', companyId, invoiceId);
      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);

      // Invalid UUID MUST fail closed with 400 INVALID_UUID (never silently skip lock!)
      await expect(
        lockAccountingRowForUpdate(mockTx, 'JournalEntry', companyId, 'non-uuid-id')
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_UUID',
      });

      await expect(
        BillingService.voidInvoice(actor, 'malformed-invoice-id', 'test reason')
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_UUID',
      });

      await expect(
        ReceiptService.voidReceipt(actor, 'malformed-receipt-id', 'test reason')
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_UUID',
      });
    });

    it('DocumentSequenceService accepts seeded/v7/nil PostgreSQL UUIDs for companyId', async () => {
      const mockTx: any = {
        $queryRaw: vi.fn().mockResolvedValue([
          {
            id: 'seq-1',
            companyId,
            documentType: 'RECEIPT',
            prefix: 'REC',
            fiscalYear: '2026',
            lastNumber: 1,
            paddingZeros: 5,
          },
        ]),
      };

      const res = await DocumentSequenceService.allocateNextNumber(companyId, 'RECEIPT', {
        tx: mockTx,
        fiscalYear: '2026',
      });
      expect(res.formattedNumber).toBe('REC-2026-00001');
    });
  });
});
