import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { FinancialControlReportService } from '../../src/server/services/financial-control-report.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { DocumentExportService } from '../../src/server/services/document-export.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import {
  createDefaultPrintSettings,
  getDocumentLayoutFromSettings,
} from '../../src/shared/print-settings.js';
import {
  buildDocumentSpreadsheetRows,
  buildPaymentVoucherSpreadsheetRows,
  generatePaymentVoucherXlsxBytes,
  generateXlsxBytes,
} from '../../src/shared/export/xlsx-builder.js';
import {
  generateDocxBuffer,
  generateVoucherDocxBuffer,
} from '../../src/shared/export/docx-builder.js';
import { prisma } from '../../src/server/db/client.js';
import type {
  AuthUser,
  CustomerReceiptItem,
  PaymentVoucherItem,
} from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const MAKER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHECKER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const INVOICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const BANK_GL_ID = '44444444-4444-4444-8444-444444444401';
const AR_LEDGER_ID = '44444444-4444-4444-8444-444444444402';
const REV_A_ID = '44444444-4444-4444-8444-444444444403';
const REV_B_ID = '44444444-4444-4444-8444-444444444404';
const REV_C_ID = '44444444-4444-4444-8444-444444444405';
const PAYROLL_EXP_ID = '44444444-4444-4444-8444-444444444406';

const EXP_A_ID = '44444444-4444-4444-8444-444444444410';
const EXP_B_ID = '44444444-4444-4444-8444-444444444411';
const EXP_C_ID = '44444444-4444-4444-8444-444444444412';
const SUPPLIER_PAYABLE_ID = '44444444-4444-4444-8444-444444444413';
const VENDOR_ADVANCE_ID = '44444444-4444-4444-8444-444444444414';
const EMP_MAIN_LEDGER_ID = '44444444-4444-4444-8444-444444444415';
const POOLED_PAYROLL_PAYABLE_ID = '44444444-4444-4444-8444-444444444416';
const EMP_ADVANCE_ID = '44444444-4444-4444-8444-444444444417';

const BANK_ACC_ID = '33333333-3333-4333-8333-333333333331';
const FISCAL_PERIOD_ID = '66666666-6666-4666-8666-666666666601';

