import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  JournalService,
  createTrustedInternalJournalContext,
  TrustedInternalJournalSource,
} from '../../src/server/services/journal.service.js';
import { AccountingController } from '../../src/server/controllers/accounting.controller.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ContraController } from '../../src/server/controllers/contra.controller.js';
import { apiRouter } from '../../src/server/routes/api.routes.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked-row' }]),
    $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(prisma)),
    rolePermission: {
      findUnique: vi.fn(),
    },
    accountLedger: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    companyBankAccount: {
      findMany: vi.fn(),
    },
    customer: {
      findMany: vi.fn(),
    },
    companySetting: {
      findUnique: vi.fn(),
    },
    payslip: {
      findMany: vi.fn(),
    },
    journalLine: {
      findFirst: vi.fn(),
    },
    fiscalPeriod: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
    },
    journalEntry: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../src/server/services/document-sequence.service.js', () => ({
  DocumentSequenceService: {
    allocateNextNumber: vi.fn(async (_companyId: string, docType: string) => ({
      formattedNumber: docType === 'CONTRA_VOUCHER' ? 'CV-2026-0001' : 'JV-2026-0001',
      sequenceNumber: 1,
      prefix: docType === 'CONTRA_VOUCHER' ? 'CV' : 'JV',
      fiscalYear: '2026',
    })),
  },
}));

vi.mock('../../src/server/services/work-policy.service.js', () => ({
  WorkPolicyService: {
    getCompanyTimezone: vi.fn().mockResolvedValue('UTC'),
  },
  getLocalCalendarDateStr: vi.fn(() => '2026-03-15'),
}));

