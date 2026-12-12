import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { QuotationService } from '../../src/server/services/quotation.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser, CompanyBrandingAssetItem } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: { findUnique: vi.fn(), update: vi.fn() },
    companySetting: { findUnique: vi.fn(), upsert: vi.fn() },
    rolePermission: { findUnique: vi.fn() },
    companyBankAccount: { findMany: vi.fn() },
    customer: { findUnique: vi.fn(), findMany: vi.fn() },
    accountLedger: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    fiscalPeriod: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    invoice: { findUnique: vi.fn(), update: vi.fn() },
    journalEntry: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    customerReceipt: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    receiptAllocation: { create: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRawUnsafe: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Phase 1 Final Remediation (MEDIUM-1, MEDIUM-2, LOW-1, LOW-2, LOW-3, LOW-4)', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const customerId = '22222222-2222-4222-8222-222222222222';
  const ambiguousCashLedgerId = '33333333-3333-4333-8333-333333333331';
  const bankLedgerId = '33333333-3333-4333-8333-333333333332';
  const arLedgerId = '44444444-4444-4444-8444-444444444444';
  const journalId = '55555555-5555-4555-8555-555555555551';
  const reversalJournalId = '55555555-5555-4555-8555-555555555552';
  const receiptId = '66666666-6666-4666-8666-666666666661';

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
    (prisma.$transaction as any).mockImplementation(async (cb: any) =>
      typeof cb === 'function' ? cb(prisma) : cb
    );
    (prisma.company.findUnique as any).mockResolvedValue({
      id: companyId,
      fiscalYearStartMonth: 1,
      timezone: 'UTC',
      currency: 'USD',
    });
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'audit-1' });
    (prisma.companySetting.findUnique as any).mockResolvedValue(null);
    (prisma.companySetting.upsert as any).mockResolvedValue({});
    (prisma.rolePermission.findUnique as any).mockResolvedValue(null);
    (prisma.customer.findMany as any).mockResolvedValue([]);
    (prisma.customerReceipt.findFirst as any).mockResolvedValue(null);
    (prisma.companyBankAccount.findMany as any).mockImplementation(async ({ where }: any) => {
      if (where?.companyId !== companyId) return [];
      return [
        {
          id: 'cba-bank-1',
          ledgerId: bankLedgerId,
          bankName: 'Main Operating Bank',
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
  // MEDIUM-1: Contra Idempotency Replay Classification via ledger.group.name
  // =========================================================================
  describe('MEDIUM-1: Contra idempotency replay classification with group.name', () => {
    const ambiguousCashLedger = {
      id: ambiguousCashLedgerId,
      companyId,
      code: '1011',
      name: 'Head Office Counter', // No cash keywords in ledger name alone!
      isActive: true,
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    };

    const operatingBankLedger = {
      id: bankLedgerId,
      companyId,
      code: '1020',
      name: 'Main Operating Account',
      isActive: true,
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    };

    const existingContraRow = {
      id: journalId,
      companyId,
      voucherNumber: 'CV-2026-0001',
      idempotencyKey: 'contra-group-cash-key',
      entryDate: new Date('2026-06-15T00:00:00.000Z'),
      fiscalPeriodId: null,
      // Generated during creation using classifyAccountType('Head Office Counter', 'Cash in Hand') -> CASH
      narration: 'Internal Contra Transfer (CASH TO BANK): Head Office Counter to Main Operating Account',
      reference: null,
      status: 'POSTED',
      totalDebit: new Decimal('500.0000'),
      totalCredit: new Decimal('500.0000'),
      postedAt: new Date('2026-06-15T10:00:00.000Z'),
      postedByUser: { fullName: 'Financial Controller' },
      reversedAt: null,
      reversedByUser: null,
      reversalOfId: null,
      createdByUser: { fullName: 'Financial Controller' },
      createdAt: new Date('2026-06-15T10:00:00.000Z'),
      lines: [
        {
          id: 'line-dest',
          ledgerId: bankLedgerId,
          lineNumber: 1,
          debit: new Decimal('500.0000'),
          credit: new Decimal('0.0000'),
          description: 'Contra Transfer To: Main Operating Account',
          ledger: {
            code: '1020',
            name: 'Main Operating Account',
            group: { name: 'Bank Accounts' },
          },
        },
        {
          id: 'line-src',
          ledgerId: ambiguousCashLedgerId,
          lineNumber: 2,
          debit: new Decimal('0.0000'),
          credit: new Decimal('500.0000'),
          description: 'Contra Transfer From: Head Office Counter',
          ledger: {
            code: '1011',
            name: 'Head Office Counter',
            group: { name: 'Cash in Hand' },
          },
        },
      ],
    };

    it('replays identical omitted-narration Contra request cleanly when CASH classification depends on ledger.group.name (in-tx and P2002 recovery)', async () => {
      // Sanity-check that name alone classifies as OTHER_ASSET (never defaults to BANK) while name+group classifies as CASH
      expect(ContraService.classifyAccountType('Head Office Counter')).toBe('OTHER_ASSET');
      expect(ContraService.classifyAccountType('Head Office Counter', 'Cash in Hand')).toBe('CASH');

      // 1. In-transaction replay path
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(existingContraRow);

      const replayedInTx = await ContraService.createContraEntry(actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '500.0000',
        idempotencyKey: 'contra-group-cash-key',
        autoPost: true,
      });

      expect(replayedInTx.id).toBe(journalId);
      expect(replayedInTx.contraType).toBe('CASH_TO_BANK');

      // Confirm query requested ledger.group.name
      expect(prisma.journalEntry.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            lines: expect.objectContaining({
              include: {
                ledger: {
                  select: {
                    code: true,
                    name: true,
                    group: { select: { name: true } },
                  },
                },
              },
            }),
          }),
        })
      );

      // 2. Concurrent P2002 unique-violation recovery path
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValueOnce({
        formattedNumber: 'CV-2026-0002',
        sequenceNumber: 2,
        prefix: 'CV',
        fiscalYear: '2026',
        documentType: 'CONTRA_VOUCHER',
        companyId,
        paddingZeros: 4,
      });
      (prisma.journalEntry.findUnique as any)
        .mockResolvedValueOnce(null) // initial in-tx lookup sees nothing
        .mockResolvedValueOnce(existingContraRow); // P2002 recovery lookup finds committed row
      (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where.id === ambiguousCashLedgerId) return ambiguousCashLedger;
        if (where.id === bankLedgerId) return operatingBankLedger;
        return null;
      });
      (prisma.journalEntry.create as any).mockRejectedValueOnce({ code: 'P2002' });

      const replayedAfterP2002 = await ContraService.createContraEntry(actor, {
        entryDate: '2026-06-15',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '500.0000',
        idempotencyKey: 'contra-group-cash-key',
        autoPost: true,
      });

      expect(replayedAfterP2002.id).toBe(journalId);
      expect(replayedAfterP2002.contraType).toBe('CASH_TO_BANK');
    });

    it('still rejects genuinely different payloads (mutated amount, direction, or explicit narration) with 409 IDEMPOTENCY_KEY_CONFLICT', async () => {
      // Mutated amount
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(existingContraRow);
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: ambiguousCashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '750.0000',
          idempotencyKey: 'contra-group-cash-key',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Swapped source/destination direction
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(existingContraRow);
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: bankLedgerId,
          destinationLedgerId: ambiguousCashLedgerId,
          amount: '500.0000',
          idempotencyKey: 'contra-group-cash-key',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Explicit different narration
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(existingContraRow);
      await expect(
        ContraService.createContraEntry(actor, {
          entryDate: '2026-06-15',
          sourceLedgerId: ambiguousCashLedgerId,
          destinationLedgerId: bankLedgerId,
          amount: '500.0000',
          narration: 'Custom different narration',
          idempotencyKey: 'contra-group-cash-key',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });
  });

  // =========================================================================
  // MEDIUM-2: Company Fiscal Year for Journal & Contra Voucher Numbers
  // =========================================================================
  describe('MEDIUM-2: Journal & Contra voucher numbering respects company fiscalYearStartMonth', () => {
    const setupSequenceQueryMock = () => {
      const capturedYears: Array<{ docType: string; prefix: string; fiscalYear: string }> = [];
      (prisma.$queryRaw as any).mockImplementation(async (strings: TemplateStringsArray, ...values: any[]) => {
        const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (sql.includes('DocumentNumberSequence')) {
          // Positional params in DocumentSequenceService INSERT: companyId, documentType, prefix, fiscalYear, paddingZeros
          const docType = String(values[1] ?? '');
          const prefix = String(values[2] ?? '');
          const fiscalYear = String(values[3] ?? '');
          const padding = Number(values[4] ?? 5);
          capturedYears.push({ docType, prefix, fiscalYear });
          return [
            {
              id: 'seq-row-1',
              companyId,
              documentType: docType,
              lastNumber: 1,
              prefix,
              paddingZeros: padding,
              fiscalYear,
            },
          ];
        }
        return [];
      });
      return capturedYears;
    };

    const setupLedgerMocks = () => {
      const cashLedger = {
        id: ambiguousCashLedgerId,
        companyId,
        code: '1010',
        name: 'Cash On Hand',
        isActive: true,
        group: { id: 'grp-1', name: 'Cash Accounts', rootType: 'ASSET' },
      };
      const bankLedger = {
        id: bankLedgerId,
        companyId,
        code: '1020',
        name: 'Operating Bank',
        isActive: true,
        group: { id: 'grp-2', name: 'Bank Accounts', rootType: 'ASSET' },
      };

      (prisma.accountLedger.findMany as any).mockResolvedValue([cashLedger, bankLedger]);
      (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where.id === ambiguousCashLedgerId) return cashLedger;
        if (where.id === bankLedgerId) return bankLedger;
        return null;
      });
    };

    const mockJournalCreateEcho = () => {
      let lastCreated: any = null;
      (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => {
        lastCreated = {
          id: journalId,
          companyId: data.companyId,
          voucherNumber: data.voucherNumber,
          idempotencyKey: data.idempotencyKey ?? null,
          entryDate: data.entryDate,
          fiscalPeriodId: data.fiscalPeriodId ?? null,
          narration: data.narration,
          reference: data.reference ?? null,
          status: data.status,
          totalDebit: new Decimal(data.totalDebit),
          totalCredit: new Decimal(data.totalCredit),
          postedAt: data.postedAt ?? null,
          postedByUser: { fullName: 'Financial Controller' },
          reversedAt: null,
          reversedByUser: null,
          reversalOfId: data.reversalOfId ?? null,
          createdByUser: { fullName: 'Financial Controller' },
          createdAt: new Date('2026-03-15T00:00:00.000Z'),
          lines: (data.lines?.create || []).map((l: any, idx: number) => ({
            id: `ln-${idx + 1}`,
            ledgerId: l.ledgerId,
            lineNumber: l.lineNumber,
            debit: new Decimal(l.debit),
            credit: new Decimal(l.credit),
            description: l.description ?? null,
            ledger: {
              code: l.ledgerId === bankLedgerId ? '1020' : '1010',
              name: l.ledgerId === bankLedgerId ? 'Operating Bank' : 'Cash On Hand',
              group: { name: l.ledgerId === bankLedgerId ? 'Bank Accounts' : 'Cash Accounts' },
            },
          })),
        };
        return lastCreated;
      });
      (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
        if (where?.id && lastCreated && where.id === lastCreated.id) return lastCreated;
        return null;
      });
    };

    it('allocates FY 2025 for 2026-03-15 and FY 2026 for 2026-04-01 on April-March companies for both Journal and Contra creation', async () => {
      setupLedgerMocks();
      mockJournalCreateEcho();
      const captured = setupSequenceQueryMock();
      (prisma.company.findUnique as any).mockResolvedValue({
        id: companyId,
        fiscalYearStartMonth: 4,
        timezone: 'UTC',
      });

      const jvMarch = await JournalService.createJournal(actor, {
        entryDate: '2026-03-15',
        narration: 'Pre-FY-end JV',
        autoPost: true,
        lines: [
          { ledgerId: bankLedgerId, debit: '100.0000', credit: '0.0000' },
          { ledgerId: ambiguousCashLedgerId, debit: '0.0000', credit: '100.0000' },
        ],
      });
      expect(jvMarch.voucherNumber).toBe('JV-2025-00001');

      const jvApril = await JournalService.createJournal(actor, {
        entryDate: '2026-04-01',
        narration: 'New FY JV',
        autoPost: true,
        lines: [
          { ledgerId: bankLedgerId, debit: '100.0000', credit: '0.0000' },
          { ledgerId: ambiguousCashLedgerId, debit: '0.0000', credit: '100.0000' },
        ],
      });
      expect(jvApril.voucherNumber).toBe('JV-2026-00001');

      const cvMarch = await ContraService.createContraEntry(actor, {
        entryDate: '2026-03-15',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '200.0000',
        autoPost: true,
      });
      expect(cvMarch.voucherNumber).toBe('CV-2025-0001');

      const cvApril = await ContraService.createContraEntry(actor, {
        entryDate: '2026-04-01',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '200.0000',
        autoPost: true,
      });
      expect(cvApril.voucherNumber).toBe('CV-2026-0001');

      expect(captured).toEqual([
        { docType: 'JOURNAL_VOUCHER', prefix: 'JV', fiscalYear: '2025' },
        { docType: 'JOURNAL_VOUCHER', prefix: 'JV', fiscalYear: '2026' },
        { docType: 'CONTRA_VOUCHER', prefix: 'CV', fiscalYear: '2025' },
        { docType: 'CONTRA_VOUCHER', prefix: 'CV', fiscalYear: '2026' },
      ]);
    });

    it('allocates FY 2026 for 2026-03-15 under calendar year (January start) and unconfigured (null) fiscalYearStartMonth', async () => {
      setupLedgerMocks();
      mockJournalCreateEcho();
      setupSequenceQueryMock();

      // Calendar year (startMonth = 1)
      (prisma.company.findUnique as any).mockResolvedValue({
        id: companyId,
        fiscalYearStartMonth: 1,
        timezone: 'UTC',
      });

      const jvJan = await JournalService.createJournal(actor, {
        entryDate: '2026-03-15',
        narration: 'Calendar FY JV',
        autoPost: true,
        lines: [
          { ledgerId: bankLedgerId, debit: '50.0000', credit: '0.0000' },
          { ledgerId: ambiguousCashLedgerId, debit: '0.0000', credit: '50.0000' },
        ],
      });
      expect(jvJan.voucherNumber).toBe('JV-2026-00001');

      const cvJan = await ContraService.createContraEntry(actor, {
        entryDate: '2026-03-15',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '50.0000',
        autoPost: true,
      });
      expect(cvJan.voucherNumber).toBe('CV-2026-0001');

      // Unconfigured fiscalYearStartMonth (null -> defaults to January)
      (prisma.company.findUnique as any).mockResolvedValue({
        id: companyId,
        fiscalYearStartMonth: null,
        timezone: 'UTC',
      });

      const jvNull = await JournalService.createJournal(actor, {
        entryDate: '2026-03-15',
        narration: 'Default FY JV',
        autoPost: true,
        lines: [
          { ledgerId: bankLedgerId, debit: '60.0000', credit: '0.0000' },
          { ledgerId: ambiguousCashLedgerId, debit: '0.0000', credit: '60.0000' },
        ],
      });
      expect(jvNull.voucherNumber).toBe('JV-2026-00001');

      const cvNull = await ContraService.createContraEntry(actor, {
        entryDate: '2026-03-15',
        sourceLedgerId: ambiguousCashLedgerId,
        destinationLedgerId: bankLedgerId,
        amount: '60.0000',
        autoPost: true,
      });
      expect(cvNull.voucherNumber).toBe('CV-2026-0001');
    });

    it('uses company fiscalYearStartMonth for Journal reversal and Contra reversal voucher numbers', async () => {
      vi.useFakeTimers();
      try {
        // Freeze clock at 2026-03-15T12:00:00Z -> FY 2025 for April-March company
        vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'));

        const captured = setupSequenceQueryMock();
        (prisma.company.findUnique as any).mockResolvedValue({
          id: companyId,
          fiscalYearStartMonth: 4,
          timezone: 'UTC',
        });

        // 1. Journal reversal
        const originalJv = {
          id: journalId,
          companyId,
          voucherNumber: 'JV-2025-00009',
          idempotencyKey: null,
          entryDate: new Date('2026-03-10T00:00:00.000Z'),
          fiscalPeriodId: null,
          narration: 'Original JV',
          reference: null,
          status: 'POSTED',
          totalDebit: new Decimal('100.0000'),
          totalCredit: new Decimal('100.0000'),
          postedAt: new Date('2026-03-10T00:00:00.000Z'),
          postedByUser: { fullName: 'Financial Controller' },
          reversedAt: null,
          reversedByUser: null,
          reversalOfId: null,
          createdByUser: { fullName: 'Financial Controller' },
          createdAt: new Date('2026-03-10T00:00:00.000Z'),
          lines: [
            {
              id: 'jl-1',
              ledgerId: bankLedgerId,
              lineNumber: 1,
              debit: new Decimal('100.0000'),
              credit: new Decimal('0.0000'),
              description: 'Dr',
              ledger: { code: '1020', name: 'Operating Bank' },
            },
            {
              id: 'jl-2',
              ledgerId: ambiguousCashLedgerId,
              lineNumber: 2,
              debit: new Decimal('0.0000'),
              credit: new Decimal('100.0000'),
              description: 'Cr',
              ledger: { code: '1010', name: 'Cash On Hand' },
            },
          ],
        };

        let createdReversalJv: any = null;
        (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 1 });
        (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => {
          createdReversalJv = {
            ...originalJv,
            id: reversalJournalId,
            voucherNumber: data.voucherNumber,
            entryDate: data.entryDate,
            narration: data.narration,
            reference: data.reference,
            status: 'POSTED',
            reversalOfId: data.reversalOfId,
            lines: (data.lines?.create || []).map((l: any, idx: number) => ({
              id: `rl-${idx + 1}`,
              ledgerId: l.ledgerId,
              lineNumber: l.lineNumber,
              debit: new Decimal(l.debit),
              credit: new Decimal(l.credit),
              description: l.description,
              ledger: {
                code: l.ledgerId === bankLedgerId ? '1020' : '1010',
                name: l.ledgerId === bankLedgerId ? 'Operating Bank' : 'Cash On Hand',
              },
            })),
          };
          return createdReversalJv;
        });
        (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
          if (where.id === journalId) return originalJv;
          if (where.id === reversalJournalId) return createdReversalJv;
          return null;
        });

        const jvRev = await JournalService.reverseJournal(actor, journalId, 'Correction');
        expect(jvRev.reversal.voucherNumber).toBe('JV-2025-00001');

        // 2. Contra reversal
        const originalCv = {
          ...originalJv,
          voucherNumber: 'CV-2025-0009',
        };
        (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
          if (where.id === journalId) return originalCv;
          if (where.id === reversalJournalId) return createdReversalJv;
          return null;
        });

        const cvRev = await ContraService.reverseContraEntry(actor, journalId, 'Wrong account');
        expect(cvRev.reversal.voucherNumber).toBe('CV-2025-0001');

        expect(captured).toEqual([
          { docType: 'JOURNAL_VOUCHER', prefix: 'JV', fiscalYear: '2025' },
          { docType: 'CONTRA_VOUCHER', prefix: 'CV', fiscalYear: '2025' },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves consistent fiscal year across all 6 document types when called with transaction-scoped date', async () => {
      const captured = setupSequenceQueryMock();
      (prisma.company.findUnique as any).mockResolvedValue({
        id: companyId,
        fiscalYearStartMonth: 4,
      });

      const marchDate = new Date('2026-03-15T00:00:00.000Z');
      const allTypes = [
        'INVOICE',
        'QUOTATION',
        'RECEIPT',
        'EXPENSE_CLAIM',
        'JOURNAL_VOUCHER',
        'CONTRA_VOUCHER',
      ] as const;

      for (const docType of allTypes) {
        const res = await DocumentSequenceService.allocateNextNumber(companyId, docType, {
          date: marchDate,
          tx: prisma,
        });
        expect(res.fiscalYear).toBe('2025');
      }
      expect(captured.every((c) => c.fiscalYear === '2025')).toBe(true);
    });
  });

  // =========================================================================
  // LOW-1: Receipt Idempotency Payload Completeness (referenceNumber & notes)
  // =========================================================================
  describe('LOW-1: Receipt idempotency payload includes normalized referenceNumber and notes', () => {
    const setupReceiptReplayMocks = (stored: { referenceNumber: string | null; notes: string | null }) => {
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
            group: { rootType: 'ASSET', name: 'Bank Accounts' },
          };
        }
        if (where.id === arLedgerId) {
          return {
            id: arLedgerId,
            companyId,
            name: 'Accounts Receivable',
            isActive: true,
            group: { rootType: 'ASSET', name: 'Current Assets' },
          };
        }
        return null;
      });
      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: journalId,
        companyId,
        idempotencyKey: 'RECEIPT:rec-idem-1',
      });
      const existingReceiptRow = {
        id: receiptId,
        companyId,
        receiptNumber: 'REC-2026-00001',
        receiptDate: new Date('2026-06-10T00:00:00.000Z'),
        customerId,
        amount: new Decimal('250.0000'),
        allocatedTotal: new Decimal('0.0000'),
        unallocatedAmount: new Decimal('250.0000'),
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: stored.referenceNumber,
        notes: stored.notes,
        receivingLedgerId: bankLedgerId,
        receivableLedgerId: arLedgerId,
        journalEntryId: journalId,
        status: 'POSTED',
        createdAt: new Date('2026-06-10T10:00:00.000Z'),
        customer: { name: 'Acme Corp', code: 'C001' },
        receivingLedger: { name: 'Operating Bank', code: '1020' },
        receivableLedger: { name: 'Accounts Receivable', code: '1200' },
        journalEntry: { voucherNumber: 'JV-2026-00001' },
        createdByUser: { fullName: 'Financial Controller' },
        allocations: [],
      };
      (prisma.customerReceipt.findFirst as any).mockResolvedValue(existingReceiptRow);
      (prisma.customerReceipt.findUnique as any).mockResolvedValue(existingReceiptRow);
    };

    it('replays successfully when referenceNumber and notes match (including whitespace/empty/null equivalence)', async () => {
      setupReceiptReplayMocks({ referenceNumber: 'UTR-9988', notes: 'Wire settled' });

      const replayed = await ReceiptService.createReceipt(actor, {
        customerId,
        receiptDate: '2026-06-10',
        amount: '250.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedgerId,
        referenceNumber: '  UTR-9988  ',
        notes: ' Wire settled ',
        idempotencyKey: 'rec-idem-1',
        allocations: [],
      });
      expect(replayed.id).toBe(receiptId);

      // Empty string / whitespace / undefined equivalent to stored null
      setupReceiptReplayMocks({ referenceNumber: null, notes: null });
      const replayedBlank = await ReceiptService.createReceipt(actor, {
        customerId,
        receiptDate: '2026-06-10',
        amount: '250.0000',
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: bankLedgerId,
        referenceNumber: '   ',
        notes: '',
        idempotencyKey: 'rec-idem-1',
        allocations: [],
      });
      expect(replayedBlank.id).toBe(receiptId);
    });

    it('rejects replay with 409 IDEMPOTENCY_KEY_CONFLICT when referenceNumber or notes changed', async () => {
      setupReceiptReplayMocks({ referenceNumber: 'UTR-9988', notes: 'Wire settled' });

      // Changed referenceNumber
      await expect(
        ReceiptService.createReceipt(actor, {
          customerId,
          receiptDate: '2026-06-10',
          amount: '250.0000',
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: bankLedgerId,
          referenceNumber: 'UTR-DIFFERENT',
          notes: 'Wire settled',
          idempotencyKey: 'rec-idem-1',
          allocations: [],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Changed notes
      await expect(
        ReceiptService.createReceipt(actor, {
          customerId,
          receiptDate: '2026-06-10',
          amount: '250.0000',
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: bankLedgerId,
          referenceNumber: 'UTR-9988',
          notes: 'Altered note',
          idempotencyKey: 'rec-idem-1',
          allocations: [],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });

      // Stored null vs supplied non-empty referenceNumber
      setupReceiptReplayMocks({ referenceNumber: null, notes: null });
      await expect(
        ReceiptService.createReceipt(actor, {
          customerId,
          receiptDate: '2026-06-10',
          amount: '250.0000',
          paymentMethod: 'BANK_TRANSFER',
          receivingLedgerId: bankLedgerId,
          referenceNumber: 'ADDED-REF',
          idempotencyKey: 'rec-idem-1',
          allocations: [],
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' });
    });
  });

  // =========================================================================
  // LOW-2: Posting Transaction Retry Resilience (postJournal & postContraEntry)
  // =========================================================================
  describe('LOW-2: postJournal and postContraEntry outer retry resilience', () => {
    const buildDraftRow = (voucherNumber: string) => ({
      id: journalId,
      companyId,
      voucherNumber,
      idempotencyKey: null,
      entryDate: new Date('2026-06-15T00:00:00.000Z'),
      fiscalPeriodId: null,
      narration: 'Draft entry',
      reference: null,
      status: 'DRAFT',
      totalDebit: new Decimal('300.0000'),
      totalCredit: new Decimal('300.0000'),
      postedAt: null,
      postedByUser: null,
      reversedAt: null,
      reversedByUser: null,
      reversalOfId: null,
      createdByUser: { fullName: 'Financial Controller' },
      createdAt: new Date('2026-06-15T09:00:00.000Z'),
      lines: [
        {
          id: 'l-1',
          ledgerId: bankLedgerId,
          lineNumber: 1,
          debit: new Decimal('300.0000'),
          credit: new Decimal('0.0000'),
          description: 'Dr',
          ledger: { code: '1020', name: 'Operating Bank', group: { name: 'Bank Accounts' } },
        },
        {
          id: 'l-2',
          ledgerId: ambiguousCashLedgerId,
          lineNumber: 2,
          debit: new Decimal('0.0000'),
          credit: new Decimal('300.0000'),
          description: 'Cr',
          ledger: { code: '1010', name: 'Cash On Hand', group: { name: 'Cash Accounts' } },
        },
      ],
    });

    const setupPostSuccessMocks = (voucherNumber: string) => {
      const draftRow = buildDraftRow(voucherNumber);
      const postedRow = { ...draftRow, status: 'POSTED', postedAt: new Date() };
      let isPosted = false;

      (prisma.accountLedger.findMany as any).mockResolvedValue([
        {
          id: bankLedgerId,
          companyId,
          name: 'Operating Bank',
          isActive: true,
          group: { rootType: 'ASSET', name: 'Bank Accounts' },
        },
        {
          id: ambiguousCashLedgerId,
          companyId,
          name: 'Cash On Hand',
          isActive: true,
          group: { rootType: 'ASSET', name: 'Cash Accounts' },
        },
      ]);
      (prisma.journalEntry.updateMany as any).mockImplementation(async () => {
        isPosted = true;
        return { count: 1 };
      });
      (prisma.journalEntry.findUnique as any).mockImplementation(async () =>
        isPosted ? postedRow : draftRow
      );
    };

    it.each([
      ['PostgreSQL 40001 wrapped in Prisma P2010', { code: 'P2010', meta: { code: '40001' } }],
      ['PostgreSQL 40P01 deadlock', { code: '40P01' }],
      ['Prisma P2034 write conflict', { code: 'P2034' }],
    ])('JournalService.postJournal retries on %s and succeeds', async (_label, transientErr) => {
      setupPostSuccessMocks('JV-2026-00010');
      let attempts = 0;
      (prisma.$transaction as any).mockImplementation(async (cb: any) => {
        attempts++;
        if (attempts === 1) throw transientErr;
        return cb(prisma);
      });

      const posted = await JournalService.postJournal(actor, journalId);
      expect(posted.status).toBe('POSTED');
      expect(attempts).toBe(2);
    });

    it.each([
      ['PostgreSQL 40001 wrapped in Prisma P2010', { code: 'P2010', meta: { code: '40001' } }],
      ['PostgreSQL 40P01 deadlock', { code: '40P01' }],
      ['Prisma P2034 write conflict', { code: 'P2034' }],
    ])('ContraService.postContraEntry retries on %s and succeeds', async (_label, transientErr) => {
      setupPostSuccessMocks('CV-2026-0010');
      let attempts = 0;
      (prisma.$transaction as any).mockImplementation(async (cb: any) => {
        attempts++;
        if (attempts === 1) throw transientErr;
        return cb(prisma);
      });

      const posted = await ContraService.postContraEntry(actor, journalId);
      expect(posted.status).toBe('POSTED');
      expect(attempts).toBe(2);
    });

    it('does NOT retry non-retryable structured errors and does NOT nest retries when txClient is supplied', async () => {
      // Non-retryable structured PG code (22001 wrapped in P2010) must fail on attempt 1
      let jvAttempts = 0;
      (prisma.$transaction as any).mockImplementation(async () => {
        jvAttempts++;
        throw { code: 'P2010', meta: { code: '22001' }, message: 'value too long (deadlock detected noise)' };
      });
      await expect(JournalService.postJournal(actor, journalId)).rejects.toMatchObject({ code: 'P2010' });
      expect(jvAttempts).toBe(1);

      let cvAttempts = 0;
      (prisma.$transaction as any).mockImplementation(async () => {
        cvAttempts++;
        throw { code: 'P2010', meta: { code: '23505' } };
      });
      await expect(ContraService.postContraEntry(actor, journalId)).rejects.toMatchObject({ code: 'P2010' });
      expect(cvAttempts).toBe(1);

      // Caller-supplied txClient must execute directly without calling prisma.$transaction or retrying
      const callerTx: any = {
        ...prisma,
        $queryRaw: vi.fn().mockRejectedValue({ code: '40001' }),
      };
      (prisma.$transaction as any).mockClear();

      await expect(JournalService.postJournal(actor, journalId, undefined, callerTx)).rejects.toMatchObject({
        code: '40001',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(callerTx.$queryRaw).toHaveBeenCalledTimes(1);

      callerTx.$queryRaw.mockClear();
      await expect(ContraService.postContraEntry(actor, journalId, undefined, callerTx)).rejects.toMatchObject({
        code: '40001',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(callerTx.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // LOW-3: Legacy Sequence Helpers Removed
  // =========================================================================
  describe('LOW-3: Unused legacy sequence helpers are removed', () => {
    it('BillingService, QuotationService, and ReceiptService no longer expose dead generate*Number helpers', () => {
      expect((BillingService as any).generateInvoiceNumber).toBeUndefined();
      expect((QuotationService as any).generateQuotationNumber).toBeUndefined();
      expect((ReceiptService as any).generateReceiptNumber).toBeUndefined();
    });
  });

  // =========================================================================
  // LOW-4: Branding Asset Mutation Transaction Safety
  // =========================================================================
  describe('LOW-4: BrandingAssetService.applyBrandingAssetMutation savepoint & failure safety', () => {
    const sampleLogoAsset: CompanyBrandingAssetItem = {
      id: 'logo-asset-1',
      companyId,
      assetType: 'LOGO',
      fileName: 'logo.png',
      mimeType: 'image/png',
      fileSizeBytes: 2048,
      widthPx: 300,
      heightPx: 100,
      aspectRatio: 3,
      sha256Hash: 'abc123',
      url: '/api/company/branding/assets/logo-asset-1/file',
      status: 'ACTIVE',
      uploadedByUserId: actor.userId,
      createdAt: '2026-06-15T00:00:00.000Z',
    };

    it('rolls back recoverable secondary print-settings sync failure to savepoint while preserving primary branding write', async () => {
      const sqlCommands: string[] = [];
      const mockTx: any = {
        $executeRawUnsafe: vi.fn(async (sql: string) => {
          sqlCommands.push(sql);
          return 0;
        }),
        companySetting: {
          findUnique: vi.fn(async ({ where }: any) => {
            if (where.companyId_key.key === 'COMPANY_BRANDING_ASSETS_V1') return null;
            return null;
          }),
          upsert: vi.fn(async ({ where }: any) => {
            if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
              throw { code: 'P2010', meta: { code: '22001' }, message: 'value too long' };
            }
            return { value: '{}' };
          }),
        },
        company: { update: vi.fn().mockResolvedValue({}) },
      };

      const state = await BrandingAssetService.applyBrandingAssetMutation(mockTx, companyId, {
        operation: 'UPLOAD',
        assetType: 'LOGO',
        asset: sampleLogoAsset,
      });

      expect(state.logo?.id).toBe('logo-asset-1');
      expect(mockTx.company.update).toHaveBeenCalledTimes(1);
      expect(sqlCommands).toEqual([
        'SAVEPOINT coreerp_branding_print_sync',
        'ROLLBACK TO SAVEPOINT coreerp_branding_print_sync',
        'RELEASE SAVEPOINT coreerp_branding_print_sync',
      ]);
    });

    it('NEVER swallows transaction-aborting 40001 / 40P01 errors during secondary print-settings sync', async () => {
      for (const abortErr of [
        { code: '40001', message: 'serialization failure' },
        { code: 'P2010', meta: { code: '40P01' }, message: 'deadlock detected' },
      ]) {
        const sqlCommands: string[] = [];
        const mockTx: any = {
          $executeRawUnsafe: vi.fn(async (sql: string) => {
            sqlCommands.push(sql);
            return 0;
          }),
          companySetting: {
            findUnique: vi.fn().mockResolvedValue(null),
            upsert: vi.fn(async ({ where }: any) => {
              if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
                throw abortErr;
              }
              return { value: '{}' };
            }),
          },
          company: { update: vi.fn().mockResolvedValue({}) },
        };

        await expect(
          BrandingAssetService.applyBrandingAssetMutation(mockTx, companyId, {
            operation: 'UPLOAD',
            assetType: 'LOGO',
            asset: sampleLogoAsset,
          })
        ).rejects.toEqual(abortErr);

        // Must NOT issue ROLLBACK TO SAVEPOINT on 40001/40P01
        expect(sqlCommands).toEqual(['SAVEPOINT coreerp_branding_print_sync']);
      }
    });

    it('propagates secondary sync failure when savepoint rollback is unavailable (no $executeRawUnsafe) or fails', async () => {
      const mockTxWithoutSavepoint: any = {
        companySetting: {
          findUnique: vi.fn().mockResolvedValue(null),
          upsert: vi.fn(async ({ where }: any) => {
            if (where.companyId_key.key === 'DOCUMENT_PRINT_SETTINGS_V1') {
              throw new Error('DB write error');
            }
            return { value: '{}' };
          }),
        },
        company: { update: vi.fn().mockResolvedValue({}) },
      };

      await expect(
        BrandingAssetService.applyBrandingAssetMutation(mockTxWithoutSavepoint, companyId, {
          operation: 'UPLOAD',
          assetType: 'LOGO',
          asset: sampleLogoAsset,
        })
      ).rejects.toThrow('DB write error');
    });

    it('propagates DB read errors on primary BRANDING_ASSETS_V1 lookup (never overwrites existing slots) while still tolerating corrupt legacy JSON', async () => {
      // 1. DB read error MUST propagate
      const failingReadTx: any = {
        $executeRawUnsafe: vi.fn().mockResolvedValue(0),
        companySetting: {
          findUnique: vi.fn().mockRejectedValue({ code: '40001', message: 'serialization_failure' }),
          upsert: vi.fn(),
        },
        company: { update: vi.fn() },
      };

      await expect(
        BrandingAssetService.applyBrandingAssetMutation(failingReadTx, companyId, {
          operation: 'UPLOAD',
          assetType: 'LOGO',
          asset: sampleLogoAsset,
        })
      ).rejects.toMatchObject({ code: '40001' });
      expect(failingReadTx.companySetting.upsert).not.toHaveBeenCalled();

      // 2. Corrupt legacy JSON recovers cleanly without DB error
      const corruptJsonTx: any = {
        $executeRawUnsafe: vi.fn().mockResolvedValue(0),
        companySetting: {
          findUnique: vi.fn(async ({ where }: any) => {
            if (where.companyId_key.key === 'COMPANY_BRANDING_ASSETS_V1') {
              return { value: '{not-valid-json' };
            }
            return null;
          }),
          upsert: vi.fn().mockResolvedValue({}),
        },
        company: { update: vi.fn().mockResolvedValue({}) },
      };

      const recovered = await BrandingAssetService.applyBrandingAssetMutation(corruptJsonTx, companyId, {
        operation: 'UPLOAD',
        assetType: 'LOGO',
        asset: sampleLogoAsset,
      });
      expect(recovered.logo?.id).toBe('logo-asset-1');
    });
  });
});