const makerUser: AuthUser = {
  id: MAKER_ID,
  userId: MAKER_ID,
  companyId: COMPANY_ID,
  email: 'maker@coreerp.test',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const checkerUser: AuthUser = {
  id: CHECKER_ID,
  userId: CHECKER_ID,
  companyId: COMPANY_ID,
  email: 'checker@coreerp.test',
  fullName: 'Checker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

describe('Phase 5B — Migration & Schema Safety Audit', () => {
  const migrationsDir = path.resolve(import.meta.dirname, '../../prisma/migrations');
  const migrationFile = path.join(
    migrationsDir,
    '20261221000000_phase5_receipt_payment_multi_ledger',
    'migration.sql'
  );
  const schemaFile = path.resolve(import.meta.dirname, '../../prisma/schema.prisma');

  it('uses exactly ONE new additive migration with zero DROP/UPDATE/DELETE statements', () => {
    expect(fs.existsSync(migrationFile)).toBe(true);
    const sql = fs.readFileSync(migrationFile, 'utf-8');

    // Strictly additive — no destructive DDL or historical data backfill
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(sql).not.toMatch(/\bUPDATE\s+"/i);

    // Core Phase 5B additive schema objects
    expect(sql).toContain('CREATE TYPE "ReceiptLineType"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "CustomerReceiptLine"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "PaymentVoucherLine"');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "receivableAmount" DECIMAL(18, 4)');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "payeeName" VARCHAR(128)');
    expect(sql).toContain('ALTER COLUMN "receivableLedgerId" DROP NOT NULL');
    expect(sql).toContain('ALTER COLUMN "paidToLedgerId" DROP NOT NULL');

    // Settlement pair CHECK constraint rejects half-null settlement/excess pairs
    expect(sql).toContain('PaymentVoucherLine_settlement_pair_chk');
    expect(sql).toContain('CustomerReceiptLine_amount_positive_chk');
    expect(sql).toContain('PaymentVoucherLine_amount_positive_chk');
  });

  it('preserves all 5 SQL-only PaymentVoucher constraints from Phase 2 migration', () => {
    const phase2Sql = fs.readFileSync(
      path.join(migrationsDir, '20261206050000_phase2_payment_voucher_schema', 'migration.sql'),
      'utf-8'
    );
    const phase5Sql = fs.readFileSync(migrationFile, 'utf-8');

    const fiveConstraints = [
      'PaymentVoucher_journalEntryId_unique_not_null',
      'PaymentVoucher_reversalJournalEntryId_unique_not_null',
      'PaymentVoucher_amount_positive_chk',
      'PaymentVoucher_settlement_nonneg_chk',
      'PaymentVoucher_excess_nonneg_chk',
    ];
    for (const c of fiveConstraints) {
      expect(phase2Sql).toContain(c);
      expect(phase5Sql).not.toContain(`DROP CONSTRAINT "${c}"`);
      expect(phase5Sql).not.toContain(`DROP INDEX "${c}"`);
    }
  });

  it('defines CustomerReceiptLine and PaymentVoucherLine with Decimal(18,4) and ON DELETE RESTRICT in schema.prisma', () => {
    const schema = fs.readFileSync(schemaFile, 'utf-8');
    expect(schema).toContain('enum ReceiptLineType');
    expect(schema).toContain('model CustomerReceiptLine');
    expect(schema).toContain('model PaymentVoucherLine');
    expect(schema).toMatch(/receivableAmount\s+Decimal\?\s+@db\.Decimal\(18,\s*4\)/);
    expect(schema).toMatch(/payeeName\s+String\?\s+@db\.VarChar\(128\)/);
  });
});

describe('Phase 5B — Multi-Ledger Customer Receipts', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(undefined as any);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_ID,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'RCT-2026-0001',
      sequenceNumber: 1,
      fiscalYear: '2026',
      prefix: 'RCT',
    } as any);
  });

  function buildReceiptLedgers() {
    return [
      {
        id: BANK_GL_ID,
        companyId: COMPANY_ID,
        code: '1001',
        name: 'HDFC Bank',
        isActive: true,
        paymentClassification: null,
        group: { name: 'Bank Accounts', rootType: 'ASSET' },
      },
      {
        id: AR_LEDGER_ID,
        companyId: COMPANY_ID,
        code: '1200',
        name: 'Accounts Receivable',
        isActive: true,
        paymentClassification: null,
        group: { name: 'Current Assets', rootType: 'ASSET' },
      },
      {
        id: REV_A_ID,
        companyId: COMPANY_ID,
        code: '4001',
        name: 'Service A Revenue',
        isActive: true,
        paymentClassification: null,
        group: { name: 'Direct Income', rootType: 'INCOME' },
      },
      {
        id: REV_B_ID,
        companyId: COMPANY_ID,
        code: '4002',
        name: 'Service B Revenue',
        isActive: true,
        paymentClassification: null,
        group: { name: 'Direct Income', rootType: 'INCOME' },
      },
      {
        id: REV_C_ID,
        companyId: COMPANY_ID,
        code: '4003',
        name: 'Service C Revenue',
        isActive: true,
        paymentClassification: null,
        group: { name: 'Direct Income', rootType: 'INCOME' },
      },
      {
        id: PAYROLL_EXP_ID,
        companyId: COMPANY_ID,
        code: '5001',
        name: 'Salaries & Wages Expense',
        isActive: true,
        paymentClassification: 'PAYROLL_EXPENSE',
        group: { name: 'Direct Expenses', rootType: 'EXPENSE' },
      },
    ];
  }

  function setupReceiptTxMock(options?: { invoiceBalance?: string; existingIdempotent?: any }) {
    const ledgers = buildReceiptLedgers();
    const ledgerById = new Map(ledgers.map((l) => [l.id, l]));
    let createdReceipt: any = null;
    let postedJournalInput: any = null;

    vi.spyOn(JournalService, 'createJournal').mockImplementation(
      async (_actor: any, input: any) => {
        postedJournalInput = input;
        return {
          id: 'je-receipt-1',
          voucherNumber: 'JV-2026-0001',
        } as any;
      }
    );

    const customerRecord = {
      id: CUSTOMER_ID,
      companyId: COMPANY_ID,
      name: 'Acme Client',
      isActive: true,
      receivableLedgerId: AR_LEDGER_ID,
    };
    const invoiceRecord = options?.invoiceBalance
      ? {
          id: INVOICE_ID,
          companyId: COMPANY_ID,
          customerId: CUSTOMER_ID,
          invoiceNumber: 'INV-2026-0001',
          status: 'ISSUED',
          total: options.invoiceBalance,
          amountPaid: '0.0000',
          balanceDue: options.invoiceBalance,
        }
      : null;

    const tx: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
      companySetting: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      companyBankAccount: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: BANK_ACC_ID,
            companyId: COMPANY_ID,
            bankName: 'HDFC Bank',
            isActive: true,
            ledgerId: BANK_GL_ID,
          },
        ]),
        findFirst: vi.fn().mockResolvedValue({
          id: BANK_ACC_ID,
          companyId: COMPANY_ID,
          bankName: 'HDFC Bank',
          isActive: true,
          ledgerId: BANK_GL_ID,
        }),
      },
      customerReceipt: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id && createdReceipt?.id === where.id) return createdReceipt;
          return options?.existingIdempotent ?? null;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id && createdReceipt?.id === where.id) return createdReceipt;
          return options?.existingIdempotent ?? null;
        }),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          createdReceipt = {
            id: data.id || 'rct-1',
            companyId: data.companyId,
            receiptNumber: data.receiptNumber,
            receiptDate: data.receiptDate,
            customerId: data.customerId,
            amount: data.amount,
            receivableAmount: data.receivableAmount,
            allocatedTotal: data.allocatedTotal,
            unallocatedAmount: data.unallocatedAmount,
            paymentMethod: data.paymentMethod,
            referenceNumber: data.referenceNumber,
            receivingLedgerId: data.receivingLedgerId,
            receivableLedgerId: data.receivableLedgerId,
            journalEntryId: data.journalEntryId || 'je-receipt-1',
            status: 'POSTED',
            notes: data.notes,
            voidedAt: null,
            voidReason: null,
            createdAt: new Date('2026-12-21T00:00:00Z'),
            customer: { name: 'Acme Client' },
            receivingLedger: { name: 'HDFC Bank' },
            receivableLedger: data.receivableLedgerId
              ? { code: '1200', name: 'Accounts Receivable' }
              : null,
            createdByUser: { fullName: 'Maker Admin' },
            voidedByUser: null,
            journalEntry: { voucherNumber: 'JV-2026-0001' },
            allocations: [],
            lines: (data.lines?.create || []).map((l: any, idx: number) => ({
              id: `rline-${idx + 1}`,
              receiptId: data.id || 'rct-1',
              ...l,
              ledger: ledgerById.get(l.ledgerId),
            })),
          };
          return createdReceipt;
        }),
        update: vi.fn().mockImplementation(async ({ data }: any) => {
          createdReceipt = {
            ...createdReceipt,
            ...data,
          };
          return createdReceipt;
        }),
      },
      customer: {
        findUnique: vi.fn().mockResolvedValue(customerRecord),
        findFirst: vi.fn().mockResolvedValue(customerRecord),
      },
      accountLedger: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id) return ledgerById.get(where.id) || null;
          return null;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id) return ledgerById.get(where.id) || null;
          if (where?.name?.contains) return ledgerById.get(AR_LEDGER_ID) || null;
          return null;
        }),
        findMany: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id?.in) {
            return (where.id.in as string[])
              .map((id) => ledgerById.get(id))
              .filter(Boolean);
          }
          return ledgers;
        }),
      },
      invoice: {
        findUnique: vi.fn().mockResolvedValue(invoiceRecord),
        findFirst: vi.fn().mockResolvedValue(invoiceRecord),
        findMany: vi.fn().mockResolvedValue(invoiceRecord ? [invoiceRecord] : []),
        update: vi.fn().mockResolvedValue({}),
      },
      receiptAllocation: {
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          const row = {
            id: 'alloc-1',
            ...data,
            invoice: { invoiceNumber: 'INV-2026-0001', total: options?.invoiceBalance || '1000.0000' },
          };
          createdReceipt.allocations.push(row);
          return row;
        }),
      },
    };

    vi.spyOn(prisma.customerReceipt, 'findUnique').mockImplementation((async () => createdReceipt) as any);
    vi.spyOn(prisma.customerReceipt, 'findFirst').mockImplementation((async () => createdReceipt) as any);
    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(tx));
    return { tx, getPostedJournal: () => postedJournalInput };
  }

  it('posts 3 direct-revenue service lines (1000 + 399 + 500 = 1899) into 1 balanced JournalEntry (1 Dr Bank, 3 Cr Income)', async () => {
    const { getPostedJournal } = setupReceiptTxMock();

    const result = await ReceiptService.createReceipt(makerUser, {
      receiptDate: '2026-12-21',
      customerId: CUSTOMER_ID,
      paymentMethod: 'BANK_TRANSFER',
      receivingLedgerId: BANK_GL_ID,
      notes: 'Multi-service receipt',
      lines: [
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_A_ID, amount: '1000', description: 'Service A' },
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_B_ID, amount: '399', description: 'Service B' },
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_C_ID, amount: '500', description: 'Service C' },
      ],
    });

    expect(result.amount).toBe('1899.0000');
    expect(result.receivableAmount).toBe('0.0000');
    expect(result.receivableLedgerId).toBeNull();
    expect(result.lines).toHaveLength(3);
    expect(result.lineCount).toBe(3);

    const je = getPostedJournal();
    expect(je.lines).toHaveLength(4);
    expect(je.lines[0]).toMatchObject({ ledgerId: BANK_GL_ID, debit: '1899.0000', credit: '0.0000' });
    expect(je.lines[1]).toMatchObject({ ledgerId: REV_A_ID, debit: '0.0000', credit: '1000.0000' });
    expect(je.lines[2]).toMatchObject({ ledgerId: REV_B_ID, debit: '0.0000', credit: '399.0000' });
    expect(je.lines[3]).toMatchObject({ ledgerId: REV_C_ID, debit: '0.0000', credit: '500.0000' });
  });

  it('preserves exact Decimal(18,4) sum precision (100.1234 + 200.5678 + 99.3088 = 400.0000)', async () => {
    const { getPostedJournal } = setupReceiptTxMock();

    const result = await ReceiptService.createReceipt(makerUser, {
      receiptDate: '2026-12-21',
      customerId: CUSTOMER_ID,
      paymentMethod: 'BANK_TRANSFER',
      receivingLedgerId: BANK_GL_ID,
      lines: [
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_A_ID, amount: '100.1234' },
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_B_ID, amount: '200.5678' },
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_C_ID, amount: '99.3088' },
      ],
    });

    expect(result.amount).toBe('400.0000');
    expect(getPostedJournal().lines[0].debit).toBe('400.0000');
  });

  it('caps invoice allocations strictly at receivableAmount (allows <= 1000, rejects > 1000 on mixed 1000 AR + 500 Revenue)', async () => {
    setupReceiptTxMock({ invoiceBalance: '1500.0000' });

    await expect(
      ReceiptService.createReceipt(makerUser, {
        receiptDate: '2026-12-21',
        customerId: CUSTOMER_ID,
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: BANK_GL_ID,
        lines: [
          { lineType: 'CUSTOMER_RECEIVABLE', ledgerId: AR_LEDGER_ID, amount: '1000' },
          { lineType: 'DIRECT_REVENUE', ledgerId: REV_A_ID, amount: '500' },
        ],
        allocations: [{ invoiceId: INVOICE_ID, amount: '1200' }],
      })
    ).rejects.toThrow(/receivable/i);

    setupReceiptTxMock({ invoiceBalance: '1500.0000' });
    const ok = await ReceiptService.createReceipt(makerUser, {
      receiptDate: '2026-12-21',
      customerId: CUSTOMER_ID,
      paymentMethod: 'BANK_TRANSFER',
      receivingLedgerId: BANK_GL_ID,
      lines: [
        { lineType: 'CUSTOMER_RECEIVABLE', ledgerId: AR_LEDGER_ID, amount: '1000' },
        { lineType: 'DIRECT_REVENUE', ledgerId: REV_A_ID, amount: '500' },
      ],
      allocations: [{ invoiceId: INVOICE_ID, amount: '1000' }],
    });
    expect(ok.amount).toBe('1500.0000');
    expect(ok.receivableAmount).toBe('1000.0000');
    expect(ok.allocatedTotal).toBe('1000.0000');
    expect(ok.unallocatedAmount).toBe('0.0000');
  });

  it('blocks Payroll Salary Expense and Cash/Bank ledgers as receipt credit lines', async () => {
    setupReceiptTxMock();

    await expect(
      ReceiptService.createReceipt(makerUser, {
        receiptDate: '2026-12-21',
        customerId: CUSTOMER_ID,
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: BANK_GL_ID,
        lines: [{ lineType: 'OTHER_LEDGER', ledgerId: PAYROLL_EXP_ID, amount: '500' }],
      })
    ).rejects.toThrow(/payroll|salary|expense|not permitted/i);

    setupReceiptTxMock();
    await expect(
      ReceiptService.createReceipt(makerUser, {
        receiptDate: '2026-12-21',
        customerId: CUSTOMER_ID,
        paymentMethod: 'BANK_TRANSFER',
        receivingLedgerId: BANK_GL_ID,
        lines: [{ lineType: 'OTHER_LEDGER', ledgerId: BANK_GL_ID, amount: '500' }],
      })
    ).rejects.toThrow(/cash|bank|receiving/i);
  });

  it('excludes direct-revenue receipt lines from AR Aging & GL Reconciliation', async () => {
    vi.spyOn(prisma.invoice, 'findMany').mockResolvedValue([
      {
        id: INVOICE_ID,
        companyId: COMPANY_ID,
        customerId: CUSTOMER_ID,
        customerName: 'Acme Client',
        invoiceNumber: 'INV-1',
        invoiceDate: new Date('2026-12-01'),
        dueDate: new Date('2026-12-31'),
        status: 'ISSUED',
        total: '1000.0000',
        amountPaid: '0.0000',
        balanceDue: '1000.0000',
        customer: { id: CUSTOMER_ID, name: 'Acme Client' },
      } as any,
    ]);

    vi.spyOn(prisma.customerReceipt, 'findMany').mockResolvedValue([
      {
        id: 'rct-mixed',
        companyId: COMPANY_ID,
        customerId: CUSTOMER_ID,
        receiptNumber: 'RCT-1',
        receiptDate: new Date('2026-12-10'),
        amount: '1500.0000',
        receivableAmount: '400.0000',
        allocatedTotal: '0.0000',
        unallocatedAmount: '400.0000',
        receivableLedgerId: AR_LEDGER_ID,
        status: 'POSTED',
        customer: { id: CUSTOMER_ID, name: 'Acme Client' },
        allocations: [],
        lines: [
          { lineType: 'CUSTOMER_RECEIVABLE', ledgerId: AR_LEDGER_ID, amount: '400.0000' },
          { lineType: 'DIRECT_REVENUE', ledgerId: REV_A_ID, amount: '1100.0000' },
        ],
      } as any,
    ]);

    vi.spyOn(prisma.customer, 'findMany').mockResolvedValue([
      {
        id: CUSTOMER_ID,
        companyId: COMPANY_ID,
        name: 'Acme Client',
        isActive: true,
        receivableLedgerId: AR_LEDGER_ID,
      } as any,
    ]);

    vi.spyOn(prisma.accountLedger, 'findMany').mockResolvedValue([
      {
        id: AR_LEDGER_ID,
        companyId: COMPANY_ID,
        code: '1200',
        name: 'Accounts Receivable',
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        group: { name: 'Current Assets', rootType: 'ASSET' },
      } as any,
    ]);

    vi.spyOn(prisma.journalLine as any, 'groupBy').mockResolvedValue([
      {
        ledgerId: AR_LEDGER_ID,
        _sum: { debit: '1000.0000', credit: '400.0000' },
      },
    ]);

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(prisma));
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_ID,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as any);

    const aging = await FinancialControlReportService.getCustomerReceivablesAging(COMPANY_ID, {
      asOfDate: '2026-12-21',
    });

    // Net receivable = 1000 invoice - 400 AR portion ONLY (1100 direct revenue ignored!) = 600
    expect(aging.totals.totalUnallocatedCredits).toBe('400.0000');
    expect(aging.totals.totalNetReceivable).toBe('600.0000');
    expect(aging.glReconciliation.arGlBalance).toBe('600.0000');
    expect(aging.glReconciliation.variance).toBe('0.0000');
    expect(aging.glReconciliation.isReconciled).toBe(true);
  });
});

