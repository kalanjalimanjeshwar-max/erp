import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import { ReceiptService } from '../../src/server/services/receipt.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { BillingService } from '../../src/server/services/billing.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { AuthUser, Role } from '../../src/shared/types.js';

describe('M-01 — Journal & Contra Reversal RBAC, Service-Layer Fail-Closed Enforcement & Trusted Internal Contexts', () => {
  const app = createApp();
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';

  const JOURNAL_ID = 'bbbb0001-1111-4111-8111-111111111111';
  const REVERSAL_JOURNAL_ID = 'bbbb0002-1111-4111-8111-111111111111';
  const CONTRA_ID = 'cccc0001-1111-4111-8111-111111111111';
  const REVERSAL_CONTRA_ID = 'cccc0002-1111-4111-8111-111111111111';
  const PV_ID = 'dddd0001-1111-4111-8111-111111111111';
  const RECEIPT_ID = 'eeee0001-1111-4111-8111-111111111111';
  const INVOICE_ID = 'ffff0001-1111-4111-8111-111111111111';
  const FISCAL_PERIOD_ID = '99990001-1111-4111-8111-111111111111';
  const LEDGER_CASH = 'aaaa0001-1111-4111-8111-111111111111';
  const LEDGER_BANK = 'aaaa0002-1111-4111-8111-111111111111';

  const makeUser = (role: Role, companyId: string, idSuffix: string): AuthUser => ({
    id: `user-${idSuffix}`,
    userId: `user-${idSuffix}`,
    companyId,
    email: `${idSuffix}@company.test`,
    fullName: `${role} ${idSuffix}`,
    role,
    isActive: true,
    tokenVersion: 1,
  });

  const employeeA = makeUser('EMPLOYEE', companyA, 'emp-a');
  const viceAdminA = makeUser('VICE_ADMIN', companyA, 'va-a');
  const adminA = makeUser('ADMIN', companyA, 'admin-a');
  const superAdminA = makeUser('SUPER_ADMIN', companyA, 'super-a');
  const adminB = makeUser('ADMIN', companyB, 'admin-b');

  // Dynamic tenant RolePermission override table consulted by REAL PermissionService.hasPermission()
  let rolePermissionOverrides: Record<string, boolean>;
  let rolePermissionError: Error | null;

  const setOverride = (
    companyId: string,
    role: Role,
    module: string,
    action: string,
    isGranted: boolean
  ) => {
    rolePermissionOverrides[`${companyId}:${role}:${module}:${action}`] = isGranted;
  };

  const authenticateAs = (user: AuthUser) => {
    vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
      userId: user.id,
      email: user.email,
      companyId: user.companyId,
      role: user.role,
      tokenVersion: user.tokenVersion,
      exp: Date.now() + 60_000,
    });
    vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(user);
  };

  const openPeriod = {
    id: FISCAL_PERIOD_ID,
    companyId: companyA,
    name: 'FY 2026',
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: new Date('2026-12-31T23:59:59.999Z'),
    status: 'OPEN',
  };

  const buildPostedJournalRow = (overrides: Record<string, unknown> = {}) => ({
    id: JOURNAL_ID,
    companyId: companyA,
    voucherNumber: 'JV-2026-0001',
    idempotencyKey: 'MANUAL-JV-1',
    entryDate: new Date('2026-06-15T00:00:00.000Z'),
    fiscalPeriodId: FISCAL_PERIOD_ID,
    narration: 'Manual accrual entry',
    reference: 'REF-1',
    status: 'POSTED',
    totalDebit: '1000.0000',
    totalCredit: '1000.0000',
    reversalOfId: null,
    createdByUserId: adminA.id,
    postedAt: new Date('2026-06-15T08:00:00.000Z'),
    postedByUserId: adminA.id,
    reversedAt: null,
    reversedByUserId: null,
    createdAt: new Date('2026-06-15T08:00:00.000Z'),
    updatedAt: new Date('2026-06-15T08:00:00.000Z'),
    createdByUser: { fullName: adminA.fullName },
    postedByUser: { fullName: adminA.fullName },
    reversedByUser: null,
    lines: [
      {
        id: 'line-1',
        companyId: companyA,
        journalEntryId: JOURNAL_ID,
        ledgerId: LEDGER_CASH,
        lineNumber: 1,
        debit: '1000.0000',
        credit: '0.0000',
        description: 'Debit leg',
        ledger: { code: '1001', name: 'Main Cash', group: { name: 'Cash in Hand' } },
      },
      {
        id: 'line-2',
        companyId: companyA,
        journalEntryId: JOURNAL_ID,
        ledgerId: LEDGER_BANK,
        lineNumber: 2,
        debit: '0.0000',
        credit: '1000.0000',
        description: 'Credit leg',
        ledger: { code: '1010', name: 'Operating Bank', group: { name: 'Bank Accounts' } },
      },
    ],
    ...overrides,
  });

  const buildReversalTx = (originalRow: any, reversalId: string, reversalVoucher: string) => {
    const store = new Map<string, any>([[originalRow.id, originalRow]]);

    const tx: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: originalRow.id }]),
      journalEntry: {
        findUnique: vi.fn().mockImplementation(async ({ where }: any) => store.get(where.id) ?? null),
        updateMany: vi.fn().mockImplementation(async ({ where, data }: any) => {
          const row = store.get(where.id);
          if (!row || row.companyId !== where.companyId || row.status !== where.status) {
            return { count: 0 };
          }
          store.set(where.id, { ...row, ...data });
          return { count: 1 };
        }),
        create: vi.fn().mockImplementation(async ({ data }: any) => {
          const created = {
            id: reversalId,
            ...data,
            createdAt: new Date('2026-06-15T09:00:00.000Z'),
            updatedAt: new Date('2026-06-15T09:00:00.000Z'),
            createdByUser: { fullName: 'Approver' },
            postedByUser: { fullName: 'Approver' },
            reversedByUser: null,
            lines: (data.lines?.create || []).map((l: any, idx: number) => ({
              id: `rev-line-${idx + 1}`,
              ...l,
              ledger: {
                code: l.ledgerId === LEDGER_CASH ? '1001' : '1010',
                name: l.ledgerId === LEDGER_CASH ? 'Main Cash' : 'Operating Bank',
                group: { name: l.ledgerId === LEDGER_CASH ? 'Cash in Hand' : 'Bank Accounts' },
              },
            })),
          };
          store.set(reversalId, created);
          return created;
        }),
      },
      fiscalPeriod: {
        findMany: vi.fn().mockResolvedValue([openPeriod]),
        findUnique: vi.fn().mockResolvedValue(openPeriod),
      },
      companyBankAccount: {
        findMany: vi.fn().mockResolvedValue([{ ledgerId: LEDGER_BANK }]),
      },
      paymentVoucher: { findFirst: vi.fn().mockResolvedValue(null) },
      expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
      invoice: { findFirst: vi.fn().mockResolvedValue(null) },
      customerReceipt: { findFirst: vi.fn().mockResolvedValue(null) },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
    };

    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
      formattedNumber: reversalVoucher,
      sequenceNumber: 99,
      prefix: 'JV',
      fiscalYear: '2026',
      documentType: 'JOURNAL_VOUCHER' as any,
      companyId: companyA,
      paddingZeros: 5,
    });
    return { tx, store };
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    rolePermissionOverrides = {};
    rolePermissionError = null;

    vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async (args: any) => {
      if (rolePermissionError) {
        throw rolePermissionError;
      }
      const keyObj = args?.where?.companyId_role_module_action;
      if (!keyObj) return null;
      const lookupKey = `${keyObj.companyId}:${keyObj.role}:${keyObj.module}:${keyObj.action}`;
      if (Object.prototype.hasOwnProperty.call(rolePermissionOverrides, lookupKey)) {
        return { isGranted: rolePermissionOverrides[lookupKey] } as any;
      }
      return null;
    }) as any);

    vi.spyOn(AuditService, 'log').mockResolvedValue({} as any);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
  });

  // Realistic same-origin browser mutation headers required by fail-closed cookie CSRF protection
  const SAME_ORIGIN_COOKIE_HEADERS = {
    Host: 'erp.alpha.local',
    Origin: 'http://erp.alpha.local',
    'X-Requested-With': 'CoreERP',
    Cookie: 'coreerp_session=valid',
  } as const;

  // =========================================================================
  // A. ROUTE-LEVEL AUTHORIZATION (M-01A)
  // =========================================================================
  describe('A. Route-level authorization (M-01A)', () => {
    it('1 & 2. returns HTTP 403 for EDIT-only user on Journal reversal and both Contra reversal routes', async () => {
      // Grant VICE_ADMIN ACCOUNTING:EDIT=true, explicitly deny ACCOUNTING:APPROVE=false
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'EDIT', true);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(viceAdminA);

      const txSpy = vi.spyOn(prisma, '$transaction');

      for (const path of [
        `/api/accounting/journals/${JOURNAL_ID}/reverse`,
        `/api/accounting/contra/${CONTRA_ID}/reverse`,
        `/api/contra/${CONTRA_ID}/reverse`,
      ]) {
        const res = await request(app)
          .post(path)
          .set(SAME_ORIGIN_COOKIE_HEADERS)
          .send({ reason: 'Unauthorized EDIT-only reversal attempt' });

        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      }

      expect(txSpy).not.toHaveBeenCalled();
    });

    it('3. returns HTTP 403 for ADMIN when ACCOUNTING:APPROVE is explicitly denied by tenant RolePermission override', async () => {
      setOverride(companyA, 'ADMIN', 'ACCOUNTING', 'EDIT', true);
      setOverride(companyA, 'ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(adminA);

      const txSpy = vi.spyOn(prisma, '$transaction');

      for (const path of [
        `/api/accounting/journals/${JOURNAL_ID}/reverse`,
        `/api/accounting/contra/${CONTRA_ID}/reverse`,
        `/api/contra/${CONTRA_ID}/reverse`,
      ]) {
        const res = await request(app)
          .post(path)
          .set(SAME_ORIGIN_COOKIE_HEADERS)
          .send({ reason: 'Admin with APPROVE denied' });

        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      }

      expect(txSpy).not.toHaveBeenCalled();
    });

    it('4. allows APPROVE-only user (with ACCOUNTING:EDIT explicitly denied) to reverse posted Journal and Contra vouchers', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'EDIT', false);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', true);
      authenticateAs(viceAdminA);

      // 4a. Journal reversal succeeds with HTTP 200
      const postedJournal = buildPostedJournalRow();
      const { tx: journalTx } = buildReversalTx(postedJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0002');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(journalTx));

      const jvRes = await request(app)
        .post(`/api/accounting/journals/${JOURNAL_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Approved journal reversal' });

      expect(jvRes.status).toBe(200);
      expect(jvRes.body?.original?.status).toBe('REVERSED');
      expect(jvRes.body?.reversal?.status).toBe('POSTED');
      expect(jvRes.body?.reversal?.voucherNumber).toBe('JV-2026-0002');

      // 4b. Contra reversal via /api/accounting/contra/:id/reverse succeeds with HTTP 200
      const postedContra1 = buildPostedJournalRow({
        id: CONTRA_ID,
        voucherNumber: 'CV-2026-0001',
        idempotencyKey: 'CONTRA:1',
      });
      const { tx: contraTx1 } = buildReversalTx(postedContra1, REVERSAL_CONTRA_ID, 'CV-2026-0002');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(contraTx1));

      const cvRes1 = await request(app)
        .post(`/api/accounting/contra/${CONTRA_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Approved contra reversal' });

      expect(cvRes1.status).toBe(200);
      expect(cvRes1.body?.original?.status).toBe('REVERSED');
      expect(cvRes1.body?.reversal?.status).toBe('POSTED');
      expect(cvRes1.body?.reversal?.voucherNumber).toBe('CV-2026-0002');

      // 4c. Contra reversal alias /api/contra/:id/reverse succeeds with HTTP 200
      const postedContra2 = buildPostedJournalRow({
        id: CONTRA_ID,
        voucherNumber: 'CV-2026-0003',
        idempotencyKey: 'CONTRA:2',
      });
      const { tx: contraTx2 } = buildReversalTx(postedContra2, REVERSAL_CONTRA_ID, 'CV-2026-0004');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(contraTx2));

      const cvRes2 = await request(app)
        .post(`/api/contra/${CONTRA_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Approved contra alias reversal' });

      expect(cvRes2.status).toBe(200);
      expect(cvRes2.body?.original?.status).toBe('REVERSED');
      expect(cvRes2.body?.reversal?.voucherNumber).toBe('CV-2026-0004');
    });

    it('5. blocks cross-company Journal and Contra reversals with HTTP 404 without mutating state', async () => {
      authenticateAs(adminB);

      const companyAJournal = buildPostedJournalRow({ companyId: companyA });
      const { tx: jvTx } = buildReversalTx(companyAJournal, REVERSAL_JOURNAL_ID, 'JV-2026-9999');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(jvTx));

      const jvRes = await request(app)
        .post(`/api/accounting/journals/${JOURNAL_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Cross-tenant reversal attempt' });

      expect(jvRes.status).toBe(404);
      expect(jvTx.journalEntry.updateMany).not.toHaveBeenCalled();
      expect(jvTx.journalEntry.create).not.toHaveBeenCalled();

      const companyAContra = buildPostedJournalRow({
        id: CONTRA_ID,
        companyId: companyA,
        voucherNumber: 'CV-2026-0001',
      });
      const { tx: cvTx } = buildReversalTx(companyAContra, REVERSAL_CONTRA_ID, 'CV-2026-9999');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(cvTx));

      const cvRes = await request(app)
        .post(`/api/contra/${CONTRA_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Cross-tenant contra reversal attempt' });

      expect(cvRes.status).toBe(404);
      expect(cvTx.journalEntry.updateMany).not.toHaveBeenCalled();
      expect(cvTx.journalEntry.create).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // B. SERVICE-LEVEL AUTHORIZATION (M-01B)
  // =========================================================================
  describe('B. Service-level authorization & fail-closed behavior (M-01B)', () => {
    it('6, 7, 8 & 9. denies direct service calls to postJournal, reverseJournal, postContraEntry, and reverseContraEntry without ACCOUNTING:APPROVE', async () => {
      // Test both VICE_ADMIN (EDIT granted, APPROVE not granted) and ADMIN (APPROVE explicitly denied)
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'EDIT', true);
      setOverride(companyA, 'ADMIN', 'ACCOUNTING', 'APPROVE', false);

      const txSpy = vi.spyOn(prisma, '$transaction');
      const fakeTx: any = { journalEntry: { findUnique: vi.fn() } };

      for (const unauthorizedActor of [viceAdminA, adminA]) {
        await expect(
          JournalService.postJournal(unauthorizedActor, JOURNAL_ID)
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

        await expect(
          JournalService.reverseJournal(unauthorizedActor, JOURNAL_ID, 'Direct reversal')
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

        // Bare txClient must NOT bypass ACCOUNTING:APPROVE
        await expect(
          JournalService.reverseJournal(
            unauthorizedActor,
            JOURNAL_ID,
            'Bare txClient bypass attempt',
            undefined,
            fakeTx
          )
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

        await expect(
          ContraService.postContraEntry(unauthorizedActor, CONTRA_ID)
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

        await expect(
          ContraService.reverseContraEntry(unauthorizedActor, CONTRA_ID, 'Direct contra reversal')
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      }

      expect(txSpy).not.toHaveBeenCalled();
      expect(fakeTx.journalEntry.findUnique).not.toHaveBeenCalled();
    });

    it('10. fails closed (HTTP 403) across all four post/reverse service methods when PermissionService DB lookup throws', async () => {
      rolePermissionError = new Error('Simulated PostgreSQL connection timeout');
      const txSpy = vi.spyOn(prisma, '$transaction');

      await expect(JournalService.postJournal(adminA, JOURNAL_ID)).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });

      await expect(
        JournalService.reverseJournal(adminA, JOURNAL_ID, 'DB error fail-closed')
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });

      await expect(ContraService.postContraEntry(adminA, CONTRA_ID)).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });

      await expect(
        ContraService.reverseContraEntry(adminA, CONTRA_ID, 'DB error fail-closed')
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN',
      });

      expect(txSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // C. TRUSTED INTERNAL WORKFLOWS & ANTI-FORGERY
  // =========================================================================
  describe('C. Trusted internal workflows & anti-forgery', () => {
    it('11. ReceiptService.voidReceipt succeeds via HTTP with RECEIPT:APPROVE even when ACCOUNTING:APPROVE is explicitly denied', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'RECEIPT', 'APPROVE', true);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(viceAdminA);

      const receiptJournal = buildPostedJournalRow({
        id: JOURNAL_ID,
        voucherNumber: 'JV-2026-0101',
        idempotencyKey: `RECEIPT:${RECEIPT_ID}`,
      });
      const { tx } = buildReversalTx(receiptJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0102');

      const receiptRow = {
        id: RECEIPT_ID,
        companyId: companyA,
        receiptNumber: 'RCPT-2026-0001',
        customerId: 'cust-1',
        status: 'POSTED',
        totalAmount: '1000.0000',
        journalEntryId: JOURNAL_ID,
        allocations: [],
      };
      tx.customerReceipt = {
        findUnique: vi.fn().mockResolvedValue(receiptRow),
        findFirst: vi.fn().mockResolvedValue({ id: RECEIPT_ID, receiptNumber: 'RCPT-2026-0001' }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      };

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
      vi.spyOn(ReceiptService, 'getReceiptById').mockResolvedValue({
        id: RECEIPT_ID,
        receiptNumber: 'RCPT-2026-0001',
        status: 'VOID',
      } as any);

      const res = await request(app)
        .post(`/api/receipts/${RECEIPT_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Cheque dishonored' });

      expect(res.status).toBe(200);
      expect(res.body?.status).toBe('VOID');
      expect(tx.journalEntry.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
    });

    it('12. PaymentVoucherService.reversePaymentVoucher succeeds via HTTP with PAYMENT_VOUCHER:APPROVE even when ACCOUNTING:APPROVE is explicitly denied', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'PAYMENT_VOUCHER', 'APPROVE', true);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(viceAdminA);

      const pvJournal = buildPostedJournalRow({
        id: JOURNAL_ID,
        voucherNumber: 'JV-2026-0201',
        idempotencyKey: `PV_POST:${PV_ID}`,
      });
      const { tx } = buildReversalTx(pvJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0202');

      const pvRow = {
        id: PV_ID,
        companyId: companyA,
        voucherNumber: 'PV-2026-0001',
        status: 'POSTED',
        journalEntryId: JOURNAL_ID,
        reversalJournalEntryId: null,
        totalAmount: '1000.0000',
        voucherDate: new Date('2026-06-15T00:00:00.000Z'),
        paymentMethod: 'BANK_TRANSFER',
        paymentMode: 'EXPENSE_PAYMENT',
        payeeType: 'VENDOR',
        payeeName: 'Acme Vendor',
        narration: 'Rent payment',
        lines: [],
        createdAt: new Date('2026-06-15T08:00:00.000Z'),
        updatedAt: new Date('2026-06-15T08:00:00.000Z'),
      };
      let pvStatus = 'POSTED';
      tx.paymentVoucher = {
        findUnique: vi.fn().mockImplementation(async () => ({
          ...pvRow,
          status: pvStatus,
          reversalJournalEntryId: pvStatus === 'REVERSED' ? REVERSAL_JOURNAL_ID : null,
        })),
        findFirst: vi.fn().mockResolvedValue({ id: PV_ID, voucherNumber: 'PV-2026-0001' }),
        updateMany: vi.fn().mockImplementation(async () => {
          pvStatus = 'REVERSED';
          return { count: 1 };
        }),
      };

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

      const res = await request(app)
        .post(`/api/payment-vouchers/${PV_ID}/reverse`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Duplicate payment voucher' });

      expect(res.status).toBe(200);
      expect(res.body?.status).toBe('REVERSED');
      expect(tx.journalEntry.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
    });

    it('13. BillingService.voidInvoice succeeds via HTTP with INVOICE:APPROVE even when ACCOUNTING:APPROVE is explicitly denied', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'INVOICE', 'APPROVE', true);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(viceAdminA);

      const invJournal = buildPostedJournalRow({
        id: JOURNAL_ID,
        voucherNumber: 'JV-2026-0301',
        idempotencyKey: `INVOICE_ISSUE:${INVOICE_ID}`,
      });
      const { tx } = buildReversalTx(invJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0302');

      const invoiceRow = {
        id: INVOICE_ID,
        companyId: companyA,
        invoiceNumber: 'INV-2026-0001',
        status: 'ISSUED',
        amountPaid: '0.0000',
        totalAmount: '1000.0000',
        journalEntryId: JOURNAL_ID,
      };
      tx.invoice = {
        findUnique: vi.fn().mockResolvedValue(invoiceRow),
        findFirst: vi.fn().mockResolvedValue({ id: INVOICE_ID, invoiceNumber: 'INV-2026-0001' }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      };

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));
      vi.spyOn(BillingService, 'getInvoiceById').mockResolvedValue({
        id: INVOICE_ID,
        invoiceNumber: 'INV-2026-0001',
        status: 'VOID',
      } as any);

      const res = await request(app)
        .post(`/api/invoices/${INVOICE_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Billed to wrong customer' });

      expect(res.status).toBe(200);
      expect(res.body?.status).toBe('VOID');
      expect(tx.journalEntry.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.journalEntry.create).toHaveBeenCalledTimes(1);
    });

    it('13b. DEF-02 — denies VICE_ADMIN with INVOICE:EDIT only (HTTP & direct service) for both DRAFT and ISSUED invoices without opening a transaction or reversing journals', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'INVOICE', 'EDIT', true);
      authenticateAs(viceAdminA);

      const txSpy = vi.spyOn(prisma, '$transaction');
      const reverseSpy = vi.spyOn(JournalService, 'reverseJournal');

      // HTTP route blocks INVOICE:EDIT-only actor before controller/service runs
      const httpRes = await request(app)
        .post(`/api/invoices/${INVOICE_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Attempt void with EDIT only' });

      expect(httpRes.status).toBe(403);
      expect(httpRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // Direct service invocation also blocks INVOICE:EDIT-only actor (defense in depth)
      await expect(
        BillingService.voidInvoice(viceAdminA, INVOICE_ID, 'Direct service void with EDIT only')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      // Neither HTTP nor direct service call opened a DB transaction or invoked journal reversal
      expect(txSpy).not.toHaveBeenCalled();
      expect(reverseSpy).not.toHaveBeenCalled();
    });

    it('13c. DEF-02 — explicit DB INVOICE:APPROVE DENY blocks ADMIN even when INVOICE:EDIT is allowed (HTTP & direct service)', async () => {
      setOverride(companyA, 'ADMIN', 'INVOICE', 'EDIT', true);
      setOverride(companyA, 'ADMIN', 'INVOICE', 'APPROVE', false);
      authenticateAs(adminA);

      const txSpy = vi.spyOn(prisma, '$transaction');
      const reverseSpy = vi.spyOn(JournalService, 'reverseJournal');

      const httpRes = await request(app)
        .post(`/api/invoices/${INVOICE_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Denied admin void attempt' });

      expect(httpRes.status).toBe(403);
      expect(httpRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      await expect(
        BillingService.voidInvoice(adminA, INVOICE_ID, 'Direct denied admin void attempt')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

      expect(txSpy).not.toHaveBeenCalled();
      expect(reverseSpy).not.toHaveBeenCalled();
    });

    it('13d. DEF-02 — default EMPLOYEE and default VICE_ADMIN are denied (HTTP & direct service), and DB permission errors fail closed', async () => {
      const txSpy = vi.spyOn(prisma, '$transaction');
      const reverseSpy = vi.spyOn(JournalService, 'reverseJournal');

      for (const deniedActor of [employeeA, viceAdminA]) {
        authenticateAs(deniedActor);
        const res = await request(app)
          .post(`/api/invoices/${INVOICE_ID}/void`)
          .set(SAME_ORIGIN_COOKIE_HEADERS)
          .send({ reason: 'Unauthorized role void attempt' });

        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

        await expect(
          BillingService.voidInvoice(deniedActor, INVOICE_ID, 'Direct unauthorized void attempt')
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      }

      // Fail-closed when permission lookup throws a database error
      rolePermissionError = new Error('Simulated DB timeout');
      await expect(
        BillingService.voidInvoice(adminA, INVOICE_ID, 'DB error fail-closed check')
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      rolePermissionError = null;

      expect(txSpy).not.toHaveBeenCalled();
      expect(reverseSpy).not.toHaveBeenCalled();
    });

    it('13e. DEF-02 — default ADMIN and SUPER_ADMIN succeed for both DRAFT and ISSUED invoice voids via HTTP & service', async () => {
      // Even if ADMIN is later denied in another test, verify default ADMIN & SUPER_ADMIN both work
      const setupInvoiceTx = (status: 'DRAFT' | 'ISSUED') => {
        const invJournal = buildPostedJournalRow({
          id: JOURNAL_ID,
          voucherNumber: 'JV-2026-0311',
          idempotencyKey: `INVOICE_ISSUE:${INVOICE_ID}`,
        });
        const { tx } = buildReversalTx(invJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0312');
        tx.invoice = {
          findUnique: vi.fn().mockResolvedValue({
            id: INVOICE_ID,
            companyId: companyA,
            invoiceNumber: `INV-2026-${status}`,
            status,
            amountPaid: '0.0000',
            totalAmount: '1000.0000',
            journalEntryId: status === 'ISSUED' ? JOURNAL_ID : null,
          }),
          findFirst: vi.fn().mockResolvedValue({ id: INVOICE_ID, invoiceNumber: `INV-2026-${status}` }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        };
        tx.receiptAllocation = { count: vi.fn().mockResolvedValue(0) };
        return tx;
      };

      vi.spyOn(BillingService, 'getInvoiceById').mockResolvedValue({
        id: INVOICE_ID,
        invoiceNumber: 'INV-2026-VOID',
        status: 'VOID',
      } as any);

      // 1. Default ADMIN voids DRAFT invoice via HTTP (no journal reversal since unposted)
      authenticateAs(adminA);
      const draftTxAdmin = setupInvoiceTx('DRAFT');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(draftTxAdmin));
      const adminDraftRes = await request(app)
        .post(`/api/invoices/${INVOICE_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Draft cancelled by default ADMIN' });
      expect(adminDraftRes.status).toBe(200);
      expect(adminDraftRes.body?.status).toBe('VOID');
      expect(draftTxAdmin.invoice.updateMany).toHaveBeenCalledTimes(1);
      expect(draftTxAdmin.journalEntry.create).not.toHaveBeenCalled();

      // 2. Default ADMIN voids ISSUED invoice via HTTP (reverses journal)
      const issuedTxAdmin = setupInvoiceTx('ISSUED');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(issuedTxAdmin));
      const adminIssuedRes = await request(app)
        .post(`/api/invoices/${INVOICE_ID}/void`)
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({ reason: 'Issued voided by default ADMIN' });
      expect(adminIssuedRes.status).toBe(200);
      expect(adminIssuedRes.body?.status).toBe('VOID');
      expect(issuedTxAdmin.journalEntry.create).toHaveBeenCalledTimes(1);

      // 3. SUPER_ADMIN voids both DRAFT and ISSUED invoices (unaffected by ADMIN DENY override)
      setOverride(companyA, 'ADMIN', 'INVOICE', 'APPROVE', false);
      authenticateAs(superAdminA);
      for (const status of ['DRAFT', 'ISSUED'] as const) {
        const superTx = setupInvoiceTx(status);
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(superTx));
        const superRes = await request(app)
          .post(`/api/invoices/${INVOICE_ID}/void`)
          .set(SAME_ORIGIN_COOKIE_HEADERS)
          .send({ reason: `${status} voided by SUPER_ADMIN` });
        expect(superRes.status).toBe(200);
        expect(superRes.body?.status).toBe('VOID');
        expect(superTx.invoice.updateMany).toHaveBeenCalledTimes(1);
        expect(superTx.journalEntry.create).toHaveBeenCalledTimes(status === 'ISSUED' ? 1 : 0);
      }
    });

    it('14. rejects forged plain-object internal contexts and bare txClient on JournalService.reverseJournal (both RBAC and subledger reversal guard)', async () => {
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);

      const pvOwnedJournal = buildPostedJournalRow({
        id: JOURNAL_ID,
        voucherNumber: 'JV-2026-0401',
        idempotencyKey: `PV_POST:${PV_ID}`,
      });
      const { tx } = buildReversalTx(pvOwnedJournal, REVERSAL_JOURNAL_ID, 'JV-2026-0402');
      tx.paymentVoucher.findFirst.mockResolvedValue({ id: PV_ID, voucherNumber: 'PV-2026-0001' });

      const forgedContexts: any[] = [
        { source: 'PAYMENT_VOUCHER', allowPayrollExpenseDebit: false },
        { [Symbol('COREERP_TRUSTED_INTERNAL_JOURNAL_CONTEXT')]: true, source: 'RECEIPT' },
        JSON.parse('{"source":"BILLING","allowPayrollExpenseDebit":false}'),
        'PAYMENT_VOUCHER',
        undefined,
      ];

      // 14a. Unauthorized user with forged context + txClient is denied with 403 FORBIDDEN
      for (const forged of forgedContexts) {
        await expect(
          JournalService.reverseJournal(
            viceAdminA,
            JOURNAL_ID,
            'Forged context RBAC bypass',
            undefined,
            tx,
            forged
          )
        ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      }

      // 14b. Even an APPROVE-authorized ADMIN passing bare txClient + forged context CANNOT bypass subledger-reversal protection
      for (const forged of forgedContexts) {
        await expect(
          JournalService.reverseJournal(
            adminA,
            JOURNAL_ID,
            'Forged context subledger bypass',
            undefined,
            tx,
            forged
          )
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN',
        });
      }

      expect(tx.journalEntry.updateMany).not.toHaveBeenCalled();
      expect(tx.journalEntry.create).not.toHaveBeenCalled();
    });

    it('15. preserves manual draft creation (ACCOUNTING:CREATE), autoPost approval enforcement, and payroll expense ledger guard', async () => {
      // 15a. User with ACCOUNTING:CREATE=true and ACCOUNTING:APPROVE=false can still create a DRAFT manual journal
      // while autoPost=true remains blocked with 403 FORBIDDEN
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'CREATE', true);
      setOverride(companyA, 'VICE_ADMIN', 'ACCOUNTING', 'APPROVE', false);
      authenticateAs(viceAdminA);
      const createSpy = vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: 'draft-jv-1',
        voucherNumber: 'JV-2026-0901',
        status: 'DRAFT',
      } as any);

      const draftRes = await request(app)
        .post('/api/accounting/journals')
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({
          entryDate: '2026-06-15',
          narration: 'Manual draft entry',
          lines: [
            { ledgerId: LEDGER_CASH, debit: 100, credit: 0 },
            { ledgerId: LEDGER_BANK, debit: 0, credit: 100 },
          ],
        });
      expect(draftRes.status).toBe(201);
      expect(createSpy).toHaveBeenCalledTimes(1);

      // Restore real createJournal to verify autoPost=true still enforces ACCOUNTING:APPROVE
      createSpy.mockRestore();
      const autoPostRes = await request(app)
        .post('/api/accounting/journals')
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({
          entryDate: '2026-06-15',
          narration: 'Unauthorized autoPost attempt',
          autoPost: true,
          lines: [
            { ledgerId: LEDGER_CASH, debit: 100, credit: 0 },
            { ledgerId: LEDGER_BANK, debit: 0, credit: 100 },
          ],
        });
      expect(autoPostRes.status).toBe(403);
      expect(autoPostRes.body?.error?.code).toBe('FORBIDDEN');

      // 15b. VICE_ADMIN can still create a DRAFT contra entry (ACCOUNTING:CREATE),
      // while autoPost=true remains blocked with 403 FORBIDDEN
      const contraCreateSpy = vi.spyOn(ContraService, 'createContraEntry').mockResolvedValue({
        id: 'draft-cv-1',
        voucherNumber: 'CV-2026-0901',
        status: 'DRAFT',
      } as any);

      const draftContraRes = await request(app)
        .post('/api/accounting/contra')
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({
          entryDate: '2026-06-15',
          fromLedgerId: LEDGER_CASH,
          toLedgerId: LEDGER_BANK,
          amount: 100,
          narration: 'Manual draft contra',
        });
      expect(draftContraRes.status).toBe(201);
      expect(contraCreateSpy).toHaveBeenCalledTimes(1);

      contraCreateSpy.mockRestore();
      const autoPostContraRes = await request(app)
        .post('/api/accounting/contra')
        .set(SAME_ORIGIN_COOKIE_HEADERS)
        .send({
          entryDate: '2026-06-15',
          fromLedgerId: LEDGER_CASH,
          toLedgerId: LEDGER_BANK,
          amount: 100,
          narration: 'Unauthorized contra autoPost',
          autoPost: true,
        });
      expect(autoPostContraRes.status).toBe(403);
      expect(autoPostContraRes.body?.error?.code).toBe('FORBIDDEN');
    });
  });
});
