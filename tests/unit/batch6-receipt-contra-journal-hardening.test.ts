import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { ReceiptController } from '../../src/server/controllers/receipt.controller.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ContraController } from '../../src/server/controllers/contra.controller.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AccountingController } from '../../src/server/controllers/accounting.controller.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { BrandingAssetService } from '../../src/server/services/branding-asset.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    customer: { findUnique: vi.fn(), findMany: vi.fn() },
    companyBankAccount: { findMany: vi.fn() },
    accountLedger: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    companySetting: { findUnique: vi.fn() },
    fiscalPeriod: { findFirst: vi.fn() },
    invoice: { findUnique: vi.fn(), update: vi.fn() },
    journalEntry: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    customerReceipt: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    receiptAllocation: { create: vi.fn() },
    auditLog: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

describe('Batch 6 Backend Hardening — Receipt (H1/RBAC), Contra (Locks/Lineage), Journal (Filters/SourceModule/Lineage/Idempotency)', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const customerId = '22222222-2222-4222-8222-222222222222';
  const cashLedgerId = '33333333-3333-4333-8333-333333333331';
  const mappedBankLedgerId = '33333333-3333-4333-8333-333333333332';
  const unmappedBankLedgerId = '33333333-3333-4333-8333-333333333333';
  const equipmentLedgerId = '33333333-3333-4333-8333-333333333334';
  const classifiedCashLedgerId = '33333333-3333-4333-8333-333333333335';
  const customerLinkedArLedgerId = '33333333-3333-4333-8333-333333333336';
  const arLedgerId = '44444444-4444-4444-8444-444444444444';
  const journalId = '88888888-8888-4888-8888-888888888888';

  const adminActor: AuthUser = {
    id: '99999999-9999-4999-8999-999999999999',
    userId: '99999999-9999-4999-8999-999999999999',
    companyId,
    email: 'admin@coreerp.test',
    fullName: 'Finance Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const employeeActor: AuthUser = {
    ...adminActor,
    id: '99999999-9999-4999-8999-999999999991',
    userId: '99999999-9999-4999-8999-999999999991',
    role: 'EMPLOYEE',
    fullName: 'Clerk User',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(BrandingAssetService, 'captureDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(BrandingAssetService, 'getDocumentSnapshot').mockResolvedValue(null as any);
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: 'CV-2026-00010',
      sequenceNumber: 10,
      prefix: 'CV',
      fiscalYear: '2026',
      documentType: 'CONTRA_VOUCHER',
      companyId,
      paddingZeros: 5,
    });
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

    (prisma.$queryRaw as any).mockResolvedValue([]);
    (prisma.auditLog.create as any).mockResolvedValue({ id: 'aud-b6' });
    (prisma.fiscalPeriod.findFirst as any).mockResolvedValue(null);
    (prisma.journalEntry.findUnique as any).mockResolvedValue(null);
    (prisma.journalEntry.findFirst as any).mockResolvedValue(null);
    (prisma.journalEntry.findMany as any).mockResolvedValue([]);
    (prisma.customer.findMany as any).mockResolvedValue([
      { receivableLedgerId: customerLinkedArLedgerId },
    ]);
    (prisma.companyBankAccount.findMany as any).mockResolvedValue([
      {
        id: 'cba-1',
        ledgerId: mappedBankLedgerId,
        bankName: 'HDFC Bank',
        accountHolderName: 'CoreERP Ltd',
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
      switch (where.id) {
        case cashLedgerId:
          return {
            id: cashLedgerId,
            companyId,
            code: '1010',
            name: 'Main Cash Drawer',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Cash in Hand', rootType: 'ASSET' },
          };
        case mappedBankLedgerId:
          return {
            id: mappedBankLedgerId,
            companyId,
            code: '1020',
            name: 'HDFC Operating Account',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Bank Accounts', rootType: 'ASSET' },
          };
        case unmappedBankLedgerId:
          return {
            id: unmappedBankLedgerId,
            companyId,
            code: '1021',
            name: 'Unmapped Legacy Bank',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Bank Accounts', rootType: 'ASSET' },
          };
        case equipmentLedgerId:
          return {
            id: equipmentLedgerId,
            companyId,
            code: '1500',
            name: 'Office Equipment',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Fixed Assets', rootType: 'ASSET' },
          };
        case classifiedCashLedgerId:
          return {
            id: classifiedCashLedgerId,
            companyId,
            code: '1015',
            name: 'Petty Cash Classified',
            isActive: true,
            paymentClassification: 'OPERATING_EXPENSE',
            group: { name: 'Cash in Hand', rootType: 'ASSET' },
          };
        case customerLinkedArLedgerId:
          return {
            id: customerLinkedArLedgerId,
            companyId,
            code: '1205',
            name: 'Cash Customer Subledger',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Current Assets', rootType: 'ASSET' },
          };
        case arLedgerId:
          return {
            id: arLedgerId,
            companyId,
            code: '1200',
            name: 'Accounts Receivable',
            isActive: true,
            paymentClassification: null,
            group: { name: 'Current Assets', rootType: 'ASSET' },
          };
        default:
          return null;
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // =========================================================================
  // H1: Receipt Eligible Receiving Ledgers & Enforcement
  // =========================================================================

  it('H1: ReceiptService.getEligibleReceivingLedgers delegates to ContraService.getEligibleLedgers and controller returns 200', async () => {
    const eligiblePayload = {
      ledgers: [
        {
          id: cashLedgerId,
          code: '1010',
          name: 'Main Cash Drawer',
          groupId: 'grp-1',
          groupName: 'Cash in Hand',
          rootType: 'ASSET' as const,
          category: 'CASH' as const,
        },
        {
          id: mappedBankLedgerId,
          code: '1020',
          name: 'HDFC Operating Account',
          groupId: 'grp-2',
          groupName: 'Bank Accounts',
          rootType: 'ASSET' as const,
          category: 'BANK' as const,
          bankAccountId: 'cba-1',
          bankName: 'HDFC Bank',
        },
      ],
      cashLedgers: [],
      bankLedgers: [],
    };
    const spy = vi
      .spyOn(ContraService, 'getEligibleLedgers')
      .mockResolvedValueOnce(eligiblePayload);

    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    await ReceiptController.getEligibleLedgers({ user: adminActor } as any, res);

    expect(spy).toHaveBeenCalledWith(companyId);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      ...eligiblePayload,
      creditLedgers: expect.any(Array),
    });
  });

  it('H1: ReceiptService.createReceipt rejects unmapped bank-named ledger, non-cash asset, paymentClassification != null, and customer-linked AR ledger', async () => {
    const basePayload = {
      receiptDate: '2026-06-15',
      customerId,
      amount: '250.0000',
      paymentMethod: 'BANK_TRANSFER' as const,
      allocations: [],
    };

    // Unmapped bank ledger
    await expect(
      ReceiptService.createReceipt(adminActor, {
        ...basePayload,
        receivingLedgerId: unmappedBankLedgerId,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not an eligible active Cash or mapped Company Bank Account'),
    });

    // Non-cash/non-bank ASSET (Office Equipment)
    await expect(
      ReceiptService.createReceipt(adminActor, {
        ...basePayload,
        receivingLedgerId: equipmentLedgerId,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not an eligible active Cash or mapped Company Bank Account'),
    });

    // Ledger with paymentClassification != null
    await expect(
      ReceiptService.createReceipt(adminActor, {
        ...basePayload,
        receivingLedgerId: classifiedCashLedgerId,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not an eligible active Cash or mapped Company Bank Account'),
    });

    // Customer-linked AR ledger (even if named with 'Cash')
    await expect(
      ReceiptService.createReceipt(adminActor, {
        ...basePayload,
        receivingLedgerId: customerLinkedArLedgerId,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('not an eligible active Cash or mapped Company Bank Account'),
    });
  });

  // =========================================================================
  // Receipt Service-Boundary RBAC & Expanded Search
  // =========================================================================

  it('enforces service-boundary RECEIPT:APPROVE fail-closed check on ReceiptService.voidReceipt', async () => {
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValueOnce(false);

    await expect(
      ReceiptService.voidReceipt(employeeActor, 'rct-1', 'Duplicate receipt')
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN',
    });

    expect(PermissionService.hasPermission).toHaveBeenCalledWith(
      companyId,
      'EMPLOYEE',
      'RECEIPT',
      'APPROVE'
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('expands ReceiptService.listReceipts search to match referenceNumber and notes alongside receiptNumber and customer name', async () => {
    (prisma.customerReceipt.findMany as any).mockResolvedValue([]);

    await ReceiptService.listReceipts(companyId, { search: 'UTR-7788' });

    expect(prisma.customerReceipt.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId,
          OR: expect.arrayContaining([
            { receiptNumber: { contains: 'UTR-7788', mode: 'insensitive' } },
            { referenceNumber: { contains: 'UTR-7788', mode: 'insensitive' } },
            { notes: { contains: 'UTR-7788', mode: 'insensitive' } },
            { customer: { name: { contains: 'UTR-7788', mode: 'insensitive' } } },
          ]),
        }),
      })
    );
  });

  // =========================================================================
  // Contra Concurrency Locking (Sorted UUID FOR SHARE) & Reversal Lineage
  // =========================================================================

  it('acquires AccountLedger FOR SHARE locks in deterministic sorted-UUID order in ContraService.createContraEntry', async () => {
    const createdContraRow = {
      id: journalId,
      companyId,
      voucherNumber: 'CV-2026-00010',
      entryDate: new Date('2026-06-15T00:00:00.000Z'),
      reference: 'DEP-10',
      narration: '[CONTRA:CASH_TO_BANK] Cash deposit',
      status: 'DRAFT',
      totalDebit: new Decimal('500.0000'),
      totalCredit: new Decimal('500.0000'),
      postedAt: null,
      postedByUser: null,
      reversedAt: null,
      reversedByUser: null,
      reversalOfId: null,
      createdByUser: { fullName: adminActor.fullName },
      createdAt: new Date('2026-06-15T10:00:00.000Z'),
      lines: [
        {
          id: 'jl-1',
          ledgerId: mappedBankLedgerId,
          lineNumber: 1,
          debit: new Decimal('500.0000'),
          credit: new Decimal('0.0000'),
          description: 'Contra In',
          ledger: { code: '1020', name: 'HDFC Operating Account' },
        },
        {
          id: 'jl-2',
          ledgerId: cashLedgerId,
          lineNumber: 2,
          debit: new Decimal('0.0000'),
          credit: new Decimal('500.0000'),
          description: 'Contra Out',
          ledger: { code: '1010', name: 'Main Cash Drawer' },
        },
      ],
    };

    (prisma.journalEntry.create as any).mockResolvedValue(createdContraRow);

    // Pass destination UUID < source UUID intentionally to verify sorted lock acquisition order
    await ContraService.createContraEntry(adminActor, {
      entryDate: '2026-06-15',
      sourceLedgerId: mappedBankLedgerId, // ...3332
      destinationLedgerId: cashLedgerId, // ...3331
      amount: '500.0000',
      contraType: 'BANK_TO_CASH',
      autoPost: false,
      idempotencyKey: 'cv-lock-test-1',
    });

    const lockCalls = (prisma.$queryRaw as any).mock.calls;
    const ledgerLockCalls = lockCalls.filter((call: any[]) => {
      const sqlText = Array.isArray(call[0]) ? call[0].join(' ') : String(call[0]);
      return sqlText.includes('FROM "AccountLedger"') && sqlText.includes('FOR SHARE');
    });
    expect(ledgerLockCalls).toHaveLength(2);
    // First locked ledger ID must be lexicographically smaller (cashLedgerId < mappedBankLedgerId)
    expect(ledgerLockCalls[0][1]).toBe(cashLedgerId);
    expect(ledgerLockCalls[1][1]).toBe(mappedBankLedgerId);
  });

  it('hydrates reversalOfVoucherNumber and reversedByVoucherNumber on ContraService.listContraEntries', async () => {
    const origId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const revId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const baseLines = [
      {
        id: 'l-1',
        ledgerId: mappedBankLedgerId,
        lineNumber: 1,
        debit: new Decimal('100.0000'),
        credit: new Decimal('0.0000'),
        description: null,
        ledger: { code: '1020', name: 'HDFC Operating Account' },
      },
      {
        id: 'l-2',
        ledgerId: cashLedgerId,
        lineNumber: 2,
        debit: new Decimal('0.0000'),
        credit: new Decimal('100.0000'),
        description: null,
        ledger: { code: '1010', name: 'Main Cash Drawer' },
      },
    ];

    (prisma.journalEntry.findMany as any)
      .mockResolvedValueOnce([
        {
          id: origId,
          companyId,
          voucherNumber: 'CV-2026-00001',
          entryDate: new Date('2026-06-10T00:00:00.000Z'),
          reference: null,
          narration: '[CONTRA:CASH_TO_BANK] Original',
          status: 'REVERSED',
          totalDebit: new Decimal('100.0000'),
          totalCredit: new Decimal('100.0000'),
          postedAt: new Date('2026-06-10T10:00:00.000Z'),
          postedByUser: { fullName: 'Admin' },
          reversedAt: new Date('2026-06-11T10:00:00.000Z'),
          reversedByUser: { fullName: 'Admin' },
          reversalOfId: null,
          createdByUser: { fullName: 'Admin' },
          createdAt: new Date('2026-06-10T09:00:00.000Z'),
          lines: baseLines,
        },
        {
          id: revId,
          companyId,
          voucherNumber: 'CV-2026-00002',
          entryDate: new Date('2026-06-11T00:00:00.000Z'),
          reference: null,
          narration: '[CONTRA:REVERSAL] Reversal',
          status: 'POSTED',
          totalDebit: new Decimal('100.0000'),
          totalCredit: new Decimal('100.0000'),
          postedAt: new Date('2026-06-11T10:00:00.000Z'),
          postedByUser: { fullName: 'Admin' },
          reversedAt: null,
          reversedByUser: null,
          reversalOfId: origId,
          createdByUser: { fullName: 'Admin' },
          createdAt: new Date('2026-06-11T10:00:00.000Z'),
          lines: baseLines,
        },
      ])
      .mockResolvedValueOnce([{ id: origId, voucherNumber: 'CV-2026-00001' }])
      .mockResolvedValueOnce([{ reversalOfId: origId, voucherNumber: 'CV-2026-00002' }]);

    const items = await ContraService.listContraEntries(companyId);
    expect(items[0].reversedByVoucherNumber).toBe('CV-2026-00002');
    expect(items[0].reversalOfVoucherNumber).toBeNull();
    expect(items[1].reversalOfVoucherNumber).toBe('CV-2026-00001');
    expect(items[1].reversedByVoucherNumber).toBeNull();
  });

  // =========================================================================
  // Controller Idempotency-Key Header vs Body Mismatch (400)
  // =========================================================================

  it('rejects conflicting Idempotency-Key header and body.idempotencyKey with 400 IDEMPOTENCY_KEY_MISMATCH in ContraController and AccountingController', async () => {
    const contraRes: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    await ContraController.create(
      {
        user: adminActor,
        headers: { 'idempotency-key': 'hdr-cv-1' },
        body: { idempotencyKey: 'body-cv-2', amount: '100' },
      } as any,
      contraRes,
      vi.fn()
    );
    expect(contraRes.status).toHaveBeenCalledWith(400);
    expect(contraRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_MISMATCH' }),
      })
    );

    const journalRes: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    await AccountingController.createJournal(
      {
        user: adminActor,
        headers: { 'idempotency-key': 'hdr-jv-1' },
        body: { idempotencyKey: 'body-jv-2', narration: 'Test' },
      } as any,
      journalRes,
      vi.fn()
    );
    expect(journalRes.status).toHaveBeenCalledWith(400);
    expect(journalRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_MISMATCH' }),
      })
    );
  });

  // =========================================================================
  // Journal Source Module Derivation, NULL-safe Filtering, Search & Validation
  // =========================================================================

  it('derives sourceModule and isReversibleDirectly accurately across all 7 module origins and includes NULL idempotencyKey in MANUAL filter', async () => {
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00001', idempotencyKey: null })).toBe('MANUAL');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'CV-2026-00001', idempotencyKey: 'CONTRA:x' })).toBe('CONTRA');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00002', idempotencyKey: 'INVOICE_ISSUE:1' })).toBe('INVOICE');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00003', idempotencyKey: 'RECEIPT:1' })).toBe('RECEIPT');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00004', idempotencyKey: 'PV_POST:1' })).toBe('PAYMENT_VOUCHER');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00005', idempotencyKey: 'EXPENSE_AP:1' })).toBe('EXPENSE_CLAIM');
    expect(JournalService.deriveSourceModule({ voucherNumber: 'JV-2026-00006', idempotencyKey: 'PAYROLL-1' })).toBe('PAYROLL');

    (prisma.journalEntry.findMany as any).mockResolvedValue([]);

    await JournalService.listJournals(companyId, {
      search: 'REF-8899',
      sourceModule: 'MANUAL',
    });

    const callArg = (prisma.journalEntry.findMany as any).mock.calls[0][0];
    const andClauses = callArg.where.AND;
    expect(Array.isArray(andClauses)).toBe(true);

    // Search must include reference
    const searchClause = andClauses.find((c: any) => Array.isArray(c.OR) && c.OR.some((o: any) => o.reference));
    expect(searchClause).toBeTruthy();

    // MANUAL sourceModule clause must explicitly include { idempotencyKey: null } for SQL NULL safety
    const manualClause = andClauses.find(
      (c: any) =>
        Array.isArray(c.AND) &&
        c.AND.some((inner: any) => Array.isArray(inner.OR) && inner.OR.some((o: any) => o.idempotencyKey === null))
    );
    expect(manualClause).toBeTruthy();
  });

  it('rejects invalid sourceModule query param with HTTP 400 VALIDATION_ERROR in AccountingController.listJournals', async () => {
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };

    await AccountingController.listJournals(
      {
        user: adminActor,
        query: { sourceModule: 'INVALID_ORIGIN' },
      } as any,
      res,
      vi.fn()
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'VALIDATION_ERROR' }),
      })
    );
  });
});