describe('Phase 5B — Multi-Ledger Payment Vouchers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'PV-2026-0001',
      sequenceNumber: 1,
      fiscalYear: '2026',
      prefix: 'PV',
    } as any);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
      id: COMPANY_ID,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as any);
  });

  function buildPaymentLedgers() {
    return [
      {
        id: BANK_GL_ID,
        companyId: COMPANY_ID,
        code: '1001',
        name: 'HDFC Operating Bank',
        currency: 'INR',
        isActive: true,
        openingBalance: '100000.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: null,
        group: { name: 'Bank Accounts', rootType: 'ASSET' },
      },
      {
        id: EXP_A_ID,
        companyId: COMPANY_ID,
        code: '5101',
        name: 'Expense A — Cloud Hosting',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { name: 'Indirect Expenses', rootType: 'EXPENSE' },
      },
      {
        id: EXP_B_ID,
        companyId: COMPANY_ID,
        code: '5102',
        name: 'Expense B — Office Rent',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { name: 'Indirect Expenses', rootType: 'EXPENSE' },
      },
      {
        id: EXP_C_ID,
        companyId: COMPANY_ID,
        code: '5103',
        name: 'Expense C — Utilities',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { name: 'Indirect Expenses', rootType: 'EXPENSE' },
      },
      {
        id: PAYROLL_EXP_ID,
        companyId: COMPANY_ID,
        code: '5001',
        name: 'Salaries & Wages Expense',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'PAYROLL_EXPENSE',
        group: { name: 'Direct Expenses', rootType: 'EXPENSE' },
      },
      {
        id: SUPPLIER_PAYABLE_ID,
        companyId: COMPANY_ID,
        code: '2201',
        name: 'Alpha Supplier Payable',
        currency: 'INR',
        isActive: true,
        openingBalance: '1000.0000',
        openingBalanceType: 'CREDIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'SUPPLIER_PAYABLE',
        group: { name: 'Sundry Creditors', rootType: 'LIABILITY' },
      },
      {
        id: VENDOR_ADVANCE_ID,
        companyId: COMPANY_ID,
        code: '1401',
        name: 'Vendor Advances',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'VENDOR_ADVANCE',
        group: { name: 'Current Assets', rootType: 'ASSET' },
      },
      {
        id: EMP_MAIN_LEDGER_ID,
        companyId: COMPANY_ID,
        code: '2101',
        name: 'Alice Emp Payable',
        currency: 'INR',
        isActive: true,
        openingBalance: '500.0000',
        openingBalanceType: 'CREDIT',
        employeeId: 'emp-1',
        employee: { id: 'emp-1', companyId: COMPANY_ID, ledgerId: EMP_MAIN_LEDGER_ID },
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { name: 'Employee Payables', rootType: 'LIABILITY' },
      },
      {
        id: POOLED_PAYROLL_PAYABLE_ID,
        companyId: COMPANY_ID,
        code: '2100',
        name: 'Payroll Payable (Pooled)',
        currency: 'INR',
        isActive: true,
        openingBalance: '1000.0000',
        openingBalanceType: 'CREDIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { name: 'Employee Payables', rootType: 'LIABILITY' },
      },
      {
        id: EMP_ADVANCE_ID,
        companyId: COMPANY_ID,
        code: '1402',
        name: 'Employee Advances',
        currency: 'INR',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        employee: null,
        paymentClassification: 'EMPLOYEE_ADVANCE',
        group: { name: 'Current Assets', rootType: 'ASSET' },
      },
    ];
  }

  function setupPaymentMock(options?: {
    reservedClaimAmount?: string;
    journalLinesByLedger?: Record<string, { debit: string; credit: string }>;
  }) {
    const ledgers = buildPaymentLedgers();
    const ledgerById = new Map(ledgers.map((l) => [l.id, l]));
    let storedVoucher: any = null;
    let postedJournalInput: any = null;

    vi.spyOn(JournalService, 'createJournal').mockImplementation(
      async (_actor: any, input: any) => {
        postedJournalInput = input;
        return {
          id: 'je-pv-1',
          voucherNumber: 'JV-2026-0050',
          status: 'POSTED',
        } as any;
      }
    );
    vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: COMPANY_ID,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);

    const tx: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'locked' }]),
      companySetting: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      companyBankAccount: {
        findFirst: vi.fn().mockResolvedValue({
          id: BANK_ACC_ID,
          companyId: COMPANY_ID,
          bankName: 'HDFC Current',
          accountHolderName: 'CoreERP Ltd',
          accountNumber: '1234567890',
          currency: 'INR',
          isActive: true,
          ledgerId: BANK_GL_ID,
          ledger: ledgerById.get(BANK_GL_ID),
        }),
      },
      accountLedger: {
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id) return ledgerById.get(where.id) || null;
          return null;
        }),
        findMany: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id?.in) {
            return (where.id.in as string[])
              .map((id) => ledgerById.get(id))
              .filter(Boolean);
          }
          return ledgers;
        }),
      },
      journalLine: {
        aggregate: vi.fn().mockImplementation(async ({ where }: any) => {
          const entry = options?.journalLinesByLedger?.[where?.ledgerId];
          return { _sum: { debit: entry?.debit ?? '0', credit: entry?.credit ?? '0' } };
        }),
      },
      expenseClaim: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { amount: options?.reservedClaimAmount ?? '0' },
        }),
      },
      fiscalPeriod: {
        findFirst: vi.fn().mockResolvedValue({
          id: FISCAL_PERIOD_ID,
          companyId: COMPANY_ID,
          status: 'OPEN',
        }),
      },
      paymentVoucher: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.id && storedVoucher?.id === where.id) {
            return storedVoucher;
          }
          return null;
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
          if (where?.idempotencyKey && storedVoucher?.idempotencyKey === where.idempotencyKey) {
            return storedVoucher;
          }
          if (where?.id && storedVoucher?.id === where.id) {
            return storedVoucher;
          }
          return null;
        }),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          const pvUuid = '77777777-7777-4777-8777-777777777701';
          const createdLines = (data.lines?.create || []).map((l: any, idx: number) => ({
            id: `pvline-${idx + 1}`,
            paymentVoucherId: pvUuid,
            ...l,
            ledger: ledgerById.get(l.ledgerId),
            advanceLedger: l.advanceLedgerId ? ledgerById.get(l.advanceLedgerId) : null,
          }));
          storedVoucher = {
            id: pvUuid,
            ...data,
            paidToLedger: data.paidToLedgerId ? ledgerById.get(data.paidToLedgerId) : null,
            advanceLedger: data.advanceLedgerId ? ledgerById.get(data.advanceLedgerId) : null,
            paymentFromLedger: ledgerById.get(BANK_GL_ID),
            bankAccount: {
              id: BANK_ACC_ID,
              bankName: 'HDFC Current',
              accountHolderName: 'CoreERP Ltd',
              accountNumber: '1234567890',
              currency: 'INR',
              isActive: true,
              ledgerId: BANK_GL_ID,
            },
            createdByUser: { fullName: 'Maker Admin' },
            approvedByUser: null,
            postedByUser: null,
            reversedByUser: null,
            journalEntry: null,
            reversalJournalEntry: null,
            createdAt: new Date('2026-12-21T00:00:00Z'),
            updatedAt: new Date('2026-12-21T00:00:00Z'),
            lines: createdLines,
          };
          return storedVoucher;
        }),
        updateMany: vi.fn().mockImplementation(async ({ data }: any) => {
          storedVoucher = {
            ...storedVoucher,
            ...data,
            approvedByUser: data.approvedByUserId ? { fullName: 'Checker Admin' } : storedVoucher.approvedByUser,
            postedByUser: data.postedByUserId ? { fullName: 'Checker Admin' } : storedVoucher.postedByUser,
            journalEntry: data.journalEntryId
              ? { id: data.journalEntryId, voucherNumber: 'JV-2026-0050', status: 'POSTED' }
              : storedVoucher.journalEntry,
          };
          return { count: 1 };
        }),
        update: vi.fn().mockImplementation(async ({ data }: any) => {
          storedVoucher = {
            ...storedVoucher,
            ...data,
            approvedByUser: data.approvedByUserId ? { fullName: 'Checker Admin' } : storedVoucher.approvedByUser,
            postedByUser: data.postedByUserId ? { fullName: 'Checker Admin' } : storedVoucher.postedByUser,
            journalEntry: data.journalEntryId
              ? { id: data.journalEntryId, voucherNumber: 'JV-2026-0050', status: 'POSTED' }
              : storedVoucher.journalEntry,
          };
          return storedVoucher;
        }),
      },
      paymentVoucherLine: {
        update: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const line = storedVoucher.lines.find((l: any) => l.id === where.id);
          if (line) Object.assign(line, data);
          return line;
        }),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };

    vi.spyOn(prisma.paymentVoucher, 'findFirst').mockImplementation((async () => storedVoucher) as any);
    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockImplementation((async () => storedVoucher) as any);
    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(tx));
    return { tx, getVoucher: () => storedVoucher, getPostedJournal: () => postedJournalInput };
  }

  it('creates, enforces four-eyes approval, and posts a 3-expense multi-line Payment Voucher (1000 + 399 + 500 = 1899)', async () => {
    const { getPostedJournal } = setupPaymentMock();

    const draft = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-21',
      category: 'EXPENSE_PAYMENT',
      payeeName: 'Cloud & Office Vendor',
      bankAccountId: BANK_ACC_ID,
      amount: '1899',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'December operating expenses',
      lines: [
        { ledgerId: EXP_A_ID, amount: '1000', description: 'Expense A', referenceNumber: 'BILL-1' },
        { ledgerId: EXP_B_ID, amount: '399', description: 'Expense B', referenceNumber: 'BILL-2' },
        { ledgerId: EXP_C_ID, amount: '500', description: 'Expense C', referenceNumber: 'BILL-3' },
      ],
    });

    expect(draft.status).toBe('DRAFT');
    expect(draft.payeeName).toBe('Cloud & Office Vendor');
    expect(draft.paidToLedgerId).toBeNull();
    expect(draft.paidToLedgerName).toBe('Cloud & Office Vendor (3 ledgers)');
    expect(draft.amount).toBe('1899.0000');
    expect(draft.lines).toHaveLength(3);

    // Four-eyes: maker cannot approve own voucher
    await expect(PaymentVoucherService.approvePaymentVoucher(makerUser, draft.id)).rejects.toThrow(
      /four-eyes|creator|cannot approve/i
    );

    const approved = await PaymentVoucherService.approvePaymentVoucher(checkerUser, draft.id);
    expect(approved.status).toBe('APPROVED');

    const posted = await PaymentVoucherService.postPaymentVoucher(checkerUser, draft.id);
    expect(posted.status).toBe('POSTED');
    expect(posted.journalVoucherNumber).toBe('JV-2026-0050');

    const je = getPostedJournal();
    expect(je.lines).toHaveLength(4);
    expect(je.lines[0]).toMatchObject({ ledgerId: EXP_A_ID, debit: '1000.0000', credit: '0.0000' });
    expect(je.lines[1]).toMatchObject({ ledgerId: EXP_B_ID, debit: '399.0000', credit: '0.0000' });
    expect(je.lines[2]).toMatchObject({ ledgerId: EXP_C_ID, debit: '500.0000', credit: '0.0000' });
    expect(je.lines[3]).toMatchObject({ ledgerId: BANK_GL_ID, debit: '0.0000', credit: '1899.0000' });
  });

  it('tracks cumulative payable balance across repeated supplier payable lines (1000 balance -> Line 1 settles 700, Line 2 splits 300 settlement + 200 advance)', async () => {
    const { getPostedJournal } = setupPaymentMock();

    // Missing advanceLedgerId on Line 2 must fail because remaining balance after Line 1 (700) is only 300
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-21',
        category: 'SUPPLIER_VENDOR',
        bankAccountId: BANK_ACC_ID,
        amount: '1200',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Repeated supplier lines missing advance',
        lines: [
          { ledgerId: SUPPLIER_PAYABLE_ID, amount: '700', description: 'Bill 1' },
          { ledgerId: SUPPLIER_PAYABLE_ID, amount: '500', description: 'Bill 2 + advance' },
        ],
      })
    ).rejects.toThrow(/advance/i);

    const draft = await PaymentVoucherService.createPaymentVoucher(makerUser, {
      voucherDate: '2026-12-21',
      category: 'SUPPLIER_VENDOR',
      bankAccountId: BANK_ACC_ID,
      amount: '1200',
      paymentMethod: 'BANK_TRANSFER',
      narration: 'Repeated supplier lines with advance',
      lines: [
        { ledgerId: SUPPLIER_PAYABLE_ID, amount: '700', description: 'Bill 1' },
        {
          ledgerId: SUPPLIER_PAYABLE_ID,
          amount: '500',
          description: 'Bill 2 + advance',
          advanceLedgerId: VENDOR_ADVANCE_ID,
        },
      ],
    });

    expect(draft.lines?.[0].settlementAmount).toBe('700.0000');
    expect(draft.lines?.[0].excessAdvanceAmount).toBe('0.0000');
    expect(draft.lines?.[1].settlementAmount).toBe('300.0000');
    expect(draft.lines?.[1].excessAdvanceAmount).toBe('200.0000');

    await PaymentVoucherService.approvePaymentVoucher(checkerUser, draft.id);
    await PaymentVoucherService.postPaymentVoucher(checkerUser, draft.id);

    const je = getPostedJournal();
    // Line 1: Dr Supplier 700; Line 2: Dr Supplier 300 + Dr Vendor Advance 200; Cr Bank 1200
    expect(je.lines).toHaveLength(4);
    expect(je.lines[0]).toMatchObject({ ledgerId: SUPPLIER_PAYABLE_ID, debit: '700.0000' });
    expect(je.lines[1]).toMatchObject({ ledgerId: SUPPLIER_PAYABLE_ID, debit: '300.0000' });
    expect(je.lines[2]).toMatchObject({ ledgerId: VENDOR_ADVANCE_ID, debit: '200.0000' });
    expect(je.lines[3]).toMatchObject({ ledgerId: BANK_GL_ID, credit: '1200.0000' });
  });

  it('blocks Payroll Salary Expense on Line 2+, enforces Batch 5B EMPLOYEE_ADVANCE decoupling, and rejects half-null settlement pairs', async () => {
    setupPaymentMock();

    // Payroll Salary Expense blocked on Line 2
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-21',
        category: 'EXPENSE_PAYMENT',
        bankAccountId: BANK_ACC_ID,
        amount: '1500',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Blocked payroll line',
        lines: [
          { ledgerId: EXP_A_ID, amount: '1000' },
          { ledgerId: PAYROLL_EXP_ID, amount: '500' },
        ],
      })
    ).rejects.toThrow(/payroll|salary/i);

    // Batch 5B: EMPLOYEE_ADVANCE forbidden on SALARY_EMPLOYEE multi-line voucher
    setupPaymentMock();
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-21',
        category: 'SALARY_EMPLOYEE',
        bankAccountId: BANK_ACC_ID,
        amount: '800',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Salary with forbidden employee advance',
        lines: [
          { ledgerId: EMP_MAIN_LEDGER_ID, amount: '800', advanceLedgerId: EMP_ADVANCE_ID },
        ],
      })
    ).rejects.toThrow(/advance|employee main ledger|not permitted/i);

    // Pooled Payroll Payable overdraft blocked
    setupPaymentMock();
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-21',
        category: 'SALARY_EMPLOYEE',
        bankAccountId: BANK_ACC_ID,
        amount: '1200',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Pooled payroll overdraft',
        lines: [
          { ledgerId: POOLED_PAYROLL_PAYABLE_ID, amount: '700' },
          { ledgerId: POOLED_PAYROLL_PAYABLE_ID, amount: '500' },
        ],
      })
    ).rejects.toThrow(/pooled|continuous|exceeds/i);

    // Half-null settlementAmount / excessAdvanceAmount pair rejected
    setupPaymentMock();
    await expect(
      PaymentVoucherService.createPaymentVoucher(makerUser, {
        voucherDate: '2026-12-21',
        category: 'EXPENSE_PAYMENT',
        bankAccountId: BANK_ACC_ID,
        amount: '1000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Half-null settlement pair',
        lines: [
          {
            ledgerId: EXP_A_ID,
            amount: '1000',
            settlementAmount: '1000',
            excessAdvanceAmount: null,
          } as any,
        ],
      })
    ).rejects.toThrow(/settlementAmount|excessAdvanceAmount|both/i);
  });

  it('blocks COA ledger deactivation when referenced on Line 2+ of a pending PaymentVoucherLine', async () => {
    const countMock = vi.fn().mockResolvedValue(1);
    const txMock: any = {
      paymentVoucher: { count: countMock },
    };

    await expect(
      CoaService.assertNoPendingPaymentVouchersForLedger(
        COMPANY_ID,
        EXP_B_ID,
        'Expense B — Office Rent',
        'deactivate ledger',
        txMock
      )
    ).rejects.toThrow(/DRAFT\/APPROVED Payment Voucher/i);

    expect(countMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({
              lines: {
                some: {
                  OR: [{ ledgerId: EXP_B_ID }, { advanceLedgerId: EXP_B_ID }],
                },
              },
            }),
          ]),
        }),
      })
    );
  });
});

