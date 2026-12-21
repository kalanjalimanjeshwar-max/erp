import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraController } from '../../src/server/controllers/contra.controller.js';
import { AccountingController } from '../../src/server/controllers/accounting.controller.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { generateVoucherDocxBuffer } from '../../src/shared/export/docx-builder.js';
import type { AuthUser, ContraEntryItem } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const USER_ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const USER_CHECKER_ID = '33333333-3333-4333-8333-333333333333';
const LEDGER_CASH_MAIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const LEDGER_CASH_PETTY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const LEDGER_BANK_HDFC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const LEDGER_BANK_ICICI = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const LEDGER_OFFICE_EXP = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const LEDGER_SALARY_EXP = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const LEDGER_REVENUE = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const CONTRA_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const JOURNAL_ID = 'ffffffff-ffff-4fff-8fff-fffffffffff1';

const adminActor: AuthUser = {
  id: USER_ADMIN_ID,
  userId: USER_ADMIN_ID,
  companyId: COMPANY_ID,
  email: 'admin@coreerp.test',
  fullName: 'Admin User',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const checkerActor: AuthUser = {
  id: USER_CHECKER_ID,
  userId: USER_CHECKER_ID,
  companyId: COMPANY_ID,
  email: 'checker@coreerp.test',
  fullName: 'Checker User',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const viewerActor: AuthUser = {
  id: '44444444-4444-4444-8444-444444444444',
  userId: '44444444-4444-4444-8444-444444444444',
  companyId: COMPANY_ID,
  email: 'viewer@coreerp.test',
  fullName: 'Read Only User',
  role: 'EMPLOYEE',
  isActive: true,
  tokenVersion: 1,
};

const LEDGER_FIXTURES: Record<string, any> = {
  [LEDGER_CASH_MAIN]: {
    id: LEDGER_CASH_MAIN,
    companyId: COMPANY_ID,
    code: '1001',
    name: 'Cash in Hand',
    rootType: 'ASSET',
    isActive: true,
    group: { name: 'Cash-in-Hand', rootType: 'ASSET' },
  },
  [LEDGER_CASH_PETTY]: {
    id: LEDGER_CASH_PETTY,
    companyId: COMPANY_ID,
    code: '1002',
    name: 'Petty Cash Drawer',
    rootType: 'ASSET',
    isActive: true,
    group: { name: 'Cash-in-Hand', rootType: 'ASSET' },
  },
  [LEDGER_BANK_HDFC]: {
    id: LEDGER_BANK_HDFC,
    companyId: COMPANY_ID,
    code: '1010',
    name: 'HDFC Operating Bank',
    rootType: 'ASSET',
    isActive: true,
    group: { name: 'Bank Accounts', rootType: 'ASSET' },
  },
  [LEDGER_BANK_ICICI]: {
    id: LEDGER_BANK_ICICI,
    companyId: COMPANY_ID,
    code: '1011',
    name: 'ICICI Reserve Bank',
    rootType: 'ASSET',
    isActive: true,
    group: { name: 'Bank Accounts', rootType: 'ASSET' },
  },
  [LEDGER_OFFICE_EXP]: {
    id: LEDGER_OFFICE_EXP,
    companyId: COMPANY_ID,
    code: '5010',
    name: 'Office Supplies Expense',
    rootType: 'EXPENSE',
    isActive: true,
    group: { name: 'Indirect Expenses', rootType: 'EXPENSE' },
  },
  [LEDGER_SALARY_EXP]: {
    id: LEDGER_SALARY_EXP,
    companyId: COMPANY_ID,
    code: '5100',
    name: 'Salaries & Wages Expense',
    rootType: 'EXPENSE',
    isActive: true,
    group: { name: 'Payroll Expenses', rootType: 'EXPENSE' },
  },
  [LEDGER_REVENUE]: {
    id: LEDGER_REVENUE,
    companyId: COMPANY_ID,
    code: '4001',
    name: 'Service Revenue',
    rootType: 'INCOME',
    isActive: true,
    group: { name: 'Direct Income', rootType: 'INCOME' },
  },
};

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('Phase 4 — Contra & Journal Multi-Line Accounting and Draft Lifecycle', () => {
  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
      async (_companyId, role) => role !== 'EMPLOYEE'
    );
    vi.spyOn(CompanyService, 'getFinancialControls').mockResolvedValue({
      backdatedDaysLimit: 365,
      futureDaysLimit: 30,
      contraFourEyesEnabled: false,
      manualJournalFourEyesEnabled: false,
      paymentVoucherFourEyesEnabled: false,
      enforceStrictFiscalPeriods: false,
    } as any);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
      id: COMPANY_ID,
      name: 'CoreERP Demo Ltd',
      currency: 'INR',
      roundingPrecision: 2,
      timezone: 'Asia/Kolkata',
    } as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'CV-2026-0101',
      sequenceNumber: 101,
      prefix: 'CV-2026-',
    } as any);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);

    // Default transaction passthrough using prisma instance
    (prisma as any).$transaction = vi.fn(async (cb: (tx: any) => Promise<any>) => cb(prisma));
    (prisma as any).$queryRaw = vi.fn().mockResolvedValue([{ id: CONTRA_ID }]);

    (prisma as any).companyBankAccount = {
      findMany: vi.fn().mockResolvedValue([
        { ledgerId: LEDGER_BANK_HDFC },
        { ledgerId: LEDGER_BANK_ICICI },
      ]),
    };

    (prisma as any).customer = {
      findMany: vi.fn().mockResolvedValue([]),
    };

    (prisma as any).company = {
      findUnique: vi.fn().mockResolvedValue({
        id: COMPANY_ID,
        timezone: 'Asia/Kolkata',
      }),
    };

    (prisma as any).companySetting = {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    };

    (prisma as any).accountLedger = {
      findMany: vi.fn().mockImplementation(async (args: any) => {
        const ids: string[] = args?.where?.id?.in || [];
        return ids.map((id) => LEDGER_FIXTURES[id]).filter(Boolean);
      }),
      findUnique: vi.fn().mockImplementation(async (args: any) => {
        return LEDGER_FIXTURES[args?.where?.id] || null;
      }),
    };

    (prisma as any).fiscalPeriod = {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    };

    (prisma as any).journalEntry = {
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    };

    (prisma as any).journalLine = {
      deleteMany: vi.fn().mockResolvedValue({ count: 2 }),
      createMany: vi.fn().mockResolvedValue({ count: 2 }),
    };

    (prisma as any).invoice = { findFirst: vi.fn().mockResolvedValue(null) };
    (prisma as any).customerReceipt = { findFirst: vi.fn().mockResolvedValue(null) };
    (prisma as any).payslip = { findFirst: vi.fn().mockResolvedValue(null) };
    (prisma as any).expenseClaim = { findFirst: vi.fn().mockResolvedValue(null) };
    (prisma as any).paymentVoucher = { findFirst: vi.fn().mockResolvedValue(null) };
  });

  it('1. creates a multi-line Contra Voucher (1 source -> 2 destinations) with per-line narrations and no static boilerplate', async () => {
    let capturedCreateData: any = null;
    (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => {
      capturedCreateData = data;
      return {
        id: CONTRA_ID,
        companyId: COMPANY_ID,
        voucherNumber: data.voucherNumber,
        idempotencyKey: data.idempotencyKey,
        entryDate: data.entryDate,
        fiscalPeriodId: null,
        reference: data.reference,
        narration: data.narration,
        status: data.status,
        totalDebit: data.totalDebit,
        totalCredit: data.totalCredit,
        createdByUserId: adminActor.id,
        createdByUser: { fullName: adminActor.fullName },
        postedByUser: null,
        reversedByUser: null,
        createdAt: new Date('2026-04-10T09:00:00.000Z'),
        lines: data.lines.create.map((l: any, idx: number) => ({
          id: `line-${idx + 1}`,
          ...l,
          ledger: LEDGER_FIXTURES[l.ledgerId],
        })),
      };
    });

    const created = await ContraService.createContraEntry(adminActor, {
      entryDate: '2026-04-10',
      reference: 'SLIP-401',
      narration: 'Daily multi-bank cash deposit',
      autoPost: false,
      lines: [
        {
          ledgerId: LEDGER_BANK_HDFC,
          debit: '6000.0000',
          credit: '0.0000',
          description: 'HDFC branch deposit slip #101',
        },
        {
          ledgerId: LEDGER_BANK_ICICI,
          debit: '4000.0000',
          credit: '0.0000',
          description: 'ICICI branch deposit slip #102',
        },
        {
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '10000.0000',
          description: 'Cash withdrawn from main vault',
        },
      ],
    });

    expect(created.voucherNumber).toBe('CV-2026-0101');
    expect(created.contraType).toBe('CASH_TO_BANK');
    expect(created.amount).toBe('10000.0000');
    expect(created.sourceLineCount).toBe(1);
    expect(created.destinationLineCount).toBe(2);
    expect(created.lines).toHaveLength(3);
    expect(created.lines[0].description).toBe('HDFC branch deposit slip #101');
    expect(created.lines[1].description).toBe('ICICI branch deposit slip #102');
    expect(created.lines[2].description).toBe('Cash withdrawn from main vault');
    // Ensure static boilerplate was NOT injected
    for (const persistedLine of capturedCreateData.lines.create) {
      expect(persistedLine.description || '').not.toMatch(/Contra Transfer (To|From):/i);
    }
  });

  it('2. classifies mixed multi-line Cash+Bank transfers as INTERNAL_TRANSFER and preserves null when line descriptions are omitted', async () => {
    (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => ({
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: data.voucherNumber,
      entryDate: data.entryDate,
      narration: data.narration,
      status: data.status,
      totalDebit: data.totalDebit,
      totalCredit: data.totalCredit,
      createdByUser: { fullName: adminActor.fullName },
      postedByUser: null,
      reversedByUser: null,
      createdAt: new Date('2026-04-10T09:00:00.000Z'),
      lines: data.lines.create.map((l: any, idx: number) => ({
        id: `line-${idx + 1}`,
        ...l,
        ledger: LEDGER_FIXTURES[l.ledgerId],
      })),
    }));

    const created = await ContraService.createContraEntry(adminActor, {
      entryDate: '2026-04-10',
      narration: 'Mixed treasury rebalancing',
      lines: [
        { ledgerId: LEDGER_BANK_HDFC, debit: '5000.0000', credit: '0' },
        { ledgerId: LEDGER_CASH_PETTY, debit: '2500.0000', credit: '0' },
        { ledgerId: LEDGER_BANK_ICICI, debit: '0', credit: '5500.0000' },
        { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '2000.0000' },
      ],
    });

    expect(created.contraType).toBe('INTERNAL_TRANSFER');
    expect(created.sourceLineCount).toBe(2);
    expect(created.destinationLineCount).toBe(2);
    expect(created.amount).toBe('7500.0000');
    expect(created.lines.every((l) => l.description === null)).toBe(true);
  });

  it('3. rejects imbalanced multi-line Contra and invalid/non-cash-bank/same-ledger-both-sides transfers before DB writes', async () => {
    // 3a. Imbalanced by 0.0001
    await expect(
      ContraService.createContraEntry(adminActor, {
        entryDate: '2026-04-10',
        narration: 'Imbalanced contra',
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '1000.0001', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '1000.0000' },
        ],
      })
    ).rejects.toThrow(/Total debit.*must equal total credit/i);

    // 3b. Non-cash/bank ledger (Expense)
    await expect(
      ContraService.createContraEntry(adminActor, {
        entryDate: '2026-04-10',
        narration: 'Invalid expense ledger in contra',
        lines: [
          { ledgerId: LEDGER_OFFICE_EXP, debit: '500', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '500' },
        ],
      })
    ).rejects.toThrow(/liquid Asset accounts|eligible Cash or active mapped Bank/i);

    // 3c. Same ledger on both debit and credit sides
    await expect(
      ContraService.createContraEntry(adminActor, {
        entryDate: '2026-04-10',
        narration: 'Self transfer',
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '500', credit: '0' },
          { ledgerId: LEDGER_BANK_HDFC, debit: '0', credit: '500' },
        ],
      })
    ).rejects.toThrow(/cannot appear on both/i);

    expect(prisma.journalEntry.create).not.toHaveBeenCalled();
  });

  it('4. updates a DRAFT Contra Voucher with multi-line changes and per-line descriptions, logging CONTRA_VOUCHER_DRAFT_UPDATED', async () => {
    let storedContra: any = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0101',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      reference: 'OLD-REF',
      narration: 'Old draft',
      status: 'DRAFT',
      totalDebit: '1000.0000',
      totalCredit: '1000.0000',
      createdByUserId: adminActor.id,
      createdByUser: { fullName: adminActor.fullName },
      postedByUser: null,
      reversedByUser: null,
      createdAt: new Date('2026-04-10T09:00:00.000Z'),
      lines: [
        {
          id: 'l-old-1',
          lineNumber: 1,
          ledgerId: LEDGER_BANK_HDFC,
          debit: '1000.0000',
          credit: '0.0000',
          description: 'Old dest',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_HDFC],
        },
        {
          id: 'l-old-2',
          lineNumber: 2,
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '1000.0000',
          description: 'Old src',
          ledger: LEDGER_FIXTURES[LEDGER_CASH_MAIN],
        },
      ],
    };

    (prisma.journalEntry.findFirst as any).mockImplementation(async () => storedContra);
    (prisma.journalEntry.findUnique as any).mockImplementation(async () => storedContra);
    (prisma.journalEntry.update as any).mockImplementation(async ({ data }: any) => {
      storedContra = {
        ...storedContra,
        entryDate: data.entryDate,
        reference: data.reference,
        narration: data.narration,
        totalDebit: data.totalDebit,
        totalCredit: data.totalCredit,
        lines: data.lines.create.map((l: any, idx: number) => ({
          id: `l-new-${idx + 1}`,
          ...l,
          ledger: LEDGER_FIXTURES[l.ledgerId],
        })),
      };
      return storedContra;
    });

    const updated = await ContraService.updateContraDraft(adminActor, CONTRA_ID, {
      entryDate: '2026-04-11',
      reference: 'NEW-REF-202',
      narration: 'Updated split cash deposit',
      lines: [
        {
          ledgerId: LEDGER_BANK_HDFC,
          debit: '1500.0000',
          credit: '0.0000',
          description: 'Updated HDFC leg',
        },
        {
          ledgerId: LEDGER_BANK_ICICI,
          debit: '500.0000',
          credit: '0.0000',
          description: 'Updated ICICI leg',
        },
        {
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '2000.0000',
          description: 'Updated Cash vault leg',
        },
      ],
    });

    expect(updated.amount).toBe('2000.0000');
    expect(updated.reference).toBe('NEW-REF-202');
    expect(updated.destinationLineCount).toBe(2);
    expect(updated.lines.map((l) => l.description)).toEqual([
      'Updated HDFC leg',
      'Updated ICICI leg',
      'Updated Cash vault leg',
    ]);
    expect(AuditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONTRA_VOUCHER_DRAFT_UPDATED',
        entityId: CONTRA_ID,
      }),
      expect.anything()
    );
  });

  it('5. deletes a DRAFT Contra Voucher with audit log and blocks editing/deleting POSTED or REVERSED Contra Vouchers (409)', async () => {
    const draftContra = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0101',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      narration: 'Draft to delete',
      status: 'DRAFT',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      lines: [],
    };
    (prisma.journalEntry.findFirst as any).mockResolvedValueOnce(draftContra);
    (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(draftContra);

    const deleted = await ContraService.deleteContraDraft(adminActor, CONTRA_ID);
    expect(deleted.deleted).toBe(true);
    expect(deleted.voucherNumber).toBe('CV-2026-0101');
    expect(AuditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONTRA_VOUCHER_DRAFT_DELETED',
        entityId: CONTRA_ID,
      }),
      expect.anything()
    );

    // POSTED Contra cannot be edited or deleted
    const postedContra = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0102',
      status: 'POSTED',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      lines: [],
    };
    (prisma.journalEntry.findFirst as any).mockResolvedValue(postedContra);
    (prisma.journalEntry.findUnique as any).mockResolvedValue(postedContra);

    await expect(
      ContraService.updateContraDraft(adminActor, CONTRA_ID, {
        entryDate: '2026-04-11',
        narration: 'Illegal edit',
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '500', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '500' },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(ContraService.deleteContraDraft(adminActor, CONTRA_ID)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('6. updates a manual DRAFT Journal Voucher preserving per-line narrations, logs JOURNAL_DRAFT_UPDATED, and enforces payroll-expense debit guard', async () => {
    let currentJournal: any = {
      id: JOURNAL_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0055',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      reference: 'OLD-BILL',
      narration: 'Initial draft journal',
      status: 'DRAFT',
      totalDebit: '1200.0000',
      totalCredit: '1200.0000',
      createdByUserId: adminActor.id,
      createdByUser: { fullName: adminActor.fullName },
      postedByUser: null,
      reversedByUser: null,
      createdAt: new Date('2026-04-10T10:00:00.000Z'),
      lines: [
        {
          id: 'jl-1',
          lineNumber: 1,
          ledgerId: LEDGER_OFFICE_EXP,
          debit: '1200.0000',
          credit: '0.0000',
          description: 'Old line 1',
          ledger: LEDGER_FIXTURES[LEDGER_OFFICE_EXP],
        },
        {
          id: 'jl-2',
          lineNumber: 2,
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '1200.0000',
          description: 'Old line 2',
          ledger: LEDGER_FIXTURES[LEDGER_CASH_MAIN],
        },
      ],
    };

    (prisma.journalEntry.findFirst as any).mockImplementation(async () => currentJournal);
    (prisma.journalEntry.findUnique as any).mockImplementation(async () => currentJournal);
    (prisma.journalEntry.update as any).mockImplementation(async ({ data }: any) => {
      currentJournal = {
        ...currentJournal,
        entryDate: data.entryDate,
        reference: data.reference,
        narration: data.narration,
        totalDebit: data.totalDebit,
        totalCredit: data.totalCredit,
        lines: data.lines.create.map((l: any, idx: number) => ({
          id: `jl-updated-${idx + 1}`,
          ...l,
          ledger: LEDGER_FIXTURES[l.ledgerId],
        })),
      };
      return currentJournal;
    });

    const updated = await JournalService.updateJournalDraft(adminActor, JOURNAL_ID, {
      entryDate: '2026-04-12',
      reference: 'BILL-778',
      narration: 'Updated office supplies accrual',
      lines: [
        {
          ledgerId: LEDGER_OFFICE_EXP,
          debit: '1500.0000',
          credit: '0.0000',
          description: 'Stationery & printer cartridges',
        },
        {
          ledgerId: LEDGER_BANK_HDFC,
          debit: '0.0000',
          credit: '1500.0000',
          description: 'Paid via corporate debit card',
        },
      ],
    });

    expect(updated.voucherNumber).toBe('JV-2026-0055');
    expect(updated.totalDebit).toBe('1500.0000');
    expect(updated.lines[0].description).toBe('Stationery & printer cartridges');
    expect(updated.lines[1].description).toBe('Paid via corporate debit card');
    expect(AuditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'JOURNAL_DRAFT_UPDATED',
        entityId: JOURNAL_ID,
      }),
      expect.anything()
    );

    // Payroll-expense debit guard blocks debiting Salaries & Wages via manual journal draft edit
    await expect(
      JournalService.updateJournalDraft(adminActor, JOURNAL_ID, {
        entryDate: '2026-04-12',
        narration: 'Illegal manual payroll debit',
        lines: [
          { ledgerId: LEDGER_SALARY_EXP, debit: '5000', credit: '0' },
          { ledgerId: LEDGER_BANK_HDFC, debit: '0', credit: '5000' },
        ],
      })
    ).rejects.toThrow(/Payroll Expense/i);
  });

  it('7. deletes a manual DRAFT Journal Voucher with JOURNAL_DRAFT_DELETED audit log, and blocks POSTED, Contra (CV-), and subledger-linked journals', async () => {
    // Valid manual DRAFT delete
    const draftJv = {
      id: JOURNAL_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0055',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      narration: 'Draft to delete',
      status: 'DRAFT',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
    };
    (prisma.journalEntry.findUnique as any).mockResolvedValueOnce(draftJv);

    const deleted = await JournalService.deleteJournalDraft(adminActor, JOURNAL_ID);
    expect(deleted.deleted).toBe(true);
    expect(deleted.voucherNumber).toBe('JV-2026-0055');
    expect(AuditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'JOURNAL_DRAFT_DELETED',
        entityId: JOURNAL_ID,
      }),
      expect.anything()
    );

    // Block POSTED journal
    (prisma.journalEntry.findUnique as any).mockResolvedValueOnce({
      id: JOURNAL_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0056',
      status: 'POSTED',
    });
    await expect(JournalService.deleteJournalDraft(adminActor, JOURNAL_ID)).rejects.toMatchObject({
      statusCode: 409,
    });

    // Block Contra (CV-) through Journal delete endpoint
    (prisma.journalEntry.findUnique as any).mockResolvedValueOnce({
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0099',
      status: 'DRAFT',
    });
    await expect(JournalService.deleteJournalDraft(adminActor, CONTRA_ID)).rejects.toMatchObject({
      statusCode: 400,
    });

    // Block subledger-linked journal (Invoice linked)
    (prisma.journalEntry.findUnique as any).mockResolvedValueOnce({
      id: JOURNAL_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0057',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      status: 'DRAFT',
      invoices: [{ id: 'inv-1' }],
      receipts: [],
      payslips: [],
      expenseClaims: [],
      paymentVouchers: [],
    });
    await expect(JournalService.deleteJournalDraft(adminActor, JOURNAL_ID)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('8. enforces Four-Eyes posting control and prevents concurrent duplicate posting on Contra Vouchers', async () => {
    vi.spyOn(CompanyService, 'getFinancialControls').mockResolvedValue({
      backdatedDaysLimit: 365,
      futureDaysLimit: 30,
      contraFourEyesEnabled: true,
      manualJournalFourEyesEnabled: true,
      paymentVoucherFourEyesEnabled: false,
      enforceStrictFiscalPeriods: false,
    } as any);

    // Auto-post rejected when Four-Eyes is enabled
    await expect(
      ContraService.createContraEntry(adminActor, {
        entryDate: '2026-04-10',
        narration: 'Auto post attempt under four-eyes',
        autoPost: true,
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '1000', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '1000' },
        ],
      })
    ).rejects.toThrow(/Four-eyes posting control is enabled/i);

    // Self-posting rejected
    const draftContraForPost = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0101',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      status: 'DRAFT',
      createdByUserId: adminActor.id,
      totalDebit: '1000.0000',
      totalCredit: '1000.0000',
      lines: [
        {
          id: 'l1',
          lineNumber: 1,
          ledgerId: LEDGER_BANK_HDFC,
          debit: '1000.0000',
          credit: '0.0000',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_HDFC],
        },
        {
          id: 'l2',
          lineNumber: 2,
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '1000.0000',
          ledger: LEDGER_FIXTURES[LEDGER_CASH_MAIN],
        },
      ],
    };
    (prisma.journalEntry.findFirst as any).mockResolvedValue(draftContraForPost);
    (prisma.journalEntry.findUnique as any).mockResolvedValue(draftContraForPost);

    await expect(ContraService.postContraEntry(adminActor, CONTRA_ID)).rejects.toThrow(
      /Four-eyes posting control is enabled/i
    );

    // Different checker hits concurrent update race (updateMany count === 0)
    (prisma.journalEntry.updateMany as any).mockResolvedValueOnce({ count: 0 });
    await expect(ContraService.postContraEntry(checkerActor, CONTRA_ID)).rejects.toThrow(
      /Contra voucher was already posted or modified by another request/i
    );
  });

  it('9. blocks Contra and Journal draft edits targeting a CLOSED or LOCKED fiscal period', async () => {
    (prisma.fiscalPeriod.findMany as any).mockResolvedValue([
      {
        id: 'fp-closed-1',
        companyId: COMPANY_ID,
        periodName: 'FY2025-Q4',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T23:59:59.999Z'),
        status: 'CLOSED',
        isLocked: true,
      },
    ]);

    const draftContraForFp = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0101',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      status: 'DRAFT',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      lines: [],
    };
    (prisma.journalEntry.findFirst as any).mockResolvedValue(draftContraForFp);
    (prisma.journalEntry.findUnique as any).mockResolvedValue(draftContraForFp);

    await expect(
      ContraService.updateContraDraft(adminActor, CONTRA_ID, {
        entryDate: '2026-03-15',
        narration: 'Backdate into closed period',
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '500', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '500' },
        ],
      })
    ).rejects.toThrow(/CLOSED|LOCKED|closed|locked/i);

    const draftJvForFp = {
      id: JOURNAL_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'JV-2026-0055',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      status: 'DRAFT',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      lines: [],
    };
    (prisma.journalEntry.findFirst as any).mockResolvedValue(draftJvForFp);
    (prisma.journalEntry.findUnique as any).mockResolvedValue(draftJvForFp);

    await expect(
      JournalService.updateJournalDraft(adminActor, JOURNAL_ID, {
        entryDate: '2026-03-15',
        narration: 'Backdate journal into closed period',
        lines: [
          { ledgerId: LEDGER_OFFICE_EXP, debit: '500', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '500' },
        ],
      })
    ).rejects.toThrow(/CLOSED|LOCKED|closed|locked/i);
  });

  it('10. enforces RBAC permission checks (403) and canonical UUID validation (400) on Contra and Journal draft controllers', async () => {
    // 403 for unauthorized user on services
    await expect(
      ContraService.updateContraDraft(viewerActor, CONTRA_ID, {
        entryDate: '2026-04-10',
        narration: 'Unauthorized edit',
        lines: [
          { ledgerId: LEDGER_BANK_HDFC, debit: '100', credit: '0' },
          { ledgerId: LEDGER_CASH_MAIN, debit: '0', credit: '100' },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(JournalService.deleteJournalDraft(viewerActor, JOURNAL_ID)).rejects.toMatchObject({
      statusCode: 403,
    });

    // 400 for malformed non-UUID params on controllers
    const next = vi.fn();

    const contraEditRes = createMockRes();
    await ContraController.update(
      { user: adminActor, params: { id: 'not-a-uuid' }, body: {} } as any,
      contraEditRes,
      next
    );
    expect(contraEditRes.statusCode).toBe(400);

    const contraDelRes = createMockRes();
    await ContraController.delete(
      { user: adminActor, params: { id: 'not-a-uuid' } } as any,
      contraDelRes,
      next
    );
    expect(contraDelRes.statusCode).toBe(400);

    const jvEditRes = createMockRes();
    await AccountingController.updateJournal(
      { user: adminActor, params: { id: 'bad-id' }, body: {} } as any,
      jvEditRes,
      next
    );
    expect(jvEditRes.statusCode).toBe(400);

    const jvDelRes = createMockRes();
    await AccountingController.deleteJournal(
      { user: adminActor, params: { id: 'bad-id' } } as any,
      jvDelRes,
      next
    );
    expect(jvDelRes.statusCode).toBe(400);
  });

  it('11. preserves per-line descriptions cleanly when reversing a multi-line Contra Voucher', async () => {
    const postedContra = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0101',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      reference: 'SLIP-401',
      narration: 'Multi-bank deposit',
      status: 'POSTED',
      totalDebit: '10000.0000',
      totalCredit: '10000.0000',
      reversalOfId: null,
      createdByUserId: adminActor.id,
      createdByUser: { fullName: adminActor.fullName },
      postedByUser: { fullName: adminActor.fullName },
      reversedByUser: null,
      createdAt: new Date('2026-04-10T09:00:00.000Z'),
      lines: [
        {
          id: 'l1',
          lineNumber: 1,
          ledgerId: LEDGER_BANK_HDFC,
          debit: '6000.0000',
          credit: '0.0000',
          description: 'HDFC deposit leg',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_HDFC],
        },
        {
          id: 'l2',
          lineNumber: 2,
          ledgerId: LEDGER_BANK_ICICI,
          debit: '4000.0000',
          credit: '0.0000',
          description: 'ICICI deposit leg',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_ICICI],
        },
        {
          id: 'l3',
          lineNumber: 3,
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '10000.0000',
          description: null,
          ledger: LEDGER_FIXTURES[LEDGER_CASH_MAIN],
        },
      ],
    };

    let currentOriginal: any = postedContra;
    let createdReversal: any = null;

    (prisma.journalEntry.findUnique as any).mockImplementation(async ({ where }: any) => {
      if (where?.id === 'rev-contra-1') return createdReversal;
      if (where?.id === CONTRA_ID) return currentOriginal;
      return null;
    });
    (prisma.journalEntry.findFirst as any).mockResolvedValueOnce(null); // no existing reversal

    (prisma.journalEntry.create as any).mockImplementation(async ({ data }: any) => {
      createdReversal = {
        id: 'rev-contra-1',
        companyId: COMPANY_ID,
        voucherNumber: data.voucherNumber,
        entryDate: data.entryDate,
        reference: data.reference,
        narration: data.narration,
        status: data.status,
        totalDebit: data.totalDebit,
        totalCredit: data.totalCredit,
        reversalOfId: data.reversalOfId,
        createdByUser: { fullName: adminActor.fullName },
        postedByUser: { fullName: adminActor.fullName },
        reversedByUser: null,
        createdAt: new Date('2026-04-10T11:00:00.000Z'),
        lines: data.lines.create.map((l: any, idx: number) => ({
          id: `rl-${idx + 1}`,
          ...l,
          ledger: LEDGER_FIXTURES[l.ledgerId],
        })),
      };
      return createdReversal;
    });

    (prisma.journalEntry.update as any).mockImplementation(async () => {
      currentOriginal = {
        ...postedContra,
        status: 'REVERSED',
        reversedByUser: { fullName: adminActor.fullName },
        reversedAt: new Date('2026-04-10T11:00:00.000Z'),
      };
      return currentOriginal;
    });

    const result = await ContraService.reverseContraEntry(
      adminActor,
      CONTRA_ID,
      'Duplicate cash deposit entry'
    );

    expect(result.reversal.lines).toHaveLength(3);
    expect(result.reversal.lines[0].credit).toBe('6000.0000');
    expect(result.reversal.lines[0].description).toBe('Reversal of CV-2026-0101 line 1: HDFC deposit leg');
    expect(result.reversal.lines[1].credit).toBe('4000.0000');
    expect(result.reversal.lines[1].description).toBe('Reversal of CV-2026-0101 line 2: ICICI deposit leg');
    expect(result.reversal.lines[2].debit).toBe('10000.0000');
    expect(result.reversal.lines[2].description).toContain('Reversal of CV-2026-0101');
  });

  it('12. hydrates authoritative multi-line Contra totals, counts, and per-line narrations in PDF and DOCX exports', async () => {
    const persistedMultiLineContra = {
      id: CONTRA_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'CV-2026-0105',
      entryDate: new Date('2026-04-10T00:00:00.000Z'),
      reference: 'SPLIT-900',
      narration: 'Multi-bank cash deposit export test',
      status: 'POSTED',
      totalDebit: '10000.0000',
      totalCredit: '10000.0000',
      createdByUser: { fullName: 'Admin User' },
      postedByUser: { fullName: 'Checker User' },
      postedAt: new Date('2026-04-10T10:30:00.000Z'),
      reversedByUser: null,
      createdAt: new Date('2026-04-10T10:00:00.000Z'),
      lines: [
        {
          id: 'l1',
          lineNumber: 1,
          ledgerId: LEDGER_BANK_HDFC,
          debit: '6000.0000',
          credit: '0.0000',
          description: 'HDFC split narration',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_HDFC],
        },
        {
          id: 'l2',
          lineNumber: 2,
          ledgerId: LEDGER_BANK_ICICI,
          debit: '4000.0000',
          credit: '0.0000',
          description: 'ICICI split narration',
          ledger: LEDGER_FIXTURES[LEDGER_BANK_ICICI],
        },
        {
          id: 'l3',
          lineNumber: 3,
          ledgerId: LEDGER_CASH_MAIN,
          debit: '0.0000',
          credit: '10000.0000',
          description: 'Vault source narration',
          ledger: LEDGER_FIXTURES[LEDGER_CASH_MAIN],
        },
      ],
    };

    (prisma.journalEntry.findUnique as any).mockResolvedValue(persistedMultiLineContra);

    const hydrated = await (DocumentExportService as any).hydrateAuthoritativeJournalOrContra(
      adminActor,
      'CONTRA',
      CONTRA_ID
    );

    expect(hydrated.type).toBe('CONTRA');
    const contraData: ContraEntryItem = hydrated.data;
    expect(contraData.amount).toBe('10000.0000');
    expect(contraData.sourceLineCount).toBe(1);
    expect(contraData.destinationLineCount).toBe(2);
    expect(contraData.contraType).toBe('CASH_TO_BANK');
    expect(contraData.lines.map((l) => l.description)).toEqual([
      'HDFC split narration',
      'ICICI split narration',
      'Vault source narration',
    ]);

    // Verify DOCX generation succeeds and returns a valid PK zip buffer
    const docxBuffer = await generateVoucherDocxBuffer({
      document: { type: 'CONTRA', data: contraData },
      companyProfile: {
        id: COMPANY_ID,
        name: 'CoreERP Demo Ltd',
        currency: 'INR',
        roundingPrecision: 2,
        timezone: 'Asia/Kolkata',
      } as any,
    });
    expect(Buffer.isBuffer(docxBuffer)).toBe(true);
    expect(docxBuffer.subarray(0, 2).toString('utf8')).toBe('PK');
  });
});
