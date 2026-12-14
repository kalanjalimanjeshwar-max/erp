import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    fiscalPeriod: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    accountLedger: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    journalEntry: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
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

describe('Phase 1 Workstream A & G-core: Journal/Contra Posting Hardening, Fiscal Periods & UTC Fiscal Year', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const journalId = '22222222-2222-4222-8222-222222222222';
  const ledgerCashId = '33333333-3333-4333-8333-333333333333';
  const ledgerBankId = '44444444-4444-4444-8444-444444444444';
  const ledgerRevId = '55555555-5555-4555-8555-555555555555';
  const periodOpenId = '66666666-6666-4666-8666-666666666666';
  const periodClosedId = '77777777-7777-4777-8777-777777777777';

  const actor: AuthUser = {
    id: '88888888-8888-4888-8888-888888888888',
    userId: '88888888-8888-4888-8888-888888888888',
    companyId,
    email: 'accountant@coreerp.test',
    fullName: 'Chief Accountant',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const makeDraftJournal = (overrides: Record<string, any> = {}) => ({
    id: journalId,
    companyId,
    voucherNumber: 'JV-2026-00001',
    idempotencyKey: null,
    entryDate: new Date('2026-02-15T00:00:00.000Z'),
    fiscalPeriodId: null,
    narration: 'Draft adjustment',
    reference: 'ADJ-1',
    status: 'DRAFT',
    totalDebit: '1000.0000',
    totalCredit: '1000.0000',
    postedAt: null,
    postedByUserId: null,
    reversedAt: null,
    reversedByUserId: null,
    reversalOfId: null,
    createdByUserId: actor.id,
    createdAt: new Date('2026-02-15T00:00:00.000Z'),
    createdByUser: { fullName: actor.fullName },
    postedByUser: null,
    reversedByUser: null,
    lines: [
      {
        id: 'line-1',
        ledgerId: ledgerCashId,
        lineNumber: 1,
        debit: '1000.0000',
        credit: '0.0000',
        description: 'Cash Dr',
        ledger: { code: '1010', name: 'Cash on Hand' },
      },
      {
        id: 'line-2',
        ledgerId: ledgerRevId,
        lineNumber: 2,
        debit: '0.0000',
        credit: '1000.0000',
        description: 'Revenue Cr',
        ledger: { code: '4010', name: 'Service Revenue' },
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.$queryRaw as any).mockResolvedValue([{ id: journalId }]);
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.findUnique as any).mockResolvedValue(null);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'audit-1' });
    (prisma.rolePermission.findUnique as any).mockResolvedValue(null);
    (prisma.accountLedger.findMany as any).mockResolvedValue([
      {
        id: ledgerCashId,
        companyId,
        code: '1010',
        name: 'Cash on Hand',
        isActive: true,
        group: { id: 'g1', name: 'Cash & Bank', rootType: 'ASSET' },
      },
      {
        id: ledgerBankId,
        companyId,
        code: '1020',
        name: 'Main Bank Account',
        isActive: true,
        group: { id: 'g1', name: 'Cash & Bank', rootType: 'ASSET' },
      },
      {
        id: ledgerRevId,
        companyId,
        code: '4010',
        name: 'Service Revenue',
        isActive: true,
        group: { id: 'g2', name: 'Income', rootType: 'INCOME' },
      },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Fiscal Period Validation Policy (Closed, Locked, Overlapping, Missing)', () => {
    it('rejects overlapping fiscal periods covering the same entryDate with HTTP 400', async () => {
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([
        {
          id: periodOpenId,
          companyId,
          periodName: 'Feb 2026 A',
          startDate: new Date('2026-02-01T00:00:00.000Z'),
          endDate: new Date('2026-02-28T00:00:00.000Z'),
          status: 'OPEN',
          isLocked: false,
        },
        {
          id: '66666666-6666-4666-8666-666666666667',
          companyId,
          periodName: 'Q1 2026 Overlap',
          startDate: new Date('2026-01-01T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
          status: 'OPEN',
          isLocked: false,
        },
      ]);

      await expect(
        JournalService.validateFiscalPeriodForDate(companyId, new Date('2026-02-15T00:00:00.000Z'), null, prisma)
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Overlapping fiscal periods') });
    });

    it('rejects posting when fiscalPeriodId is omitted but entryDate falls inside a CLOSED or LOCKED period', async () => {
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([
        {
          id: periodClosedId,
          companyId,
          periodName: 'Feb 2026',
          startDate: new Date('2026-02-01T00:00:00.000Z'),
          endDate: new Date('2026-02-28T00:00:00.000Z'),
          status: 'CLOSED',
          isLocked: true,
        },
      ]);

      (prisma.journalEntry.findUnique as any).mockResolvedValue(makeDraftJournal());

      await expect(JournalService.postJournal(actor, journalId)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('closed fiscal period'),
      });
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('rejects posting when company has configured fiscal periods (count > 0) but none covers entryDate', async () => {
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
      (prisma.fiscalPeriod.count as any).mockResolvedValue(12);

      await expect(
        JournalService.validateFiscalPeriodForDate(companyId, new Date('2027-01-15T00:00:00.000Z'), null, prisma)
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('No fiscal period covers entry date 2027-01-15'),
      });
    });

    it('rejects explicit fiscalPeriodId whose date range does not cover entryDate', async () => {
      (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
      (prisma.fiscalPeriod.findUnique as any).mockResolvedValue({
        id: periodOpenId,
        companyId,
        periodName: 'Jan 2026',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        endDate: new Date('2026-01-31T00:00:00.000Z'),
        status: 'OPEN',
        isLocked: false,
      });

      await expect(
        JournalService.validateFiscalPeriodForDate(
          companyId,
          new Date('2026-02-15T00:00:00.000Z'),
          periodOpenId,
          prisma
        )
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('falls outside linked fiscal period'),
      });
    });
  });

  describe('2. JournalService.postJournal Transactional Hardening', () => {
    it('blocks posting if a referenced ledger was deactivated after draft creation', async () => {
      (prisma.journalEntry.findUnique as any).mockResolvedValue(makeDraftJournal());
      (prisma.accountLedger.findMany as any).mockResolvedValue([
        { id: ledgerCashId, companyId, code: '1010', name: 'Cash on Hand', isActive: false },
        { id: ledgerRevId, companyId, code: '4010', name: 'Service Revenue', isActive: true },
      ]);

      await expect(JournalService.postJournal(actor, journalId)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('inactive'),
      });
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('blocks posting if line totals do not match header or are unbalanced', async () => {
      const tampered = makeDraftJournal({
        lines: [
          {
            id: 'line-1',
            ledgerId: ledgerCashId,
            lineNumber: 1,
            debit: '1000.0000',
            credit: '0.0000',
            description: 'Cash Dr',
            ledger: { code: '1010', name: 'Cash on Hand' },
          },
          {
            id: 'line-2',
            ledgerId: ledgerRevId,
            lineNumber: 2,
            debit: '0.0000',
            credit: '900.0000',
            description: 'Tampered Cr',
            ledger: { code: '4010', name: 'Service Revenue' },
          },
        ],
      });
      (prisma.journalEntry.findUnique as any).mockResolvedValue(tampered);

      await expect(JournalService.postJournal(actor, journalId)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('unbalanced'),
      });
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('returns 409 Conflict when concurrent request already transitioned DRAFT -> POSTED', async () => {
      (prisma.journalEntry.findUnique as any).mockResolvedValue(makeDraftJournal());
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 0 });

      await expect(JournalService.postJournal(actor, journalId)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('already posted'),
      });
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('acquires FOR UPDATE lock, updates conditionally, and writes AuditService.log with tx', async () => {
      const draft = makeDraftJournal();
      const posted = makeDraftJournal({ status: 'POSTED', postedAt: new Date(), postedByUserId: actor.id });
      (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(draft).mockResolvedValueOnce(posted);
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 1 });
      const auditSpy = vi.spyOn(AuditService, 'log');

      const result = await JournalService.postJournal(actor, journalId, 'corr-1');

      expect(result.status).toBe('POSTED');
      // 1 JournalEntry FOR UPDATE lock + 2 AccountLedger FOR SHARE locks (AUDIT-NEW-3)
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
      const rawSqlCalls = (prisma.$queryRaw as any).mock.calls.map((c: any[]) =>
        Array.isArray(c[0]) ? c[0].join(' ') : String(c[0])
      );
      expect(rawSqlCalls.filter((s: string) => s.includes('FROM "JournalEntry"') && s.includes('FOR UPDATE'))).toHaveLength(1);
      expect(rawSqlCalls.filter((s: string) => s.includes('FROM "AccountLedger"') && s.includes('FOR SHARE'))).toHaveLength(2);
      expect(prisma.journalEntry.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: journalId, companyId, status: 'DRAFT' },
        })
      );
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'JOURNAL_POSTED', entityId: journalId }),
        prisma
      );
    });
  });

  describe('3. ContraService.postContraEntry Transactional Hardening', () => {
    it('blocks posting draft contra when a bank ledger became inactive or period is locked', async () => {
      const draftContra = makeDraftJournal({
        voucherNumber: 'CV-2026-0001',
        lines: [
          {
            id: 'cl-1',
            ledgerId: ledgerCashId,
            lineNumber: 1,
            debit: '1000.0000',
            credit: '0.0000',
            description: 'To Cash',
            ledger: { code: '1010', name: 'Cash on Hand' },
          },
          {
            id: 'cl-2',
            ledgerId: ledgerBankId,
            lineNumber: 2,
            debit: '0.0000',
            credit: '1000.0000',
            description: 'From Bank',
            ledger: { code: '1020', name: 'Main Bank Account' },
          },
        ],
      });

      (prisma.journalEntry.findUnique as any).mockResolvedValue(draftContra);
      (prisma.accountLedger.findMany as any).mockResolvedValue([
        {
          id: ledgerCashId,
          companyId,
          code: '1010',
          name: 'Cash on Hand',
          isActive: true,
          group: { id: 'g1', name: 'Cash & Bank', rootType: 'ASSET' },
        },
        {
          id: ledgerBankId,
          companyId,
          code: '1020',
          name: 'Main Bank Account',
          isActive: false,
          group: { id: 'g1', name: 'Cash & Bank', rootType: 'ASSET' },
        },
      ]);

      await expect(ContraService.postContraEntry(actor, journalId)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('inactive'),
      });
    });

    it('returns 409 Conflict on concurrent double-post of draft contra', async () => {
      const draftContra = makeDraftJournal({
        voucherNumber: 'CV-2026-0001',
        lines: [
          {
            id: 'cl-1',
            ledgerId: ledgerCashId,
            lineNumber: 1,
            debit: '1000.0000',
            credit: '0.0000',
            description: 'To Cash',
            ledger: { code: '1010', name: 'Cash on Hand' },
          },
          {
            id: 'cl-2',
            ledgerId: ledgerBankId,
            lineNumber: 2,
            debit: '0.0000',
            credit: '1000.0000',
            description: 'From Bank',
            ledger: { code: '1020', name: 'Main Bank Account' },
          },
        ],
      });
      (prisma.journalEntry.findUnique as any).mockResolvedValue(draftContra);
      (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 0 });

      await expect(ContraService.postContraEntry(actor, journalId)).rejects.toMatchObject({
        statusCode: 409,
      });
    });
  });

  describe('4. DocumentSequenceService.resolveFiscalYear UTC Determinism (Workstream G-core)', () => {
    it('resolves fiscal year independent of host-local getFullYear/getMonth around UTC midnight', () => {
      const localYearSpy = vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2025);
      const localMonthSpy = vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(11); // Dec in local TZ

      expect(DocumentSequenceService.resolveFiscalYear('2026-01-01', undefined, 1)).toBe('2026');
      expect(
        DocumentSequenceService.resolveFiscalYear(new Date('2026-01-01T00:00:00.000Z'), undefined, 1)
      ).toBe('2026');
      expect(DocumentSequenceService.resolveFiscalYear('2026-03-31', undefined, 4)).toBe('2025');
      expect(DocumentSequenceService.resolveFiscalYear('2026-04-01', undefined, 4)).toBe('2026');
      expect(
        DocumentSequenceService.resolveFiscalYear(new Date('2026-04-01T00:30:00.000Z'), undefined, 4)
      ).toBe('2026');

      localYearSpy.mockRestore();
      localMonthSpy.mockRestore();
    });
  });
});