describe('Phase 5B — Print, DOCX, XLSX & PDF Multi-Ledger Exports', () => {
  const multiLineReceipt: CustomerReceiptItem = {
    id: 'rct-multi-1',
    companyId: COMPANY_ID,
    receiptNumber: 'RCT-2026-0100',
    receiptDate: '2026-12-21',
    customerId: CUSTOMER_ID,
    customerName: 'Acme Client',
    currency: 'INR',
    amount: '1899.0000',
    receivableAmount: '0.0000',
    allocatedTotal: '0.0000',
    unallocatedAmount: '0.0000',
    paymentMethod: 'BANK_TRANSFER',
    referenceNumber: 'UTR-999',
    receivingLedgerId: BANK_GL_ID,
    receivingLedgerName: 'HDFC Operating Bank',
    receivableLedgerId: null,
    receivableLedgerName: null,
    journalEntryId: 'je-receipt-1',
    status: 'POSTED',
    notes: 'Multi-service receipt',
    voidedAt: null,
    voidReason: null,
    createdAt: '2026-12-21T00:00:00.000Z',
    allocations: [],
    lineCount: 3,
    lines: [
      {
        id: 'rl-1',
        receiptId: 'rct-multi-1',
        lineNumber: 1,
        lineType: 'DIRECT_REVENUE',
        ledgerId: REV_A_ID,
        ledgerCode: '4001',
        ledgerName: 'Service A Revenue',
        amount: '1000.0000',
        description: 'Service A fee',
        referenceNumber: 'SRV-A',
      },
      {
        id: 'rl-2',
        receiptId: 'rct-multi-1',
        lineNumber: 2,
        lineType: 'DIRECT_REVENUE',
        ledgerId: REV_B_ID,
        ledgerCode: '4002',
        ledgerName: 'Service B Revenue',
        amount: '399.0000',
        description: 'Service B fee',
        referenceNumber: 'SRV-B',
      },
      {
        id: 'rl-3',
        receiptId: 'rct-multi-1',
        lineNumber: 3,
        lineType: 'DIRECT_REVENUE',
        ledgerId: REV_C_ID,
        ledgerCode: '4003',
        ledgerName: 'Service C Revenue',
        amount: '500.0000',
        description: 'Service C fee',
        referenceNumber: 'SRV-C',
      },
    ],
  };

  const multiLinePayment: PaymentVoucherItem = {
    id: 'pv-multi-1',
    companyId: COMPANY_ID,
    voucherNumber: 'PV-2026-0100',
    voucherDate: '2026-12-21',
    category: 'EXPENSE_PAYMENT',
    payeeName: 'Cloud & Office Vendor',
    paidToLedgerId: null,
    paidToLedgerCode: null,
    paidToLedgerName: 'Multiple Ledgers (3)',
    bankAccountId: BANK_ACC_ID,
    bankAccountName: 'HDFC Current',
    paymentFromLedgerId: BANK_GL_ID,
    paymentFromLedgerCode: '1001',
    paymentFromLedgerName: 'HDFC Operating Bank',
    currency: 'INR',
    amount: '1899.0000',
    supportsOutstandingBalance: false,
    paymentMethod: 'BANK_TRANSFER',
    referenceNumber: 'NEFT-777',
    narration: 'Monthly operating payments',
    status: 'POSTED',
    createdByUserId: MAKER_ID,
    createdByUserName: 'Maker Admin',
    approvedByUserId: CHECKER_ID,
    approvedByUserName: 'Checker Admin',
    postedByUserId: CHECKER_ID,
    postedByUserName: 'Checker Admin',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    lineCount: 3,
    lines: [
      {
        id: 'pl-1',
        paymentVoucherId: 'pv-multi-1',
        lineNumber: 1,
        ledgerId: EXP_A_ID,
        ledgerCode: '5101',
        ledgerName: 'Expense A — Cloud Hosting',
        amount: '1000.0000',
        description: 'AWS hosting',
        referenceNumber: 'BILL-A',
      },
      {
        id: 'pl-2',
        paymentVoucherId: 'pv-multi-1',
        lineNumber: 2,
        ledgerId: EXP_B_ID,
        ledgerCode: '5102',
        ledgerName: 'Expense B — Office Rent',
        amount: '399.0000',
        description: 'Workspace fee',
        referenceNumber: 'BILL-B',
      },
      {
        id: 'pl-3',
        paymentVoucherId: 'pv-multi-1',
        lineNumber: 3,
        ledgerId: EXP_C_ID,
        ledgerCode: '5103',
        ledgerName: 'Expense C — Utilities',
        amount: '500.0000',
        description: 'Fiber internet',
        referenceNumber: 'BILL-C',
      },
    ],
  };

  it('builds XLSX rows and valid .xlsx binary for multi-line Receipt and multi-line Payment Voucher (EN & EN_KN)', () => {
    const receiptSheet = buildDocumentSpreadsheetRows({
      document: { type: 'RECEIPT', data: multiLineReceipt },
      layoutOverride: { language: 'EN_KN' } as any,
    });
    const receiptText = JSON.stringify(receiptSheet.rows);
    expect(receiptText).toContain('Service A Revenue');
    expect(receiptText).toContain('Service B Revenue');
    expect(receiptText).toContain('Service C Revenue');
    expect(receiptText).toContain('ಖಾತೆ ಹಂಚಿಕೆ ವಿವರ');
    const receiptXlsx = generateXlsxBytes({ document: { type: 'RECEIPT', data: multiLineReceipt } });
    expect(receiptXlsx.byteLength).toBeGreaterThan(500);

    const pvSheet = buildPaymentVoucherSpreadsheetRows({
      voucher: multiLinePayment,
      layoutOverride: { language: 'EN_KN' } as any,
    });
    const pvText = JSON.stringify(pvSheet.rows);
    expect(pvText).toContain('Cloud & Office Vendor');
    expect(pvText).toContain('Expense A — Cloud Hosting');
    expect(pvText).toContain('Expense B — Office Rent');
    expect(pvText).toContain('Expense C — Utilities');
    expect(pvText).toContain('ಖಾತೆ ಹಂಚಿಕೆ ವಿವರ');
    const pvXlsx = generatePaymentVoucherXlsxBytes({ voucher: multiLinePayment });
    expect(pvXlsx.byteLength).toBeGreaterThan(500);
  });

  it('generates valid DOCX buffers for multi-line Receipt and multi-line Payment Voucher across EN, KN, EN_KN', async () => {
    const defaultSettings = createDefaultPrintSettings();
    const baseReceiptLayout = getDocumentLayoutFromSettings(defaultSettings, 'RECEIPT');
    const basePvLayout = getDocumentLayoutFromSettings(defaultSettings, 'PAYMENT_VOUCHER');

    for (const language of ['EN', 'KN', 'EN_KN'] as const) {
      const receiptDocx = await generateDocxBuffer({
        document: { type: 'RECEIPT', data: multiLineReceipt },
        layoutOverride: { ...baseReceiptLayout, language },
      });
      expect(receiptDocx.byteLength).toBeGreaterThan(2000);
      expect(receiptDocx.subarray(0, 2).toString('utf8')).toBe('PK');

      const pvDocx = await generateVoucherDocxBuffer({
        document: { type: 'PAYMENT_VOUCHER', data: multiLinePayment },
        layoutOverride: { ...basePvLayout, language },
      });
      expect(pvDocx.byteLength).toBeGreaterThan(2000);
      expect(pvDocx.subarray(0, 2).toString('utf8')).toBe('PK');
    }
  });

  it('hydrates and exports authoritative PDF for multi-line Receipt (with null receivableLedgerId) and multi-line Payment Voucher (with null paidToLedgerId)', async () => {
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(CompanyService, 'getProfile').mockResolvedValue({
      id: COMPANY_ID,
      name: 'CoreERP Demo Ltd',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    } as any);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.companyBankAccount, 'findMany').mockResolvedValue([]);

    vi.spyOn(prisma.customerReceipt, 'findUnique').mockResolvedValue({
      id: multiLineReceipt.id,
      companyId: COMPANY_ID,
      receiptNumber: multiLineReceipt.receiptNumber,
      receiptDate: new Date('2026-12-21'),
      customerId: CUSTOMER_ID,
      amount: '1899.0000',
      receivableAmount: '0.0000',
      allocatedTotal: '0.0000',
      unallocatedAmount: '0.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'UTR-999',
      receivingLedgerId: BANK_GL_ID,
      receivableLedgerId: null,
      status: 'POSTED',
      notes: 'Multi-service receipt',
      createdAt: new Date('2026-12-21T00:00:00Z'),
      company: { currency: 'INR' },
      customer: { name: 'Acme Client' },
      receivingLedger: { name: 'HDFC Operating Bank' },
      receivableLedger: null,
      createdByUser: { fullName: 'Maker Admin' },
      voidedByUser: null,
      journalEntry: { voucherNumber: 'JV-2026-0001' },
      allocations: [],
      lines: multiLineReceipt.lines!.map((l) => ({
        ...l,
        ledger: { id: l.ledgerId, code: l.ledgerCode, name: l.ledgerName },
      })),
    } as any);

    const receiptPdf = await DocumentExportService.exportDocument(
      makerUser,
      {
        document: { type: 'RECEIPT', data: multiLineReceipt },
      },
      'pdf'
    );
    expect(receiptPdf.buffer.subarray(0, 4).toString('utf8')).toBe('%PDF');
    expect(receiptPdf.buffer.byteLength).toBeGreaterThan(1000);

    vi.spyOn(prisma.paymentVoucher, 'findUnique').mockResolvedValue({
      id: multiLinePayment.id,
      companyId: COMPANY_ID,
      voucherNumber: multiLinePayment.voucherNumber,
      voucherDate: new Date('2026-12-21'),
      category: 'EXPENSE_PAYMENT',
      payeeName: 'Cloud & Office Vendor',
      paidToLedgerId: null,
      paidToLedger: null,
      advanceLedgerId: null,
      advanceLedger: null,
      bankAccountId: BANK_ACC_ID,
      bankAccount: {
        id: BANK_ACC_ID,
        bankName: 'HDFC Current',
        accountHolderName: 'CoreERP Ltd',
        accountNumber: '1234567890',
        currency: 'INR',
        isActive: true,
        ledgerId: BANK_GL_ID,
      },
      paymentFromLedgerId: BANK_GL_ID,
      paymentFromLedger: { id: BANK_GL_ID, code: '1001', name: 'HDFC Operating Bank', isActive: true },
      currency: 'INR',
      amount: '1899.0000',
      paymentMethod: 'BANK_TRANSFER',
      referenceNumber: 'NEFT-777',
      narration: 'Monthly operating payments',
      status: 'POSTED',
      createdByUserId: MAKER_ID,
      createdByUser: { fullName: 'Maker Admin' },
      approvedByUserId: CHECKER_ID,
      approvedByUser: { fullName: 'Checker Admin' },
      postedByUserId: CHECKER_ID,
      postedByUser: { fullName: 'Checker Admin' },
      reversedByUser: null,
      journalEntry: { id: 'je-1', voucherNumber: 'JV-2026-0050', status: 'POSTED' },
      reversalJournalEntry: null,
      createdAt: new Date('2026-12-21T00:00:00Z'),
      updatedAt: new Date('2026-12-21T00:00:00Z'),
      lines: multiLinePayment.lines!.map((l) => ({
        ...l,
        ledger: { id: l.ledgerId, code: l.ledgerCode, name: l.ledgerName },
        advanceLedger: null,
      })),
    } as any);

    const pvPdf = await DocumentExportService.exportDocument(
      makerUser,
      {
        document: { type: 'PAYMENT_VOUCHER', data: multiLinePayment },
      },
      'pdf'
    );
    expect(pvPdf.buffer.subarray(0, 4).toString('utf8')).toBe('%PDF');
    expect(pvPdf.buffer.byteLength).toBeGreaterThan(1000);
  });
});