describe('Batch 1 — Accounting Security & Ledger Guard Hardening', () => {
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';

  const LEDGER_CASH = 'aaaa0001-1111-4111-8111-111111111111';
  const LEDGER_BANK_MAPPED = 'aaaa0002-1111-4111-8111-111111111111';
  const LEDGER_BANK_UNMAPPED = 'aaaa0003-1111-4111-8111-111111111111';
  const LEDGER_COUNTER_NO_GROUP = 'aaaa0004-1111-4111-8111-111111111111';
  const LEDGER_COUNTER_CASH_GROUP = 'aaaa0005-1111-4111-8111-111111111111';
  const LEDGER_PREPAID_RENT = 'aaaa0006-1111-4111-8111-111111111111';
  const LEDGER_AR = 'aaaa0007-1111-4111-8111-111111111111';
  const LEDGER_FIXED_ASSET = 'aaaa0008-1111-4111-8111-111111111111';
  const LEDGER_EMP_ADVANCE = 'aaaa0009-1111-4111-8111-111111111111';
  const LEDGER_CUSTOMER_LINKED = 'aaaa0010-1111-4111-8111-111111111111';
  const LEDGER_RENT_EXPENSE = 'aaaa0011-1111-4111-8111-111111111111';
  const LEDGER_PAYROLL_SALARY = 'aaaa0012-1111-4111-8111-111111111111';
  const LEDGER_CONFIGURED_PAYROLL = 'aaaa0013-1111-4111-8111-111111111111';
  const LEDGER_LIABILITY = 'aaaa0014-1111-4111-8111-111111111111';
  const LEDGER_SECURITY_DEPOSIT = 'aaaa0015-1111-4111-8111-111111111111';
  const LEDGER_CASH_ADVANCES = 'aaaa0016-1111-4111-8111-111111111111';
  const LEDGER_PETTY_CASH_ADVANCES = 'aaaa0017-1111-4111-8111-111111111111';
  const LEDGER_CASH_DEPOSITS = 'aaaa0018-1111-4111-8111-111111111111';
  const LEDGER_CASH_LOANS = 'aaaa0019-1111-4111-8111-111111111111';
  const LEDGER_CASH_TAXES = 'aaaa0020-1111-4111-8111-111111111111';
  const LEDGER_CLASSIFIED_CASH = 'aaaa0021-1111-4111-8111-111111111111';
  const LEDGER_CLASSIFIED_BANK = 'aaaa0022-1111-4111-8111-111111111111';
  const LEDGER_HISTORY_PAYROLL_POOL = 'aaaa0023-1111-4111-8111-111111111111';
  const LEDGER_BANK_INACTIVE = 'aaaa0024-1111-4111-8111-111111111111';
  const LEDGER_BANK_CROSS_COMPANY = 'aaaa0025-1111-4111-8111-111111111111';

  const creatorOnlyActor: AuthUser = {
    id: 'user-creator-1',
    userId: 'user-creator-1',
    companyId: companyA,
    email: 'clerk@company.com',
    fullName: 'Accounting Clerk',
    role: 'VICE_ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const approverActor: AuthUser = {
    id: 'user-approver-1',
    userId: 'user-approver-1',
    companyId: companyA,
    email: 'admin@company.com',
    fullName: 'Finance Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const makeRes = () => {
    const res: any = {
      statusCode: 200,
      body: undefined,
      status: vi.fn(function (code: number) {
        res.statusCode = code;
        return res;
      }),
      json: vi.fn(function (payload: unknown) {
        res.body = payload;
        return res;
      }),
    };
    return res;
  };

  const defaultLedgersById: Record<string, any> = {
    [LEDGER_CASH]: {
      id: LEDGER_CASH,
      companyId: companyA,
      code: '1001',
      name: 'Main Cash Box',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-cash',
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    },
    [LEDGER_BANK_MAPPED]: {
      id: LEDGER_BANK_MAPPED,
      companyId: companyA,
      code: '1010',
      name: 'HDFC Operating Account',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-bank',
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    },
    [LEDGER_BANK_UNMAPPED]: {
      id: LEDGER_BANK_UNMAPPED,
      companyId: companyA,
      code: '1011',
      name: 'Operating Bank Account',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-bank',
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    },
    [LEDGER_COUNTER_NO_GROUP]: {
      id: LEDGER_COUNTER_NO_GROUP,
      companyId: companyA,
      code: '1012',
      name: 'Head Office Counter',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_COUNTER_CASH_GROUP]: {
      id: LEDGER_COUNTER_CASH_GROUP,
      companyId: companyA,
      code: '1013',
      name: 'Head Office Counter',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-cash',
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    },
    [LEDGER_PREPAID_RENT]: {
      id: LEDGER_PREPAID_RENT,
      companyId: companyA,
      code: '1200',
      name: 'Prepaid Rent',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_AR]: {
      id: LEDGER_AR,
      companyId: companyA,
      code: '1100',
      name: 'Accounts Receivable',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-ar',
      group: { id: 'grp-ar', name: 'Sundry Debtors', rootType: 'ASSET' },
    },
    [LEDGER_FIXED_ASSET]: {
      id: LEDGER_FIXED_ASSET,
      companyId: companyA,
      code: '1500',
      name: 'Office Equipment',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-fa',
      group: { id: 'grp-fa', name: 'Fixed Assets', rootType: 'ASSET' },
    },
    [LEDGER_EMP_ADVANCE]: {
      id: LEDGER_EMP_ADVANCE,
      companyId: companyA,
      code: '1250',
      name: 'Employee Advance',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_SECURITY_DEPOSIT]: {
      id: LEDGER_SECURITY_DEPOSIT,
      companyId: companyA,
      code: '1260',
      name: 'Security Deposit',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_CUSTOMER_LINKED]: {
      id: LEDGER_CUSTOMER_LINKED,
      companyId: companyA,
      code: '1120',
      name: 'Acme Client Cash Control',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-cash',
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    },
    [LEDGER_RENT_EXPENSE]: {
      id: LEDGER_RENT_EXPENSE,
      companyId: companyA,
      code: '5010',
      name: 'Office Rent',
      isActive: true,
      paymentClassification: 'OPERATING_EXPENSE',
      groupId: 'grp-exp',
      group: { id: 'grp-exp', name: 'Indirect Expenses', rootType: 'EXPENSE' },
    },
    [LEDGER_PAYROLL_SALARY]: {
      id: LEDGER_PAYROLL_SALARY,
      companyId: companyA,
      code: '5100',
      name: 'Staff Salaries',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-exp',
      group: { id: 'grp-exp', name: 'Direct Expenses', rootType: 'EXPENSE' },
    },
    [LEDGER_CONFIGURED_PAYROLL]: {
      id: LEDGER_CONFIGURED_PAYROLL,
      companyId: companyA,
      code: '5199',
      name: 'General Operating Pool',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-exp',
      group: { id: 'grp-exp', name: 'Indirect Expenses', rootType: 'EXPENSE' },
    },
    [LEDGER_LIABILITY]: {
      id: LEDGER_LIABILITY,
      companyId: companyA,
      code: '2100',
      name: 'Payroll Payable',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-liab',
      group: { id: 'grp-liab', name: 'Current Liabilities', rootType: 'LIABILITY' },
    },
    [LEDGER_CASH_ADVANCES]: {
      id: LEDGER_CASH_ADVANCES,
      companyId: companyA,
      code: '1261',
      name: 'Cash Advances',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_PETTY_CASH_ADVANCES]: {
      id: LEDGER_PETTY_CASH_ADVANCES,
      companyId: companyA,
      code: '1262',
      name: 'Petty Cash Advances',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-cash',
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    },
    [LEDGER_CASH_DEPOSITS]: {
      id: LEDGER_CASH_DEPOSITS,
      companyId: companyA,
      code: '1263',
      name: 'Cash Deposits',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_CASH_LOANS]: {
      id: LEDGER_CASH_LOANS,
      companyId: companyA,
      code: '1264',
      name: 'Cash Loans',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_CASH_TAXES]: {
      id: LEDGER_CASH_TAXES,
      companyId: companyA,
      code: '1265',
      name: 'Cash Taxes',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-other-asset',
      group: { id: 'grp-other-asset', name: 'Current Assets', rootType: 'ASSET' },
    },
    [LEDGER_CLASSIFIED_CASH]: {
      id: LEDGER_CLASSIFIED_CASH,
      companyId: companyA,
      code: '1266',
      name: 'Petty Cash',
      isActive: true,
      paymentClassification: 'OPERATING_EXPENSE',
      groupId: 'grp-cash',
      group: { id: 'grp-cash', name: 'Cash in Hand', rootType: 'ASSET' },
    },
    [LEDGER_CLASSIFIED_BANK]: {
      id: LEDGER_CLASSIFIED_BANK,
      companyId: companyA,
      code: '1267',
      name: 'ICICI Salary Bank',
      isActive: true,
      paymentClassification: 'EMPLOYEE_PAYABLE',
      groupId: 'grp-bank',
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    },
    [LEDGER_HISTORY_PAYROLL_POOL]: {
      id: LEDGER_HISTORY_PAYROLL_POOL,
      companyId: companyA,
      code: '5290',
      name: 'General Operations Pool',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-exp',
      group: { id: 'grp-exp', name: 'Operating Expenses', rootType: 'EXPENSE' },
    },
    [LEDGER_BANK_INACTIVE]: {
      id: LEDGER_BANK_INACTIVE,
      companyId: companyA,
      code: '1014',
      name: 'Deactivated Bank Account',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-bank',
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    },
    [LEDGER_BANK_CROSS_COMPANY]: {
      id: LEDGER_BANK_CROSS_COMPANY,
      companyId: companyA,
      code: '1015',
      name: 'Shared Holding Bank',
      isActive: true,
      paymentClassification: null,
      groupId: 'grp-bank',
      group: { id: 'grp-bank', name: 'Bank Accounts', rootType: 'ASSET' },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Realistic PermissionService.hasPermission mock using companyId_role_module_action -> { isGranted } | null.
    // Returning null defers to DEFAULT_ROLE_PERMISSIONS (ADMIN has ACCOUNTING:APPROVE; VICE_ADMIN does not).
    (prisma.rolePermission.findUnique as any).mockImplementation(async ({ where }: any) => {
      const key = where?.companyId_role_module_action;
      if (key?.role === 'VICE_ADMIN' && key?.module === 'ACCOUNTING' && key?.action === 'CREATE') {
        return { isGranted: true };
      }
      if (key?.role === 'VICE_ADMIN' && key?.module === 'ACCOUNTING' && key?.action === 'APPROVE') {
        return { isGranted: false };
      }
      return null;
    });

    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([]);
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue(null);
    (prisma.fiscalPeriod.findUnique as any).mockResolvedValue(null);
    (prisma.fiscalPeriod.count as any).mockResolvedValue(0);

    (prisma.companySetting.findUnique as any).mockResolvedValue(null);
    (prisma.payslip.findMany as any).mockResolvedValue([]);
    (prisma.journalLine.findFirst as any).mockResolvedValue(null);

    (prisma.companyBankAccount.findMany as any).mockImplementation(async ({ where }: any) => {
      if (where?.companyId === companyA) {
        return [
          {
            id: 'cba-a-1',
            ledgerId: LEDGER_BANK_MAPPED,
            bankName: 'HDFC Bank',
            accountHolderName: 'Company A Pvt Ltd',
            accountType: 'CURRENT',
          },
        ];
      }
      return [];
    });

    (prisma.customer.findMany as any).mockImplementation(async ({ where }: any) => {
      if (where?.companyId === companyA) {
        return [{ receivableLedgerId: LEDGER_CUSTOMER_LINKED }];
      }
      return [];
    });

    (prisma.accountLedger.findUnique as any).mockImplementation(async ({ where }: any) => {
      return defaultLedgersById[where?.id] ?? null;
    });

    (prisma.accountLedger.findMany as any).mockImplementation(async ({ where }: any) => {
      if (where?.id?.in) {
        return where.id.in
          .map((id: string) => defaultLedgersById[id])
          .filter((l: any) => l && l.companyId === where.companyId);
      }
      return Object.values(defaultLedgersById).filter(
        (l: any) =>
          l.companyId === where?.companyId &&
          (where?.isActive === undefined || l.isActive === where.isActive) &&
          (!where?.group?.rootType || l.group?.rootType === where.group.rootType)
      );
    });

    const createdJournals = new Map<string, any>();
    (prisma.journalEntry.findFirst as any).mockResolvedValue(null);
    (prisma.journalEntry.updateMany as any).mockResolvedValue({ count: 1 });
    (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
      return createdJournals.get(where?.id) ?? null;
    });
    (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => {
      const id = 'cccc0001-1111-4111-8111-111111111111';
      const record = {
        id,
        companyId: data.companyId,
        voucherNumber: data.voucherNumber,
        idempotencyKey: data.idempotencyKey ?? null,
        entryDate: data.entryDate,
        fiscalPeriodId: data.fiscalPeriodId ?? null,
        narration: data.narration,
        reference: data.reference ?? null,
        status: data.status,
        totalDebit: data.totalDebit,
        totalCredit: data.totalCredit,
        postedAt: data.postedAt ?? null,
        postedByUser: data.postedByUserId ? { fullName: 'Poster' } : null,
        reversedAt: null,
        reversedByUser: null,
        reversalOfId: null,
        createdByUser: { fullName: 'Creator' },
        createdAt: new Date('2026-03-15T00:00:00.000Z'),
        lines: (data.lines?.create || []).map((l: any, idx: number) => ({
          id: `jl-${idx + 1}`,
          ledgerId: l.ledgerId,
          ledger: {
            code: defaultLedgersById[l.ledgerId]?.code ?? null,
            name: defaultLedgersById[l.ledgerId]?.name ?? 'Ledger',
            paymentClassification: defaultLedgersById[l.ledgerId]?.paymentClassification ?? null,
            group: defaultLedgersById[l.ledgerId]?.group ?? { name: 'General', rootType: 'ASSET' },
          },
          lineNumber: l.lineNumber,
          debit: l.debit,
          credit: l.credit,
          description: l.description ?? null,
        })),
      };
      createdJournals.set(id, record);
      return record;
    });
  });

  // =========================================================================
  // 1. Manual Journal autoPost Authorization & Forgery Rejection
  // =========================================================================
  describe('Manual Journal autoPost authorization & anti-forgery', () => {
    const validManualPayload = {
      entryDate: '2026-03-15',
      narration: 'Office rent accrual',
      lines: [
        { ledgerId: LEDGER_RENT_EXPENSE, debit: '500.0000', credit: '0.0000' },
        { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '500.0000' },
      ],
    };

    it('rejects manual Journal autoPost:true with 403 in AccountingController when user lacks ACCOUNTING:APPROVE', async () => {
      const createSpy = vi.spyOn(JournalService, 'createJournal');
      const res = makeRes();
      const next = vi.fn();

      await AccountingController.createJournal(
        {
          user: creatorOnlyActor,
          headers: {},
          body: {
            ...validManualPayload,
            autoPost: true,
            // Forged fields injected via HTTP payload must be ignored
            internalContext: { source: 'PAYROLL', allowPayrollExpenseDebit: true },
          },
          correlationId: 'corr-1',
        } as any,
        res,
        next
      );

      expect(res.statusCode).toBe(403);
      expect(res.body?.error?.code).toBe('FORBIDDEN');
      expect(createSpy).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      createSpy.mockRestore();
    });

    it('whitelists fields in AccountingController.createJournal and never forwards internalContext', async () => {
      const createSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: 'je-draft-1',
        status: 'DRAFT',
      } as any);
      const res = makeRes();
      const next = vi.fn();

      await AccountingController.createJournal(
        {
          user: creatorOnlyActor,
          headers: {},
          body: {
            ...validManualPayload,
            autoPost: false,
            internalContext: { source: 'PAYROLL', allowPayrollExpenseDebit: true },
            allowPayrollExpenseDebit: true,
          },
          correlationId: 'corr-whitelist',
        } as any,
        res,
        next
      );

      expect(res.statusCode).toBe(201);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0]).toHaveLength(3);
      expect(createSpy.mock.calls[0][1]).not.toHaveProperty('internalContext');
      expect(createSpy.mock.calls[0][1]).not.toHaveProperty('allowPayrollExpenseDebit');
      createSpy.mockRestore();
    });

    it('rejects manual JournalService.createJournal with autoPost:true and forged plain-object context or PAYROLL- idempotency key', async () => {
      // Forged plain-object context cannot spoof the private Symbol token
      const forgedContext = {
        source: 'PAYROLL',
        allowPayrollExpenseDebit: true,
      } as any;

      await expect(
        JournalService.createJournal(
          creatorOnlyActor,
          {
            ...validManualPayload,
            autoPost: true,
            idempotencyKey: 'PAYROLL-forged-2026-03',
          },
          'corr-forged',
          undefined,
          forgedContext
        )
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    });

    it('allows ordinary manual Journal draft creation (autoPost:false) without ACCOUNTING:APPROVE', async () => {
      const draft = await JournalService.createJournal(creatorOnlyActor, {
        ...validManualPayload,
        autoPost: false,
      });

      expect(draft.status).toBe('DRAFT');
      expect(prisma.journalEntry.create).toHaveBeenCalledTimes(1);
    });

    it('rejects all forged subledger idempotency prefixes and forged context objects on manual autoPost and payroll debit (G9)', async () => {
      const forgedCases: Array<{
        prefix: string;
        forgedSource: string;
      }> = [
        { prefix: 'PAYROLL-2026-03-forged', forgedSource: 'PAYROLL' },
        { prefix: 'INVOICE_ISSUE:inv-forged-1', forgedSource: 'BILLING' },
        { prefix: 'PV_POST:pv-forged-1', forgedSource: 'PAYMENT_VOUCHER' },
        { prefix: 'EXPENSE_AP:exp-forged-1', forgedSource: 'EXPENSE_CLAIM' },
        { prefix: 'RECEIPT:rcpt-forged-1', forgedSource: 'RECEIPT' },
      ];

      for (const { prefix, forgedSource } of forgedCases) {
        const forgedContext = {
          source: forgedSource,
          allowPayrollExpenseDebit: true,
        } as any;

        // 1. Forged prefix + object cannot bypass ACCOUNTING:APPROVE for autoPost:true
        await expect(
          JournalService.createJournal(
            creatorOnlyActor,
            {
              ...validManualPayload,
              autoPost: true,
              idempotencyKey: prefix,
            },
            `corr-${forgedSource}-autopost`,
            undefined,
            forgedContext
          )
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'FORBIDDEN',
        });

        // 2. Forged prefix + object cannot bypass payroll expense debit protection even for an ADMIN
        await expect(
          JournalService.createJournal(
            approverActor,
            {
              entryDate: '2026-03-15',
              narration: `Forged ${forgedSource} payroll debit`,
              autoPost: true,
              idempotencyKey: prefix,
              lines: [
                { ledgerId: LEDGER_PAYROLL_SALARY, debit: '1250.0000', credit: '0.0000' },
                { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '1250.0000' },
              ],
            },
            `corr-${forgedSource}-payroll`,
            undefined,
            forgedContext
          )
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
        });
      }
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();
    });

    it('enforces company-level RolePermission deny/grant overrides, default role matrix, and fail-closed DB errors (M2)', async () => {
      // (a) ADMIN with explicit company-level ACCOUNTING:APPROVE deny override ({ isGranted: false })
      (prisma.rolePermission.findUnique as any).mockImplementation(async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (
          key?.companyId === companyA &&
          key?.role === 'ADMIN' &&
          key?.module === 'ACCOUNTING' &&
          key?.action === 'APPROVE'
        ) {
          return { isGranted: false };
        }
        return null;
      });

      const resJournal = makeRes();
      await AccountingController.createJournal(
        {
          user: approverActor,
          headers: {},
          body: { ...validManualPayload, autoPost: true },
          correlationId: 'corr-admin-denied',
        } as any,
        resJournal,
        vi.fn()
      );
      expect(resJournal.statusCode).toBe(403);
      expect(resJournal.body?.error?.code).toBe('FORBIDDEN');

      await expect(
        JournalService.createJournal(approverActor, { ...validManualPayload, autoPost: true })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      const resContra = makeRes();
      await ContraController.create(
        {
          user: approverActor,
          headers: {},
          body: {
            entryDate: '2026-03-15',
            sourceLedgerId: LEDGER_CASH,
            destinationLedgerId: LEDGER_BANK_MAPPED,
            amount: '500.0000',
            autoPost: true,
          },
          correlationId: 'corr-contra-admin-denied',
        } as any,
        resContra,
        vi.fn()
      );
      expect(resContra.statusCode).toBe(403);
      expect(resContra.body?.error?.code).toBe('FORBIDDEN');

      await expect(
        ContraService.createContraEntry(approverActor, {
          entryDate: '2026-03-15',
          sourceLedgerId: LEDGER_CASH,
          destinationLedgerId: LEDGER_BANK_MAPPED,
          amount: '500.0000',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      // (b) VICE_ADMIN with explicit company-level ACCOUNTING:APPROVE grant override ({ isGranted: true })
      (prisma.rolePermission.findUnique as any).mockImplementation(async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (
          key?.companyId === companyA &&
          key?.role === 'VICE_ADMIN' &&
          key?.module === 'ACCOUNTING' &&
          key?.action === 'APPROVE'
        ) {
          return { isGranted: true };
        }
        return null;
      });

      const grantedJournal = await JournalService.createJournal(creatorOnlyActor, {
        ...validManualPayload,
        autoPost: true,
      });
      expect(grantedJournal.status).toBe('POSTED');

      const grantedContra = await ContraService.createContraEntry(creatorOnlyActor, {
        entryDate: '2026-03-15',
        sourceLedgerId: LEDGER_CASH,
        destinationLedgerId: LEDGER_BANK_MAPPED,
        amount: '250.0000',
        autoPost: true,
      });
      expect(grantedContra.status).toBe('POSTED');

      // (c) No DB override (returns null) -> default role matrix governs (ADMIN allowed, VICE_ADMIN denied)
      (prisma.rolePermission.findUnique as any).mockResolvedValue(null);

      const defaultAdminJournal = await JournalService.createJournal(approverActor, {
        ...validManualPayload,
        autoPost: true,
      });
      expect(defaultAdminJournal.status).toBe('POSTED');

      await expect(
        JournalService.createJournal(creatorOnlyActor, { ...validManualPayload, autoPost: true })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      // (d) Permission DB failure fails closed (403 FORBIDDEN even for ADMIN)
      (prisma.rolePermission.findUnique as any).mockRejectedValue(new Error('DB lookup timeout'));

      await expect(
        JournalService.createJournal(approverActor, { ...validManualPayload, autoPost: true })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      await expect(
        ContraService.createContraEntry(approverActor, {
          entryDate: '2026-03-15',
          sourceLedgerId: LEDGER_CASH,
          destinationLedgerId: LEDGER_BANK_MAPPED,
          amount: '250.0000',
          autoPost: true,
        })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
    });
  });

  // =========================================================================
  // 2. Trusted Internal Subledger Posting Contexts
  // =========================================================================
  describe('Trusted internal Symbol-backed posting contexts', () => {
    const allSources: TrustedInternalJournalSource[] = [
      'PAYROLL',
      'BILLING',
      'PAYMENT_VOUCHER',
      'EXPENSE_CLAIM',
      'RECEIPT',
    ];

    it.each(allSources)(
      'allows trusted internal %s context to autoPost:true even when actor lacks ACCOUNTING:APPROVE',
      async (source) => {
        const result = await JournalService.createJournal(
          creatorOnlyActor,
          {
            entryDate: '2026-03-15',
            narration: `Internal ${source} posting`,
            autoPost: true,
            lines: [
              { ledgerId: LEDGER_RENT_EXPENSE, debit: '250.0000', credit: '0.0000' },
              { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '250.0000' },
            ],
          },
          undefined,
          undefined,
          createTrustedInternalJournalContext(source)
        );

        expect(result.status).toBe('POSTED');
      }
    );

    it('allows ONLY trusted PAYROLL context to debit a protected Payroll Expense ledger', async () => {
      const payrollResult = await JournalService.createJournal(
        creatorOnlyActor,
        {
          entryDate: '2026-03-15',
          narration: 'Monthly Payroll Run',
          autoPost: true,
          lines: [
            { ledgerId: LEDGER_PAYROLL_SALARY, debit: '10000.0000', credit: '0.0000' },
            { ledgerId: LEDGER_LIABILITY, debit: '0.0000', credit: '10000.0000' },
          ],
        },
        undefined,
        undefined,
        createTrustedInternalJournalContext('PAYROLL')
      );

      expect(payrollResult.status).toBe('POSTED');

      for (const nonPayrollSource of ['BILLING', 'PAYMENT_VOUCHER', 'EXPENSE_CLAIM', 'RECEIPT'] as const) {
        await expect(
          JournalService.createJournal(
            approverActor,
            {
              entryDate: '2026-03-15',
              narration: `Disallowed ${nonPayrollSource} debit on payroll expense`,
              autoPost: true,
              lines: [
                { ledgerId: LEDGER_PAYROLL_SALARY, debit: '500.0000', credit: '0.0000' },
                { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '500.0000' },
              ],
            },
            undefined,
            undefined,
            createTrustedInternalJournalContext(nonPayrollSource)
          )
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
        });
      }
    });
  });

  // =========================================================================
  // 3. Payroll Expense Protection on Manual Journals (Create & TOCTOU Post)
  // =========================================================================
  describe('Payroll expense debit guard on manual createJournal and postJournal', () => {
    it('rejects manual Journal draft and auto-post debiting auto-discovered Payroll Expense ledger', async () => {
      for (const autoPost of [false, true]) {
        await expect(
          JournalService.createJournal(approverActor, {
            entryDate: '2026-03-15',
            narration: 'Manual salary journal attempt',
            autoPost,
            lines: [
              { ledgerId: LEDGER_PAYROLL_SALARY, debit: '1200.0000', credit: '0.0000' },
              { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '1200.0000' },
            ],
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
        });
      }
    });

    it('blocks TOCTOU bypass in JournalService.postJournal when a draft debits a ledger later configured in PAYROLL_EXPENSE_LEDGER_ID', async () => {
      // Step 1: Ledger is not yet configured as PAYROLL_EXPENSE_LEDGER_ID -> draft succeeds
      const draft = await JournalService.createJournal(creatorOnlyActor, {
        entryDate: '2026-03-15',
        narration: 'Draft before payroll setting change',
        autoPost: false,
        lines: [
          { ledgerId: LEDGER_CONFIGURED_PAYROLL, debit: '900.0000', credit: '0.0000' },
          { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '900.0000' },
        ],
      });
      expect(draft.status).toBe('DRAFT');

      // Step 2: Before postJournal runs, company configures LEDGER_CONFIGURED_PAYROLL as PAYROLL_EXPENSE_LEDGER_ID
      (prisma.companySetting.findUnique as any).mockResolvedValue({
        value: LEDGER_CONFIGURED_PAYROLL,
      });

      const toctouJournalId = 'bbbb0001-1111-4111-8111-111111111111';
      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: toctouJournalId,
        companyId: companyA,
        voucherNumber: 'JV-2026-0001',
        entryDate: new Date('2026-03-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Draft before payroll setting change',
        status: 'DRAFT',
        totalDebit: '900.0000',
        totalCredit: '900.0000',
        lines: [
          {
            id: 'jl-1',
            ledgerId: LEDGER_CONFIGURED_PAYROLL,
            debit: '900.0000',
            credit: '0.0000',
          },
          {
            id: 'jl-2',
            ledgerId: LEDGER_CASH,
            debit: '0.0000',
            credit: '900.0000',
          },
        ],
      });

      await expect(JournalService.postJournal(approverActor, toctouJournalId)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
      });
      expect(prisma.journalEntry.update).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('rejects manual createJournal and TOCTOU postJournal when a non-obvious expense ledger is protected via POSTED_PAYROLL_HISTORY (G1)', async () => {
      // Ledger "General Operations Pool" has no payroll keywords and is not configured in PAYROLL_EXPENSE_LEDGER_ID.
      // It is protected strictly via posted payroll history (payslip -> posted journalLine debit).
      (prisma.payslip.findMany as any).mockResolvedValue([
        { journalEntryId: 'je-posted-payroll-hist-1' },
      ]);
      (prisma.journalLine.findFirst as any).mockImplementation(async ({ where }: any) => {
        if (where?.companyId === companyA && where?.ledgerId === LEDGER_HISTORY_PAYROLL_POOL) {
          return { id: 'jl-payroll-hist-1', ledgerId: LEDGER_HISTORY_PAYROLL_POOL };
        }
        return null;
      });

      // Manual draft & autoPost both rejected
      for (const autoPost of [false, true]) {
        await expect(
          JournalService.createJournal(approverActor, {
            entryDate: '2026-03-15',
            narration: 'Manual debit to historically used payroll ledger',
            autoPost,
            lines: [
              { ledgerId: LEDGER_HISTORY_PAYROLL_POOL, debit: '750.0000', credit: '0.0000' },
              { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '750.0000' },
            ],
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
        });
      }
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();

      // TOCTOU postJournal on pre-existing draft also rejected without mutating journal status
      const histDraftId = 'bbbb0009-1111-4111-8111-111111111111';
      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: histDraftId,
        companyId: companyA,
        voucherNumber: 'JV-2026-0099',
        entryDate: new Date('2026-03-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Draft created prior to payroll history posting',
        status: 'DRAFT',
        totalDebit: '750.0000',
        totalCredit: '750.0000',
        lines: [
          {
            id: 'jl-h1',
            ledgerId: LEDGER_HISTORY_PAYROLL_POOL,
            debit: '750.0000',
            credit: '0.0000',
          },
          {
            id: 'jl-h2',
            ledgerId: LEDGER_CASH,
            debit: '0.0000',
            credit: '750.0000',
          },
        ],
      });

      await expect(JournalService.postJournal(approverActor, histDraftId)).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
      });
      expect(prisma.journalEntry.update).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('handles manual credit-only line on a payroll-protected ledger without creating or permitting a manual debit (G9)', async () => {
      // Credit-only line on payroll expense (e.g., manual expense recovery) does not debit the protected ledger
      const creditOnlyJournal = await JournalService.createJournal(approverActor, {
        entryDate: '2026-03-15',
        narration: 'Overpaid salary refund credit adjustment',
        autoPost: true,
        lines: [
          { ledgerId: LEDGER_CASH, debit: '300.0000', credit: '0.0000' },
          { ledgerId: LEDGER_PAYROLL_SALARY, debit: '0.0000', credit: '300.0000' },
        ],
      });
      expect(creditOnlyJournal.status).toBe('POSTED');
      const salaryLine = creditOnlyJournal.lines.find((l) => l.ledgerId === LEDGER_PAYROLL_SALARY);
      expect(salaryLine?.debit).toBe('0.0000');
      expect(salaryLine?.credit).toBe('300.0000');

      // Any manual debit to the protected payroll ledger (even alongside a credit) remains strictly blocked
      await expect(
        JournalService.createJournal(approverActor, {
          entryDate: '2026-03-15',
          narration: 'Attempt to sneak debit alongside credit on payroll ledger',
          autoPost: true,
          lines: [
            { ledgerId: LEDGER_PAYROLL_SALARY, debit: '100.0000', credit: '0.0000' },
            { ledgerId: LEDGER_PAYROLL_SALARY, debit: '0.0000', credit: '100.0000' },
          ],
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_EXPENSE_LEDGER_PROTECTED',
      });
    });

    it('rejects posting a CV-* Contra draft through generic JournalService.postJournal', async () => {
      const contraDraftId = 'bbbb0002-1111-4111-8111-111111111111';
      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: contraDraftId,
        companyId: companyA,
        voucherNumber: 'CV-2026-0001',
        entryDate: new Date('2026-03-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Cash deposit',
        status: 'DRAFT',
        totalDebit: '500.0000',
        totalCredit: '500.0000',
        lines: [
          { id: 'jl-1', ledgerId: LEDGER_BANK_MAPPED, debit: '500.0000', credit: '0.0000' },
          { id: 'jl-2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '500.0000' },
        ],
      });

      await expect(
        JournalService.postJournal(approverActor, contraDraftId)
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'CONTRA_JOURNAL_POST_FORBIDDEN',
      });
      expect(prisma.journalEntry.update).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 4. Manual Contra autoPost Authorization Hardening
  // =========================================================================
  describe('Manual Contra autoPost authorization', () => {
    const validContraPayload = {
      entryDate: '2026-03-15',
      sourceLedgerId: LEDGER_CASH,
      destinationLedgerId: LEDGER_BANK_MAPPED,
      amount: '1500.0000',
      narration: 'Deposit cash to HDFC',
    };

    it('rejects ContraController.create with autoPost:true and HTTP 403 when user lacks ACCOUNTING:APPROVE', async () => {
      const createSpy = vi.spyOn(ContraService, 'createContraEntry');
      const res = makeRes();
      const next = vi.fn();

      await ContraController.create(
        {
          user: creatorOnlyActor,
          headers: {},
          body: { ...validContraPayload, autoPost: true },
          correlationId: 'corr-contra-403',
        } as any,
        res,
        next
      );

      expect(res.statusCode).toBe(403);
      expect(res.body?.error?.code).toBe('FORBIDDEN');
      expect(createSpy).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      createSpy.mockRestore();
    });

    it('rejects ContraService.createContraEntry with autoPost:true and HTTP 403 when user lacks ACCOUNTING:APPROVE', async () => {
      await expect(
        ContraService.createContraEntry(creatorOnlyActor, {
          ...validContraPayload,
          autoPost: true,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    });

    it('allows Contra draft creation (autoPost:false) without ACCOUNTING:APPROVE', async () => {
      const draft = await ContraService.createContraEntry(creatorOnlyActor, {
        ...validContraPayload,
        autoPost: false,
      });

      expect(draft.status).toBe('DRAFT');
      expect(draft.contraType).toBe('CASH_TO_BANK');
    });
  });

  // =========================================================================
  // 5. Strict Contra Cash & Mapped-Bank Classification & Enforcement
  // =========================================================================
  describe('Strict Contra ledger classification & enforcement', () => {
    it('classifies Head Office Counter as OTHER_ASSET without a Cash group and CASH when in Cash in Hand group', () => {
      expect(ContraService.classifyAccountType('Head Office Counter', 'Current Assets')).toBe(
        'OTHER_ASSET'
      );
      expect(ContraService.classifyAccountType('Head Office Counter', 'Cash in Hand')).toBe('CASH');
    });

    it('classifies Prepaid Rent, AR, Fixed Assets, Employee Advance, Security Deposit, and customer-linked ledgers as OTHER_ASSET', () => {
      expect(ContraService.classifyAccountType('Prepaid Rent', 'Current Assets')).toBe(
        'OTHER_ASSET'
      );
      expect(ContraService.classifyAccountType('Accounts Receivable', 'Sundry Debtors')).toBe(
        'OTHER_ASSET'
      );
      expect(ContraService.classifyAccountType('Office Equipment', 'Fixed Assets')).toBe(
        'OTHER_ASSET'
      );
      expect(ContraService.classifyAccountType('Employee Advance', 'Current Assets')).toBe(
        'OTHER_ASSET'
      );
      expect(ContraService.classifyAccountType('Security Deposit', 'Current Assets')).toBe(
        'OTHER_ASSET'
      );
      expect(
        ContraService.classifyAccountType('Acme Client Cash Control', 'Cash in Hand', {
          isCustomerReceivable: true,
        })
      ).toBe('OTHER_ASSET');
    });

    it('rejects unmapped bank-named ledgers and cross-company/inactive bank accounts as OTHER_ASSET', async () => {
      expect(
        ContraService.classifyAccountType('Operating Bank Account', 'Bank Accounts', {
          isMappedActiveBank: false,
        })
      ).toBe('OTHER_ASSET');

      expect(
        ContraService.classifyAccountType('HDFC Operating Account', 'Bank Accounts', {
          isMappedActiveBank: true,
        })
      ).toBe('BANK');

      // Rejects unmapped bank-named ledger on createContraEntry
      await expect(
        ContraService.createContraEntry(approverActor, {
          entryDate: '2026-03-15',
          sourceLedgerId: LEDGER_CASH,
          destinationLedgerId: LEDGER_BANK_UNMAPPED,
          amount: '100.0000',
          autoPost: false,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
      });

      // Rejects Head Office Counter without Cash group, Prepaid Rent, AR, Fixed Assets, Employee Advance
      for (const disallowedLedgerId of [
        LEDGER_COUNTER_NO_GROUP,
        LEDGER_PREPAID_RENT,
        LEDGER_AR,
        LEDGER_FIXED_ASSET,
        LEDGER_EMP_ADVANCE,
        LEDGER_SECURITY_DEPOSIT,
        LEDGER_CUSTOMER_LINKED,
      ]) {
        await expect(
          ContraService.createContraEntry(approverActor, {
            entryDate: '2026-03-15',
            sourceLedgerId: LEDGER_CASH,
            destinationLedgerId: disallowedLedgerId,
            amount: '100.0000',
            autoPost: false,
          })
        ).rejects.toMatchObject({
          statusCode: 400,
        });
      }

      // Accepts Head Office Counter when in Cash in Hand group
      const cashTransfer = await ContraService.createContraEntry(approverActor, {
        entryDate: '2026-03-15',
        sourceLedgerId: LEDGER_CASH,
        destinationLedgerId: LEDGER_COUNTER_CASH_GROUP,
        amount: '100.0000',
        autoPost: false,
      });
      expect(cashTransfer.contraType).toBe('CASH_TO_CASH');
    });

    it('re-validates bank mapping at postContraEntry and rejects if CompanyBankAccount was deactivated or unmapped', async () => {
      // Simulate bank account deactivated before posting the draft
      const contraUnmappedPostId = 'bbbb0003-1111-4111-8111-111111111111';
      (prisma.companyBankAccount.findMany as any).mockResolvedValue([]);
      (prisma.journalEntry.findUnique as any).mockResolvedValue({
        id: contraUnmappedPostId,
        companyId: companyA,
        voucherNumber: 'CV-2026-0002',
        entryDate: new Date('2026-03-15T00:00:00.000Z'),
        fiscalPeriodId: null,
        narration: 'Deposit before bank account deactivation',
        status: 'DRAFT',
        totalDebit: '500.0000',
        totalCredit: '500.0000',
        lines: [
          {
            id: 'jl-1',
            ledgerId: LEDGER_BANK_MAPPED,
            debit: '500.0000',
            credit: '0.0000',
            ledger: defaultLedgersById[LEDGER_BANK_MAPPED],
          },
          {
            id: 'jl-2',
            ledgerId: LEDGER_CASH,
            debit: '0.0000',
            credit: '500.0000',
            ledger: defaultLedgersById[LEDGER_CASH],
          },
        ],
      });

      await expect(
        ContraService.postContraEntry(approverActor, contraUnmappedPostId)
      ).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(prisma.journalEntry.update).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('rejects plural non-cash asset ledgers containing Cash/Petty terms while preserving legitimate Cash ledgers (M1)', async () => {
      // Plural non-cash asset ledgers must all classify as OTHER_ASSET
      const pluralDisallowedCases: Array<[string, string]> = [
        ['Cash Advances', 'Current Assets'],
        ['Petty Cash Advances', 'Cash in Hand'],
        ['Cash Deposits', 'Current Assets'],
        ['Cash Loans', 'Current Assets'],
        ['Cash Taxes', 'Current Assets'],
        ['Employee Advances', 'Current Assets'],
        ['Security Deposits', 'Current Assets'],
        ['Cash Investments', 'Current Assets'],
        ['Cash Receivables', 'Current Assets'],
        ['Petty Cash Debtors', 'Cash in Hand'],
      ];
      for (const [name, group] of pluralDisallowedCases) {
        expect(ContraService.classifyAccountType(name, group)).toBe('OTHER_ASSET');
      }

      // Singular regression cases remain OTHER_ASSET
      for (const [name, group] of [
        ['Cash Advance', 'Current Assets'],
        ['Petty Cash Advance', 'Cash in Hand'],
        ['Cash Deposit', 'Current Assets'],
        ['Cash Loan', 'Current Assets'],
        ['Cash Tax', 'Current Assets'],
      ] as Array<[string, string]>) {
        expect(ContraService.classifyAccountType(name, group)).toBe('OTHER_ASSET');
      }

      // Legitimate Cash ledgers remain CASH
      for (const [name, group] of [
        ['Main Cash Box', 'Cash in Hand'],
        ['Petty Cash', 'Current Assets'],
        ['Head Office Counter', 'Cash in Hand'],
        ['Branch Vault', 'Current Assets'],
        ['Front Desk Till', 'Current Assets'],
        ['Cash Drawer', 'Current Assets'],
      ] as Array<[string, string]>) {
        expect(ContraService.classifyAccountType(name, group)).toBe('CASH');
      }

      // Service-level exclusion in getEligibleLedgers, createContraEntry, and postContraEntry
      const eligible = await ContraService.getEligibleLedgers(companyA);
      const eligibleIds = eligible.ledgers.map((l) => l.id);

      const pluralLedgerIds = [
        LEDGER_CASH_ADVANCES,
        LEDGER_PETTY_CASH_ADVANCES,
        LEDGER_CASH_DEPOSITS,
        LEDGER_CASH_LOANS,
        LEDGER_CASH_TAXES,
      ];

      for (let i = 0; i < pluralLedgerIds.length; i++) {
        const ledgerId = pluralLedgerIds[i];
        expect(eligibleIds).not.toContain(ledgerId);

        await expect(
          ContraService.createContraEntry(approverActor, {
            entryDate: '2026-03-15',
            sourceLedgerId: LEDGER_CASH,
            destinationLedgerId: ledgerId,
            amount: '200.0000',
            autoPost: false,
          })
        ).rejects.toMatchObject({ statusCode: 400 });

        const postId = `bbbb001${i}-1111-4111-8111-111111111111`;
        (prisma.companyBankAccount.findMany as any).mockClear();
        (prisma.journalEntry.findUnique as any).mockResolvedValue({
          id: postId,
          companyId: companyA,
          voucherNumber: 'CV-2026-0091',
          entryDate: new Date('2026-03-15T00:00:00.000Z'),
          fiscalPeriodId: null,
          narration: 'Draft with plural non-cash asset',
          status: 'DRAFT',
          totalDebit: '200.0000',
          totalCredit: '200.0000',
          lines: [
            { id: 'jl-p1', ledgerId, debit: '200.0000', credit: '0.0000', ledger: defaultLedgersById[ledgerId] },
            { id: 'jl-p2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '200.0000', ledger: defaultLedgersById[LEDGER_CASH] },
          ],
        });

        await expect(ContraService.postContraEntry(approverActor, postId)).rejects.toMatchObject({
          statusCode: 400,
        });
        expect(prisma.companyBankAccount.findMany).toHaveBeenCalled();
      }
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('filters CompanyBankAccount strictly by actor companyId, isActive:true, and non-null ledgerId across getEligibleLedgers, createContraEntry, and postContraEntry (G2, G3)', async () => {
      // Simulate a backing bank account table containing:
      // 1) Active same-company mapped bank (LEDGER_BANK_MAPPED)
      // 2) Inactive same-company mapped bank (LEDGER_BANK_INACTIVE)
      // 3) Active OTHER-company mapped bank (LEDGER_BANK_CROSS_COMPANY owned by companyB)
      const bankAccountTable = [
        {
          id: 'cba-a-active',
          companyId: companyA,
          isActive: true,
          ledgerId: LEDGER_BANK_MAPPED,
          bankName: 'HDFC Bank',
          accountHolderName: 'Company A Pvt Ltd',
          accountType: 'CURRENT',
        },
        {
          id: 'cba-a-inactive',
          companyId: companyA,
          isActive: false,
          ledgerId: LEDGER_BANK_INACTIVE,
          bankName: 'Closed Bank',
          accountHolderName: 'Company A Pvt Ltd',
          accountType: 'CURRENT',
        },
        {
          id: 'cba-b-active',
          companyId: companyB,
          isActive: true,
          ledgerId: LEDGER_BANK_CROSS_COMPANY,
          bankName: 'Company B Bank',
          accountHolderName: 'Company B LLC',
          accountType: 'CURRENT',
        },
      ];

      (prisma.companyBankAccount.findMany as any).mockImplementation(async ({ where }: any) => {
        return bankAccountTable.filter(
          (row) =>
            (where?.companyId === undefined || row.companyId === where.companyId) &&
            (where?.isActive === undefined || row.isActive === where.isActive) &&
            (where?.ledgerId?.not !== null || row.ledgerId !== null)
        );
      });

      const expectedWhere = {
        companyId: companyA,
        isActive: true,
        ledgerId: { not: null },
      };

      // 1. getEligibleLedgers queries with exact tenant + active + non-null ledgerId filter
      const eligible = await ContraService.getEligibleLedgers(companyA);
      expect(prisma.companyBankAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expectedWhere })
      );
      const ids = eligible.ledgers.map((l) => l.id);
      expect(ids).toContain(LEDGER_BANK_MAPPED);
      expect(ids).not.toContain(LEDGER_BANK_INACTIVE);
      expect(ids).not.toContain(LEDGER_BANK_CROSS_COMPANY);

      // 2. createContraEntry queries with exact filter and rejects both inactive and cross-company bank ledgers
      for (const blockedBankId of [LEDGER_BANK_INACTIVE, LEDGER_BANK_CROSS_COMPANY]) {
        (prisma.companyBankAccount.findMany as any).mockClear();
        await expect(
          ContraService.createContraEntry(approverActor, {
            entryDate: '2026-03-15',
            sourceLedgerId: LEDGER_CASH,
            destinationLedgerId: blockedBankId,
            amount: '350.0000',
            autoPost: false,
          })
        ).rejects.toMatchObject({ statusCode: 400 });

        expect(prisma.companyBankAccount.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expectedWhere })
        );
      }

      // 3. postContraEntry queries with exact filter and rejects both inactive and cross-company bank ledgers
      const blockedBankIds = [LEDGER_BANK_INACTIVE, LEDGER_BANK_CROSS_COMPANY];
      for (let i = 0; i < blockedBankIds.length; i++) {
        const blockedBankId = blockedBankIds[i];
        (prisma.companyBankAccount.findMany as any).mockClear();
        const postId = `bbbb002${i}-1111-4111-8111-111111111111`;
        (prisma.journalEntry.findUnique as any).mockResolvedValue({
          id: postId,
          companyId: companyA,
          voucherNumber: 'CV-2026-0092',
          entryDate: new Date('2026-03-15T00:00:00.000Z'),
          fiscalPeriodId: null,
          narration: 'Draft targeting inactive or cross-company bank',
          status: 'DRAFT',
          totalDebit: '350.0000',
          totalCredit: '350.0000',
          lines: [
            { id: 'jl-b1', ledgerId: blockedBankId, debit: '350.0000', credit: '0.0000', ledger: defaultLedgersById[blockedBankId] },
            { id: 'jl-b2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '350.0000', ledger: defaultLedgersById[LEDGER_CASH] },
          ],
        });

        await expect(ContraService.postContraEntry(approverActor, postId)).rejects.toMatchObject({
          statusCode: 400,
        });
        expect(prisma.companyBankAccount.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: expectedWhere })
        );
      }
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });

    it('excludes ledgers with non-null paymentClassification even when named Petty Cash or mapped as an active Bank (G4)', async () => {
      // Direct classifier checks
      expect(
        ContraService.classifyAccountType('Petty Cash', 'Cash in Hand', {
          paymentClassification: 'OPERATING_EXPENSE',
        })
      ).toBe('OTHER_ASSET');
      expect(
        ContraService.classifyAccountType('ICICI Salary Bank', 'Bank Accounts', {
          isMappedActiveBank: true,
          paymentClassification: 'EMPLOYEE_PAYABLE',
        })
      ).toBe('OTHER_ASSET');

      // Map LEDGER_CLASSIFIED_BANK as an active same-company Bank account to prove paymentClassification still excludes it
      (prisma.companyBankAccount.findMany as any).mockImplementation(async ({ where }: any) => {
        if (where?.companyId === companyA) {
          return [
            {
              id: 'cba-a-1',
              ledgerId: LEDGER_BANK_MAPPED,
              bankName: 'HDFC Bank',
              accountHolderName: 'Company A Pvt Ltd',
              accountType: 'CURRENT',
            },
            {
              id: 'cba-a-classified',
              ledgerId: LEDGER_CLASSIFIED_BANK,
              bankName: 'ICICI Bank',
              accountHolderName: 'Company A Pvt Ltd',
              accountType: 'CURRENT',
            },
          ];
        }
        return [];
      });

      const eligible = await ContraService.getEligibleLedgers(companyA);
      const ids = eligible.ledgers.map((l) => l.id);
      expect(ids).not.toContain(LEDGER_CLASSIFIED_CASH);
      expect(ids).not.toContain(LEDGER_CLASSIFIED_BANK);

      const classifiedIds = [LEDGER_CLASSIFIED_CASH, LEDGER_CLASSIFIED_BANK];
      for (let i = 0; i < classifiedIds.length; i++) {
        const classifiedId = classifiedIds[i];
        await expect(
          ContraService.createContraEntry(approverActor, {
            entryDate: '2026-03-15',
            sourceLedgerId: LEDGER_CASH,
            destinationLedgerId: classifiedId,
            amount: '150.0000',
            autoPost: false,
          })
        ).rejects.toMatchObject({ statusCode: 400 });

        const postId = `bbbb003${i}-1111-4111-8111-111111111111`;
        (prisma.companyBankAccount.findMany as any).mockClear();
        (prisma.journalEntry.findUnique as any).mockResolvedValue({
          id: postId,
          companyId: companyA,
          voucherNumber: 'CV-2026-0093',
          entryDate: new Date('2026-03-15T00:00:00.000Z'),
          fiscalPeriodId: null,
          narration: 'Draft targeting classified ledger',
          status: 'DRAFT',
          totalDebit: '150.0000',
          totalCredit: '150.0000',
          lines: [
            { id: 'jl-c1', ledgerId: classifiedId, debit: '150.0000', credit: '0.0000', ledger: defaultLedgersById[classifiedId] },
            { id: 'jl-c2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '150.0000', ledger: defaultLedgersById[LEDGER_CASH] },
          ],
        });

        await expect(ContraService.postContraEntry(approverActor, postId)).rejects.toMatchObject({
          statusCode: 400,
        });
        expect(prisma.companyBankAccount.findMany).toHaveBeenCalled();
      }
      expect(prisma.journalEntry.create).not.toHaveBeenCalled();
      expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 6. GET /accounting/contra/eligible-ledgers Route & Tenant Scoping
  // =========================================================================
  describe('Contra eligible-ledgers endpoint wiring & tenant isolation', () => {
    it('registers /accounting/contra/eligible-ledgers and /contra/eligible-ledgers before /:id with auth & ACCOUNTING:VIEW', () => {
      const routes = (apiRouter as any).stack
        .filter((layer: any) => layer.route)
        .map((layer: any) => ({
          path: layer.route.path,
          methods: Object.keys(layer.route.methods),
          handlerCount: layer.route.stack.length,
        }));

      const accountingEligibleIdx = routes.findIndex(
        (r: any) => r.path === '/accounting/contra/eligible-ledgers' && r.methods.includes('get')
      );
      const accountingByIdIdx = routes.findIndex(
        (r: any) => r.path === '/accounting/contra/:id' && r.methods.includes('get')
      );
      const aliasEligibleIdx = routes.findIndex(
        (r: any) => r.path === '/contra/eligible-ledgers' && r.methods.includes('get')
      );
      const aliasByIdIdx = routes.findIndex(
        (r: any) => r.path === '/contra/:id' && r.methods.includes('get')
      );

      expect(accountingEligibleIdx).toBeGreaterThanOrEqual(0);
      expect(accountingByIdIdx).toBeGreaterThan(accountingEligibleIdx);
      expect(routes[accountingEligibleIdx].handlerCount).toBeGreaterThanOrEqual(3);

      expect(aliasEligibleIdx).toBeGreaterThanOrEqual(0);
      expect(aliasByIdIdx).toBeGreaterThan(aliasEligibleIdx);
      expect(routes[aliasEligibleIdx].handlerCount).toBeGreaterThanOrEqual(3);
    });

    it('returns ONLY active Cash and active same-company mapped Bank ledgers and enforces companyId isolation', async () => {
      const res = makeRes();
      const next = vi.fn();

      await ContraController.getEligibleLedgers(
        {
          user: approverActor,
          query: { companyId: companyB }, // Must be ignored; req.user.companyId is authoritative
        } as any,
        res,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);

      const ids = res.body.ledgers.map((l: any) => l.id);
      expect(ids).toEqual([LEDGER_CASH, LEDGER_BANK_MAPPED, LEDGER_COUNTER_CASH_GROUP]);

      expect(res.body.cashLedgers.map((l: any) => l.id)).toEqual([
        LEDGER_CASH,
        LEDGER_COUNTER_CASH_GROUP,
      ]);
      expect(res.body.bankLedgers).toEqual([
        expect.objectContaining({
          id: LEDGER_BANK_MAPPED,
          category: 'BANK',
          bankAccountId: 'cba-a-1',
          bankName: 'HDFC Bank',
          accountHolderName: 'Company A Pvt Ltd',
        }),
      ]);

      // Confirm disallowed assets are excluded
      for (const excludedId of [
        LEDGER_BANK_UNMAPPED,
        LEDGER_COUNTER_NO_GROUP,
        LEDGER_PREPAID_RENT,
        LEDGER_AR,
        LEDGER_FIXED_ASSET,
        LEDGER_EMP_ADVANCE,
        LEDGER_SECURITY_DEPOSIT,
        LEDGER_CUSTOMER_LINKED,
        LEDGER_RENT_EXPENSE,
        LEDGER_PAYROLL_SALARY,
        LEDGER_LIABILITY,
      ]) {
        expect(ids).not.toContain(excludedId);
      }

      // Confirm cross-company query returns zero Company A ledgers
      const companyBResult = await ContraService.getEligibleLedgers(companyB);
      expect(companyBResult.ledgers).toEqual([]);
      expect(companyBResult.cashLedgers).toEqual([]);
      expect(companyBResult.bankLedgers).toEqual([]);
    });
  });
});
