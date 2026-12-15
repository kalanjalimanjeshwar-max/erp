import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { CustomerService } from '../../src/server/services/customer.service.js';
import { CustomerController } from '../../src/server/controllers/customer.controller.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { PayrollController } from '../../src/server/controllers/payroll.controller.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { EmployeeService } from '../../src/server/services/employee.service.js';
import { EmployeeController } from '../../src/server/controllers/employee.controller.js';
import { BiometricMappingService } from '../../src/server/services/biometric-mapping.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { errorHandler } from '../../src/server/middleware/error.middleware.js';
import { executeInPgSavepoint, SavepointOutcome } from '../../src/server/db/tx-safety.js';
import {
  isPayrollVendorServiceExpenseName,
  matchesPayrollExpenseAutoDiscoveryName,
  evaluatePayrollExpenseProtectionFromContext,
} from '../../src/server/accounting/payroll-ledger-guard.js';
import { AuthUser } from '../../src/shared/types.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { EncryptionService } from '../../src/server/security/encryption.service.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const LEDGER_AR_VALID = '33333333-3333-4333-8333-333333333301';
const LEDGER_AR_FOREIGN = '33333333-3333-4333-8333-333333333302';
const LEDGER_LIABILITY = '33333333-3333-4333-8333-333333333303';
const LEDGER_INACTIVE = '33333333-3333-4333-8333-333333333304';
const LEDGER_BANK = '33333333-3333-4333-8333-333333333305';
const LEDGER_CLASSIFIED = '33333333-3333-4333-8333-333333333306';
const LEDGER_EXPENSE_VALID = '33333333-3333-4333-8333-333333333307';
const LEDGER_PAYROLL_PAYABLE = '33333333-3333-4333-8333-333333333308';
const LEDGER_TAX_PAYABLE = '33333333-3333-4333-8333-333333333309';
const BANK_ACC_ID = '44444444-4444-4444-8444-444444444401';
const VOUCHER_ID = '55555555-5555-4555-8555-555555555501';
const PERIOD_ID = '66666666-6666-4666-8666-666666666601';
const JOURNAL_ID = '77777777-7777-4777-8777-777777777701';
const CUSTOMER_ID = '88888888-8888-4888-8888-888888888801';
const EMPLOYEE_ID = '99999999-9999-4999-8999-999999999901';
const EMPLOYEE_OTHER_ID = '99999999-9999-4999-8999-999999999902';
const CLAIM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const adminActor: AuthUser = {
  id: 'user-admin-01',
  userId: 'user-admin-01',
  companyId: COMPANY_A,
  email: 'admin@company-a.test',
  fullName: 'Alice Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const approverActor: AuthUser = {
  id: 'user-approver-02',
  userId: 'user-approver-02',
  companyId: COMPANY_A,
  email: 'approver@company-a.test',
  fullName: 'Bob Approver',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

function makeMockResponse() {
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

describe('Phase 2 Payment Voucher — Final Source Remediation (NEW-1 through NEW-10 & RE-AUDIT-1 through RE-AUDIT-8)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(EncryptionService, 'decrypt').mockImplementation((v: string) => v);
    vi.spyOn(EncryptionService, 'encrypt').mockImplementation((v: string) => v);
  });

  // ============================================================================
  // NEW-1 & RE-AUDIT-2: Customer receivableLedgerId tenant, validation & controller
  // ============================================================================
  describe('NEW-1 & RE-AUDIT-2: Customer receivableLedgerId tenant, accounting, concurrency & controller validation', () => {
    function setupCustomerTxMock(opts: {
      ledger?: any;
      mappedBank?: any;
      existingCustomer?: any;
      sqlCalls?: string[];
    }) {
      const sqlCalls = opts.sqlCalls ?? [];
      const createdCustomer = {
        id: CUSTOMER_ID,
        companyId: COMPANY_A,
        code: 'CUST-001',
        name: 'Acme Corp',
        taxId: null,
        email: null,
        phone: null,
        address: null,
        currency: 'USD',
        paymentTermsDays: 30,
        receivableLedgerId: opts.ledger?.id ?? null,
        receivableLedger: opts.ledger
          ? { name: opts.ledger.name, companyId: opts.ledger.companyId }
          : null,
        invoices: [],
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };

      // Pre-transaction Prisma lookups required by createCustomer/updateCustomer/checkDuplicates
      vi.spyOn(prisma.customer, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.customer, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);

      const txMock: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlCalls.push(Array.isArray(strings) ? strings.join('?') : String(strings));
          return [{ id: opts.ledger?.id ?? LEDGER_AR_VALID }];
        }),
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue(opts.ledger ?? null),
        },
        companyBankAccount: {
          findFirst: vi.fn().mockResolvedValue(opts.mappedBank ?? null),
        },
        customer: {
          findUnique: vi.fn().mockResolvedValue(opts.existingCustomer ?? null),
          create: vi.fn().mockResolvedValue(createdCustomer),
          update: vi.fn().mockResolvedValue(createdCustomer),
        },
        companySetting: {
          upsert: vi.fn().mockResolvedValue({}),
          findUnique: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({}),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      return { txMock, sqlCalls, createdCustomer };
    }

    it('rejects cross-company receivableLedgerId in createCustomer without inserting customer', async () => {
      const { txMock } = setupCustomerTxMock({
        ledger: {
          id: LEDGER_AR_FOREIGN,
          companyId: COMPANY_B,
          name: 'Tenant B Receivable',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'ASSET' },
        },
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-X1',
          name: 'Cross Tenant Test',
          receivableLedgerId: LEDGER_AR_FOREIGN,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_RECEIVABLE_LEDGER',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('rejects non-ASSET receivableLedgerId in createCustomer', async () => {
      const { txMock } = setupCustomerTxMock({
        ledger: {
          id: LEDGER_LIABILITY,
          companyId: COMPANY_A,
          name: 'Accounts Payable',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        },
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-X2',
          name: 'Non-Asset Test',
          receivableLedgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_RECEIVABLE_LEDGER_ROOT_TYPE',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('rejects inactive receivableLedgerId in createCustomer', async () => {
      const { txMock } = setupCustomerTxMock({
        ledger: {
          id: LEDGER_INACTIVE,
          companyId: COMPANY_A,
          name: 'Old Receivable',
          isActive: false,
          paymentClassification: null,
          group: { rootType: 'ASSET' },
        },
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-X3',
          name: 'Inactive Ledger Test',
          receivableLedgerId: LEDGER_INACTIVE,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INACTIVE_RECEIVABLE_LEDGER',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('rejects bank-mapped AccountLedger as receivableLedgerId', async () => {
      const { txMock } = setupCustomerTxMock({
        ledger: {
          id: LEDGER_BANK,
          companyId: COMPANY_A,
          name: 'Operating Bank GL',
          isActive: true,
          paymentClassification: null,
          group: { rootType: 'ASSET' },
        },
        mappedBank: { id: BANK_ACC_ID, bankName: 'HDFC Treasury' },
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-X4',
          name: 'Bank Ledger Test',
          receivableLedgerId: LEDGER_BANK,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'CUSTOMER_AR_BANK_MAPPING_CONFLICT',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('rejects payment-voucher-classified ledger (VENDOR_ADVANCE) as receivableLedgerId', async () => {
      const { txMock } = setupCustomerTxMock({
        ledger: {
          id: LEDGER_CLASSIFIED,
          companyId: COMPANY_A,
          name: 'Vendor Advances',
          isActive: true,
          paymentClassification: 'VENDOR_ADVANCE',
          group: { rootType: 'ASSET' },
        },
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-X5',
          name: 'Classified Ledger Test',
          receivableLedgerId: LEDGER_CLASSIFIED,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'CUSTOMER_AR_CLASSIFICATION_CONFLICT',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('rejects non-string receivableLedgerId with 400 INVALID_RECEIVABLE_LEDGER instead of coercing to null (RE-AUDIT-2)', async () => {
      const { txMock } = setupCustomerTxMock({});

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-BADTYPE',
          name: 'Bad Receivable Type Corp',
          receivableLedgerId: 12345 as any,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_RECEIVABLE_LEDGER',
      });

      await expect(
        CustomerService.createCustomer(adminActor, {
          code: 'CUST-BADOBJ',
          name: 'Bad Receivable Object Corp',
          receivableLedgerId: { id: LEDGER_AR_VALID } as any,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_RECEIVABLE_LEDGER',
      });

      expect(txMock.customer.create).not.toHaveBeenCalled();
    });

    it('acquires company-scoped AccountLedger FOR SHARE lock and accepts valid same-company ASSET ledger in createCustomer & updateCustomer', async () => {
      const sqlCalls: string[] = [];
      const validLedger = {
        id: LEDGER_AR_VALID,
        companyId: COMPANY_A,
        name: 'Accounts Receivable - Domestic',
        isActive: true,
        paymentClassification: null,
        group: { rootType: 'ASSET' },
      };
      const existingCustomer = {
        id: CUSTOMER_ID,
        companyId: COMPANY_A,
        code: 'CUST-001',
        name: 'Acme Corp',
        email: null,
        phone: null,
        address: null,
        taxId: null,
        currency: 'USD',
        paymentTermsDays: 30,
        receivableLedgerId: null,
        receivableLedger: null,
        invoices: [],
        isActive: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      };
      const { txMock, createdCustomer } = setupCustomerTxMock({
        ledger: validLedger,
        existingCustomer,
        sqlCalls,
      });

      const created = await CustomerService.createCustomer(adminActor, {
        code: 'CUST-001',
        name: 'Acme Corp',
        receivableLedgerId: LEDGER_AR_VALID,
      });
      expect(created.receivableLedgerId).toBe(LEDGER_AR_VALID);
      expect(created.receivableLedgerName).toBe('Accounts Receivable - Domestic');
      expect(sqlCalls.some((s) => s.includes('"AccountLedger"') && s.includes('FOR SHARE'))).toBe(true);

      // updateCustomer also validates & locks under FOR SHARE and reloads via getCustomerById
      vi.spyOn(prisma.customer, 'findUnique')
        .mockResolvedValueOnce(existingCustomer as any)
        .mockResolvedValueOnce(createdCustomer as any);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      const updated = await CustomerService.updateCustomer(adminActor, CUSTOMER_ID, {
        receivableLedgerId: LEDGER_AR_VALID,
      });
      expect(updated.receivableLedgerId).toBe(LEDGER_AR_VALID);
      expect(txMock.customer.update).toHaveBeenCalledTimes(1);
    });

    it('allows null/omitted optional receivableLedgerId without acquiring AccountLedger lock', async () => {
      const sqlCalls: string[] = [];
      setupCustomerTxMock({ sqlCalls });

      const created = await CustomerService.createCustomer(adminActor, {
        code: 'CUST-NULL',
        name: 'No Receivable Ledger Co',
        receivableLedgerId: null,
      });
      expect(created.receivableLedgerId).toBeNull();
      expect(sqlCalls).toHaveLength(0);
    });

    it('suppresses foreign-tenant receivableLedger metadata in getCustomerById as defense-in-depth', async () => {
      vi.spyOn(prisma.customer, 'findUnique').mockResolvedValue({
        id: CUSTOMER_ID,
        companyId: COMPANY_A,
        code: 'CUST-LEAK',
        name: 'Legacy Row',
        taxId: null,
        email: null,
        phone: null,
        address: null,
        currency: 'USD',
        paymentTermsDays: 30,
        receivableLedgerId: LEDGER_AR_FOREIGN,
        receivableLedger: { name: 'Secret Tenant B GL', companyId: COMPANY_B },
        invoices: [],
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);

      const loaded = await CustomerService.getCustomerById(COMPANY_A, CUSTOMER_ID);
      expect(loaded.receivableLedgerId).toBeNull();
      expect(loaded.receivableLedgerName).toBeNull();
    });

    it('CustomerController.create and update preserve 4xx codes and delegate unexpected/Prisma errors to next(err) (RE-AUDIT-2)', async () => {
      const domainErr: any = new Error('Receivable ledger is mapped to bank.');
      domainErr.statusCode = 400;
      domainErr.code = 'CUSTOMER_AR_BANK_MAPPING_CONFLICT';
      vi.spyOn(CustomerService, 'createCustomer').mockRejectedValueOnce(domainErr);

      const createRes = makeMockResponse();
      const createNext = vi.fn();
      await CustomerController.create(
        { user: adminActor, body: {}, headers: {} } as any,
        createRes,
        createNext
      );
      expect(createRes.statusCode).toBe(400);
      expect(createRes.body.error.code).toBe('CUSTOMER_AR_BANK_MAPPING_CONFLICT');
      expect(createNext).not.toHaveBeenCalled();

      const prismaErr: any = new Error('SELECT * FROM "AccountLedger" deadlock P2034');
      prismaErr.code = 'P2034';
      vi.spyOn(CustomerService, 'createCustomer').mockRejectedValueOnce(prismaErr);

      const create500Res = makeMockResponse();
      const create500Next = vi.fn();
      await CustomerController.create(
        { user: adminActor, body: {}, headers: {} } as any,
        create500Res,
        create500Next
      );
      expect(create500Next).toHaveBeenCalledWith(prismaErr);
      expect(create500Res.body).toBeNull();

      vi.spyOn(CustomerService, 'updateCustomer').mockRejectedValueOnce(prismaErr);
      const updateRes = makeMockResponse();
      const updateNext = vi.fn();
      await CustomerController.update(
        { user: adminActor, params: { id: CUSTOMER_ID }, body: {}, headers: {} } as any,
        updateRes,
        updateNext
      );
      expect(updateNext).toHaveBeenCalledWith(prismaErr);
      expect(updateRes.body).toBeNull();
    });
  });

  // ============================================================================
  // NEW-2: PayrollService.cancelPeriod transactional locking & race protection
  // ============================================================================
  describe('NEW-2: PayrollService.cancelPeriod transactional FOR UPDATE locking and race protection', () => {
    it('locks PayrollPeriod FOR UPDATE, cancels DRAFT or PROCESSED period atomically with AuditService.log(..., tx)', async () => {
      const sqlCalls: string[] = [];
      const draftPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 4,
        name: '2026-04 Payroll',
        startDate: new Date('2026-04-01T00:00:00.000Z'),
        endDate: new Date('2026-04-30T00:00:00.000Z'),
        status: 'DRAFT',
        createdByUserId: adminActor.id,
        createdByUser: { fullName: adminActor.fullName },
        payslips: [],
        createdAt: new Date('2026-04-01T00:00:00.000Z'),
        updatedAt: new Date('2026-04-01T00:00:00.000Z'),
      };
      const cancelledPeriod = { ...draftPeriod, status: 'CANCELLED' };

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(draftPeriod as any)
        .mockResolvedValueOnce(cancelledPeriod as any);
      const txMock: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlCalls.push(strings.join('?'));
          return [{ id: PERIOD_ID }];
        }),
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue(draftPeriod),
          update: vi.fn().mockResolvedValue(cancelledPeriod),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);

      const res = await PayrollService.cancelPeriod(adminActor, PERIOD_ID);
      expect(res.status).toBe('CANCELLED');
      expect(
        sqlCalls.some(
          (s) =>
            s.includes('"PayrollPeriod"') &&
            s.includes('"companyId"') &&
            s.includes('FOR UPDATE')
        )
      ).toBe(true);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PAYROLL_PERIOD_CANCEL',
          entityId: PERIOD_ID,
        }),
        txMock
      );
    });

    it('cancels an eligible non-POSTED (ACCOUNTS_APPROVED) period inside locked transaction', async () => {
      const approvedPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 5,
        name: '2026-05 Payroll',
        startDate: new Date('2026-05-01T00:00:00.000Z'),
        endDate: new Date('2026-05-31T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        createdByUserId: adminActor.id,
        createdByUser: { fullName: adminActor.fullName },
        payslips: [],
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
        updatedAt: new Date('2026-05-01T00:00:00.000Z'),
      };
      const cancelledPeriod = { ...approvedPeriod, status: 'CANCELLED' };
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(approvedPeriod as any)
        .mockResolvedValueOnce(cancelledPeriod as any);
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue(approvedPeriod),
          update: vi.fn().mockResolvedValue(cancelledPeriod),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      const res = await PayrollService.cancelPeriod(adminActor, PERIOD_ID);
      expect(res.status).toBe('CANCELLED');
    });

    it('rejects concurrent postPeriod vs cancelPeriod race with 409 PAYROLL_PERIOD_ALREADY_POSTED and skips update/audit', async () => {
      const preCheckPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        name: '2026-06 Payroll',
        status: 'ACCOUNTS_APPROVED',
      };
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(preCheckPeriod as any);

      const updateSpy = vi.fn();
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
        payrollPeriod: {
          // Concurrent postPeriod() committed before cancelPeriod acquired FOR UPDATE
          findUnique: vi.fn().mockResolvedValue({ ...preCheckPeriod, status: 'POSTED' }),
          update: updateSpy,
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(PayrollService.cancelPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_PERIOD_ALREADY_POSTED',
      });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalled();
    });

    it('rejects already CANCELLED period with 409 PAYROLL_PERIOD_ALREADY_CANCELLED and rejects cross-tenant with 404', async () => {
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce({
        id: PERIOD_ID,
        companyId: COMPANY_A,
        name: '2026-07 Payroll',
        status: 'CANCELLED',
      } as any);

      await expect(PayrollService.cancelPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_PERIOD_ALREADY_CANCELLED',
      });

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce({
        id: PERIOD_ID,
        companyId: COMPANY_B,
        name: 'Foreign Payroll',
        status: 'DRAFT',
      } as any);

      await expect(PayrollService.cancelPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 404,
      });
    });
  });

  // ============================================================================
  // NEW-3: Bank account currency change guard & posting currency mismatch guard
  // ============================================================================
  describe('NEW-3: Bank account currency change guard and Payment Voucher posting currency guard', () => {
    it('blocks CompanyBankAccountService.updateBankAccount currency change with 409 when pending DRAFT/APPROVED Payment Vouchers exist', async () => {
      const lockedAccount = {
        id: BANK_ACC_ID,
        companyId: COMPANY_A,
        bankName: 'USD Treasury Bank',
        currency: 'USD',
        isActive: true,
        isDefault: true,
        ledgerId: LEDGER_BANK,
      };
      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValue(lockedAccount as any);

      const updateSpy = vi.fn();
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: BANK_ACC_ID }]),
        companyBankAccount: {
          findUnique: vi.fn().mockResolvedValue(lockedAccount),
          update: updateSpy,
        },
        paymentVoucher: {
          count: vi.fn().mockResolvedValue(2),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        CompanyBankAccountService.updateBankAccount(adminActor, BANK_ACC_ID, {
          currency: 'EUR',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'BANK_ACCOUNT_IN_USE_BY_PENDING_VOUCHERS',
      });

      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('allows CompanyBankAccountService.updateBankAccount currency change when no pending Payment Vouchers exist', async () => {
      const lockedAccount = {
        id: BANK_ACC_ID,
        companyId: COMPANY_A,
        bankName: 'USD Treasury Bank',
        accountHolderName: 'Alpha Corp',
        accountNumber: '1234567890',
        currency: 'USD',
        isActive: true,
        isDefault: true,
        ledgerId: LEDGER_BANK,
        ledger: { id: LEDGER_BANK, code: '1010', name: 'Bank GL', isActive: true },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValue(lockedAccount as any);

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: BANK_ACC_ID }]),
        companyBankAccount: {
          findUnique: vi.fn().mockResolvedValue(lockedAccount),
          update: vi.fn().mockResolvedValue({ ...lockedAccount, currency: 'EUR' }),
        },
        paymentVoucher: {
          count: vi.fn().mockResolvedValue(0),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      const updated = await CompanyBankAccountService.updateBankAccount(adminActor, BANK_ACC_ID, {
        currency: 'EUR',
      });
      expect(updated.currency).toBe('EUR');
    });

    it('rejects PaymentVoucherService.postPaymentVoucher with 409 BANK_ACCOUNT_CURRENCY_MISMATCH when bank currency differs from voucher currency under lock', async () => {
      const approvedVoucher = {
        id: VOUCHER_ID,
        companyId: COMPANY_A,
        voucherNumber: 'PV-2026-0001',
        voucherDate: new Date('2026-06-15T00:00:00.000Z'),
        status: 'APPROVED',
        category: 'EXPENSE_PAYMENT',
        currency: 'USD',
        amount: new Decimal('500.00'),
        paidToLedgerId: LEDGER_EXPENSE_VALID,
        advanceLedgerId: null,
        bankAccountId: BANK_ACC_ID,
        paymentFromLedgerId: LEDGER_BANK,
        createdByUserId: adminActor.id,
        approvedByUserId: approverActor.id,
        narration: 'Office internet bill',
      };

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: VOUCHER_ID }]),
        paymentVoucher: {
          findUnique: vi.fn().mockResolvedValue(approvedVoucher),
        },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_EXPENSE_VALID,
            companyId: COMPANY_A,
            code: '5100',
            name: 'Internet & Utilities',
            isActive: true,
            paymentClassification: 'OPERATING_EXPENSE',
            employeeId: null,
            group: { name: 'Operating Expenses', rootType: 'EXPENSE' },
          }),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([{ ledgerId: LEDGER_BANK }]),
          findFirst: vi.fn().mockResolvedValue({
            id: BANK_ACC_ID,
            bankName: 'Euro Treasury Account',
            isActive: true,
            ledgerId: LEDGER_BANK,
            currency: 'EUR', // Mismatches voucher currency 'USD'
          }),
        },
        companySetting: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        payslip: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([]),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue('fp-2026-06');
      const createJournalSpy = vi.spyOn(JournalService, 'createJournal');

      await expect(
        PaymentVoucherService.postPaymentVoucher(approverActor, VOUCHER_ID)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'BANK_ACCOUNT_CURRENCY_MISMATCH',
      });

      expect(createJournalSpy).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // NEW-4: Canonical company-scoped PayrollPeriod FOR UPDATE + retry wrapper
  // ============================================================================
  describe('NEW-4: PayrollService canonical company-scoped lock and PG transaction retry', () => {
    it('uses company-scoped PayrollPeriod FOR UPDATE lock and retries transient P2034 serialization failures in processPeriod', async () => {
      const sqlCalls: string[] = [];
      const draftPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 4,
        name: 'April 2026',
        startDate: new Date('2026-04-01T00:00:00.000Z'),
        endDate: new Date('2026-04-30T00:00:00.000Z'),
        status: 'DRAFT',
        createdByUserId: adminActor.id,
        createdByUser: { fullName: adminActor.fullName },
        payslips: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(draftPeriod as any)
        .mockResolvedValueOnce({ ...draftPeriod, status: 'PROCESSED' } as any);

      let attempts = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        attempts += 1;
        if (attempts === 1) {
          const retryErr: any = new Error('Transaction failed due to a write conflict or a deadlock');
          retryErr.code = 'P2034';
          throw retryErr;
        }
        const txMock: any = {
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
            const sql = strings.join('?');
            sqlCalls.push(sql);
            if (sql.includes('pg_try_advisory_xact_lock')) return [{ acquired: true }];
            return [{ id: PERIOD_ID }];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue(draftPeriod),
            update: vi.fn().mockResolvedValue({ ...draftPeriod, status: 'PROCESSED' }),
          },
          company: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
          employee: { findMany: vi.fn().mockResolvedValue([]) },
          payslip: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        };
        return cb(txMock);
      });

      const result = await PayrollService.processPeriod(adminActor, PERIOD_ID);
      expect(attempts).toBe(2);
      expect(result.status).toBe('PROCESSED');
      expect(
        sqlCalls.some(
          (s) =>
            s.includes('"PayrollPeriod"') &&
            s.includes('"companyId"') &&
            s.includes('FOR UPDATE')
        )
      ).toBe(true);
    });

    it('retries transient P2034 serialization failures in approveAccounts', async () => {
      const processedPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 4,
        name: 'April 2026',
        startDate: new Date('2026-04-01T00:00:00.000Z'),
        endDate: new Date('2026-04-30T00:00:00.000Z'),
        status: 'PROCESSED',
        payslips: [
          {
            id: 'ps-1',
            grossSalary: new Decimal('5000.00'),
            deductions: new Decimal('0.00'),
            netSalary: new Decimal('5000.00'),
          },
        ],
        createdByUserId: adminActor.id,
        createdByUser: { fullName: adminActor.fullName },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const approvedPeriod = {
        ...processedPeriod,
        status: 'ACCOUNTS_APPROVED',
        accountsApprovedAt: new Date(),
        accountsApprovedByUserId: approverActor.id,
      };

      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(processedPeriod as any)
        .mockResolvedValueOnce(approvedPeriod as any);

      let attempts = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        attempts += 1;
        if (attempts === 1) {
          const retryErr: any = new Error('Write conflict');
          retryErr.code = 'P2034';
          throw retryErr;
        }
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue(processedPeriod),
            update: vi.fn().mockResolvedValue(approvedPeriod),
          },
        });
      });

      const result = await PayrollService.approveAccounts(approverActor, PERIOD_ID, 'Verified');
      expect(attempts).toBe(2);
      expect(result.status).toBe('ACCOUNTS_APPROVED');
    });
  });

  // ============================================================================
  // NEW-5 & RE-AUDIT-3: Payroll vendor exclusion regex hardening
  // ============================================================================
  describe('NEW-5 & RE-AUDIT-3: Payroll vendor exclusion full-tail workforce/payroll lookahead protection', () => {
    const protectedInternalPayrollNames = [
      // Multi-word suffix bypass regressions (RE-AUDIT-3)
      'Payroll Processing Services Salaries',
      'Payroll Processing Services Team',
      'Payroll Filing Services Staff',
      'Payroll Outsourcing Services Department',
      'Payroll Software Support Salaries',
      'Payroll System Support Engineers',
      'Payroll Software Development Salaries',
      // Previously protected internal payroll/workforce names
      'Payroll Processing Salaries',
      'Payroll Processing Wages',
      'Payroll Processing Managers',
      'Payroll Processing Officers',
      'Payroll Processing Engineering',
      'Payroll Filing Officers',
      'Salaries: Software Engineering',
      'Salaries/Software Engineering',
      'Salaries: Platform Engineering',
      'Salaries: Consulting Team',
      'Salaries: Advisory Team',
      'Payroll Software Engineers',
      'Cloud Salaries',
      'SaaS Salaries',
      'Software: Salaries',
      'Payroll Compliance Employees',
      'Payroll Support Engineers',
      'Daily Wage',
      'Staff Wage',
      'Direct Wage',
      // Prefix & suffix bypass regressions (post-audit Fix 3)
      'Salaries - Payroll Processing',
      'Wages - Payroll Processing',
      'Staff Salaries (Payroll Support)',
      'Department Salaries - Payroll Compliance',
      'Engineering Salaries - Payroll System',
      'Team Salaries - Outsourced Payroll',
      'Wages - Processing for Payroll',
      'Processing Services for Payroll Staff',
      // Expanded workforce & compensation nouns (prefix & suffix)
      'Payroll Processing Clerks',
      'Payroll Support Interns',
      'Payroll System Contractors',
      'Payroll Operations Crew',
      'Payroll Processing Workforce',
      'Payroll Support Headcount',
      'Payroll Processing Overtime',
      'Payroll Compliance Bonuses',
      'Payroll Support Allowances',
      'Payroll Intern Stipends',
      'Payroll Support Compensation',
      'Payroll Advisory Remuneration',
      'Overtime - Payroll Processing',
      'Bonuses (Payroll Support)',
    ];

    it.each(protectedInternalPayrollNames)(
      'protects internal payroll/workforce ledger "%s" from vendor exclusion',
      (ledgerName) => {
        expect(isPayrollVendorServiceExpenseName(ledgerName)).toBe(false);
        expect(matchesPayrollExpenseAutoDiscoveryName(ledgerName)).toBe(true);
      }
    );

    const legitimateVendorServiceNames = [
      'Payroll Software Subscription',
      'Payroll Processing Fees',
      'Payroll Processing Services',
      'Payroll Outsourcing Services',
      'Payroll Outsourcing Fees',
      'Payroll Filing Services',
      'Payroll Software Support Fees',
      'Payroll Platform Subscription',
      'Cloud Payroll Hosting',
      'SaaS Payroll Service Fees',
      'Payroll Service Provider Charges',
      'Salary Survey Expense',
      'Processing Services for Payroll',
      'Outsourced Payroll Services',
      'Third-Party Payroll Processing',
      'Bank Charges on Salaries',
      'Fees for Payroll',
      'Salary Survey - External',
    ];

    it.each(legitimateVendorServiceNames)(
      'excludes legitimate third-party vendor/service expense "%s" from payroll auto-discovery',
      (ledgerName) => {
        expect(isPayrollVendorServiceExpenseName(ledgerName)).toBe(true);
        expect(matchesPayrollExpenseAutoDiscoveryName(ledgerName)).toBe(false);
      }
    );

    it('does not falsely match "Sewage" as Wage and preserves COMPANY_SETTING & POSTED_PAYROLL_HISTORY precedence', () => {
      expect(matchesPayrollExpenseAutoDiscoveryName('Sewage Disposal Expense')).toBe(false);

      const bySetting = evaluatePayrollExpenseProtectionFromContext({
        ledgerId: LEDGER_EXPENSE_VALID,
        ledgerName: 'Payroll Processing Fees',
        rootType: 'EXPENSE',
        context: {
          configuredPayrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
          configuredPayrollPayableLedgerId: null,
          postedPayrollExpenseLedgerIds: new Set(),
        },
      });
      expect(bySetting.protected).toBe(true);
      expect(bySetting.source).toBe('COMPANY_SETTING');

      const byHistory = evaluatePayrollExpenseProtectionFromContext({
        ledgerId: LEDGER_EXPENSE_VALID,
        ledgerName: 'Payroll Software Subscription',
        rootType: 'EXPENSE',
        context: {
          configuredPayrollExpenseLedgerId: null,
          configuredPayrollPayableLedgerId: null,
          postedPayrollExpenseLedgerIds: new Set([LEDGER_EXPENSE_VALID]),
        },
      });
      expect(byHistory.protected).toBe(true);
      expect(byHistory.source).toBe('POSTED_PAYROLL_HISTORY');
    });
  });

  // ============================================================================
  // NEW-6 & RE-AUDIT-4: ExpenseClaimService deterministic default ledgers & tx safety
  // ============================================================================
  describe('NEW-6 & RE-AUDIT-4: ExpenseClaimService default ledger determinism, tx atomicity, and inactive-name 409 fail-fast', () => {
    it('deterministically excludes PAYROLL_PAYABLE_LEDGER_ID, Tax Payable, and employee subledgers, selecting Employee Reimbursements Payable', async () => {
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([
        { key: 'PAYROLL_PAYABLE_LEDGER_ID', value: LEDGER_PAYROLL_PAYABLE },
      ] as any);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValue([]);

      vi.spyOn(prisma.accountLedger, 'findMany')
        .mockResolvedValueOnce([
          {
            id: LEDGER_TAX_PAYABLE,
            companyId: COMPANY_A,
            code: '2010',
            name: 'GST & Tax Payable',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: LEDGER_PAYROLL_PAYABLE,
            companyId: COMPANY_A,
            code: '2020',
            name: 'Salaries Payable',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333399',
            companyId: COMPANY_A,
            code: '2030',
            name: 'Jane Doe (EMP-01)',
            isActive: true,
            employeeId: EMPLOYEE_ID,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          },
          {
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: '2110',
            name: 'Employee Reimbursements Payable',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
        ] as any)
        .mockResolvedValueOnce([
          {
            id: LEDGER_EXPENSE_VALID,
            companyId: COMPANY_A,
            code: '5400',
            name: 'General Operating Expenses',
            isActive: true,
            paymentClassification: 'OPERATING_EXPENSE',
            group: { rootType: 'EXPENSE' },
          },
        ] as any);

      const result = await ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_A, adminActor);
      expect(result.payableLedger?.id).toBe(LEDGER_LIABILITY);
      expect(result.expenseLedger?.id).toBe(LEDGER_EXPENSE_VALID);
    });

    it('avoids colliding with occupied codes and recovers from concurrent P2002 on default expense creation', async () => {
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValue([]);

      vi.spyOn(prisma.accountLedger, 'findMany')
        // 1st findMany: LIABILITY candidates
        .mockResolvedValueOnce([
          {
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: '2110',
            name: 'Employee Reimbursements Payable',
            isActive: true,
            employeeId: null,
            group: { rootType: 'LIABILITY' },
          },
        ] as any)
        // 2nd findMany: active EXPENSE ledgers (only payroll expense)
        .mockResolvedValueOnce([
          {
            id: 'ldr-sal-only',
            companyId: COMPANY_A,
            code: '5100',
            name: 'Salaries & Wages',
            isActive: true,
            paymentClassification: null,
            group: { rootType: 'EXPENSE' },
          },
        ] as any)
        // 3rd findMany: all company ledger codes (5100 occupied by payroll, 5400 inactive, 5401 ASSET)
        .mockResolvedValueOnce([
          { code: '5100' },
          { code: '5400' },
          { code: '5401' },
        ] as any);

      // 1st findFirst: inactive/conflict pre-check for default expense name -> null
      // 2nd findFirst: P2002 recovery re-read -> null (genuine code collision -> advances to 5120)
      vi.spyOn(prisma.accountLedger, 'findFirst')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      vi.spyOn(prisma.accountGroup, 'findMany').mockResolvedValue([
        {
          id: 'grp-exp-1',
          companyId: COMPANY_A,
          code: '5000',
          name: 'Operating Expenses',
          rootType: 'EXPENSE',
        },
      ] as any);

      const attemptedCodes: string[] = [];
      vi.spyOn(prisma.accountLedger, 'create').mockImplementation((async (args: any) => {
        attemptedCodes.push(args.data.code);
        if (attemptedCodes.length === 1) {
          const p2002: any = new Error('Unique constraint failed on the fields: (`companyId`,`code`)');
          p2002.code = 'P2002';
          throw p2002;
        }
        return {
          id: 'ldr-created-5120',
          companyId: COMPANY_A,
          code: args.data.code,
          name: args.data.name,
          isActive: true,
          group: { rootType: 'EXPENSE' },
        };
      }) as any);

      const result = await ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_A, adminActor);
      expect(attemptedCodes).toEqual(['5110', '5120']);
      expect(result.payableLedger?.id).toBe(LEDGER_LIABILITY);
      expect(result.expenseLedger?.id).toBe('ldr-created-5120');
    });

    it('fails closed immediately with 409 DEFAULT_PAYABLE_LEDGER_INACTIVE / DEFAULT_EXPENSE_LEDGER_INACTIVE when inactive default ledger exists (RE-AUDIT-4C)', async () => {
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValue([]);

      vi.spyOn(prisma.accountLedger, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockResolvedValueOnce({
        id: LEDGER_INACTIVE,
        companyId: COMPANY_A,
        name: 'Employee Reimbursements Payable',
        isActive: false,
        group: { rootType: 'LIABILITY' },
      } as any);
      const createSpy = vi.spyOn(prisma.accountLedger, 'create');

      await expect(
        ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_A, adminActor, {
          needPayable: true,
          needExpense: false,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DEFAULT_PAYABLE_LEDGER_INACTIVE',
      });
      expect(createSpy).not.toHaveBeenCalled();

      // Inactive default expense ledger also fails closed with 409 DEFAULT_EXPENSE_LEDGER_INACTIVE
      vi.spyOn(prisma.accountLedger, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockResolvedValueOnce({
        id: LEDGER_INACTIVE,
        companyId: COMPANY_A,
        name: 'General Operating & Travel Expenses',
        isActive: false,
        group: { rootType: 'EXPENSE' },
      } as any);

      await expect(
        ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_A, adminActor, {
          needPayable: false,
          needExpense: true,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DEFAULT_EXPENSE_LEDGER_INACTIVE',
      });
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('skips getOrCreateDefaultLedgers in reviewAsAccounts when explicit payableLedgerId and line expenseLedgerIds are provided', async () => {
      const defaultsSpy = vi.spyOn(ExpenseClaimService, 'getOrCreateDefaultLedgers');

      const mockClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0001',
        employeeId: EMPLOYEE_ID,
        title: 'Client Lunch',
        currency: 'USD',
        totalAmount: new Decimal('120.00'),
        originalExpenseDate: new Date('2026-06-10T00:00:00.000Z'),
        status: 'MANAGER_APPROVED',
        managerApprovedById: 'user-manager-99',
        employee: {
          id: EMPLOYEE_ID,
          fullName: 'Evan Employee',
          employeeCode: 'EMP-001',
          userId: 'user-emp-99',
          ledgerId: LEDGER_LIABILITY,
        },
        lines: [
          {
            id: 'line-1',
            expenseDate: new Date('2026-06-10T00:00:00.000Z'),
            category: 'Meals',
            description: 'Client lunch',
            amount: new Decimal('120.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };

      const payableRow = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        name: 'Evan Employee (EMP-001)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };
      const expenseRow = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        name: 'Travel & Meals Expense',
        isActive: true,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(mockClaim as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
        id: 'fp-2026-06',
        companyId: COMPANY_A,
        periodName: 'Jun 2026',
        status: 'OPEN',
        isLocked: false,
      } as any);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return expenseRow;
      }) as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return null;
      }) as any);

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        accountLedger: {
          findFirst: vi.fn().mockImplementation(async (args: any) => {
            if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
            return expenseRow;
          }),
          findUnique: vi.fn().mockImplementation(async (args: any) => {
            if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
            return null;
          }),
        },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: { findFirst: vi.fn().mockResolvedValue(null) },
        expenseClaim: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          update: vi.fn().mockResolvedValue({}),
        },
        expenseClaimEvent: { create: vi.fn().mockResolvedValue({}) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      vi.spyOn(JournalService, 'createJournal').mockResolvedValue({
        id: JOURNAL_ID,
        voucherNumber: 'JV-2026-0001',
      } as any);
      vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValue({
        id: CLAIM_ID,
        status: 'CREDITED_TO_LEDGER',
      } as any);

      await ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, {
        decision: 'APPROVE',
        payableLedgerId: LEDGER_LIABILITY,
      });

      expect(defaultsSpy).not.toHaveBeenCalled();
    });

    it('creates missing default ledgers strictly INSIDE reviewAsAccounts $transaction(tx) so failure leaves zero pre-tx orphaned ledgers (RE-AUDIT-4B)', async () => {
      const mockClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0002',
        employeeId: EMPLOYEE_ID,
        title: 'Taxi Fare',
        currency: 'USD',
        totalAmount: new Decimal('45.00'),
        originalExpenseDate: new Date('2026-06-11T00:00:00.000Z'),
        status: 'MANAGER_APPROVED',
        managerApprovedById: 'user-manager-99',
        employee: {
          id: EMPLOYEE_ID,
          fullName: 'Evan Employee',
          employeeCode: 'EMP-001',
          userId: 'user-emp-99',
          ledgerId: LEDGER_LIABILITY,
        },
        lines: [
          {
            id: 'line-1',
            expenseDate: new Date('2026-06-11T00:00:00.000Z'),
            category: 'TRAVEL',
            description: 'Airport taxi',
            amount: new Decimal('45.00'),
            expenseLedgerId: null,
          },
        ],
      };

      const employeeMainPayable = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        code: '2110',
        name: 'Evan Employee (EMP-001)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };
      const createdExpense = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        code: '5100',
        name: 'General Operating & Travel Expenses',
        isActive: true,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(mockClaim as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return employeeMainPayable;
        return null;
      }) as any);
      vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
        id: 'fp-2026-06',
        companyId: COMPANY_A,
        periodName: 'Jun 2026',
        status: 'OPEN',
        isLocked: false,
      } as any);

      const bareCreateSpy = vi.spyOn(prisma.accountLedger, 'create');

      const txCreateSpy = vi.fn().mockResolvedValueOnce(createdExpense);

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        companySetting: {
          findMany: vi.fn().mockResolvedValue([]),
          findUnique: vi.fn().mockResolvedValue(null),
        },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        accountGroup: {
          findMany: vi.fn().mockResolvedValueOnce([
            { id: 'grp-exp', companyId: COMPANY_A, code: '5000', name: 'Operating Expenses', rootType: 'EXPENSE' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockImplementation(async (args: any) => {
            if (args?.where?.id === LEDGER_LIABILITY) return employeeMainPayable;
            if (args?.where?.id === LEDGER_EXPENSE_VALID) return createdExpense;
            return null;
          }),
          findUnique: vi.fn().mockImplementation(async (args: any) => {
            if (args?.where?.id === LEDGER_LIABILITY) return employeeMainPayable;
            return null;
          }),
          create: txCreateSpy,
        },
        expenseClaim: {
          // Simulate concurrent claim modification causing transaction rollback
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, { decision: 'APPROVE' })
      ).rejects.toMatchObject({ statusCode: 409 });

      // Creation MUST have occurred only on `tx`, never on bare `prisma` before `$transaction`
      expect(bareCreateSpy).not.toHaveBeenCalled();
      expect(txCreateSpy).toHaveBeenCalledTimes(1);
    });

    it('excludes SUPPLIER_PAYABLE, PURCHASE_PAYABLE, and EMPLOYEE_PAYABLE in Priority 2 Accounts Payable & Priority 3 fallback (post-audit Fix 2)', async () => {
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValue([]);

      const otherPayableId = '33333333-3333-4333-8333-333333333344';
      vi.spyOn(prisma.accountLedger, 'findMany').mockResolvedValueOnce([
        {
          id: '33333333-3333-4333-8333-333333333341',
          companyId: COMPANY_A,
          code: '2100',
          name: 'Accounts Payable',
          isActive: true,
          employeeId: null,
          paymentClassification: 'SUPPLIER_PAYABLE',
          group: { rootType: 'LIABILITY' },
        },
        {
          id: '33333333-3333-4333-8333-333333333342',
          companyId: COMPANY_A,
          code: '2101',
          name: 'Accounts Payable - Purchases',
          isActive: true,
          employeeId: null,
          paymentClassification: 'PURCHASE_PAYABLE',
          group: { rootType: 'LIABILITY' },
        },
        {
          id: '33333333-3333-4333-8333-333333333343',
          companyId: COMPANY_A,
          code: '2102',
          name: 'Accounts Payable - Staff',
          isActive: true,
          employeeId: null,
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { rootType: 'LIABILITY' },
        },
        {
          id: otherPayableId,
          companyId: COMPANY_A,
          code: '2190',
          name: 'Accrued Reimbursements & Claims',
          isActive: true,
          employeeId: null,
          paymentClassification: 'OTHER_PAYABLE',
          group: { rootType: 'LIABILITY' },
        },
      ] as any);

      const res = await ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_A, adminActor, {
        needPayable: true,
        needExpense: false,
      });
      expect(res.payableLedger?.id).toBe(otherPayableId);

      // When ONLY SUPPLIER_PAYABLE / PURCHASE_PAYABLE / EMPLOYEE_PAYABLE exist, none are selected
      // and a dedicated "Employee Reimbursements Payable" ledger is created in a suitable group
      // using tx-aware CompanyService.getBaseCurrency (not bare global prisma).
      const createdPayable = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        code: '2110',
        name: 'Employee Reimbursements Payable',
        currency: 'EUR',
        isActive: true,
        group: { rootType: 'LIABILITY' },
      };
      const baseCurrencySpy = vi
        .spyOn(CompanyService, 'getBaseCurrency')
        .mockResolvedValueOnce('EUR');

      const txMock: any = {
        company: { findUnique: vi.fn().mockResolvedValue({ currency: 'EUR' }) },
        companySetting: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: { findMany: vi.fn().mockResolvedValue([]) },
        accountGroup: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([
              { id: 'grp-tax', companyId: COMPANY_A, code: '2010', name: 'Tax & Statutory Liabilities', rootType: 'LIABILITY' },
              { id: 'grp-loan', companyId: COMPANY_A, code: '2050', name: 'Bank Loans & Borrowings', rootType: 'LIABILITY' },
              { id: 'grp-payroll', companyId: COMPANY_A, code: '2080', name: 'Payroll Liabilities', rootType: 'LIABILITY' },
              { id: 'grp-curr', companyId: COMPANY_A, code: '2100', name: 'Current Liabilities', rootType: 'LIABILITY' },
            ]),
        },
        accountLedger: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([
              {
                id: '33333333-3333-4333-8333-333333333345',
                companyId: COMPANY_A,
                code: '2105',
                name: 'Raw Material Purchase Payable',
                isActive: true,
                employeeId: null,
                paymentClassification: 'PURCHASE_PAYABLE',
                group: { rootType: 'LIABILITY' },
              },
            ])
            .mockResolvedValueOnce([{ code: '2105' }]),
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue(createdPayable),
        },
      };

      const created = await ExpenseClaimService.getOrCreateDefaultLedgers(
        COMPANY_A,
        adminActor,
        { needPayable: true, needExpense: false },
        txMock
      );

      expect(created.payableLedger?.id).toBe(LEDGER_LIABILITY);
      expect(baseCurrencySpy).toHaveBeenCalledWith(COMPANY_A, txMock);
      expect(txMock.accountLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            groupId: 'grp-curr',
            currency: 'EUR',
            name: 'Employee Reimbursements Payable',
          }),
        })
      );
    });

    it('excludes Payroll-specific expense groups and creates Operating Expenses with an unused code when only Payroll/COGS expense groups exist (post-audit Fix 2)', async () => {
      const createdGroup = {
        id: 'grp-op-created',
        companyId: COMPANY_A,
        code: '5010',
        name: 'Operating Expenses',
        rootType: 'EXPENSE',
      };
      const createdExpense = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        code: '5100',
        name: 'General Operating & Travel Expenses',
        currency: 'INR',
        isActive: true,
        group: createdGroup,
      };
      const baseCurrencySpy = vi
        .spyOn(CompanyService, 'getBaseCurrency')
        .mockResolvedValueOnce('INR');

      const txMock: any = {
        company: { findUnique: vi.fn().mockResolvedValue({ currency: 'INR' }) },
        companySetting: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: { findMany: vi.fn().mockResolvedValue([]) },
        accountGroup: {
          findMany: vi
            .fn()
            .mockResolvedValueOnce([
              { id: 'grp-pay-exp', companyId: COMPANY_A, code: '5000', name: 'Payroll & Salary Expenses', rootType: 'EXPENSE' },
              { id: 'grp-cogs', companyId: COMPANY_A, code: '5005', name: 'Cost of Goods Sold', rootType: 'EXPENSE' },
            ])
            .mockResolvedValueOnce([{ code: '5000' }, { code: '5005' }]),
          create: vi.fn().mockResolvedValue(createdGroup),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue(createdExpense),
        },
      };

      const res = await ExpenseClaimService.getOrCreateDefaultLedgers(
        COMPANY_A,
        adminActor,
        { needPayable: false, needExpense: true },
        txMock
      );

      expect(txMock.accountGroup.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            code: '5010',
            name: 'Operating Expenses',
            rootType: 'EXPENSE',
          }),
        })
      );
      expect(baseCurrencySpy).toHaveBeenCalledWith(COMPANY_A, txMock);
      expect(txMock.accountLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            groupId: 'grp-op-created',
            currency: 'INR',
          }),
        })
      );
      expect(res.expenseLedger?.id).toBe(LEDGER_EXPENSE_VALID);
    });
  });

  // ============================================================================
  // NEW-8 & RE-AUDIT-6: CompanyBankAccountService atomic audit, conflict codes & errorHandler
  // ============================================================================
  describe('NEW-8 & RE-AUDIT-6: Transactional bank account audit logs, conflict codes, and errorHandler 409 mapping', () => {
    it('does not write an AuditService.log entry when CompanyBankAccountService.createBankAccount fails/rolls back', async () => {
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      const conflictErr: any = new Error('could not serialize access due to concurrent update');
      conflictErr.code = '40001';

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const txMock: any = {
          $queryRaw: vi.fn().mockResolvedValue([]),
          accountLedger: {
            findFirst: vi.fn().mockResolvedValue({
              id: LEDGER_BANK,
              companyId: COMPANY_A,
              isActive: true,
              name: 'Operating Bank GL',
              paymentClassification: null,
              group: { rootType: 'ASSET' },
            }),
          },
          companyBankAccount: {
            findFirst: vi.fn().mockResolvedValue(null),
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockRejectedValue(conflictErr),
          },
        };
        return cb(txMock);
      });

      await expect(
        CompanyBankAccountService.createBankAccount(adminActor, {
          bankName: 'HDFC Bank',
          accountHolderName: 'Alpha Corp',
          accountNumber: '1234567890',
          currency: 'USD',
          ledgerId: LEDGER_BANK,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONCURRENT_TRANSACTION_CONFLICT',
      });

      expect(auditSpy).not.toHaveBeenCalled();
    });

    it('attaches CONCURRENT_TRANSACTION_CONFLICT code on 409 conflicts in setDefaultAccount and activateBankAccount (RE-AUDIT-6)', async () => {
      const bankRow = {
        id: BANK_ACC_ID,
        companyId: COMPANY_A,
        bankName: 'Primary Bank',
        isActive: true,
        isDefault: false,
      };
      const serializationErr: any = new Error('Serialization conflict');
      serializationErr.code = '40001';

      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValue(bankRow as any);
      vi.spyOn(prisma, '$transaction').mockRejectedValue(serializationErr);

      await expect(
        CompanyBankAccountService.setDefaultAccount(adminActor, BANK_ACC_ID)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONCURRENT_TRANSACTION_CONFLICT',
      });

      await expect(
        CompanyBankAccountService.activateBankAccount(adminActor, BANK_ACC_ID)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONCURRENT_TRANSACTION_CONFLICT',
      });
    });

    it('maps P2034, 40001, 40P01 to 409 CONCURRENT_TRANSACTION_CONFLICT and PG 23505 to 409 UNIQUE_CONSTRAINT_VIOLATION without leaking SQL', () => {
      const retryableErrors = [
        { code: 'P2034', message: 'SELECT * FROM "AccountLedger" failed P2034' },
        { code: '40001', message: 'ERROR: could not serialize access due to concurrent update on table "JournalEntry"' },
        { code: '40P01', message: 'ERROR: deadlock detected on relation "PaymentVoucher"' },
        {
          code: 'P2010',
          meta: { code: '40001', message: 'raw query serialization error on table x' },
          message: 'Raw query failed. Code: `40001`.',
        },
      ];

      for (const err of retryableErrors) {
        const res = makeMockResponse();
        errorHandler(err, {} as any, res, vi.fn());
        expect(res.statusCode).toBe(409);
        expect(res.body.error.code).toBe('CONCURRENT_TRANSACTION_CONFLICT');
        expect(res.body.error.message).not.toMatch(/SELECT|JournalEntry|PaymentVoucher|deadlock/i);
      }

      const uniqueRes = makeMockResponse();
      errorHandler(
        {
          code: 'P2010',
          meta: { code: '23505', message: 'duplicate key value violates unique constraint "idx_secret"' },
          message: 'Raw query failed',
        },
        {} as any,
        uniqueRes,
        vi.fn()
      );
      expect(uniqueRes.statusCode).toBe(409);
      expect(uniqueRes.body.error.code).toBe('UNIQUE_CONSTRAINT_VIOLATION');
      expect(uniqueRes.body.error.message).not.toContain('idx_secret');

      // Unrelated 500 error MUST remain 500 (not converted to 409)
      const genericRes = makeMockResponse();
      errorHandler(new Error('Unexpected upstream failure'), {} as any, genericRes, vi.fn());
      expect(genericRes.statusCode).toBe(500);
      expect(genericRes.body.error.code).toBe('INTERNAL_ERROR');
    });

    it('sanitizes unrecognized Prisma and SQL errors (P2003, P2025, unmapped P2010, PrismaClientValidationError, raw SQLSTATE/SQL) in HTTP 500 responses while preserving explicit application 4xx responses (post-audit Fix 4)', () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const unrecognizedDbErrors: unknown[] = [
        {
          name: 'PrismaClientKnownRequestError',
          code: 'P2003',
          clientVersion: '5.22.0',
          message: 'Foreign key constraint failed on the field: `AccountLedger_groupId_fkey`',
        },
        {
          name: 'PrismaClientKnownRequestError',
          code: 'P2025',
          clientVersion: '5.22.0',
          message: 'An operation failed because it depends on one or more records that were required but not found. Table "PaymentVoucher".',
        },
        {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          meta: { code: '42P01', message: 'relation "SecretInternalTable" does not exist' },
          message: 'Raw query failed. Code: `42P01`. Message: `relation "SecretInternalTable" does not exist`',
        },
        {
          name: 'PrismaClientKnownRequestError',
          code: 'P2010',
          message: 'Raw query failed while executing SELECT * FROM "User" WHERE passwordHash IS NOT NULL',
        },
        Object.assign(
          new Error(
            'Invalid `prisma.accountLedger.create()` invocation:\nArgument `groupId` is missing.'
          ),
          { name: 'PrismaClientValidationError', clientVersion: '5.22.0' }
        ),
        {
          name: 'PrismaClientUnknownRequestError',
          clientVersion: '5.22.0',
          message: 'ConnectorError(PostgresError { code: "25P02", message: "current transaction is aborted" })',
        },
        {
          code: '23503',
          message: 'insert or update on table "Employee" violates foreign key constraint "Employee_ledgerId_fkey"',
        },
        new Error('ERROR: relation "AccountLedger" does not exist at character 15'),
      ];

      for (const dbErr of unrecognizedDbErrors) {
        const res = makeMockResponse();
        errorHandler(dbErr, {} as any, res, vi.fn());
        expect(res.statusCode).toBe(500);
        expect(res.body.error.code).toBe('INTERNAL_ERROR');
        expect(res.body.error.message).toBe(
          'An unexpected database error occurred. Please try again later.'
        );
        expect(res.body.error.message).not.toMatch(
          /P2003|P2025|P2010|42P01|23503|25P02|PrismaClient|AccountLedger|PaymentVoucher|SecretInternalTable|SELECT|fkey/i
        );
      }
      expect(consoleErrorSpy).toHaveBeenCalledTimes(unrecognizedDbErrors.length);

      // Intentional explicitly mapped application 4xx errors MUST be preserved untouched
      const app4xxCases = [
        { statusCode: 400, code: 'INVALID_RECEIVABLE_LEDGER', message: 'Receivable ledger is inactive.' },
        { statusCode: 409, code: 'EMPLOYEE_ALREADY_HAS_LEDGER', message: 'Employee already has a linked ledger.' },
        { statusCode: 404, code: 'EMPLOYEE_NOT_FOUND', message: 'Employee not found.' },
      ];
      for (const appErr of app4xxCases) {
        const res = makeMockResponse();
        errorHandler(
          Object.assign(new Error(appErr.message), {
            statusCode: appErr.statusCode,
            code: appErr.code,
          }),
          {} as any,
          res,
          vi.fn()
        );
        expect(res.statusCode).toBe(appErr.statusCode);
        expect(res.body.error.code).toBe(appErr.code);
        expect(res.body.error.message).toBe(appErr.message);
      }
    });
  });

  // ============================================================================
  // NEW-9: JournalService.reverseJournal RECEIPT_ID: idempotency guard
  // ============================================================================
  describe('NEW-9: JournalService.reverseJournal blocks direct reversal of RECEIPT_ID: and RECEIPT: keys', () => {
    it.each(['RECEIPT_ID:rcpt-12345', 'RECEIPT:rcpt-legacy-99'])(
      'blocks direct manual reversal when idempotencyKey starts with "%s"',
      async (idempotencyKey) => {
        const txMock: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: JOURNAL_ID }]),
          journalEntry: {
            findUnique: vi.fn().mockResolvedValue({
              id: JOURNAL_ID,
              companyId: COMPANY_A,
              voucherNumber: 'JV-2026-0050',
              status: 'POSTED',
              reversalOfId: null,
              idempotencyKey,
              reference: 'RCPT-2026-0001',
              lines: [],
            }),
          },
          paymentVoucher: { findFirst: vi.fn().mockResolvedValue(null) },
          expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
          invoice: { findFirst: vi.fn().mockResolvedValue(null) },
          customerReceipt: { findFirst: vi.fn().mockResolvedValue(null) },
          payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        };
        vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

        await expect(
          JournalService.reverseJournal(adminActor, JOURNAL_ID, 'Manual reversal attempt')
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN',
          message: expect.stringMatching(/Customer Receipt/i),
        });
      }
    );

    it('preserves blocking direct reversal of an existing reversal journal (reversalOfId)', async () => {
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: JOURNAL_ID }]),
        journalEntry: {
          findUnique: vi.fn().mockResolvedValue({
            id: JOURNAL_ID,
            companyId: COMPANY_A,
            voucherNumber: 'JV-2026-0051',
            status: 'POSTED',
            reversalOfId: 'orig-journal-01',
            idempotencyKey: 'REV:orig-journal-01',
            reference: 'Reversal',
            lines: [],
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        JournalService.reverseJournal(adminActor, JOURNAL_ID, 'Double reversal attempt')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED',
      });
    });
  });

  // ============================================================================
  // NEW-10 & RE-AUDIT-5: EmployeeService.linkEmployeeLedger atomicity, locking & controller
  // ============================================================================
  describe('NEW-10 & RE-AUDIT-5: EmployeeService.linkEmployeeLedger single-tx atomicity, FOR UPDATE lock, deterministic group & controller', () => {
    const baseEmployee = {
      id: EMPLOYEE_ID,
      companyId: COMPANY_A,
      employeeCode: 'EMP-100',
      fullName: 'Jordan Engineer',
      ledgerId: null,
    };

    it('deterministically selects Employee/Payroll LIABILITY group (ignoring Tax/Loan groups), creates ledger & logs audit atomically inside one transaction', async () => {
      const sqlCalls: string[] = [];
      const createdLedger = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        code: 'EMP-EMP-100',
        name: 'Jordan Engineer (EMP-100)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };

      const txMock: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlCalls.push(strings.join('?'));
          return [{ id: LEDGER_LIABILITY }];
        }),
        employee: {
          findUnique: vi.fn().mockResolvedValue(baseEmployee),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'grp-tax', companyId: COMPANY_A, code: '2010', name: 'Tax Liabilities', rootType: 'LIABILITY' },
            { id: 'grp-loan', companyId: COMPANY_A, code: '2050', name: 'Bank Loans', rootType: 'LIABILITY' },
            { id: 'grp-liab-emp', companyId: COMPANY_A, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null) // duplicate pre-check
            .mockResolvedValueOnce(createdLedger), // post-lock authoritative re-read
          create: vi.fn().mockResolvedValue(createdLedger),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
      vi.spyOn(EmployeeService, 'getEmployeeById').mockResolvedValue({
        id: EMPLOYEE_ID,
        ledgerId: LEDGER_LIABILITY,
      } as any);

      await EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { createLedger: true });

      expect(txMock.accountLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            groupId: 'grp-liab-emp',
            paymentClassification: 'EMPLOYEE_PAYABLE',
          }),
        })
      );
      expect(sqlCalls.some((s) => s.includes('"AccountLedger"') && s.includes('FOR UPDATE'))).toBe(true);
      expect(txMock.accountLedger.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            isActive: true,
            OR: [{ employeeId: null }, { employeeId: EMPLOYEE_ID }],
          }),
        })
      );
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EMPLOYEE_LEDGER_LINK',
          entityId: EMPLOYEE_ID,
        }),
        txMock
      );
    });

    it('fails closed with 400 MISSING_LIABILITY_GROUP when only Tax/Loan LIABILITY groups exist and no explicit groupId is provided (RE-AUDIT-5D)', async () => {
      const txMock: any = {
        $queryRaw: vi.fn(),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'grp-tax', companyId: COMPANY_A, code: '2010', name: 'Tax Payables', rootType: 'LIABILITY' },
            { id: 'grp-loan', companyId: COMPANY_A, code: '2050', name: 'Long-Term Loans', rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: { create: vi.fn() },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { createLedger: true })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'MISSING_LIABILITY_GROUP',
      });
      expect(txMock.accountLedger.create).not.toHaveBeenCalled();
    });

    it('rejects explicit non-LIABILITY groupId when createLedger is true', async () => {
      const txMock: any = {
        $queryRaw: vi.fn(),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        accountGroup: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'grp-payroll-exp',
            companyId: COMPANY_A,
            name: 'Payroll Expenses',
            rootType: 'EXPENSE',
          }),
        },
        accountLedger: { create: vi.fn() },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          createLedger: true,
          groupId: 'grp-payroll-exp',
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_EMPLOYEE_LEDGER_GROUP',
      });
    });

    it('rejects explicit ledgerId with non-LIABILITY rootType or incompatible SUPPLIER_PAYABLE classification under AccountLedger FOR UPDATE lock', async () => {
      const sqlCalls: string[] = [];
      const txExpenseMock: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlCalls.push(strings.join('?'));
          return [{ id: LEDGER_EXPENSE_VALID }];
        }),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_EXPENSE_VALID,
            companyId: COMPANY_A,
            name: 'Payroll Expense',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            group: { rootType: 'EXPENSE' },
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txExpenseMock));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_EXPENSE_VALID,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_EMPLOYEE_LEDGER_ROOT_TYPE',
      });
      expect(sqlCalls.some((s) => s.includes('"AccountLedger"') && s.includes('FOR UPDATE'))).toBe(true);

      const txSupplierMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Trade Payables',
            isActive: true,
            employeeId: null,
            paymentClassification: 'SUPPLIER_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txSupplierMock));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_EMPLOYEE_LEDGER_CLASSIFICATION',
      });
    });

    it('rejects concurrent cross-employee ledger claim with 409 without overwriting existing employee link (RE-AUDIT-5B)', async () => {
      const txAlreadyClaimed: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Shared Employee Ledger',
            isActive: true,
            employeeId: EMPLOYEE_OTHER_ID,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txAlreadyClaimed));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_ALREADY_LINKED',
      });
      expect(txAlreadyClaimed.accountLedger.updateMany).not.toHaveBeenCalled();

      // Also verify conditional updateMany count === 0 fails closed with 409 EMPLOYEE_LEDGER_LINK_CONFLICT
      const txZeroCount: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        employee: {
          findUnique: vi.fn().mockResolvedValue(baseEmployee),
          updateMany: vi.fn(),
        },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Unclaimed Employee Ledger',
            isActive: true,
            employeeId: null,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txZeroCount));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_LINK_CONFLICT',
      });
      expect(txZeroCount.employee.updateMany).not.toHaveBeenCalled();
    });

    it('recovers from concurrent P2002 during createLedger inside transaction and revalidates under lock (RE-AUDIT-5C)', async () => {
      const p2002: any = new Error('Unique constraint failed');
      p2002.code = 'P2002';

      const recoveredLedger = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        code: 'EMP-EMP-100',
        name: 'Jordan Engineer (EMP-100)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };

      const executedSavepointSql: string[] = [];
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          executedSavepointSql.push(sql);
          return 0;
        }),
        employee: {
          findUnique: vi.fn().mockResolvedValue(baseEmployee),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'grp-liab-emp', companyId: COMPANY_A, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null) // initial duplicate check
            .mockResolvedValueOnce(recoveredLedger) // P2002 recovery lookup
            .mockResolvedValueOnce(recoveredLedger), // post-lock authoritative re-read
          create: vi.fn().mockRejectedValueOnce(p2002),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));
      vi.spyOn(EmployeeService, 'getEmployeeById').mockResolvedValue({
        id: EMPLOYEE_ID,
        ledgerId: LEDGER_LIABILITY,
      } as any);

      const result = await EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
        createLedger: true,
      });
      expect(result.ledgerId).toBe(LEDGER_LIABILITY);
      expect(txMock.accountLedger.updateMany).toHaveBeenCalledTimes(1);
      expect(executedSavepointSql).toEqual([
        'SAVEPOINT sp_employee_ledger_create',
        'ROLLBACK TO SAVEPOINT sp_employee_ledger_create',
        'RELEASE SAVEPOINT sp_employee_ledger_create',
      ]);
    });

    it('EmployeeController.linkLedger preserves structured 4xx error codes and delegates unexpected/Prisma errors to next(err) (RE-AUDIT-5E)', async () => {
      const domainErr: any = new Error('No Employee/Payroll LIABILITY group found.');
      domainErr.statusCode = 400;
      domainErr.code = 'MISSING_LIABILITY_GROUP';
      vi.spyOn(EmployeeService, 'linkEmployeeLedger').mockRejectedValueOnce(domainErr);

      const res400 = makeMockResponse();
      const next400 = vi.fn();
      await EmployeeController.linkLedger(
        { user: adminActor, params: { id: EMPLOYEE_ID }, body: { createLedger: true }, headers: {} } as any,
        res400,
        next400
      );
      expect(res400.statusCode).toBe(400);
      expect(res400.body.error.code).toBe('MISSING_LIABILITY_GROUP');
      expect(next400).not.toHaveBeenCalled();

      const prismaErr: any = new Error('Unique constraint failed on AccountLedger');
      prismaErr.code = 'P2002';
      vi.spyOn(EmployeeService, 'linkEmployeeLedger').mockRejectedValueOnce(prismaErr);

      const res500 = makeMockResponse();
      const next500 = vi.fn();
      await EmployeeController.linkLedger(
        { user: adminActor, params: { id: EMPLOYEE_ID }, body: { createLedger: true }, headers: {} } as any,
        res500,
        next500
      );
      expect(next500).toHaveBeenCalledWith(prismaErr);
      expect(res500.body).toBeNull();
    });

    it('rejects re-linking an already-linked employee (L1 -> L2 or createLedger: true) deterministically with 409 EMPLOYEE_ALREADY_HAS_LEDGER without unlinking L1 (post-audit Fix 1)', async () => {
      const existingLedgerId = LEDGER_LIABILITY;
      const newLedgerId = '33333333-3333-4333-8333-333333333388';
      const alreadyLinkedEmployee = {
        ...baseEmployee,
        ledgerId: existingLedgerId,
      };

      const txRelinkMock: any = {
        $queryRaw: vi.fn(),
        employee: {
          findUnique: vi.fn().mockResolvedValue(alreadyLinkedEmployee),
          updateMany: vi.fn(),
        },
        accountLedger: {
          findFirst: vi.fn(),
          create: vi.fn(),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txRelinkMock));

      // Attempt to link L2 while already linked to L1
      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { ledgerId: newLedgerId })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_ALREADY_HAS_LEDGER',
      });

      // Attempt createLedger: true while already linked to L1
      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { createLedger: true })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_ALREADY_HAS_LEDGER',
      });

      expect(txRelinkMock.accountLedger.create).not.toHaveBeenCalled();
      expect(txRelinkMock.accountLedger.updateMany).not.toHaveBeenCalled();
      expect(txRelinkMock.employee.updateMany).not.toHaveBeenCalled();
    });

    it('blocks linking PAYROLL_PAYABLE_LEDGER_ID, shared control payable ledgers, and ledgers referenced by other employees claims/payslips (post-audit Fix 1)', async () => {
      // 1. Configured PAYROLL_PAYABLE_LEDGER_ID
      const txPayrollSettingMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_PAYROLL_PAYABLE }]),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        companySetting: {
          findUnique: vi.fn().mockResolvedValue({ value: LEDGER_PAYROLL_PAYABLE }),
        },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_PAYROLL_PAYABLE,
            companyId: COMPANY_A,
            name: 'Company Net Payroll Clearing',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb(txPayrollSettingMock)
      );

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_PAYROLL_PAYABLE,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'SHARED_CONTROL_LEDGER_NOT_ALLOWED',
      });
      expect(txPayrollSettingMock.accountLedger.updateMany).not.toHaveBeenCalled();

      // 2. Shared control payable ledger names (Employee Reimbursements Payable & Accounts Payable)
      for (const sharedName of ['Employee Reimbursements Payable', 'Accounts Payable', 'Salaries Payable']) {
        const txSharedNameMock: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
          employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
          companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
          accountLedger: {
            findFirst: vi.fn().mockResolvedValue({
              id: LEDGER_LIABILITY,
              companyId: COMPANY_A,
              name: sharedName,
              isActive: true,
              employeeId: null,
              paymentClassification: null,
              group: { rootType: 'LIABILITY' },
            }),
            updateMany: vi.fn(),
          },
        };
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
          cb(txSharedNameMock)
        );

        await expect(
          EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
            ledgerId: LEDGER_LIABILITY,
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'SHARED_CONTROL_LEDGER_NOT_ALLOWED',
        });
        expect(txSharedNameMock.accountLedger.updateMany).not.toHaveBeenCalled();
      }

      // 3. Ledger referenced by another employee's open Expense Claim
      const txOtherClaimMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        expenseClaim: {
          findFirst: vi.fn().mockResolvedValue({ id: CLAIM_ID, claimNumber: 'EXP-2026-0099' }),
        },
        payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Unclaimed Employee Ledger',
            isActive: true,
            employeeId: null,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb(txOtherClaimMock)
      );

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_SHARED_WITH_OTHER_EMPLOYEES',
      });
      expect(txOtherClaimMock.accountLedger.updateMany).not.toHaveBeenCalled();

      // 4. Ledger referenced by another employee's Payslip
      const txOtherPayslipMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        employee: { findUnique: vi.fn().mockResolvedValue(baseEmployee) },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
        payslip: { findFirst: vi.fn().mockResolvedValue({ id: 'ps-other-emp-1' }) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Unclaimed Employee Ledger',
            isActive: true,
            employeeId: null,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb(txOtherPayslipMock)
      );

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, {
          ledgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_SHARED_WITH_OTHER_EMPLOYEES',
      });
      expect(txOtherPayslipMock.accountLedger.updateMany).not.toHaveBeenCalled();
    });

    it('populates currency from the company actual base currency via tx when auto-creating an employee ledger (post-audit Fix 1)', async () => {
      const createdLedger = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        code: 'EMP-EMP-100',
        name: 'Jordan Engineer (EMP-100)',
        currency: 'INR',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };

      const executedSavepointSql: string[] = [];
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          executedSavepointSql.push(sql);
          return 0;
        }),
        company: { findUnique: vi.fn().mockResolvedValue({ currency: 'INR' }) },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
        payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        employee: {
          findUnique: vi.fn().mockResolvedValue(baseEmployee),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'grp-liab-emp', companyId: COMPANY_A, code: '2100', name: 'Employees & Payroll', rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(createdLedger),
          create: vi.fn().mockResolvedValue(createdLedger),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };

      const baseCurrencySpy = vi
        .spyOn(CompanyService, 'getBaseCurrency')
        .mockResolvedValueOnce('INR');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));
      vi.spyOn(EmployeeService, 'getEmployeeById').mockResolvedValue({
        id: EMPLOYEE_ID,
        ledgerId: LEDGER_LIABILITY,
      } as any);

      await EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { createLedger: true });

      expect(baseCurrencySpy).toHaveBeenCalledWith(COMPANY_A, txMock);
      expect(txMock.accountLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            currency: 'INR',
            paymentClassification: 'EMPLOYEE_PAYABLE',
            employeeId: EMPLOYEE_ID,
          }),
        })
      );
      expect(executedSavepointSql).toEqual([
        'SAVEPOINT sp_employee_ledger_create',
        'RELEASE SAVEPOINT sp_employee_ledger_create',
      ]);
    });
  });

  // ============================================================================
  // AUDIT-1 through AUDIT-8: Consolidated Independent Audit Remediation Tests
  // ============================================================================
  describe('AUDIT-1 through AUDIT-8: Discriminated savepoint union, COA employee guards, controller delegation, payroll regex, ABA snapshot safety & auto-payable isolation', () => {
    it('AUDIT-1: SavepointOutcome<T> narrows cleanly on ok:true and ok:false while preserving SAVEPOINT / ROLLBACK TO SAVEPOINT / RELEASE SAVEPOINT semantics', async () => {
      const successSql: string[] = [];
      const txSuccess: any = {
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          successSql.push(sql);
          return 0;
        }),
      };
      const okOutcome: SavepointOutcome<{ id: string }> = await executeInPgSavepoint(
        txSuccess,
        'sp_audit1_ok',
        async () => ({ id: LEDGER_LIABILITY })
      );
      if (okOutcome.ok) {
        expect(okOutcome.value.id).toBe(LEDGER_LIABILITY);
        expect(okOutcome.rolledBack).toBe(false);
      } else {
        throw new Error('Expected okOutcome.ok to be true');
      }
      expect(successSql).toEqual(['SAVEPOINT sp_audit1_ok', 'RELEASE SAVEPOINT sp_audit1_ok']);

      const rollbackSql: string[] = [];
      const txRollback: any = {
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          rollbackSql.push(sql);
          return 0;
        }),
      };
      const p2002: any = new Error('Unique violation');
      p2002.code = 'P2002';
      const errOutcome: SavepointOutcome<{ id: string }> = await executeInPgSavepoint(
        txRollback,
        'sp_audit1_err',
        async () => {
          throw p2002;
        }
      );
      if (!errOutcome.ok) {
        expect(errOutcome.error).toBe(p2002);
        expect(errOutcome.rolledBack).toBe(true);
      } else {
        throw new Error('Expected errOutcome.ok to be false');
      }
      expect(rollbackSql).toEqual([
        'SAVEPOINT sp_audit1_err',
        'ROLLBACK TO SAVEPOINT sp_audit1_err',
        'RELEASE SAVEPOINT sp_audit1_err',
      ]);
    });

    it('AUDIT-2: CoaService.createLedger rejects caller-supplied employeeId (400 DIRECT_EMPLOYEE_LEDGER_LINK_FORBIDDEN)', async () => {
      vi.spyOn(prisma.accountGroup, 'findUnique').mockResolvedValueOnce({
        id: 'grp-liab-1',
        companyId: COMPANY_A,
        code: '2100',
        name: 'Employees & Payroll',
        rootType: 'LIABILITY',
      } as any);
      const createSpy = vi.spyOn(prisma.accountLedger, 'create');

      await expect(
        CoaService.createLedger(adminActor, {
          name: 'Direct Employee Subledger Attempt',
          groupId: 'grp-liab-1',
          employeeId: EMPLOYEE_ID,
        } as any)
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'DIRECT_EMPLOYEE_LEDGER_LINK_FORBIDDEN',
      });
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('AUDIT-2: CoaService.updateLedger blocks moving an employee-linked ledger out of LIABILITY (both AccountLedger.employeeId and Employee.ledgerId) under FOR UPDATE', async () => {
      const expenseGroup = {
        id: 'grp-exp-1',
        companyId: COMPANY_A,
        code: '5100',
        name: 'Operating Expenses',
        rootType: 'EXPENSE',
      };

      // Case A: AccountLedger.employeeId is populated (even when paymentClassification is cleared to null)
      const sqlCallsA: string[] = [];
      const txMockA: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlCallsA.push(strings.join('?'));
          return [{ id: LEDGER_LIABILITY }];
        }),
        accountLedger: {
          findUnique: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: 'EMP-100',
            name: 'Jordan Engineer (EMP-100)',
            groupId: 'grp-liab-1',
            openingBalanceType: 'CREDIT',
            paymentClassification: 'EMPLOYEE_PAYABLE',
            employeeId: EMPLOYEE_ID,
            group: { id: 'grp-liab-1', name: 'Employees & Payroll', rootType: 'LIABILITY' },
          }),
          update: vi.fn(),
        },
        accountGroup: { findUnique: vi.fn().mockResolvedValue(expenseGroup) },
        journalLine: { count: vi.fn().mockResolvedValue(0) },
        companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
        customer: { findFirst: vi.fn().mockResolvedValue(null) },
        employee: {
          findFirst: vi.fn().mockResolvedValue({
            id: EMPLOYEE_ID,
            fullName: 'Jordan Engineer',
            employeeCode: 'EMP-100',
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMockA));

      await expect(
        CoaService.updateLedger(adminActor, LEDGER_LIABILITY, {
          groupId: expenseGroup.id,
          paymentClassification: null,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_ROOT_TYPE_LOCKED',
      });
      expect(sqlCallsA.some((s) => s.includes('"AccountLedger"') && s.includes('FOR UPDATE'))).toBe(
        true
      );
      expect(txMockA.accountLedger.update).not.toHaveBeenCalled();

      // Case B: AccountLedger.employeeId is null, but Employee.ledgerId references this ledger in same company
      const txMockB: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        accountLedger: {
          findUnique: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: 'EMP-200',
            name: 'Legacy Linked Employee Ledger',
            groupId: 'grp-liab-1',
            openingBalanceType: 'CREDIT',
            paymentClassification: null,
            employeeId: null,
            group: { id: 'grp-liab-1', name: 'Employees & Payroll', rootType: 'LIABILITY' },
          }),
          update: vi.fn(),
        },
        accountGroup: { findUnique: vi.fn().mockResolvedValue(expenseGroup) },
        journalLine: { count: vi.fn().mockResolvedValue(0) },
        companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
        customer: { findFirst: vi.fn().mockResolvedValue(null) },
        employee: {
          findFirst: vi.fn().mockResolvedValue({
            id: EMPLOYEE_OTHER_ID,
            fullName: 'Sam Legacy',
            employeeCode: 'EMP-200',
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMockB));

      await expect(
        CoaService.updateLedger(adminActor, LEDGER_LIABILITY, {
          groupId: expenseGroup.id,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_ROOT_TYPE_LOCKED',
      });
      expect(txMockB.employee.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyId: COMPANY_A }),
        })
      );
      expect(txMockB.accountLedger.update).not.toHaveBeenCalled();
    });

    it('AUDIT-3: EmployeeController (15 handlers) and CustomerController (4 handlers) delegate Prisma/DB errors to next(err) and preserve 4xx responses', async () => {
      const prismaMalformedUuidErr: any = new Error(
        'Inconsistent column data: Error creating UUID, invalid length: SELECT * FROM "Employee"'
      );
      prismaMalformedUuidErr.code = 'P2023';

      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getPermittedMonthlyLeaveAllowances').mockResolvedValue([4, 5, 6]);

      const employeeInvocations: Array<{
        name: string;
        stub: () => void;
        call: (res: any, next: any) => Promise<void>;
      }> = [
        {
          name: 'list',
          stub: () => vi.spyOn(EmployeeService, 'listEmployees').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.list({ user: adminActor, query: {} } as any, res, next),
        },
        {
          name: 'getBiometricOptions',
          stub: () => vi.spyOn(BiometricMappingService, 'getEnrollmentOptionsForCompany').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.getBiometricOptions({ user: adminActor } as any, res, next),
        },
        {
          name: 'getById',
          stub: () => vi.spyOn(EmployeeService, 'getEmployeeById').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.getById({ user: adminActor, params: { id: 'not-a-uuid' } } as any, res, next),
        },
        {
          name: 'getSelf',
          stub: () => vi.spyOn(EmployeeService, 'getEmployeeForSelf').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.getSelf({ user: adminActor } as any, res, next),
        },
        {
          name: 'create',
          stub: () => vi.spyOn(EmployeeService, 'createEmployee').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) =>
            EmployeeController.create(
              {
                user: adminActor,
                body: {
                  employeeCode: 'EMP-999',
                  fullName: 'Test User',
                  dateOfJoining: '2026-01-15',
                  employmentType: 'FULL_TIME',
                  monthlyLeaveAllowance: 4,
                },
                headers: {},
              } as any,
              res,
              next
            ),
        },
        {
          name: 'update',
          stub: () => vi.spyOn(EmployeeService, 'updateEmployee').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) =>
            EmployeeController.update(
              { user: adminActor, params: { id: 'not-a-uuid' }, body: { fullName: 'Updated' }, headers: {} } as any,
              res,
              next
            ),
        },
        {
          name: 'activate',
          stub: () => vi.spyOn(EmployeeService, 'activateEmployee').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.activate({ user: adminActor, params: { id: 'not-a-uuid' }, headers: {} } as any, res, next),
        },
        {
          name: 'updateBiometricMappings',
          stub: () => vi.spyOn(EmployeeService, 'updateEmployeeBiometricMappings').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.updateBiometricMappings({ user: adminActor, params: { id: 'not-a-uuid' }, body: [], headers: {} } as any, res, next),
        },
        {
          name: 'deactivate',
          stub: () => vi.spyOn(EmployeeService, 'deactivateEmployee').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.deactivate({ user: adminActor, params: { id: 'not-a-uuid' }, headers: {} } as any, res, next),
        },
        {
          name: 'createLogin',
          stub: () => vi.spyOn(EmployeeService, 'createEmployeeLogin').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.createLogin({ user: adminActor, params: { id: 'not-a-uuid' }, body: {}, headers: {} } as any, res, next),
        },
        {
          name: 'toggleLogin',
          stub: () => vi.spyOn(EmployeeService, 'toggleEmployeeLoginStatus').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.toggleLogin({ user: adminActor, params: { id: 'not-a-uuid' }, body: { isActive: true }, headers: {} } as any, res, next),
        },
        {
          name: 'listSalaries',
          stub: () => vi.spyOn(EmployeeService, 'listSalaryRevisions').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.listSalaries({ user: adminActor, params: { id: 'not-a-uuid' } } as any, res, next),
        },
        {
          name: 'createSalaryRevision',
          stub: () => vi.spyOn(EmployeeService, 'createSalaryRevision').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.createSalaryRevision({ user: adminActor, params: { id: 'not-a-uuid' }, body: {}, headers: {} } as any, res, next),
        },
        {
          name: 'listWorkPolicies',
          stub: () => vi.spyOn(EmployeeService, 'listWorkPolicyRevisions').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => EmployeeController.listWorkPolicies({ user: adminActor, params: { id: 'not-a-uuid' } } as any, res, next),
        },
        {
          name: 'createWorkPolicyRevision',
          stub: () => vi.spyOn(EmployeeService, 'createWorkPolicyRevision').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) =>
            EmployeeController.createWorkPolicyRevision(
              {
                user: adminActor,
                params: { id: 'not-a-uuid' },
                body: { effectiveFrom: '2026-02-01', dailyWorkingHours: 8, monthlyLeaveAllowance: 4 },
                headers: {},
              } as any,
              res,
              next
            ),
        },
      ];

      for (const item of employeeInvocations) {
        item.stub();
        const res = makeMockResponse();
        const next = vi.fn();
        await item.call(res, next);
        expect(next, `EmployeeController.${item.name} must call next(err)`).toHaveBeenCalledWith(
          prismaMalformedUuidErr
        );
        expect(res.body).toBeNull();
      }

      // CustomerController: list, getById, checkDuplicates, delete must delegate non-4xx errors to next(err)
      const customerInvocations: Array<{
        name: string;
        stub: () => void;
        call: (res: any, next: any) => Promise<void>;
      }> = [
        {
          name: 'list',
          stub: () => vi.spyOn(CustomerService, 'listCustomers').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => CustomerController.list({ user: adminActor, query: {} } as any, res, next),
        },
        {
          name: 'getById',
          stub: () => vi.spyOn(CustomerService, 'getCustomerById').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => CustomerController.getById({ user: adminActor, params: { id: 'not-a-uuid' } } as any, res, next),
        },
        {
          name: 'checkDuplicates',
          stub: () => vi.spyOn(CustomerService, 'checkDuplicates').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => CustomerController.checkDuplicates({ user: adminActor, body: { name: 'Acme' } } as any, res, next),
        },
        {
          name: 'delete',
          stub: () => vi.spyOn(CustomerService, 'deleteCustomer').mockRejectedValueOnce(prismaMalformedUuidErr),
          call: (res, next) => CustomerController.delete({ user: adminActor, params: { id: 'not-a-uuid' }, headers: {} } as any, res, next),
        },
      ];

      for (const item of customerInvocations) {
        item.stub();
        const res = makeMockResponse();
        const next = vi.fn();
        await item.call(res, next);
        expect(next, `CustomerController.${item.name} must call next(err)`).toHaveBeenCalledWith(
          prismaMalformedUuidErr
        );
        expect(res.body).toBeNull();
      }

      // Legitimate application 4xx errors remain handled directly without calling next(err)
      const notFoundErr: any = new Error('Customer not found.');
      notFoundErr.statusCode = 404;
      vi.spyOn(CustomerService, 'getCustomerById').mockRejectedValueOnce(notFoundErr);
      const res404 = makeMockResponse();
      const next404 = vi.fn();
      await CustomerController.getById(
        { user: adminActor, params: { id: CUSTOMER_ID } } as any,
        res404,
        next404
      );
      expect(res404.statusCode).toBe(404);
      expect(res404.body.error.code).toBe('CUSTOMER_NOT_FOUND');
      expect(next404).not.toHaveBeenCalled();

      // No-next 500 fallback sanitizes raw DB errors
      vi.spyOn(CustomerService, 'deleteCustomer').mockRejectedValueOnce(prismaMalformedUuidErr);
      const resNoNext = makeMockResponse();
      await CustomerController.delete(
        { user: adminActor, params: { id: CUSTOMER_ID }, headers: {} } as any,
        resNoNext
      );
      expect(resNoNext.statusCode).toBe(500);
      expect(resNoNext.body.error.code).toBe('INTERNAL_ERROR');
      expect(resNoNext.body.error.message).toBe('Internal server error.');
    });

    it('AUDIT-4: allows legitimate vendor operating expenses with workforce/org-unit qualifiers while keeping workforce/salary ledgers protected', () => {
      const auditLegitimateVendorNames = [
        'Staff Payroll Processing Fees',
        'Employee Payroll Software Subscription',
        'Contractor Payroll Processing Fees',
        'Payroll Outsourcing Fees - Group',
        'Payroll Software Subscription - Engineering Department',
        'Executive Salary Survey Expense',
        'Compensation Survey Fees - Salaries',
      ];
      for (const name of auditLegitimateVendorNames) {
        expect(isPayrollVendorServiceExpenseName(name), `"${name}" should be vendor expense`).toBe(
          true
        );
        expect(
          matchesPayrollExpenseAutoDiscoveryName(name),
          `"${name}" should not be payroll auto-discovery`
        ).toBe(false);
      }

      const adversarialProtectedNames = [
        'Payroll Processing Fees - Staff Salaries',
        'Payroll Processing - Staff',
        'Staff Payroll Support',
        'Engineering Payroll Compliance',
        'Staff Payroll Software Engineers',
        'Payroll Support Compensation',
        'Staff Salaries (Payroll Support)',
        'Processing Services for Payroll Staff',
      ];
      for (const name of adversarialProtectedNames) {
        expect(isPayrollVendorServiceExpenseName(name), `"${name}" must stay protected`).toBe(
          false
        );
        expect(
          matchesPayrollExpenseAutoDiscoveryName(name),
          `"${name}" must match payroll protection`
        ).toBe(true);
      }
    });

    it('AUDIT-5: PayrollService.postPeriod rejects stale ABA snapshots (409 PAYROLL_SNAPSHOT_STALE) and rebuilds journal lines from locked in-tx payslips', async () => {
      const preTxPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 1,
        name: 'Jan 2026',
        endDate: new Date('2026-01-31T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        processedAt: new Date('2026-02-01T09:00:00.000Z'),
        accountsApprovedAt: new Date('2026-02-01T10:00:00.000Z'),
        accountsApprovedByUserId: 'user-accounts-99',
        payslips: [
          {
            id: 'ps-v1',
            grossSalary: new Decimal('5000.00'),
            deductions: new Decimal('0.00'),
            netSalary: new Decimal('5000.00'),
            employee: { id: EMPLOYEE_ID, fullName: 'Jordan Engineer', employeeCode: 'EMP-100', ledgerId: null },
          },
        ],
      };

      const reprocessedInTxPeriod = {
        ...preTxPeriod,
        processedAt: new Date('2026-02-01T11:00:00.000Z'),
        accountsApprovedAt: new Date('2026-02-01T11:30:00.000Z'),
        payslips: [
          {
            id: 'ps-v2',
            grossSalary: new Decimal('6200.00'),
            deductions: new Decimal('200.00'),
            netSalary: new Decimal('6000.00'),
            employee: { id: EMPLOYEE_ID, fullName: 'Jordan Engineer', employeeCode: 'EMP-100', ledgerId: null },
          },
        ],
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce(preTxPeriod as any);
      vi.spyOn(PayrollService, 'assertMonthEndedForPayroll').mockResolvedValue({
        companyTimezone: 'UTC',
        asOfDate: '2026-02-02',
      } as any);
      vi.spyOn(PayrollService, 'resolveAccountMappings').mockResolvedValue({
        expenseLedgerId: LEDGER_EXPENSE_VALID,
        payableLedgerId: LEDGER_PAYROLL_PAYABLE,
      });

      const txStaleMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue(reprocessedInTxPeriod),
          update: vi.fn(),
        },
        payslip: { updateMany: vi.fn() },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txStaleMock));
      const journalSpy = vi.spyOn(JournalService, 'createJournal');

      await expect(PayrollService.postPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_SNAPSHOT_STALE',
      });
      expect(journalSpy).not.toHaveBeenCalled();
      expect(txStaleMock.payslip.updateMany).not.toHaveBeenCalled();
    });

    it('AUDIT-5: ExpenseClaimService.reviewAsAccounts locks ExpenseClaim FOR UPDATE first and rejects stale ABA snapshots (409 EXPENSE_CLAIM_SNAPSHOT_STALE)', async () => {
      const preTxClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0500',
        employeeId: EMPLOYEE_ID,
        title: 'Hotel Stay',
        originalExpenseDate: new Date('2026-06-10T00:00:00.000Z'),
        status: 'MANAGER_APPROVED',
        managerApprovedById: 'user-manager-99',
        managerApprovedAt: new Date('2026-06-11T09:00:00.000Z'),
        updatedAt: new Date('2026-06-11T09:00:00.000Z'),
        employee: { id: EMPLOYEE_ID, fullName: 'Evan Employee', userId: 'user-emp-99', ledgerId: LEDGER_LIABILITY },
        lines: [
          {
            id: 'line-v1',
            category: 'TRAVEL',
            description: 'Hotel v1',
            amount: new Decimal('100.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };

      const modifiedInTxClaim = {
        ...preTxClaim,
        managerApprovedAt: new Date('2026-06-11T10:30:00.000Z'),
        updatedAt: new Date('2026-06-11T10:30:00.000Z'),
        lines: [
          {
            id: 'line-v2',
            category: 'TRAVEL',
            description: 'Hotel v2 edited',
            amount: new Decimal('350.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };

      const payableRow = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        name: 'Evan Employee (EMP-001)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };
      const expenseRow = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        name: 'Travel & Lodging Expense',
        isActive: true,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preTxClaim as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
        id: 'fp-2026-06',
        companyId: COMPANY_A,
        periodName: 'Jun 2026',
        status: 'OPEN',
        isLocked: false,
      } as any);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return expenseRow;
      }) as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return null;
      }) as any);

      const lockSql: string[] = [];
      const txMock: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          lockSql.push(strings.join('?'));
          return [{ id: CLAIM_ID }];
        }),
        expenseClaim: {
          findUnique: vi.fn().mockResolvedValue(modifiedInTxClaim),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));
      const journalSpy = vi.spyOn(JournalService, 'createJournal');

      await expect(
        ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, {
          decision: 'APPROVE',
          payableLedgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EXPENSE_CLAIM_SNAPSHOT_STALE',
      });
      expect(lockSql[0]).toContain('"ExpenseClaim"');
      expect(lockSql[0]).toContain('FOR UPDATE');
      expect(journalSpy).not.toHaveBeenCalled();
      expect(txMock.expenseClaim.updateMany).not.toHaveBeenCalled();
    });

    it('AUDIT-6A: PayrollService.resolveAccountMappings deterministically selects company-level Payroll Payable and excludes Employees, Reimbursements, Advances, Taxes, Loans, supplier AP, and employee subledgers', async () => {
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      const findManySpy = vi
        .spyOn(prisma.accountLedger, 'findMany')
        .mockResolvedValueOnce([
          {
            id: '33333333-3333-4333-8333-333333333351',
            companyId: COMPANY_A,
            code: '2001',
            name: 'Employees',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333352',
            companyId: COMPANY_A,
            code: '2002',
            name: 'Employee Reimbursements Payable',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333353',
            companyId: COMPANY_A,
            code: '2003',
            name: 'Employee Advances Liability',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333354',
            companyId: COMPANY_A,
            code: '2004',
            name: 'Employee Tax Withholding Payable',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333355',
            companyId: COMPANY_A,
            code: '2005',
            name: 'Salaries Payable - Legacy Employee Subledger',
            isActive: true,
            employeeId: null,
            employee: { id: EMPLOYEE_ID, companyId: COMPANY_A },
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333356',
            companyId: COMPANY_A,
            code: '2006',
            name: 'Salaries Payable - Supplier Classified',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: 'SUPPLIER_PAYABLE',
            group: { rootType: 'LIABILITY' },
          },
          {
            id: '33333333-3333-4333-8333-333333333357',
            companyId: COMPANY_A,
            code: '2007',
            name: 'Payroll Payable',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
          {
            id: LEDGER_PAYROLL_PAYABLE,
            companyId: COMPANY_A,
            code: '2010',
            name: 'Salaries Payable',
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: 'LIABILITY' },
          },
        ] as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_EXPENSE_VALID) {
          return {
            id: LEDGER_EXPENSE_VALID,
            companyId: COMPANY_A,
            name: 'Salaries & Wages Expense',
            isActive: true,
            paymentClassification: null,
            group: { rootType: 'EXPENSE' },
          };
        }
        return {
          id: LEDGER_PAYROLL_PAYABLE,
          companyId: COMPANY_A,
          name: 'Salaries Payable',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        };
      }) as any);
      vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0);

      const resolved = await (PayrollService as any).resolveAccountMappings(COMPANY_A, {
        payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
      });

      expect(resolved.payableLedgerId).toBe(LEDGER_PAYROLL_PAYABLE);
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            isActive: true,
            employeeId: null,
            group: { rootType: 'LIABILITY' },
          }),
          orderBy: [{ code: 'asc' }, { name: 'asc' }],
        })
      );

      // Fail closed with 400 when only generic "Employees" or non-payroll liabilities exist
      findManySpy.mockResolvedValueOnce([
        {
          id: '33333333-3333-4333-8333-333333333358',
          companyId: COMPANY_A,
          code: '2001',
          name: 'Employees',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        },
        {
          id: '33333333-3333-4333-8333-333333333359',
          companyId: COMPANY_A,
          code: '2002',
          name: 'Employee Loans Payable',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        },
      ] as any);

      await expect(
        (PayrollService as any).resolveAccountMappings(COMPANY_A, {
          payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Payroll Payable ledger (LIABILITY)'),
      });
    });

    it('AUDIT-7: PayrollController.postPeriod validates deductionsLedgerId UUID and sanitizes no-next 500 fallback', async () => {
      const postSpy = vi.spyOn(PayrollService, 'postPeriod');
      const resBadUuid = makeMockResponse();
      const nextBadUuid = vi.fn();

      await PayrollController.postPeriod(
        {
          user: adminActor,
          params: { id: PERIOD_ID },
          body: { deductionsLedgerId: 'not-a-valid-uuid' },
        } as any,
        resBadUuid,
        nextBadUuid
      );

      expect(resBadUuid.statusCode).toBe(400);
      expect(resBadUuid.body.error.code).toBe('INVALID_IDENTIFIER');
      expect(resBadUuid.body.error.message).toContain('deductionsLedgerId');
      expect(postSpy).not.toHaveBeenCalled();

      // No-next fallback must sanitize unexpected DB errors to INTERNAL_ERROR
      const rawDbErr: any = new Error('ERROR: relation "SecretPayrollTable" does not exist');
      rawDbErr.code = '42P01';
      vi.spyOn(PayrollService, 'listPeriods').mockRejectedValueOnce(rawDbErr);
      const resNoNext = makeMockResponse();

      await PayrollController.listPeriods({ user: adminActor, query: {} } as any, resNoNext);

      expect(resNoNext.statusCode).toBe(500);
      expect(resNoNext.body.error.code).toBe('INTERNAL_ERROR');
      expect(resNoNext.body.error.message).toBe('Internal server error.');
      expect(resNoNext.body.error.message).not.toContain('SecretPayrollTable');
    });

    it('AUDIT-1A & AUDIT-1B: RELEASE SAVEPOINT failure does not claim rolledBack:true or call ROLLBACK, and tx without $executeRawUnsafe never queries aborted tx after P2002', async () => {
      // AUDIT-1B: work() succeeds, RELEASE SAVEPOINT throws
      const releaseErr = new Error('connection terminated during RELEASE SAVEPOINT');
      const sqlCalls: string[] = [];
      const txReleaseFail: any = {
        $executeRawUnsafe: vi.fn().mockImplementation(async (sql: string) => {
          sqlCalls.push(sql);
          if (sql.startsWith('RELEASE SAVEPOINT')) {
            throw releaseErr;
          }
          return 0;
        }),
      };

      const releaseOutcome = await executeInPgSavepoint(
        txReleaseFail,
        'sp_audit1b_release_fail',
        async () => ({ created: true })
      );

      expect(releaseOutcome.ok).toBe(false);
      if (!releaseOutcome.ok) {
        expect(releaseOutcome.error).toBe(releaseErr);
        expect(releaseOutcome.rolledBack).toBe(false);
      }
      expect(sqlCalls).toEqual([
        'SAVEPOINT sp_audit1b_release_fail',
        'RELEASE SAVEPOINT sp_audit1b_release_fail',
      ]);

      // AUDIT-1A: ExpenseClaimService.getOrCreateDefaultLedgers with txClient !== prisma lacking $executeRawUnsafe
      const p2002: any = new Error('Unique constraint failed');
      p2002.code = 'P2002';
      const txFindFirstSpy = vi.fn().mockResolvedValue(null);
      const txNoSavepoint: any = {
        company: { findUnique: vi.fn().mockResolvedValue({ currency: 'USD' }) },
        companySetting: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: { findMany: vi.fn().mockResolvedValue([]) },
        accountGroup: {
          findMany: vi.fn().mockResolvedValue([
            { id: 'grp-liab', companyId: COMPANY_A, code: '2100', name: 'Current Liabilities', rootType: 'LIABILITY' },
          ]),
        },
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: txFindFirstSpy,
          create: vi.fn().mockRejectedValueOnce(p2002),
        },
      };

      await expect(
        ExpenseClaimService.getOrCreateDefaultLedgers(
          COMPANY_A,
          adminActor,
          { needPayable: true, needExpense: false },
          txNoSavepoint
        )
      ).rejects.toBe(p2002);

      // Only the pre-create inactive-name check ran (1 call); ZERO post-P2002 recovery query on aborted tx!
      expect(txFindFirstSpy).toHaveBeenCalledTimes(1);
    });

    it('AUDIT-2A & AUDIT-2B: CoaService blocks reclassifying and deactivating employee-linked ledgers (both AccountLedger.employeeId and legacy Employee.ledgerId)', async () => {
      const liabGroup = { id: 'grp-liab-1', companyId: COMPANY_A, name: 'Employees & Payroll', rootType: 'LIABILITY' };

      // AUDIT-2A: Reject SUPPLIER_PAYABLE, PURCHASE_PAYABLE, OTHER_PAYABLE, and clearing EMPLOYEE_PAYABLE to null
      for (const badClassification of ['SUPPLIER_PAYABLE', 'PURCHASE_PAYABLE', 'OTHER_PAYABLE', null] as const) {
        const txReclass: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
          accountLedger: {
            findUnique: vi.fn().mockResolvedValue({
              id: LEDGER_LIABILITY,
              companyId: COMPANY_A,
              code: 'EMP-100',
              name: 'Jordan Engineer (EMP-100)',
              groupId: liabGroup.id,
              openingBalanceType: 'CREDIT',
              paymentClassification: 'EMPLOYEE_PAYABLE',
              employeeId: EMPLOYEE_ID,
              group: liabGroup,
            }),
            update: vi.fn(),
          },
          journalLine: { count: vi.fn().mockResolvedValue(0) },
          companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
          customer: { findFirst: vi.fn().mockResolvedValue(null) },
          employee: { findFirst: vi.fn().mockResolvedValue({ id: EMPLOYEE_ID, fullName: 'Jordan', employeeCode: 'EMP-100' }) },
        };
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txReclass));

        await expect(
          CoaService.updateLedger(adminActor, LEDGER_LIABILITY, {
            paymentClassification: badClassification,
          })
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'EMPLOYEE_LEDGER_CLASSIFICATION_LOCKED',
        });
        expect(txReclass.accountLedger.update).not.toHaveBeenCalled();
      }

      // AUDIT-2A: Legacy split-brain row (employeeId: null, Employee.ledgerId set) still allows metadata-only rename when paymentClassification is omitted
      const txRenameLegacy: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_LIABILITY }]),
        accountLedger: {
          findUnique: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: 'EMP-200',
            name: 'Legacy Employee Ledger',
            groupId: liabGroup.id,
            openingBalanceType: 'CREDIT',
            paymentClassification: null,
            employeeId: null,
            group: liabGroup,
          }),
          findFirst: vi.fn().mockResolvedValue(null),
          update: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            code: 'EMP-200',
            name: 'Legacy Employee Ledger Renamed',
            groupId: liabGroup.id,
            openingBalance: new Decimal(0),
            openingBalanceType: 'CREDIT',
            paymentClassification: null,
            currency: 'USD',
            isActive: true,
            createdAt: new Date('2026-01-01T00:00:00Z'),
            group: liabGroup,
            _count: { journalLines: 0 },
          }),
        },
        journalLine: { count: vi.fn().mockResolvedValue(0) },
        companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
        customer: { findFirst: vi.fn().mockResolvedValue(null) },
        employee: { findFirst: vi.fn().mockResolvedValue({ id: EMPLOYEE_OTHER_ID, fullName: 'Sam', employeeCode: 'EMP-200' }) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txRenameLegacy));
      await CoaService.updateLedger(adminActor, LEDGER_LIABILITY, {
        name: 'Legacy Employee Ledger Renamed',
      });
      expect(txRenameLegacy.accountLedger.update).toHaveBeenCalledTimes(1);

      // AUDIT-2B: CoaService.toggleLedgerStatus blocks deactivating ledger linked to an ACTIVE employee under FOR UPDATE
      const sqlToggle: string[] = [];
      const txToggleBlocked: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          sqlToggle.push(strings.join('?'));
          return [{ id: LEDGER_LIABILITY }];
        }),
        accountLedger: {
          findUnique: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Jordan Engineer (EMP-100)',
            isActive: true,
            employeeId: null,
          }),
          update: vi.fn(),
        },
        companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
        customer: { findFirst: vi.fn().mockResolvedValue(null) },
        paymentVoucher: {
          count: vi.fn().mockResolvedValue(0),
        },
        employee: {
          findFirst: vi.fn().mockResolvedValue({
            id: EMPLOYEE_ID,
            fullName: 'Jordan Engineer',
            employeeCode: 'EMP-100',
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txToggleBlocked));

      await expect(
        CoaService.toggleLedgerStatus(adminActor, LEDGER_LIABILITY, false)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_IN_USE',
      });
      expect(sqlToggle.some((s) => s.includes('"AccountLedger"') && s.includes('FOR UPDATE'))).toBe(true);
      expect(txToggleBlocked.employee.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            status: 'ACTIVE',
          }),
        })
      );
      expect(txToggleBlocked.accountLedger.update).not.toHaveBeenCalled();
    });

    it('AUDIT-2: EmployeeService.linkEmployeeLedger enforces Employee -> AccountLedger lock order, rejects legacy Employee.ledgerId split-brain, and maps P2002/retryable errors safely', async () => {
      const lockOrderSql: string[] = [];
      const txSplitBrain: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          lockOrderSql.push(strings.join('?'));
          return [{ id: EMPLOYEE_ID }];
        }),
        employee: {
          findUnique: vi.fn().mockResolvedValue({
            id: EMPLOYEE_ID,
            companyId: COMPANY_A,
            employeeCode: 'EMP-100',
            fullName: 'Jordan Engineer',
            ledgerId: null,
          }),
          findFirst: vi.fn().mockResolvedValue({
            id: EMPLOYEE_OTHER_ID,
            employeeCode: 'EMP-200',
            fullName: 'Sam Legacy',
          }),
          updateMany: vi.fn(),
        },
        companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
        expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
        payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        accountLedger: {
          findFirst: vi.fn().mockResolvedValue({
            id: LEDGER_LIABILITY,
            companyId: COMPANY_A,
            name: 'Unmarked Legacy Subledger',
            isActive: true,
            employeeId: null,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            group: { rootType: 'LIABILITY' },
          }),
          updateMany: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txSplitBrain));

      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { ledgerId: LEDGER_LIABILITY })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_ALREADY_LINKED',
      });
      expect(lockOrderSql[0]).toContain('"Employee"');
      expect(lockOrderSql[0]).toContain('FOR UPDATE');
      expect(lockOrderSql[1]).toContain('"AccountLedger"');
      expect(lockOrderSql[1]).toContain('FOR UPDATE');
      expect(txSplitBrain.accountLedger.updateMany).not.toHaveBeenCalled();

      // Target-specific P2002 mapping in outer catch without swallowing unrelated DB errors
      const p2002Ledger: any = new Error('Unique constraint failed');
      p2002Ledger.code = 'P2002';
      p2002Ledger.meta = { target: ['ledgerId'] };
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(p2002Ledger);
      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { ledgerId: LEDGER_LIABILITY })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EMPLOYEE_LEDGER_ALREADY_LINKED',
      });

      const unrelatedDbErr: any = new Error('relation "AccountLedger" does not exist');
      unrelatedDbErr.code = '42P01';
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(unrelatedDbErr);
      await expect(
        EmployeeService.linkEmployeeLedger(adminActor, EMPLOYEE_ID, { ledgerId: LEDGER_LIABILITY })
      ).rejects.toBe(unrelatedDbErr);
    });

    it('AUDIT-4A & AUDIT-4B: protects compound survey/compensation/payroll tails and bare outsourced/external/third-party payroll/salaries while keeping commercial vendor services allowed', () => {
      const mustStayProtected = [
        'Compensation Survey Fees - Staff Salaries',
        'Payroll Processing Fees - Employee Compensation',
        'Payroll Fees - Staff Payroll',
        'Outsourced Salaries',
        'Outsourced Wages',
        'External Payroll',
        'Third-Party Payroll',
      ];
      for (const name of mustStayProtected) {
        expect(isPayrollVendorServiceExpenseName(name), `"${name}" must stay protected`).toBe(false);
        expect(
          matchesPayrollExpenseAutoDiscoveryName(name),
          `"${name}" must match payroll auto-discovery`
        ).toBe(true);
      }

      const mustStayAllowed = [
        'Compensation Survey Fees - Salaries',
        'Outsourced Payroll Services',
        'Third-Party Payroll Processing',
        'External Payroll Software Subscription',
        'Outsourced Salary Administration Fees',
      ];
      for (const name of mustStayAllowed) {
        expect(isPayrollVendorServiceExpenseName(name), `"${name}" should be vendor service`).toBe(true);
        expect(
          matchesPayrollExpenseAutoDiscoveryName(name),
          `"${name}" should not be payroll auto-discovery`
        ).toBe(false);
      }
    });

    it('AUDIT-5A, AUDIT-5D & AUDIT-8: PayrollService.postPeriod enforces null-aware ABA checks, CompanySetting mapping drift detection, canonical lock order, and locked in-tx journal rebuild', async () => {
      // 1. AUDIT-5A: null -> non-null processedAt transition triggers 409 PAYROLL_SNAPSHOT_STALE
      const preTxNullProcessed = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 1,
        name: 'Jan 2026',
        endDate: new Date('2026-01-31T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        processedAt: null,
        accountsApprovedAt: new Date('2026-02-01T10:00:00.000Z'),
        accountsApprovedByUserId: 'user-accounts-99',
        payslips: [
          {
            id: 'ps-1',
            grossSalary: new Decimal('5000.00'),
            deductions: new Decimal('0.00'),
            netSalary: new Decimal('5000.00'),
            employee: { id: EMPLOYEE_ID, fullName: 'Jordan', employeeCode: 'EMP-100', ledgerId: null },
          },
        ],
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce(preTxNullProcessed as any);
      vi.spyOn(PayrollService, 'assertMonthEndedForPayroll').mockResolvedValue({
        companyTimezone: 'UTC',
        asOfDate: '2026-02-02',
      } as any);
      vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValueOnce({
        expenseLedgerId: LEDGER_EXPENSE_VALID,
        payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        settingSnapshot: {
          expenseLedgerId: LEDGER_EXPENSE_VALID,
          payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        },
      });
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue({
              ...preTxNullProcessed,
              processedAt: new Date('2026-02-01T11:00:00.000Z'),
            }),
          },
        })
      );

      await expect(PayrollService.postPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_SNAPSHOT_STALE',
      });

      // 2. AUDIT-5D: Concurrent CompanySetting PAYROLL_EXPENSE_LEDGER_ID change triggers 409 PAYROLL_MAPPING_CHANGED
      const freshPeriod = {
        ...preTxNullProcessed,
        processedAt: new Date('2026-02-01T09:00:00.000Z'),
      };
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce(freshPeriod as any);
      vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValueOnce({
        expenseLedgerId: LEDGER_EXPENSE_VALID,
        payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        settingSnapshot: {
          expenseLedgerId: LEDGER_EXPENSE_VALID,
          payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        },
      });
      const journalSpy = vi.spyOn(JournalService, 'createJournal');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
          payrollPeriod: { findUnique: vi.fn().mockResolvedValue(freshPeriod) },
          companySetting: {
            findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
              if (where?.companyId_key?.key === 'PAYROLL_EXPENSE_LEDGER_ID') {
                return { value: '33333333-3333-4333-8333-333333333399' };
              }
              return { value: LEDGER_PAYROLL_PAYABLE };
            }),
          },
        })
      );

      await expect(PayrollService.postPeriod(adminActor, PERIOD_ID)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_MAPPING_CHANGED',
      });
      expect(journalSpy).not.toHaveBeenCalled();

      // 3. AUDIT-8 Positive Path: PayrollPeriod -> sorted AccountLedger FOR UPDATE and locked in-tx rebuild
      const empSubledgerId = LEDGER_LIABILITY; // ...303 < ...307 < ...308
      const lockedInTxPeriod = {
        ...freshPeriod,
        payslips: [
          {
            id: 'ps-locked',
            grossSalary: new Decimal('8000.00'),
            deductions: new Decimal('500.00'),
            netSalary: new Decimal('7500.00'),
            employee: {
              id: EMPLOYEE_ID,
              fullName: 'Jordan',
              employeeCode: 'EMP-100',
              ledgerId: empSubledgerId,
            },
          },
        ],
      };

      const lockTrace: Array<{ sql: string; id: string }> = [];
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(freshPeriod as any)
        .mockResolvedValueOnce({ ...lockedInTxPeriod, status: 'POSTED' } as any);
      vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValueOnce({
        expenseLedgerId: LEDGER_EXPENSE_VALID,
        payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        settingSnapshot: {
          expenseLedgerId: LEDGER_EXPENSE_VALID,
          payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        },
      });
      vi.spyOn(PayrollService, 'getPeriodById').mockResolvedValueOnce({
        id: PERIOD_ID,
        status: 'POSTED',
      } as any);
      journalSpy.mockResolvedValueOnce({ id: JOURNAL_ID, voucherNumber: 'JV-2026-0888' } as any);

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...vals: any[]) => {
            lockTrace.push({ sql: strings.join('?'), id: String(vals[0] || '') });
            return [{ id: vals[0] }];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue(lockedInTxPeriod),
            update: vi.fn().mockResolvedValue({ ...lockedInTxPeriod, status: 'POSTED' }),
          },
          companySetting: {
            findUnique: vi.fn().mockImplementation(async ({ where }: any) => ({
              value:
                where?.companyId_key?.key === 'PAYROLL_EXPENSE_LEDGER_ID'
                  ? LEDGER_EXPENSE_VALID
                  : LEDGER_PAYROLL_PAYABLE,
            })),
          },
          accountLedger: {
            findMany: vi.fn().mockResolvedValue([
              {
                id: LEDGER_EXPENSE_VALID,
                companyId: COMPANY_A,
                name: 'Salaries & Wages Expense',
                isActive: true,
                paymentClassification: null,
                employeeId: null,
                employee: null,
                group: { rootType: 'EXPENSE' },
              },
              {
                id: LEDGER_PAYROLL_PAYABLE,
                companyId: COMPANY_A,
                name: 'Salaries Payable',
                isActive: true,
                paymentClassification: null,
                employeeId: null,
                employee: null,
                group: { rootType: 'LIABILITY' },
              },
              {
                id: empSubledgerId,
                companyId: COMPANY_A,
                name: 'Jordan (EMP-100)',
                isActive: true,
                paymentClassification: 'EMPLOYEE_PAYABLE',
                employeeId: EMPLOYEE_ID,
                employee: { id: EMPLOYEE_ID, companyId: COMPANY_A },
                group: { rootType: 'LIABILITY' },
              },
            ]),
          },
          paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
          payslip: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        })
      );

      await PayrollService.postPeriod(adminActor, PERIOD_ID);

      expect(lockTrace[0].sql).toContain('"PayrollPeriod"');
      expect(lockTrace[0].id).toBe(PERIOD_ID);
      const lockedLedgerOrder = lockTrace.slice(1).map((x) => x.id);
      expect(lockedLedgerOrder).toEqual(
        [empSubledgerId, LEDGER_EXPENSE_VALID, LEDGER_PAYROLL_PAYABLE].sort()
      );
      expect(journalSpy).toHaveBeenCalledWith(
        adminActor,
        expect.objectContaining({
          lines: [
            expect.objectContaining({ ledgerId: LEDGER_EXPENSE_VALID, debit: '8000', credit: '0' }),
            expect.objectContaining({ ledgerId: empSubledgerId, debit: '0', credit: '7500' }),
            expect.objectContaining({ ledgerId: LEDGER_EXPENSE_VALID, debit: '0', credit: '500' }),
          ],
        }),
        undefined,
        expect.anything(),
        expect.objectContaining({ source: 'PAYROLL', allowPayrollExpenseDebit: true })
      );
    });

    it('AUDIT-5A, AUDIT-5B, AUDIT-5C & AUDIT-8: ExpenseClaimService hardens REJECT/RETURN ABA+SoD+retry, recordPayment canonical lock order & in-tx re-read, and APPROVE locked-tx rebuild', async () => {
      // 1. AUDIT-5B: REJECT detects null -> non-null ABA snapshot drift under ExpenseClaim FOR UPDATE
      const preClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0700',
        employeeId: EMPLOYEE_ID,
        title: 'Airfare',
        originalExpenseDate: new Date('2026-06-10T00:00:00.000Z'),
        status: 'MANAGER_APPROVED',
        managerApprovedById: 'user-manager-99',
        managerApprovedAt: null,
        updatedAt: new Date('2026-06-11T09:00:00.000Z'),
        employee: { id: EMPLOYEE_ID, fullName: 'Evan Employee', userId: 'user-emp-99' },
        lines: [
          {
            id: 'line-1',
            category: 'TRAVEL',
            description: 'Flight',
            amount: new Decimal('250.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preClaim as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: CLAIM_ID }]),
          expenseClaim: {
            findUnique: vi.fn().mockResolvedValue({
              ...preClaim,
              managerApprovedAt: new Date('2026-06-11T09:15:00.000Z'),
            }),
            updateMany: vi.fn(),
          },
        })
      );

      await expect(
        ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, {
          decision: 'REJECT',
          reason: 'Receipt missing',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'EXPENSE_CLAIM_SNAPSHOT_STALE',
      });

      // 2. AUDIT-5B: RETURN retries transient P2034 cleanly via runWithPgTransactionRetry
      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preClaim as any);
      vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValueOnce({
        id: CLAIM_ID,
        status: 'DRAFT',
      } as any);
      let returnAttempts = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        returnAttempts += 1;
        if (returnAttempts === 1) {
          const retryErr: any = new Error('Write conflict');
          retryErr.code = 'P2034';
          throw retryErr;
        }
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: CLAIM_ID }]),
          expenseClaim: {
            findUnique: vi.fn().mockResolvedValue(preClaim),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
          expenseClaimEvent: { create: vi.fn().mockResolvedValue({}) },
        });
      });
      await ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, {
        decision: 'RETURN',
        reason: 'Attach invoice',
      });
      expect(returnAttempts).toBe(2);

      // 3. AUDIT-5C: recordPayment locks ExpenseClaim -> sorted AccountLedger -> CompanyBankAccount and uses locked in-tx claim
      const preApprovedClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0701',
        employeeId: EMPLOYEE_ID,
        status: 'ACCOUNTS_APPROVED',
        totalAmount: new Decimal('150.00'),
        payableLedgerId: LEDGER_LIABILITY,
        employee: { id: EMPLOYEE_ID, fullName: 'Evan Employee', userId: 'user-emp-99' },
      };
      const lockedApprovedClaim = {
        ...preApprovedClaim,
        totalAmount: new Decimal('175.00'),
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preApprovedClaim as any);
      vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
        id: 'fp-2026-06',
        companyId: COMPANY_A,
        periodName: 'Jun 2026',
        status: 'OPEN',
        isLocked: false,
      } as any);
      vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValueOnce({
        id: CLAIM_ID,
        status: 'PAID',
      } as any);
      const journalSpy = vi
        .spyOn(JournalService, 'createJournal')
        .mockResolvedValueOnce({ id: JOURNAL_ID, voucherNumber: 'JV-2026-PAY1' } as any);

      const payLockTrace: Array<{ sql: string; id: string }> = [];
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...vals: any[]) => {
            payLockTrace.push({ sql: strings.join('?'), id: String(vals[0] || '') });
            return [{ id: vals[0] }];
          }),
          expenseClaim: {
            findUnique: vi.fn().mockResolvedValue(lockedApprovedClaim),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            update: vi.fn().mockResolvedValue({}),
          },
          fiscalPeriod: {
            findFirst: vi.fn().mockResolvedValue({
              id: 'fp-2026-06',
              companyId: COMPANY_A,
              periodName: 'Jun 2026',
              status: 'OPEN',
              isLocked: false,
            }),
          },
          companyBankAccount: {
            findFirst: vi.fn().mockResolvedValue({
              id: BANK_ACC_ID,
              companyId: COMPANY_A,
              bankName: 'Operating Bank',
              isActive: true,
              ledgerId: LEDGER_BANK,
              ledger: {
                id: LEDGER_BANK,
                companyId: COMPANY_A,
                name: 'Operating Bank GL',
                isActive: true,
                group: { rootType: 'ASSET' },
              },
            }),
          },
          accountLedger: {
            findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
              if (where?.id === LEDGER_LIABILITY) {
                return {
                  id: LEDGER_LIABILITY,
                  companyId: COMPANY_A,
                  name: 'Employee Reimbursements Payable',
                  isActive: true,
                  openingBalance: '0.0000',
                  openingBalanceType: 'CREDIT',
                  group: { rootType: 'LIABILITY' },
                };
              }
              return {
                id: LEDGER_BANK,
                companyId: COMPANY_A,
                name: 'Operating Bank GL',
                isActive: true,
                paymentClassification: null,
                group: { rootType: 'ASSET' },
              };
            }),
          },
          journalLine: {
            aggregate: vi.fn().mockResolvedValue({
              _sum: { debit: '0.0000', credit: '500.0000' },
            }),
          },
          expenseClaimEvent: { create: vi.fn().mockResolvedValue({}) },
        })
      );

      await ExpenseClaimService.recordPayment(approverActor, CLAIM_ID, {
        paymentMethod: 'BANK_TRANSFER',
        bankAccountId: BANK_ACC_ID,
        paymentDate: '2026-06-15',
      });

      // Strict canonical lock order: ExpenseClaim -> AccountLedger (sorted) -> CompanyBankAccount
      expect(payLockTrace[0].sql).toContain('"ExpenseClaim"');
      expect(payLockTrace[1].sql).toContain('"AccountLedger"');
      expect(payLockTrace[2].sql).toContain('"AccountLedger"');
      expect([payLockTrace[1].id, payLockTrace[2].id]).toEqual(
        [LEDGER_LIABILITY, LEDGER_BANK].sort()
      );
      expect(payLockTrace[3].sql).toContain('"CompanyBankAccount"');
      expect(payLockTrace[3].id).toBe(BANK_ACC_ID);

      // Journal uses locked in-tx claim amount (175.0000, not stale 150.0000)
      expect(journalSpy).toHaveBeenCalledWith(
        approverActor,
        expect.objectContaining({
          lines: [
            expect.objectContaining({ ledgerId: LEDGER_LIABILITY, debit: '175.0000', credit: '0.0000' }),
            expect.objectContaining({ ledgerId: LEDGER_BANK, debit: '0.0000', credit: '175.0000' }),
          ],
        }),
        undefined,
        expect.anything(),
        expect.objectContaining({ source: 'EXPENSE_CLAIM', allowPayrollExpenseDebit: false })
      );

      // 4. AUDIT-5C: Concurrent duplicate payment (locked status === PAID) rejected with 409 without posting
      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preApprovedClaim as any);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: CLAIM_ID }]),
          expenseClaim: {
            findUnique: vi.fn().mockResolvedValue({ ...preApprovedClaim, status: 'PAID' }),
          },
        })
      );
      await expect(
        ExpenseClaimService.recordPayment(approverActor, CLAIM_ID, {
          paymentMethod: 'BANK_TRANSFER',
          bankAccountId: BANK_ACC_ID,
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(journalSpy).toHaveBeenCalledTimes(1);
    });

    it('AUDIT-6B & AUDIT-6C: PayrollService rejects employee subledgers & classified ledgers as company Payroll Payable and enforces EXPENSE/LIABILITY rootType + isolation on Deductions ledger', async () => {
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0);

      const validExpLedger = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        name: 'Salaries & Wages Expense',
        isActive: true,
        paymentClassification: null,
        group: { rootType: 'EXPENSE' },
      };
      const validPayLedger = {
        id: LEDGER_PAYROLL_PAYABLE,
        companyId: COMPANY_A,
        name: 'Salaries Payable',
        isActive: true,
        employeeId: null,
        employee: null,
        paymentClassification: null,
        group: { rootType: 'LIABILITY' },
      };

      // AUDIT-6B: Reject employee subledger override as company Payroll Payable
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_EXPENSE_VALID) return validExpLedger;
        return {
          id: LEDGER_LIABILITY,
          companyId: COMPANY_A,
          name: 'Jordan Engineer (EMP-100)',
          isActive: true,
          employeeId: EMPLOYEE_ID,
          employee: { id: EMPLOYEE_ID, companyId: COMPANY_A },
          paymentClassification: 'EMPLOYEE_PAYABLE',
          group: { rootType: 'LIABILITY' },
        };
      }) as any);

      await expect(
        (PayrollService as any).resolveAccountMappings(COMPANY_A, {
          payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
          payrollPayableLedgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_PAYABLE_EMPLOYEE_SUBLEDGER_FORBIDDEN',
      });

      // AUDIT-6B: Reject SUPPLIER_PAYABLE classified ledger as company Payroll Payable
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_EXPENSE_VALID) return validExpLedger;
        return {
          id: LEDGER_LIABILITY,
          companyId: COMPANY_A,
          name: 'Supplier Control Payable',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: 'SUPPLIER_PAYABLE',
          group: { rootType: 'LIABILITY' },
        };
      }) as any);

      await expect(
        (PayrollService as any).resolveAccountMappings(COMPANY_A, {
          payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
          payrollPayableLedgerId: LEDGER_LIABILITY,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_PAYABLE_CLASSIFICATION_CONFLICT',
      });

      // AUDIT-6C: Reject ASSET, INCOME, EQUITY deductions ledgers
      const deductionsId = '33333333-3333-4333-8333-333333333377';
      for (const badRoot of ['ASSET', 'INCOME', 'EQUITY'] as const) {
        vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
          if (args?.where?.id === LEDGER_EXPENSE_VALID) return validExpLedger;
          if (args?.where?.id === LEDGER_PAYROLL_PAYABLE) return validPayLedger;
          return {
            id: deductionsId,
            companyId: COMPANY_A,
            name: `Invalid ${badRoot} Ledger`,
            isActive: true,
            employeeId: null,
            employee: null,
            paymentClassification: null,
            group: { rootType: badRoot },
          };
        }) as any);

        await expect(
          (PayrollService as any).resolveAccountMappings(COMPANY_A, {
            payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
            payrollPayableLedgerId: LEDGER_PAYROLL_PAYABLE,
            deductionsLedgerId: deductionsId,
          })
        ).rejects.toMatchObject({
          statusCode: 400,
          code: 'INVALID_PAYROLL_DEDUCTIONS_LEDGER',
        });
      }

      // AUDIT-6C: Reject classified EXPENSE or SUPPLIER_PAYABLE LIABILITY deductions ledger, allow valid LIABILITY deductions ledger
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_EXPENSE_VALID) return validExpLedger;
        if (args?.where?.id === LEDGER_PAYROLL_PAYABLE) return validPayLedger;
        return {
          id: deductionsId,
          companyId: COMPANY_A,
          name: 'Operating Expense Classified',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: 'OPERATING_EXPENSE',
          group: { rootType: 'EXPENSE' },
        };
      }) as any);

      await expect(
        (PayrollService as any).resolveAccountMappings(COMPANY_A, {
          payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
          payrollPayableLedgerId: LEDGER_PAYROLL_PAYABLE,
          deductionsLedgerId: deductionsId,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'PAYROLL_DEDUCTIONS_CLASSIFICATION_CONFLICT',
      });

      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_EXPENSE_VALID) return validExpLedger;
        if (args?.where?.id === LEDGER_PAYROLL_PAYABLE) return validPayLedger;
        return {
          id: deductionsId,
          companyId: COMPANY_A,
          name: 'Payroll Deductions Liability',
          isActive: true,
          employeeId: null,
          employee: null,
          paymentClassification: null,
          group: { rootType: 'LIABILITY' },
        };
      }) as any);

      const okResolved = await (PayrollService as any).resolveAccountMappings(COMPANY_A, {
        payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
        payrollPayableLedgerId: LEDGER_PAYROLL_PAYABLE,
        deductionsLedgerId: deductionsId,
      });
      expect(okResolved.deductionsLedgerId).toBe(deductionsId);
    });

    it('AUDIT-8: ExpenseClaimService.reviewAsAccounts APPROVE enforces ExpenseClaim -> sorted AccountLedger lock order and rebuilds journal from locked in-tx lines; PayrollService.postPeriod rejects mutated deductions ledger under lock', async () => {
      // 1. Positive APPROVE path: locked in-tx lines drive journal & canonical lock order
      const preClaim = {
        id: CLAIM_ID,
        companyId: COMPANY_A,
        claimNumber: 'EXP-2026-0800',
        employeeId: EMPLOYEE_ID,
        title: 'Conference Travel',
        originalExpenseDate: new Date('2026-06-12T00:00:00.000Z'),
        status: 'MANAGER_APPROVED',
        managerApprovedById: 'user-manager-99',
        managerApprovedAt: new Date('2026-06-13T09:00:00.000Z'),
        updatedAt: new Date('2026-06-13T09:00:00.000Z'),
        employee: { id: EMPLOYEE_ID, fullName: 'Evan Employee', userId: 'user-emp-99', ledgerId: LEDGER_LIABILITY },
        lines: [
          {
            id: 'line-pre',
            category: 'TRAVEL',
            description: 'Pre-tx Hotel',
            amount: new Decimal('100.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };
      const lockedClaim = {
        ...preClaim,
        lines: [
          {
            id: 'line-locked-1',
            category: 'TRAVEL',
            description: 'Locked Hotel Stay',
            amount: new Decimal('220.00'),
            expenseLedgerId: LEDGER_EXPENSE_VALID,
          },
        ],
      };
      const payableRow = {
        id: LEDGER_LIABILITY,
        companyId: COMPANY_A,
        name: 'Evan Employee (EMP-001)',
        isActive: true,
        employeeId: EMPLOYEE_ID,
        paymentClassification: 'EMPLOYEE_PAYABLE',
        group: { rootType: 'LIABILITY' },
      };
      const expenseRow = {
        id: LEDGER_EXPENSE_VALID,
        companyId: COMPANY_A,
        name: 'Travel & Lodging Expense',
        isActive: true,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.expenseClaim, 'findUnique').mockResolvedValueOnce(preClaim as any);
      vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.journalLine, 'findFirst').mockResolvedValue(null);
      vi.spyOn(prisma.fiscalPeriod, 'findFirst').mockResolvedValue({
        id: 'fp-2026-06',
        companyId: COMPANY_A,
        periodName: 'Jun 2026',
        status: 'OPEN',
        isLocked: false,
      } as any);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return expenseRow;
      }) as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async (args: any) => {
        if (args?.where?.id === LEDGER_LIABILITY) return payableRow;
        return null;
      }) as any);
      vi.spyOn(ExpenseClaimService, 'getClaimById').mockResolvedValueOnce({
        id: CLAIM_ID,
        status: 'CREDITED_TO_LEDGER',
      } as any);
      const approveJournalSpy = vi
        .spyOn(JournalService, 'createJournal')
        .mockResolvedValueOnce({ id: JOURNAL_ID, voucherNumber: 'JV-2026-0800' } as any);

      const approveLockTrace: Array<{ sql: string; id: string }> = [];
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...vals: any[]) => {
            approveLockTrace.push({ sql: strings.join('?'), id: String(vals[0] || '') });
            return [{ id: vals[0] }];
          }),
          expenseClaim: {
            findUnique: vi.fn().mockResolvedValue(lockedClaim),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            update: vi.fn().mockResolvedValue({}),
          },
          fiscalPeriod: {
            findFirst: vi.fn().mockResolvedValue({
              id: 'fp-2026-06',
              companyId: COMPANY_A,
              periodName: 'Jun 2026',
              status: 'OPEN',
              isLocked: false,
            }),
          },
          accountLedger: {
            findFirst: vi.fn().mockImplementation(async ({ where }: any) => {
              if (where?.id === LEDGER_LIABILITY) return payableRow;
              return expenseRow;
            }),
            findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
              if (where?.id === LEDGER_LIABILITY) return payableRow;
              return null;
            }),
          },
          companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
          payslip: { findMany: vi.fn().mockResolvedValue([]) },
          journalLine: { findFirst: vi.fn().mockResolvedValue(null) },
          expenseClaimEvent: { create: vi.fn().mockResolvedValue({}) },
        })
      );

      await ExpenseClaimService.reviewAsAccounts(approverActor, CLAIM_ID, {
        decision: 'APPROVE',
        payableLedgerId: LEDGER_LIABILITY,
      });

      expect(approveLockTrace[0].sql).toContain('"ExpenseClaim"');
      expect(approveLockTrace[0].id).toBe(CLAIM_ID);
      expect([approveLockTrace[1].id, approveLockTrace[2].id]).toEqual(
        [LEDGER_LIABILITY, LEDGER_EXPENSE_VALID].sort()
      );
      expect(approveJournalSpy).toHaveBeenCalledWith(
        approverActor,
        expect.objectContaining({
          lines: [
            expect.objectContaining({
              ledgerId: LEDGER_EXPENSE_VALID,
              debit: '220.0000',
              credit: '0.0000',
              description: 'TRAVEL: Locked Hotel Stay',
            }),
            expect.objectContaining({
              ledgerId: LEDGER_LIABILITY,
              debit: '0.0000',
              credit: '220.0000',
            }),
          ],
        }),
        undefined,
        expect.anything(),
        expect.objectContaining({ source: 'EXPENSE_CLAIM', allowPayrollExpenseDebit: false })
      );

      // 2. PayrollService.postPeriod rejects deductions ledger mutated to ASSET under AccountLedger FOR UPDATE
      const deductionsId = '33333333-3333-4333-8333-333333333377';
      const approvedPeriod = {
        id: PERIOD_ID,
        companyId: COMPANY_A,
        year: 2026,
        month: 1,
        name: 'Jan 2026',
        endDate: new Date('2026-01-31T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        processedAt: new Date('2026-02-01T09:00:00.000Z'),
        accountsApprovedAt: new Date('2026-02-01T10:00:00.000Z'),
        accountsApprovedByUserId: 'user-accounts-99',
        payslips: [
          {
            id: 'ps-ded-1',
            grossSalary: new Decimal('5000.00'),
            deductions: new Decimal('300.00'),
            netSalary: new Decimal('4700.00'),
            employee: { id: EMPLOYEE_ID, fullName: 'Jordan', employeeCode: 'EMP-100', ledgerId: null },
          },
        ],
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce(approvedPeriod as any);
      vi.spyOn(PayrollService, 'assertMonthEndedForPayroll').mockResolvedValue({
        companyTimezone: 'UTC',
        asOfDate: '2026-02-02',
      } as any);
      vi.spyOn(PayrollService as any, 'resolveAccountMappings').mockResolvedValueOnce({
        expenseLedgerId: LEDGER_EXPENSE_VALID,
        payableLedgerId: LEDGER_PAYROLL_PAYABLE,
        deductionsLedgerId: deductionsId,
      });

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: PERIOD_ID }]),
          payrollPeriod: { findUnique: vi.fn().mockResolvedValue(approvedPeriod) },
          accountLedger: {
            findMany: vi.fn().mockResolvedValue([
              {
                id: LEDGER_EXPENSE_VALID,
                companyId: COMPANY_A,
                name: 'Salaries & Wages Expense',
                isActive: true,
                paymentClassification: null,
                employeeId: null,
                employee: null,
                group: { rootType: 'EXPENSE' },
              },
              {
                id: LEDGER_PAYROLL_PAYABLE,
                companyId: COMPANY_A,
                name: 'Salaries Payable',
                isActive: true,
                paymentClassification: null,
                employeeId: null,
                employee: null,
                group: { rootType: 'LIABILITY' },
              },
              {
                id: deductionsId,
                companyId: COMPANY_A,
                name: 'Mutated Cash Asset',
                isActive: true,
                paymentClassification: null,
                employeeId: null,
                employee: null,
                group: { rootType: 'ASSET' },
              },
            ]),
          },
          paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
        })
      );

      await expect(
        PayrollService.postPeriod(adminActor, PERIOD_ID, {
          payrollExpenseLedgerId: LEDGER_EXPENSE_VALID,
          payrollPayableLedgerId: LEDGER_PAYROLL_PAYABLE,
          deductionsLedgerId: deductionsId,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_PAYROLL_DEDUCTIONS_LEDGER',
      });
    });
  });
});

