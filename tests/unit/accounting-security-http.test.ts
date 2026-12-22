import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { EmployeeStatementService } from '../../src/server/services/employee-statement.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { AuthUser, EmployeeAccountStatementReport, Role } from '../../src/shared/types.js';

describe('Batch 1 — Express HTTP Middleware, Auth, RBAC & Error Serialization (G6)', () => {
  const app = createApp();
  const companyA = '11111111-1111-4111-8111-111111111111';

  const LEDGER_CASH = 'aaaa0001-1111-4111-8111-111111111111';
  const LEDGER_BANK_MAPPED = 'aaaa0002-1111-4111-8111-111111111111';
  const LEDGER_BANK_UNMAPPED = 'aaaa0003-1111-4111-8111-111111111111';
  const LEDGER_PREPAID_RENT = 'aaaa0006-1111-4111-8111-111111111111';
  const LEDGER_CASH_ADVANCES = 'aaaa0016-1111-4111-8111-111111111111';
  const LEDGER_RENT_EXPENSE = 'aaaa0011-1111-4111-8111-111111111111';
  const LEDGER_PAYROLL_SALARY = 'aaaa0012-1111-4111-8111-111111111111';

  const makeUser = (role: Role, idSuffix: string): AuthUser => ({
    id: `user-${idSuffix}`,
    userId: `user-${idSuffix}`,
    companyId: companyA,
    email: `${idSuffix}@company.com`,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
  });

  const employeeUser = makeUser('EMPLOYEE', 'emp');
  const creatorUser = makeUser('VICE_ADMIN', 'clerk');
  const adminUser = makeUser('ADMIN', 'admin');
  const superAdminUser = makeUser('SUPER_ADMIN', 'super');

  const ledgersById: Record<string, any> = {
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

  beforeEach(() => {
    vi.restoreAllMocks();

    vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(prisma));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: 'locked-row' }] as any);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockImplementation(
      async (_companyId: string, docType: string) => ({
        formattedNumber: docType === 'CONTRA_VOUCHER' ? 'CV-2026-0001' : 'JV-2026-0001',
        sequenceNumber: 1,
        prefix: docType === 'CONTRA_VOUCHER' ? 'CV' : 'JV',
        fiscalYear: '2026',
      }) as any
    );

    // VICE_ADMIN is granted ACCOUNTING:CREATE for draft testing, denied ACCOUNTING:APPROVE
    vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
      const key = where?.companyId_role_module_action;
      if (key?.role === 'VICE_ADMIN' && key?.module === 'ACCOUNTING' && key?.action === 'CREATE') {
        return { isGranted: true };
      }
      if (key?.role === 'VICE_ADMIN' && key?.module === 'ACCOUNTING' && key?.action === 'APPROVE') {
        return { isGranted: false };
      }
      return null;
    }) as any);

    vi.spyOn(prisma.fiscalPeriod, 'findMany').mockResolvedValue([] as any);
    vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue(null as any);
    vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValue(null as any);
    vi.spyOn(prisma.fiscalPeriod, 'count').mockResolvedValue(0);
    vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null as any);
    vi.spyOn(CoaService, 'ensureDefaultCashLedger').mockResolvedValue(null);
    vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([] as any);
    vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null as any);
    vi.spyOn(prisma.customer, 'findMany').mockResolvedValue([] as any);

    vi.spyOn(prisma.companyBankAccount, 'findMany').mockImplementation((async ({ where }: any) => {
      if (where?.companyId === companyA && where?.isActive === true) {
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
    }) as any);

    vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async ({ where }: any) => {
      return ledgersById[where?.id] ?? null;
    }) as any);
    vi.spyOn(prisma.accountLedger, 'findMany').mockImplementation((async ({ where }: any) => {
      if (where?.id?.in) {
        return where.id.in
          .map((id: string) => ledgersById[id])
          .filter((l: any) => l && l.companyId === where.companyId);
      }
      return Object.values(ledgersById).filter(
        (l: any) =>
          l.companyId === where?.companyId &&
          (where?.isActive === undefined || l.isActive === where.isActive) &&
          (!where?.group?.rootType || l.group?.rootType === where.group.rootType)
      );
    }) as any);

    vi.spyOn(prisma.journalEntry, 'findFirst').mockResolvedValue(null as any);
    vi.spyOn(prisma.journalEntry, 'findUnique').mockResolvedValue(null as any);
    vi.spyOn(prisma.journalEntry, 'create').mockResolvedValue({} as any);
    vi.spyOn(prisma.journalEntry, 'update').mockResolvedValue({} as any);
    vi.spyOn(prisma.journalEntry, 'updateMany').mockResolvedValue({ count: 1 } as any);
  });

  // =========================================================================
  // 1. Unauthenticated 401 enforcement across all Batch 1 endpoints
  // =========================================================================
  it('returns HTTP 401 UNAUTHENTICATED across all Batch 1 accounting & contra endpoints without a session', async () => {
    const res1 = await request(app).post('/api/accounting/journals').send({});
    expect(res1.status).toBe(401);
    expect(res1.body?.error?.code).toBe('UNAUTHENTICATED');

    const res2 = await request(app)
      .post('/api/accounting/journals/bbbb0001-1111-4111-8111-111111111111/post')
      .send({});
    expect(res2.status).toBe(401);
    expect(res2.body?.error?.code).toBe('UNAUTHENTICATED');

    const res3 = await request(app).post('/api/accounting/contra').send({});
    expect(res3.status).toBe(401);
    expect(res3.body?.error?.code).toBe('UNAUTHENTICATED');

    const res4 = await request(app).get('/api/accounting/contra/eligible-ledgers');
    expect(res4.status).toBe(401);
    expect(res4.body?.error?.code).toBe('UNAUTHENTICATED');
  });

  // =========================================================================
  // 2. POST /api/accounting/journals — RBAC, forgery, and payroll guard JSON serialization
  // =========================================================================
  it('enforces HTTP 403 FORBIDDEN on POST /api/accounting/journals when unauthorized or autoPost without APPROVE (including forged payloads)', async () => {
    // EMPLOYEE lacks ACCOUNTING:CREATE -> route middleware returns 403
    authenticateAs(employeeUser);
    const empRes = await request(app)
      .post('/api/accounting/journals')
      .set('Authorization', 'Bearer valid-token')
      .send({
        entryDate: '2026-03-15',
        narration: 'Unauthorized draft',
        autoPost: false,
        lines: [
          { ledgerId: LEDGER_RENT_EXPENSE, debit: '100.0000', credit: '0.0000' },
          { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '100.0000' },
        ],
      });
    expect(empRes.status).toBe(403);
    expect(empRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

    // VICE_ADMIN has ACCOUNTING:CREATE but lacks ACCOUNTING:APPROVE -> autoPost:true with forged fields/prefix returns 403
    authenticateAs(creatorUser);
    const forgedPrefixes = [
      'PAYROLL-2026-03',
      'INVOICE_ISSUE:inv-1',
      'PV_POST:pv-1',
      'EXPENSE_AP:exp-1',
      'RECEIPT:rcpt-1',
    ];
    for (const idempotencyKey of forgedPrefixes) {
      const autoPostRes = await request(app)
        .post('/api/accounting/journals')
        .set('Authorization', 'Bearer valid-token')
        .send({
          entryDate: '2026-03-15',
          narration: 'Forged autoPost attempt',
          autoPost: true,
          idempotencyKey,
          internalContext: { source: 'PAYROLL', allowPayrollExpenseDebit: true },
          allowPayrollExpenseDebit: true,
          lines: [
            { ledgerId: LEDGER_RENT_EXPENSE, debit: '250.0000', credit: '0.0000' },
            { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '250.0000' },
          ],
        });
      expect(autoPostRes.status).toBe(403);
      expect(autoPostRes.body?.error?.code).toBe('FORBIDDEN');
    }
    expect(prisma.journalEntry.create).not.toHaveBeenCalled();
  });

  it('serializes HTTP 400 PAYROLL_EXPENSE_LEDGER_PROTECTED on POST /api/accounting/journals for protected payroll debits', async () => {
    authenticateAs(adminUser);

    const res = await request(app)
      .post('/api/accounting/journals')
      .set('Authorization', 'Bearer valid-token')
      .send({
        entryDate: '2026-03-15',
        narration: 'Manual payroll expense debit over HTTP',
        autoPost: true,
        idempotencyKey: 'PAYROLL-forged-http',
        internalContext: { source: 'PAYROLL', allowPayrollExpenseDebit: true },
        lines: [
          { ledgerId: LEDGER_PAYROLL_SALARY, debit: '1500.0000', credit: '0.0000' },
          { ledgerId: LEDGER_CASH, debit: '0.0000', credit: '1500.0000' },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body?.error?.code).toBe('PAYROLL_EXPENSE_LEDGER_PROTECTED');
    expect(prisma.journalEntry.create).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 3. POST /api/accounting/journals/:id/post — RBAC, TOCTOU payroll guard, and CV-* rejection
  // =========================================================================
  it('enforces HTTP 403, 400 PAYROLL_EXPENSE_LEDGER_PROTECTED, and 400 CONTRA_JOURNAL_POST_FORBIDDEN on POST /api/accounting/journals/:id/post', async () => {
    const draftId = 'bbbb0001-1111-4111-8111-111111111111';

    // Without ACCOUNTING:APPROVE -> 403 FORBIDDEN
    authenticateAs(creatorUser);
    const forbiddenRes = await request(app)
      .post(`/api/accounting/journals/${draftId}/post`)
      .set('Authorization', 'Bearer valid-token')
      .send({});
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

    // ADMIN posting a draft debiting protected payroll expense -> 400 PAYROLL_EXPENSE_LEDGER_PROTECTED
    authenticateAs(adminUser);
    vi.spyOn(prisma.journalEntry, 'findUnique').mockResolvedValueOnce({
      id: draftId,
      companyId: companyA,
      voucherNumber: 'JV-2026-0001',
      entryDate: new Date('2026-03-15T00:00:00.000Z'),
      fiscalPeriodId: null,
      narration: 'Draft targeting payroll expense',
      status: 'DRAFT',
      totalDebit: '900.0000',
      totalCredit: '900.0000',
      lines: [
        { id: 'jl-1', ledgerId: LEDGER_PAYROLL_SALARY, debit: '900.0000', credit: '0.0000' },
        { id: 'jl-2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '900.0000' },
      ],
    } as any);

    const payrollPostRes = await request(app)
      .post(`/api/accounting/journals/${draftId}/post`)
      .set('Authorization', 'Bearer valid-token')
      .send({});
    expect(payrollPostRes.status).toBe(400);
    expect(payrollPostRes.body?.error?.code).toBe('PAYROLL_EXPENSE_LEDGER_PROTECTED');
    expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();

    // ADMIN posting a CV-* Contra draft via generic journal post endpoint -> 400 CONTRA_JOURNAL_POST_FORBIDDEN
    const contraDraftId = 'bbbb0002-1111-4111-8111-111111111111';
    vi.spyOn(prisma.journalEntry, 'findUnique').mockResolvedValueOnce({
      id: contraDraftId,
      companyId: companyA,
      voucherNumber: 'CV-2026-0001',
      entryDate: new Date('2026-03-15T00:00:00.000Z'),
      fiscalPeriodId: null,
      narration: 'Contra draft',
      status: 'DRAFT',
      totalDebit: '500.0000',
      totalCredit: '500.0000',
      lines: [
        { id: 'jl-1', ledgerId: LEDGER_BANK_MAPPED, debit: '500.0000', credit: '0.0000' },
        { id: 'jl-2', ledgerId: LEDGER_CASH, debit: '0.0000', credit: '500.0000' },
      ],
    } as any);

    const contraPostRes = await request(app)
      .post(`/api/accounting/journals/${contraDraftId}/post`)
      .set('Authorization', 'Bearer valid-token')
      .send({});
    expect(contraPostRes.status).toBe(400);
    expect(contraPostRes.body?.error?.code).toBe('CONTRA_JOURNAL_POST_FORBIDDEN');
    expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 4. POST /api/accounting/contra — RBAC & invalid Contra asset classification
  // =========================================================================
  it('enforces HTTP 403 on unauthorized Contra autoPost and HTTP 400 on invalid Contra asset classifications', async () => {
    // VICE_ADMIN without ACCOUNTING:APPROVE -> autoPost:true returns 403 FORBIDDEN
    authenticateAs(creatorUser);
    const forbiddenRes = await request(app)
      .post('/api/accounting/contra')
      .set('Authorization', 'Bearer valid-token')
      .send({
        entryDate: '2026-03-15',
        sourceLedgerId: LEDGER_CASH,
        destinationLedgerId: LEDGER_BANK_MAPPED,
        amount: '1000.0000',
        autoPost: true,
      });
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.body?.error?.code).toBe('FORBIDDEN');

    // ADMIN attempting Contra with Cash Advances (M1 plural), unmapped Bank, or Prepaid Rent -> HTTP 400
    authenticateAs(adminUser);
    for (const invalidLedgerId of [
      LEDGER_CASH_ADVANCES,
      LEDGER_BANK_UNMAPPED,
      LEDGER_PREPAID_RENT,
    ]) {
      const invalidRes = await request(app)
        .post('/api/accounting/contra')
        .set('Authorization', 'Bearer valid-token')
        .send({
          entryDate: '2026-03-15',
          sourceLedgerId: LEDGER_CASH,
          destinationLedgerId: invalidLedgerId,
          amount: '250.0000',
          autoPost: false,
        });
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body?.error?.code).toBeTruthy();
    }
    expect(prisma.journalEntry.create).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 5. GET /api/accounting/contra/eligible-ledgers — ACCOUNTING:VIEW RBAC & strict filtering
  // =========================================================================
  it('enforces ACCOUNTING:VIEW on GET /api/accounting/contra/eligible-ledgers and returns only eligible Cash & mapped Bank ledgers', async () => {
    // EMPLOYEE lacks ACCOUNTING:VIEW -> 403 FORBIDDEN
    authenticateAs(employeeUser);
    const deniedRes = await request(app)
      .get('/api/accounting/contra/eligible-ledgers')
      .set('Authorization', 'Bearer valid-token');
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

    // ADMIN with ACCOUNTING:VIEW -> 200 with strictly filtered ledgers
    authenticateAs(adminUser);
    const allowedRes = await request(app)
      .get('/api/accounting/contra/eligible-ledgers')
      .set('Authorization', 'Bearer valid-token');
    expect(allowedRes.status).toBe(200);
    const ids = allowedRes.body.ledgers.map((l: any) => l.id);
    expect(ids).toEqual([LEDGER_CASH, LEDGER_BANK_MAPPED]);
    expect(ids).not.toContain(LEDGER_BANK_UNMAPPED);
    expect(ids).not.toContain(LEDGER_PREPAID_RENT);
    expect(ids).not.toContain(LEDGER_CASH_ADVANCES);
  });

  // =========================================================================
  // 6. POST /api/accounting/contra/:id/post & alias — HTTP route-level ACCOUNTING:APPROVE enforcement
  // =========================================================================
  it('enforces HTTP 401 and 403 FORBIDDEN_PERMISSION_DENIED on POST /api/accounting/contra/:id/post and /api/contra/:id/post', async () => {
    const contraDraftId = 'bbbb0005-1111-4111-8111-111111111111';

    // Unauthenticated -> 401 UNAUTHENTICATED on both canonical and alias routes
    for (const path of [
      `/api/accounting/contra/${contraDraftId}/post`,
      `/api/contra/${contraDraftId}/post`,
    ]) {
      const unauthRes = await request(app).post(path).send({});
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.body?.error?.code).toBe('UNAUTHENTICATED');
    }

    // Authenticated creator without ACCOUNTING:APPROVE -> 403 FORBIDDEN_PERMISSION_DENIED on both routes
    authenticateAs(creatorUser);
    for (const path of [
      `/api/accounting/contra/${contraDraftId}/post`,
      `/api/contra/${contraDraftId}/post`,
    ]) {
      const forbiddenRes = await request(app)
        .post(path)
        .set('Authorization', 'Bearer valid-token')
        .send({});
      expect(forbiddenRes.status).toBe(403);
      expect(forbiddenRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
    }
    expect(prisma.journalEntry.updateMany).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 7. Batch 9 — Fiscal Periods, Financial Controls, New Reports & Export HTTP Security
  // =========================================================================
  it('enforces HTTP 401 UNAUTHENTICATED on all Batch 9 fiscal period, control, report, and export routes', async () => {
    const periodId = 'cccc0001-1111-4111-8111-111111111111';
    const routes: Array<{ method: 'get' | 'post' | 'put'; path: string }> = [
      { method: 'get', path: '/api/company/financial-controls' },
      { method: 'put', path: '/api/company/financial-controls' },
      { method: 'get', path: '/api/accounting/fiscal-periods' },
      { method: 'post', path: '/api/accounting/fiscal-periods' },
      { method: 'post', path: `/api/accounting/fiscal-periods/${periodId}/close` },
      { method: 'post', path: `/api/accounting/fiscal-periods/${periodId}/reopen` },
      { method: 'post', path: `/api/accounting/fiscal-periods/${periodId}/lock` },
      { method: 'get', path: '/api/accounting/reports/day-book' },
      { method: 'get', path: '/api/accounting/reports/receivables-aging' },
      { method: 'get', path: '/api/accounting/reports/supplier-payables' },
      { method: 'get', path: '/api/accounting/reports/sales-tax-summary' },
      { method: 'get', path: '/api/accounting/reports/financial-integrity' },
      { method: 'get', path: '/api/reports/export/trial-balance?format=csv' },
    ];

    for (const r of routes) {
      const res = await request(app)[r.method](r.path);
      expect(res.status).toBe(401);
      expect(res.body?.error?.code).toBe('UNAUTHENTICATED');
    }
  });

  it('enforces RBAC 403 for EMPLOYEE across Batch 9 routes, allows VICE_ADMIN Audit Trail access, and rejects malformed UUIDs / formats with 400', async () => {
    // EMPLOYEE denied access to Fiscal Periods, Financial Controls, Reports, Exports, and Audit Trail
    authenticateAs(employeeUser);
    for (const path of [
      '/api/company/financial-controls',
      '/api/accounting/fiscal-periods',
      '/api/accounting/reports/day-book',
      '/api/accounting/reports/receivables-aging',
      '/api/accounting/reports/supplier-payables',
      '/api/accounting/reports/sales-tax-summary',
      '/api/accounting/reports/financial-integrity',
      '/api/reports/export/trial-balance?format=csv',
      '/api/audit-logs',
    ]) {
      const res = await request(app).get(path).set('Authorization', 'Bearer valid-token');
      expect(res.status).toBe(403);
    }

    // VICE_ADMIN is granted default AUDIT_LOG:VIEW -> GET /api/audit-logs returns 200
    vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.auditLog, 'count').mockResolvedValueOnce(0 as any);
    authenticateAs(creatorUser);
    const viceAuditRes = await request(app)
      .get('/api/audit-logs?paginated=true')
      .set('Authorization', 'Bearer valid-token');
    expect(viceAuditRes.status).toBe(200);
    expect(viceAuditRes.headers['x-total-count']).toBe('0');
    expect(Array.isArray(viceAuditRes.body?.logs)).toBe(true);
    expect(viceAuditRes.body?.totalCount).toBe(0);

    // ADMIN with malformed fiscal period UUID -> 400
    authenticateAs(adminUser);
    const badUuidRes = await request(app)
      .post('/api/accounting/fiscal-periods/not-a-valid-uuid/close')
      .set('Authorization', 'Bearer valid-token')
      .send({});
    expect(badUuidRes.status).toBe(400);

    // ADMIN with unsupported export format -> 400
    const badFormatRes = await request(app)
      .get('/api/reports/export/trial-balance?format=exe')
      .set('Authorization', 'Bearer valid-token');
    expect(badFormatRes.status).toBe(400);
  });

  // =========================================================================
  // 8. DEF-01 — Employee Statement Export HTTP Authorization & Format Parity
  // =========================================================================
  it('enforces DEF-01 HTTP authorization parity on /api/reports/export/employee-statement across CSV, XLSX, and PDF', async () => {
    const ownEmployeeId = 'dddd0001-1111-4111-8111-111111111111';
    const coworkerEmployeeId = 'dddd0002-1111-4111-8111-111111111111';
    const otherCompanyEmployeeId = 'eeee0009-9999-4999-8999-999999999999';
    const formats = ['csv', 'xlsx', 'pdf'] as const;

    const makeStatement = (
      empId: string,
      code: string,
      fullName: string,
      amount: string
    ): EmployeeAccountStatementReport => ({
      employee: {
        id: empId,
        companyId: companyA,
        employeeCode: code,
        fullName,
        departmentName: 'Operations',
        designationName: 'Specialist',
        status: 'ACTIVE',
        dateOfJoining: '2025-01-10',
      },
      ledger: {
        id: `led-${empId}`,
        code: `EMP-${code}`,
        name: `${fullName} Ledger`,
        groupId: 'grp-emp',
        groupName: 'Employee Payables',
        rootType: 'LIABILITY',
        paymentClassification: 'EMPLOYEE_PAYABLE',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'CREDIT',
      },
      fromDate: '2026-02-01',
      toDate: '2026-02-28',
      generatedAt: '2026-02-28T00:00:00.000Z',
      currency: 'USD',
      openingBalance: '0.0000',
      openingBalanceType: 'CREDIT',
      lines: [
        {
          lineId: `line-${empId}`,
          journalId: `j-${empId}`,
          lineNumber: 1,
          voucherNumber: `JV-${code}`,
          entryDate: '2026-02-28',
          sourceType: 'SALARY_POSTING',
          sourceLabel: 'Salary Posting',
          narration: `Salary payout for ${fullName}`,
          journalNarration: `Salary payout for ${fullName}`,
          reference: `REF-${code}`,
          journalStatus: 'POSTED',
          isReversedOriginal: false,
          isReversalEntry: false,
          reversalOfId: null,
          debit: '0.0000',
          credit: amount,
          runningBalance: amount,
          runningBalanceType: 'CREDIT',
        },
      ],
      totalDebit: '0.0000',
      totalCredit: amount,
      closingBalance: amount,
      closingBalanceType: 'CREDIT',
      transactionCount: 1,
    });

    const ownStmt = makeStatement(ownEmployeeId, 'EMP-OWN', 'Self Employee', '3100.0000');
    const coworkerStmt = makeStatement(
      coworkerEmployeeId,
      'EMP-CW',
      'Confidential Coworker',
      '27500.0000'
    );

    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
      id: companyA,
      name: 'Company A Pvt Ltd',
      legalName: 'Company A Pvt Ltd',
      currency: 'USD',
      timezone: 'UTC',
    } as any);
    vi.spyOn(prisma.employee, 'findFirst').mockImplementation((async ({ where }: any) => {
      if (where?.companyId === companyA && where?.userId === employeeUser.id) {
        return { id: ownEmployeeId };
      }
      return null;
    }) as any);

    const selfStmtSpy = vi
      .spyOn(EmployeeStatementService, 'getSelfEmployeeStatement')
      .mockResolvedValue(ownStmt);
    const empStmtSpy = vi
      .spyOn(EmployeeStatementService, 'getEmployeeStatement')
      .mockImplementation(async (_cid: string, targetId: string) => {
        if (targetId === ownEmployeeId) return ownStmt;
        return coworkerStmt;
      });

    // 1. Authenticated EMPLOYEE: own export succeeds (omitted employeeId, self, and own UUID)
    authenticateAs(employeeUser);
    for (const format of formats) {
      const ownRes = await request(app)
        .get(`/api/reports/export/employee-statement?format=${format}`)
        .set('Authorization', 'Bearer valid-token');
      expect(ownRes.status).toBe(200);
      if (format === 'csv') {
        expect(ownRes.text).toContain('Self Employee');
        expect(ownRes.text).not.toContain('Confidential Coworker');
      }

      const selfParamRes = await request(app)
        .get(`/api/reports/export/employee-statement?format=${format}&employeeId=self`)
        .set('Authorization', 'Bearer valid-token');
      expect(selfParamRes.status).toBe(200);

      const ownUuidRes = await request(app)
        .get(`/api/reports/export/employee-statement?format=${format}&employeeId=${ownEmployeeId}`)
        .set('Authorization', 'Bearer valid-token');
      expect(ownUuidRes.status).toBe(200);
    }
    expect(selfStmtSpy).toHaveBeenCalledTimes(6);

    // 2. Authenticated EMPLOYEE: coworker UUID & cross-company UUID return uniform 403 across CSV, XLSX, PDF
    empStmtSpy.mockClear();
    for (const format of formats) {
      const coworkerRes = await request(app)
        .get(
          `/api/reports/export/employee-statement?format=${format}&employeeId=${coworkerEmployeeId}`
        )
        .set('Authorization', 'Bearer valid-token');
      expect(coworkerRes.status).toBe(403);
      expect(coworkerRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const coworkerPayload = JSON.stringify(coworkerRes.body);
      expect(coworkerPayload).not.toContain('Confidential Coworker');
      expect(coworkerPayload).not.toContain('EMP-CW');
      expect(coworkerPayload).not.toContain('27500');

      const crossTenantRes = await request(app)
        .get(
          `/api/reports/export/employee-statement?format=${format}&employeeId=${otherCompanyEmployeeId}`
        )
        .set('Authorization', 'Bearer valid-token');
      expect(crossTenantRes.status).toBe(403);
      expect(crossTenantRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      // Identical error message prevents employee-existence enumeration across companies
      expect(crossTenantRes.body?.error?.message).toBe(coworkerRes.body?.error?.message);

      const crossPayload = JSON.stringify(crossTenantRes.body);
      expect(crossPayload).not.toContain(otherCompanyEmployeeId);
      expect(crossPayload).not.toContain('Confidential Coworker');
    }
    expect(empStmtSpy).not.toHaveBeenCalled();

    // 3. Authenticated ADMIN: authorized coworker export preserved across CSV, XLSX, PDF
    authenticateAs(adminUser);
    for (const format of formats) {
      const adminRes = await request(app)
        .get(
          `/api/reports/export/employee-statement?format=${format}&employeeId=${coworkerEmployeeId}`
        )
        .set('Authorization', 'Bearer valid-token');
      expect(adminRes.status).toBe(200);
      if (format === 'csv') {
        expect(adminRes.text).toContain('Confidential Coworker');
        expect(adminRes.text).toContain('27500.0000');
      }
    }

    // 4. Authenticated SUPER_ADMIN: authorized coworker export preserved across CSV, XLSX, PDF
    authenticateAs(superAdminUser);
    for (const format of formats) {
      const superRes = await request(app)
        .get(
          `/api/reports/export/employee-statement?format=${format}&employeeId=${coworkerEmployeeId}`
        )
        .set('Authorization', 'Bearer valid-token');
      expect(superRes.status).toBe(200);
    }
    expect(empStmtSpy).toHaveBeenCalledTimes(6);
  });

  // =========================================================================
  // 9. DEF-03 — FiscalPeriod Dedicated Permission Module Enforcement (All 7 Routes)
  // =========================================================================
  describe('DEF-03 — FiscalPeriod HTTP Permission Enforcement (FISCAL_PERIOD module)', () => {
    const periodId = 'cccc0001-1111-4111-8111-111111111111';
    const openPeriodRow = {
      id: periodId,
      companyId: companyA,
      periodName: 'Mar 2026',
      fiscalYear: 2026,
      periodNumber: 3,
      startDate: new Date('2026-03-01T00:00:00.000Z'),
      endDate: new Date('2026-03-31T00:00:00.000Z'),
      status: 'OPEN',
      isLocked: false,
      closedAt: null,
      closedByUserId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    };
    const closedPeriodRow = {
      ...openPeriodRow,
      status: 'CLOSED',
      isLocked: false,
      closedAt: new Date('2026-04-01T00:00:00.000Z'),
      closedByUserId: adminUser.id,
    };
    const lockedPeriodRow = {
      ...closedPeriodRow,
      status: 'LOCKED',
      isLocked: true,
    };

    const allSevenRoutes: Array<{
      method: 'get' | 'post';
      path: string;
      body?: Record<string, unknown>;
    }> = [
      { method: 'get', path: '/api/accounting/fiscal-periods' },
      {
        method: 'post',
        path: '/api/accounting/fiscal-periods',
        body: {
          periodName: 'Apr 2026',
          fiscalYear: 2026,
          periodNumber: 4,
          startDate: '2026-04-01',
          endDate: '2026-04-30',
        },
      },
      {
        method: 'post',
        path: '/api/accounting/fiscal-periods/generate-year',
        body: { fiscalYear: 2027, startMonth: 1 },
      },
      { method: 'get', path: `/api/accounting/fiscal-periods/${periodId}/blockers` },
      { method: 'post', path: `/api/accounting/fiscal-periods/${periodId}/close`, body: {} },
      {
        method: 'post',
        path: `/api/accounting/fiscal-periods/${periodId}/reopen`,
        body: { reason: 'CFO approved audit adjustment' },
      },
      { method: 'post', path: `/api/accounting/fiscal-periods/${periodId}/lock`, body: {} },
    ];

    it('returns HTTP 401 UNAUTHENTICATED for all seven FiscalPeriod routes without authentication', async () => {
      for (const route of allSevenRoutes) {
        const req = request(app)[route.method](route.path);
        const res = route.body ? await req.send(route.body) : await req;
        expect(res.status).toBe(401);
        expect(res.body?.error?.code).toBe('UNAUTHENTICATED');
      }
    });

    it('decouples FiscalPeriod routes from ACCOUNTING grants (VICE_ADMIN with ACCOUNTING:CREATE/APPROVE and EMPLOYEE with ACCOUNTING:VIEW are denied 403)', async () => {
      const createSpy = vi.spyOn(prisma.fiscalPeriod, 'create').mockResolvedValue(openPeriodRow as any);
      const updateSpy = vi.spyOn(prisma.fiscalPeriod, 'update').mockResolvedValue(closedPeriodRow as any);

      // VICE_ADMIN with ACCOUNTING:CREATE=true only (from default beforeEach) cannot create or generate FiscalPeriods
      authenticateAs(creatorUser);
      const viceCreateRes = await request(app)
        .post('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[1].body!);
      expect(viceCreateRes.status).toBe(403);
      expect(viceCreateRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const viceGenRes = await request(app)
        .post('/api/accounting/fiscal-periods/generate-year')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[2].body!);
      expect(viceGenRes.status).toBe(403);
      expect(viceGenRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // VICE_ADMIN with explicit ACCOUNTING:APPROVE=true only cannot close, reopen, or lock
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'VICE_ADMIN' && key?.module === 'ACCOUNTING' && key?.action === 'APPROVE') {
          return { isGranted: true };
        }
        return null;
      }) as any);

      for (const route of allSevenRoutes.slice(4)) {
        const res = await request(app)
          .post(route.path)
          .set('Authorization', 'Bearer valid-token')
          .send(route.body!);
        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      }

      // EMPLOYEE with explicit ACCOUNTING:VIEW=true only cannot list periods or view blockers
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'EMPLOYEE' && key?.module === 'ACCOUNTING' && key?.action === 'VIEW') {
          return { isGranted: true };
        }
        return null;
      }) as any);

      authenticateAs(employeeUser);
      const empListRes = await request(app)
        .get('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token');
      expect(empListRes.status).toBe(403);
      expect(empListRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const empBlockersRes = await request(app)
        .get(`/api/accounting/fiscal-periods/${periodId}/blockers`)
        .set('Authorization', 'Bearer valid-token');
      expect(empBlockersRes.status).toBe(403);
      expect(empBlockersRes.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      expect(createSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('enforces explicit DB DENY on FISCAL_PERIOD:{VIEW,CREATE,APPROVE} for ADMIN and honors explicit FISCAL_PERIOD:CREATE ALLOW for VICE_ADMIN', async () => {
      // 1. ADMIN with explicit FISCAL_PERIOD:VIEW DENY -> 403 on list & blockers
      authenticateAs(adminUser);
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'VIEW') {
          return { isGranted: false };
        }
        return null;
      }) as any);

      const listDenied = await request(app)
        .get('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token');
      expect(listDenied.status).toBe(403);
      expect(listDenied.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const blockersDenied = await request(app)
        .get(`/api/accounting/fiscal-periods/${periodId}/blockers`)
        .set('Authorization', 'Bearer valid-token');
      expect(blockersDenied.status).toBe(403);
      expect(blockersDenied.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // 2. ADMIN with explicit FISCAL_PERIOD:CREATE DENY -> 403 on create & generate-year
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'CREATE') {
          return { isGranted: false };
        }
        return null;
      }) as any);

      const createDenied = await request(app)
        .post('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[1].body!);
      expect(createDenied.status).toBe(403);
      expect(createDenied.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      const genDenied = await request(app)
        .post('/api/accounting/fiscal-periods/generate-year')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[2].body!);
      expect(genDenied.status).toBe(403);
      expect(genDenied.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // 3. ADMIN with explicit FISCAL_PERIOD:APPROVE DENY -> 403 on close, reopen, lock
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'APPROVE') {
          return { isGranted: false };
        }
        return null;
      }) as any);

      for (const route of allSevenRoutes.slice(4)) {
        const res = await request(app)
          .post(route.path)
          .set('Authorization', 'Bearer valid-token')
          .send(route.body!);
        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      }

      // 4. VICE_ADMIN with explicit FISCAL_PERIOD:CREATE ALLOW -> passes route + service auth (201)
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async ({ where }: any) => {
        const key = where?.companyId_role_module_action;
        if (key?.role === 'VICE_ADMIN' && key?.module === 'FISCAL_PERIOD' && key?.action === 'CREATE') {
          return { isGranted: true };
        }
        return null;
      }) as any);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: companyA,
        fiscalYearStartMonth: 1,
      } as any);
      vi.spyOn(prisma.fiscalPeriod, 'create').mockImplementation((async ({ data }: any) => ({
        id: `fp-created-${data.periodNumber}`,
        ...data,
        closedAt: null,
        closedByUserId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })) as any);

      authenticateAs(creatorUser);
      const viceCreateAllowed = await request(app)
        .post('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[1].body!);
      expect(viceCreateAllowed.status).toBe(201);

      const viceGenAllowed = await request(app)
        .post('/api/accounting/fiscal-periods/generate-year')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[2].body!);
      expect(viceGenAllowed.status).toBe(201);
      expect(Array.isArray(viceGenAllowed.body)).toBe(true);
      expect(viceGenAllowed.body).toHaveLength(12);
    });

    it('fails closed (HTTP 403) for non-SUPER_ADMIN when permission DB lookup throws across all seven routes', async () => {
      vi.spyOn(prisma.rolePermission, 'findUnique').mockRejectedValue(
        new Error('Simulated DB connectivity outage')
      );
      authenticateAs(adminUser);

      for (const route of allSevenRoutes) {
        const req = request(app)
          [route.method](route.path)
          .set('Authorization', 'Bearer valid-token');
        const res = route.body ? await req.send(route.body) : await req;
        expect(res.status).toBe(403);
        expect(res.body?.error?.code).toBe('FORBIDDEN_PERMISSION_DENIED');
      }
    });

    it('preserves SUPER_ADMIN access to all seven endpoints and preserves SUPER_ADMIN-only reopen rule against ADMIN with FISCAL_PERIOD:APPROVE', async () => {
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: companyA,
        fiscalYearStartMonth: 1,
      } as any);
      vi.spyOn(prisma.journalEntry, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.journalEntry, 'findMany').mockResolvedValue([] as any);
      vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0);
      vi.spyOn(prisma.paymentVoucher, 'findMany').mockResolvedValue([] as any);
      vi.spyOn(prisma.fiscalPeriod, 'create').mockImplementation((async ({ data }: any) => ({
        id: `fp-sa-${data.periodNumber}`,
        ...data,
        closedAt: null,
        closedByUserId: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })) as any);

      // ADMIN has default FISCAL_PERIOD:APPROVE -> passes route middleware, rejected by BR-3 SUPER_ADMIN-only reopen rule
      authenticateAs(adminUser);
      const adminReopenRes = await request(app)
        .post(`/api/accounting/fiscal-periods/${periodId}/reopen`)
        .set('Authorization', 'Bearer valid-token')
        .send({ reason: 'Admin attempting reopen' });
      expect(adminReopenRes.status).toBe(403);
      expect(adminReopenRes.body?.error?.code).toBe('FORBIDDEN_SUPER_ADMIN_ONLY');

      // SUPER_ADMIN retains full access across all seven endpoints (even if rolePermission lookup would fail)
      vi.spyOn(prisma.rolePermission, 'findUnique').mockRejectedValue(
        new Error('Should not block SUPER_ADMIN')
      );
      authenticateAs(superAdminUser);

      // 1. GET /api/accounting/fiscal-periods
      const listRes = await request(app)
        .get('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token');
      expect(listRes.status).toBe(200);

      // 2. POST /api/accounting/fiscal-periods
      const createRes = await request(app)
        .post('/api/accounting/fiscal-periods')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[1].body!);
      expect(createRes.status).toBe(201);

      // 3. POST /api/accounting/fiscal-periods/generate-year
      const genRes = await request(app)
        .post('/api/accounting/fiscal-periods/generate-year')
        .set('Authorization', 'Bearer valid-token')
        .send(allSevenRoutes[2].body!);
      expect(genRes.status).toBe(201);

      // 4. GET /api/accounting/fiscal-periods/:id/blockers
      vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValueOnce(openPeriodRow as any);
      const blockersRes = await request(app)
        .get(`/api/accounting/fiscal-periods/${periodId}/blockers`)
        .set('Authorization', 'Bearer valid-token');
      expect(blockersRes.status).toBe(200);

      // 5. POST /api/accounting/fiscal-periods/:id/close
      vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValueOnce(openPeriodRow as any);
      vi.spyOn(prisma.fiscalPeriod, 'update').mockResolvedValueOnce(closedPeriodRow as any);
      const closeRes = await request(app)
        .post(`/api/accounting/fiscal-periods/${periodId}/close`)
        .set('Authorization', 'Bearer valid-token')
        .send({});
      expect(closeRes.status).toBe(200);
      expect(closeRes.body?.status).toBe('CLOSED');

      // 6. POST /api/accounting/fiscal-periods/:id/reopen
      vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValueOnce(closedPeriodRow as any);
      vi.spyOn(prisma.fiscalPeriod, 'update').mockResolvedValueOnce(openPeriodRow as any);
      const reopenRes = await request(app)
        .post(`/api/accounting/fiscal-periods/${periodId}/reopen`)
        .set('Authorization', 'Bearer valid-token')
        .send({ reason: 'CFO approved audit adjustment' });
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.body?.status).toBe('OPEN');

      // 7. POST /api/accounting/fiscal-periods/:id/lock
      vi.spyOn(prisma.fiscalPeriod, 'findUnique').mockResolvedValueOnce(closedPeriodRow as any);
      vi.spyOn(prisma.fiscalPeriod, 'update').mockResolvedValueOnce(lockedPeriodRow as any);
      const lockRes = await request(app)
        .post(`/api/accounting/fiscal-periods/${periodId}/lock`)
        .set('Authorization', 'Bearer valid-token')
        .send({});
      expect(lockRes.status).toBe(200);
      expect(lockRes.body?.status).toBe('LOCKED');
    });
  });
});
