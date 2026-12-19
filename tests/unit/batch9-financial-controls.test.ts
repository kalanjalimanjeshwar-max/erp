import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { FiscalPeriodService } from '../../src/server/services/fiscal-period.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { CompanyService, FINANCIAL_CONTROLS_SETTING_KEY } from '../../src/server/services/company.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    company: {
      findUnique: vi.fn(),
    },
    companySetting: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    companySettingsChangeRequest: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    fiscalPeriod: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    accountGroup: {
      findUnique: vi.fn(),
    },
    accountLedger: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    companyBankAccount: {
      findMany: vi.fn(),
    },
    journalEntry: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    journalLine: {
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    paymentVoucher: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    customer: {
      findMany: vi.fn(),
    },
    rolePermission: {
      findUnique: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Batch 9 — Financial Controls (BR-3 Fiscal Periods, BR-4 COA Lock, BR-7 Opt-In Controls)', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const periodId = 'aaaa0001-1111-4111-8111-111111111111';
  const ledgerCashId = 'bbbb0001-1111-4111-8111-111111111111';
  const ledgerBankId = 'bbbb0002-1111-4111-8111-111111111111';
  const ledgerRevId = 'bbbb0003-1111-4111-8111-111111111111';

  const superAdmin: AuthUser = {
    id: 'user-sa-1',
    userId: 'user-sa-1',
    companyId,
    email: 'sa@controls.test',
    fullName: 'Super Admin',
    role: 'SUPER_ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const adminA: AuthUser = {
    id: 'user-admin-a',
    userId: 'user-admin-a',
    companyId,
    email: 'adminA@controls.test',
    fullName: 'Admin A',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const adminB: AuthUser = {
    id: 'user-admin-b',
    userId: 'user-admin-b',
    companyId,
    email: 'adminB@controls.test',
    fullName: 'Admin B',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const openPeriod = {
    id: periodId,
    companyId,
    periodName: 'Feb 2026',
    fiscalYear: 2026,
    periodNumber: 2,
    startDate: new Date('2026-02-01T00:00:00.000Z'),
    endDate: new Date('2026-02-28T00:00:00.000Z'),
    status: 'OPEN',
    closedAt: null,
    closedByUserId: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.mocked(prisma.company.findUnique).mockResolvedValue({
      id: companyId,
      currency: 'USD',
      timezone: 'UTC',
      fiscalYearStartMonth: 1,
    } as any);
    vi.mocked(prisma.rolePermission.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.companySetting.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.fiscalPeriod.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.fiscalPeriod.findMany).mockResolvedValue([]);
    vi.mocked(prisma.fiscalPeriod.count).mockResolvedValue(0);
    vi.mocked(prisma.customer.findMany).mockResolvedValue([]);
    vi.mocked(prisma.companyBankAccount.findMany).mockResolvedValue([
      {
        id: 'cba-1',
        ledgerId: ledgerBankId,
        bankName: 'Operating Bank',
        accountHolderName: 'Controls Corp',
        accountType: 'CURRENT',
      },
    ] as any);
    vi.mocked(prisma.auditLog.create).mockResolvedValue({} as any);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([]);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'JV-2026-00001',
      sequenceNumber: 1,
      prefix: 'JV',
      fiscalYear: '2026',
      documentType: 'JOURNAL_VOUCHER',
      companyId,
      paddingZeros: 5,
    } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // 1. BR-3: FiscalPeriod Lifecycle & Blocker Rules
  // =========================================================================
  describe('BR-3: FiscalPeriod Lifecycle, Blockers & Reopen/Lock Governance', () => {
    it('blocks closing a period when DRAFT JournalEntry or DRAFT/APPROVED PaymentVoucher exists in range (and ignores invoices/payroll/expenses)', async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([openPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(openPeriod as any);
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValueOnce([
        { id: 'j-draft-1', voucherNumber: 'JV-2026-00010', entryDate: new Date('2026-02-14T00:00:00.000Z') },
      ] as any);
      vi.mocked(prisma.paymentVoucher.count).mockResolvedValueOnce(1);
      vi.mocked(prisma.paymentVoucher.findMany).mockResolvedValueOnce([
        { id: 'pv-appr-1', voucherNumber: 'PV-2026-0005', voucherDate: new Date('2026-02-18T00:00:00.000Z'), status: 'APPROVED' },
      ] as any);

      await expect(
        FiscalPeriodService.closePeriod(adminA, periodId)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'FISCAL_PERIOD_CLOSE_BLOCKED',
      });
      expect(prisma.fiscalPeriod.update).not.toHaveBeenCalled();
    });

    it('closes OPEN period when zero draft journals & zero draft/approved payment vouchers exist', async () => {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([openPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(openPeriod as any);
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.paymentVoucher.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.paymentVoucher.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.fiscalPeriod.update).mockResolvedValueOnce({
        ...openPeriod,
        status: 'CLOSED',
        closedAt: new Date('2026-03-01T00:00:00.000Z'),
        closedByUserId: adminA.id,
        closedByUser: { fullName: adminA.fullName },
        _count: { journalEntries: 4 },
      } as any);

      const closed = await FiscalPeriodService.closePeriod(adminA, periodId);
      expect(closed.status).toBe('CLOSED');
      expect(closed.closedByUserId).toBe(adminA.id);
    });

    it('restricts reopen to SUPER_ADMIN with mandatory reason >= 5 chars and logs CRITICAL AuditLog', async () => {
      // Non-SUPER_ADMIN rejected with 403
      await expect(
        FiscalPeriodService.reopenPeriod(adminA, periodId, { reason: 'Need adjustment' })
      ).rejects.toMatchObject({ statusCode: 403 });

      // Short reason rejected with 400
      await expect(
        FiscalPeriodService.reopenPeriod(superAdmin, periodId, { reason: 'abc' })
      ).rejects.toMatchObject({ statusCode: 400 });

      // Valid SUPER_ADMIN reopen of CLOSED period succeeds and writes CRITICAL audit
      const closedPeriod = { ...openPeriod, status: 'CLOSED' };
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([closedPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(closedPeriod as any);
      vi.mocked(prisma.fiscalPeriod.update).mockResolvedValueOnce({
        ...openPeriod,
        status: 'OPEN',
        closedAt: null,
        closedByUserId: null,
        closedByUser: null,
        _count: { journalEntries: 4 },
      } as any);

      const reopened = await FiscalPeriodService.reopenPeriod(superAdmin, periodId, {
        reason: 'Audit adjustment approved by CFO',
      });
      expect(reopened.status).toBe('OPEN');
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'FISCAL_PERIOD_REOPENED',
          severity: 'CRITICAL',
        }),
        expect.anything()
      );
    });

    it('permanently forbids reopening a LOCKED period (even for SUPER_ADMIN)', async () => {
      const lockedPeriod = { ...openPeriod, status: 'LOCKED' };
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([lockedPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(lockedPeriod as any);

      await expect(
        FiscalPeriodService.reopenPeriod(superAdmin, periodId, {
          reason: 'Attempting to unlock permanent period',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'FISCAL_PERIOD_PERMANENTLY_LOCKED',
      });
    });

    it('delegates ExpenseClaimService.verifyFiscalPeriodOpen to JournalService.validateFiscalPeriodForDate', async () => {
      const spy = vi
        .spyOn(JournalService, 'validateFiscalPeriodForDate')
        .mockResolvedValueOnce('fp-open-1');

      const resolved = await ExpenseClaimService.verifyFiscalPeriodOpen(
        companyId,
        new Date('2026-02-15T00:00:00.000Z'),
        prisma
      );
      expect(resolved).toEqual({ id: 'fp-open-1' });
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('DEF-03: denies VICE_ADMIN by default on createPeriod, generateFiscalYearPeriods, closePeriod, and lockPeriod with 403 before any DB writes', async () => {
      const viceAdmin: AuthUser = {
        id: 'user-va-1',
        userId: 'user-va-1',
        companyId,
        email: 'va@controls.test',
        fullName: 'Vice Admin',
        role: 'VICE_ADMIN',
        isActive: true,
        tokenVersion: 1,
      };

      await expect(
        FiscalPeriodService.createPeriod(viceAdmin, {
          periodName: 'Mar 2026',
          fiscalYear: 2026,
          periodNumber: 3,
          startDate: '2026-03-01',
          endDate: '2026-03-31',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.generateFiscalYearPeriods(viceAdmin, {
          fiscalYear: 2027,
          startMonth: 1,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.closePeriod(viceAdmin, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.lockPeriod(viceAdmin, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.fiscalPeriod.create).not.toHaveBeenCalled();
      expect(prisma.fiscalPeriod.update).not.toHaveBeenCalled();
    });

    it('DEF-03: enforces explicit DB DENY on FISCAL_PERIOD:CREATE and FISCAL_PERIOD:APPROVE for ADMIN before any DB writes', async () => {
      // Explicit FISCAL_PERIOD:CREATE DENY blocks createPeriod and generateFiscalYearPeriods
      vi.mocked(prisma.rolePermission.findUnique).mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'CREATE') {
          return { isGranted: false };
        }
        return null;
      }) as any);

      await expect(
        FiscalPeriodService.createPeriod(adminA, {
          periodName: 'Mar 2026',
          fiscalYear: 2026,
          periodNumber: 3,
          startDate: '2026-03-01',
          endDate: '2026-03-31',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.generateFiscalYearPeriods(adminA, {
          fiscalYear: 2027,
          startMonth: 1,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      // Explicit FISCAL_PERIOD:APPROVE DENY blocks closePeriod and lockPeriod
      vi.mocked(prisma.rolePermission.findUnique).mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'APPROVE') {
          return { isGranted: false };
        }
        return null;
      }) as any);

      await expect(
        FiscalPeriodService.closePeriod(adminA, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.lockPeriod(adminA, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.fiscalPeriod.create).not.toHaveBeenCalled();
      expect(prisma.fiscalPeriod.update).not.toHaveBeenCalled();
    });

    it('DEF-03: fails closed with HTTP 403 on permission DB lookup errors and preserves SUPER_ADMIN authorized lifecycle operations', async () => {
      // Permission DB lookup error fails closed for non-SUPER_ADMIN across all 4 guarded methods
      vi.mocked(prisma.rolePermission.findUnique).mockRejectedValue(
        new Error('Permission table unreachable')
      );

      await expect(
        FiscalPeriodService.createPeriod(adminA, {
          periodName: 'Mar 2026',
          fiscalYear: 2026,
          periodNumber: 3,
          startDate: '2026-03-01',
          endDate: '2026-03-31',
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.generateFiscalYearPeriods(adminA, {
          fiscalYear: 2027,
          startMonth: 1,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.closePeriod(adminA, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        FiscalPeriodService.lockPeriod(adminA, periodId)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      expect(prisma.$transaction).not.toHaveBeenCalled();

      // SUPER_ADMIN authorized operations succeed even when rolePermission lookup throws
      vi.mocked(prisma.fiscalPeriod.create).mockImplementation((async ({ data }: any) => ({
        id: `fp-sa-${data.periodNumber}`,
        ...data,
        closedAt: null,
        closedByUserId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })) as any);

      const created = await FiscalPeriodService.createPeriod(superAdmin, {
        periodName: 'Mar 2026',
        fiscalYear: 2026,
        periodNumber: 3,
        startDate: '2026-03-01',
        endDate: '2026-03-31',
      });
      expect(created.periodName).toBe('Mar 2026');
      expect(created.status).toBe('OPEN');

      const generated = await FiscalPeriodService.generateFiscalYearPeriods(superAdmin, {
        fiscalYear: 2027,
        startMonth: 1,
      });
      expect(generated).toHaveLength(12);

      // SUPER_ADMIN closePeriod + lockPeriod preserve lifecycle behavior
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([openPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(openPeriod as any);
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.paymentVoucher.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.paymentVoucher.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.fiscalPeriod.update).mockResolvedValueOnce({
        ...openPeriod,
        status: 'CLOSED',
        isLocked: false,
        closedAt: new Date('2026-03-01T00:00:00.000Z'),
        closedByUserId: superAdmin.id,
      } as any);

      const closed = await FiscalPeriodService.closePeriod(superAdmin, periodId);
      expect(closed.status).toBe('CLOSED');

      const closedPeriod = { ...openPeriod, status: 'CLOSED', isLocked: false };
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([closedPeriod] as any);
      vi.mocked(prisma.fiscalPeriod.findUnique).mockResolvedValueOnce(closedPeriod as any);
      vi.mocked(prisma.journalEntry.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.journalEntry.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.paymentVoucher.count).mockResolvedValueOnce(0);
      vi.mocked(prisma.paymentVoucher.findMany).mockResolvedValueOnce([]);
      vi.mocked(prisma.fiscalPeriod.update).mockResolvedValueOnce({
        ...closedPeriod,
        status: 'LOCKED',
        isLocked: true,
      } as any);

      const locked = await FiscalPeriodService.lockPeriod(superAdmin, periodId);
      expect(locked.status).toBe('LOCKED');
      expect(locked.isLocked).toBe(true);
    });
  });

  // =========================================================================
  // 2. BR-4: COA Opening Balance & Currency Lock
  // =========================================================================
  describe('BR-4: COA Opening Balance & Currency Immutability Lock', () => {
    const existingLedger = {
      id: ledgerCashId,
      companyId,
      groupId: 'grp-cash',
      code: '1001',
      name: 'Main Cash',
      description: 'Operating vault cash',
      currency: 'USD',
      openingBalance: new Decimal('5000.0000'),
      openingBalanceType: 'DEBIT',
      paymentClassification: null,
      isActive: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      group: { id: 'grp-cash', name: 'Cash & Cash Equivalents', rootType: 'ASSET' },
    };

    it('rejects changing openingBalance or currency with HTTP 409 when posted journal lines exist, while allowing name/description updates', async () => {
      vi.mocked(prisma.accountLedger.findUnique).mockResolvedValue(existingLedger as any);
      vi.mocked(prisma.journalLine.count).mockResolvedValue(1);
      vi.mocked(prisma.fiscalPeriod.count).mockResolvedValue(0);

      // Opening balance change -> 409
      await expect(
        CoaService.updateLedger(adminA, ledgerCashId, { openingBalance: '9000.0000' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'LEDGER_OPENING_BALANCE_OR_CURRENCY_LOCKED',
      });

      // Currency change -> 409
      await expect(
        CoaService.updateLedger(adminA, ledgerCashId, { currency: 'INR' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'LEDGER_OPENING_BALANCE_OR_CURRENCY_LOCKED',
      });

      // Name & description remain editable even when locked
      vi.mocked(prisma.accountLedger.findFirst).mockResolvedValue(null);
      vi.mocked(prisma.accountLedger.update).mockResolvedValue({
        ...existingLedger,
        name: 'Main Cash Vault Updated',
        description: 'Renamed safely',
      } as any);

      const updated = await CoaService.updateLedger(adminA, ledgerCashId, {
        name: 'Main Cash Vault Updated',
        description: 'Renamed safely',
      });
      expect(updated.name).toBe('Main Cash Vault Updated');
    });

    it('also rejects openingBalance/currency edit with HTTP 409 when any CLOSED or LOCKED FiscalPeriod exists', async () => {
      vi.mocked(prisma.accountLedger.findUnique).mockResolvedValue(existingLedger as any);
      vi.mocked(prisma.journalLine.count).mockResolvedValue(0);
      vi.mocked(prisma.fiscalPeriod.count).mockResolvedValue(1);

      await expect(
        CoaService.updateLedger(adminA, ledgerCashId, { openingBalanceType: 'CREDIT' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'LEDGER_OPENING_BALANCE_OR_CURRENCY_LOCKED',
      });
    });
  });

  // =========================================================================
  // 3. BR-7: Opt-In Financial Controls (Four-Eyes & Date Window)
  // =========================================================================
  describe('BR-7: Financial Controls Governance, Four-Eyes & Posting Date Window', () => {
    const ledgerMap: Record<string, any> = {
      [ledgerCashId]: {
        id: ledgerCashId,
        companyId,
        code: '1001',
        name: 'Main Cash',
        isActive: true,
        paymentClassification: null,
        group: { id: 'g-cash', name: 'Cash in Hand', rootType: 'ASSET' },
      },
      [ledgerBankId]: {
        id: ledgerBankId,
        companyId,
        code: '1002',
        name: 'Operating Bank',
        isActive: true,
        paymentClassification: null,
        group: { id: 'g-bank', name: 'Bank Accounts', rootType: 'ASSET' },
      },
      [ledgerRevId]: {
        id: ledgerRevId,
        companyId,
        code: '4001',
        name: 'Service Revenue',
        isActive: true,
        paymentClassification: null,
        group: { id: 'g-rev', name: 'Revenue', rootType: 'INCOME' },
      },
    };

    beforeEach(() => {
      (prisma.accountLedger.findMany as any).mockImplementation(async ({ where }: any) => {
        if (where?.id?.in) {
          return where.id.in.map((id: string) => ledgerMap[id]).filter(Boolean);
        }
        return Object.values(ledgerMap);
      });
      (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
        return ledgerMap[where.id] ?? null;
      });
    });

    it('defaults all financial controls to OFF when FINANCIAL_CONTROLS_V1 is absent', async () => {
      const controls = await CompanyService.getFinancialControls(companyId);
      expect(controls.manualJournalFourEyesEnabled).toBe(false);
      expect(controls.contraFourEyesEnabled).toBe(false);
      expect(controls.dateWindowControlEnabled).toBe(false);
      expect(controls.maxBackdateDays).toBeNull();
      expect(controls.maxFutureDays).toBeNull();
    });

    it('blocks manual Journal autoPost and creator self-posting (HTTP 403) when manualJournalFourEyesEnabled is ON', async () => {
      vi.mocked(prisma.companySetting.findUnique).mockResolvedValue({
        companyId,
        key: FINANCIAL_CONTROLS_SETTING_KEY,
        value: JSON.stringify({
          manualJournalFourEyesEnabled: true,
          contraFourEyesEnabled: false,
          dateWindowControlEnabled: false,
          maxBackdateDays: null,
          maxFutureDays: null,
        }),
      } as any);

      // autoPost must be rejected with 403
      await expect(
        JournalService.createJournal(adminA, {
          entryDate: '2026-02-15',
          narration: 'Auto-post blocked by four-eyes',
          autoPost: true,
          lines: [
            { ledgerId: ledgerCashId, debit: '100.0000', credit: '0.0000' },
            { ledgerId: ledgerRevId, debit: '0.0000', credit: '100.0000' },
          ],
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FOUR_EYES_AUTO_POST_FORBIDDEN',
      });

      // Creator self-posting a DRAFT must be rejected with 403
      const jrnSelfId = 'cccc0001-1111-4111-8111-111111111111';
      vi.mocked(prisma.journalEntry.findUnique).mockResolvedValueOnce({
        id: jrnSelfId,
        companyId,
        voucherNumber: 'JV-2026-00001',
        entryDate: new Date('2026-02-15T00:00:00.000Z'),
        status: 'DRAFT',
        createdByUserId: adminA.id,
        totalDebit: new Decimal('100.0000'),
        totalCredit: new Decimal('100.0000'),
        lines: [
          { id: 'jl-1', ledgerId: ledgerCashId, debit: new Decimal('100'), credit: new Decimal('0') },
          { id: 'jl-2', ledgerId: ledgerRevId, debit: new Decimal('0'), credit: new Decimal('100') },
        ],
      } as any);

      await expect(
        JournalService.postJournal(adminA, jrnSelfId)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FOUR_EYES_SELF_POST_FORBIDDEN',
      });
    });

    it('blocks Contra autoPost and creator self-posting when contraFourEyesEnabled is ON', async () => {
      vi.mocked(prisma.companySetting.findUnique).mockResolvedValue({
        companyId,
        key: FINANCIAL_CONTROLS_SETTING_KEY,
        value: JSON.stringify({
          manualJournalFourEyesEnabled: false,
          contraFourEyesEnabled: true,
          dateWindowControlEnabled: false,
          maxBackdateDays: null,
          maxFutureDays: null,
        }),
      } as any);

      await expect(
        ContraService.createContraEntry(adminA, {
          entryDate: '2026-02-15',
          sourceLedgerId: ledgerCashId,
          destinationLedgerId: ledgerBankId,
          amount: '500.0000',
          autoPost: true,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FOUR_EYES_AUTO_POST_FORBIDDEN',
      });

      const cvSelfId = 'cccc0002-1111-4111-8111-111111111111';
      vi.mocked(prisma.journalEntry.findUnique).mockResolvedValueOnce({
        id: cvSelfId,
        companyId,
        voucherNumber: 'CV-2026-0001',
        entryDate: new Date('2026-02-15T00:00:00.000Z'),
        status: 'DRAFT',
        createdByUserId: adminA.id,
        totalDebit: new Decimal('500.0000'),
        totalCredit: new Decimal('500.0000'),
        lines: [
          { id: 'jl-1', ledgerId: ledgerBankId, debit: new Decimal('500'), credit: new Decimal('0') },
          { id: 'jl-2', ledgerId: ledgerCashId, debit: new Decimal('0'), credit: new Decimal('500') },
        ],
      } as any);

      await expect(
        ContraService.postContraEntry(adminA, cvSelfId)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FOUR_EYES_SELF_POST_FORBIDDEN',
      });
    });

    it('enforces posting date window limits and allows SUPER_ADMIN override with reason >= 5 chars + atomic WARN audit log', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'));

      vi.mocked(prisma.companySetting.findUnique).mockResolvedValue({
        companyId,
        key: FINANCIAL_CONTROLS_SETTING_KEY,
        value: JSON.stringify({
          manualJournalFourEyesEnabled: false,
          contraFourEyesEnabled: false,
          dateWindowControlEnabled: true,
          maxBackdateDays: 7,
          maxFutureDays: 3,
        }),
      } as any);

      // ADMIN backdating 30 days -> rejected with 403 POSTING_DATE_OUTSIDE_WINDOW
      await expect(
        JournalService.createJournal(adminB, {
          entryDate: '2026-02-10',
          narration: 'Backdated beyond 7 days',
          autoPost: true,
          lines: [
            { ledgerId: ledgerCashId, debit: '100.0000', credit: '0.0000' },
            { ledgerId: ledgerRevId, debit: '0.0000', credit: '100.0000' },
          ],
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'POSTING_DATE_OUTSIDE_WINDOW',
      });

      // SUPER_ADMIN with valid dateOverrideReason succeeds and emits atomic WARN AuditLog
      const overrideCreatedJournal = {
        id: 'cccc0003-1111-4111-8111-111111111111',
        companyId,
        voucherNumber: 'JV-2026-00001',
        entryDate: new Date('2026-02-10T00:00:00.000Z'),
        narration: 'Backdated approved adjustment',
        reference: null,
        status: 'POSTED',
        totalDebit: new Decimal('100.0000'),
        totalCredit: new Decimal('100.0000'),
        postedAt: new Date('2026-03-15T12:00:00.000Z'),
        postedByUserId: superAdmin.id,
        createdByUserId: superAdmin.id,
        createdAt: new Date('2026-03-15T12:00:00.000Z'),
        createdByUser: { fullName: superAdmin.fullName },
        postedByUser: { fullName: superAdmin.fullName },
        lines: [
          { id: 'jl-1', ledgerId: ledgerCashId, debit: new Decimal('100'), credit: new Decimal('0'), lineNumber: 1, ledger: ledgerMap[ledgerCashId] },
          { id: 'jl-2', ledgerId: ledgerRevId, debit: new Decimal('0'), credit: new Decimal('100'), lineNumber: 2, ledger: ledgerMap[ledgerRevId] },
        ],
      } as any;
      vi.mocked(prisma.journalEntry.create).mockResolvedValueOnce(overrideCreatedJournal);
      vi.mocked(prisma.journalEntry.findUnique).mockResolvedValueOnce(overrideCreatedJournal);

      const created = await JournalService.createJournal(superAdmin, {
        entryDate: '2026-02-10',
        narration: 'Backdated approved adjustment',
        autoPost: true,
        dateOverrideReason: 'Year-end auditor reclassification',
        lines: [
          { ledgerId: ledgerCashId, debit: '100.0000', credit: '0.0000' },
          { ledgerId: ledgerRevId, debit: '0.0000', credit: '100.0000' },
        ],
      });

      expect(created.status).toBe('POSTED');
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'DATE_WINDOW_OVERRIDE_USED',
          severity: 'WARN',
        }),
        expect.anything()
      );
    });
  });
});
