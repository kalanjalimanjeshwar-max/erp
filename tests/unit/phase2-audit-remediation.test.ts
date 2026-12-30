/**
 * CoreERP Phase 2 Payment Voucher — Audit Remediation Unit Tests (All 8 Findings)
 *
 * Strictly DB-free mocked unit tests verifying:
 * - AUDIT-HIGH-1: Reversal-of-reversal blocking (JournalService + ContraService) and
 *                 direct Contra / Invoice / Receipt subledger reversal blocking
 * - AUDIT-HIGH-2: Departmental payroll ledger protection (positive & negative matrices)
 *                 and singular "Wage" auto-discovery
 * - AUDIT-MED-1:  CompanyBankAccountService.updateBankAccount({ isDefault: true }) inactive
 *                 rejection and activateBankAccount() canonical locking + retry + default uniqueness
 * - AUDIT-MED-2:  CoaService.updateLedger() & toggleLedgerStatus() independent protection
 *                 of unclassified bank-mapped and customer-AR-mapped ledgers
 * - AUDIT-MED-3:  PaymentVoucherService create/update/approve canonical FOR SHARE locking
 *                 (PaymentVoucher -> sorted AccountLedger -> CompanyBankAccount) & post-lock revalidation
 * - AUDIT-LOW-1:  ExpenseClaimService.getOrCreateDefaultLedgers() payroll-expense exclusion
 *                 and non-duplicate default creation
 * - AUDIT-LOW-2:  lockAccountingRowForUpdate('PayrollPeriod', ...) + PayrollService usage
 * - AUDIT-LOW-3:  postPaymentVoucher() pre-resolution approved bank GL drift check (409)
 *                 and prisma/schema.prisma CompanyBankAccount_companyId_default_unique drift guard
 *
 * NOTE: Mocked tests do NOT prove runtime PostgreSQL concurrency correctness.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { ContraService } from '../../src/server/services/contra.service.js';
import {
  checkLedgerProtectedAsPayrollExpense,
  findAutoDiscoveredPayrollExpenseLedger,
  isPayrollVendorServiceExpenseName,
  matchesPayrollExpenseAutoDiscoveryName,
} from '../../src/server/accounting/payroll-ledger-guard.js';
import { CompanyBankAccountService } from '../../src/server/services/company-bank-account.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { ExpenseClaimService } from '../../src/server/services/expense-claim.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { lockAccountingRowForUpdate, lockAccountingRowForShare } from '../../src/server/db/tx-safety.js';
import type { AuthUser } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const CREATOR_ID = '22222222-2222-4222-8222-222222222201';
const APPROVER_ID = '22222222-2222-4222-8222-222222222202';
const FISCAL_PERIOD_ID = '33333333-3333-4333-8333-333333333301';

const LEDGER_BANK_1 = '44444444-4444-4444-8444-444444444401';
const LEDGER_BANK_2 = '44444444-4444-4444-8444-444444444402';
const LEDGER_PAYABLE = '44444444-4444-4444-8444-444444444499';
const LEDGER_ADVANCE = '44444444-4444-4444-8444-444444444450';
const LEDGER_EXPENSE = '44444444-4444-4444-8444-444444444460';
const LEDGER_PAYROLL = '44444444-4444-4444-8444-444444444470';
const LEDGER_AR = '44444444-4444-4444-8444-444444444480';

const BANK_ACC_1 = '55555555-5555-4555-8555-555555555501';
const BANK_ACC_2 = '55555555-5555-4555-8555-555555555502';
const VOUCHER_ID = '66666666-6666-4666-8666-666666666601';
const JOURNAL_ID = '77777777-7777-4777-8777-777777777701';
const ORIG_JOURNAL_ID = '77777777-7777-4777-8777-777777777700';
const PERIOD_ID = '88888888-8888-4888-8888-888888888801';

const creatorUser: AuthUser = {
  id: CREATOR_ID,
  userId: CREATOR_ID,
  companyId: COMPANY_ID,
  email: 'maker@test.local',
  fullName: 'Maker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

const approverUser: AuthUser = {
  id: APPROVER_ID,
  userId: APPROVER_ID,
  companyId: COMPANY_ID,
  email: 'checker@test.local',
  fullName: 'Checker Admin',
  role: 'ADMIN',
  isActive: true,
  tokenVersion: 1,
};

describe('CoreERP Phase 2 Audit Remediation — All 8 Findings (DB-Free Unit Tests)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue({} as any);
  });

  // ============================================================================
  // AUDIT-HIGH-1: Reversal-of-reversal & direct Contra / subledger bypasses
  // ============================================================================
  describe('AUDIT-HIGH-1: JournalService & ContraService reversal integrity', () => {
    const buildReverseTx = (originalJournal: any) => ({
      $queryRaw: vi.fn().mockResolvedValue([{ id: originalJournal.id }]),
      journalEntry: {
        findUnique: vi.fn().mockResolvedValue(originalJournal),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn().mockResolvedValue({
          ...originalJournal,
          id: '77777777-7777-4777-8777-777777777799',
          voucherNumber: originalJournal.voucherNumber.startsWith('CV-')
            ? 'CV-2026-0009'
            : 'JV-2026-0009',
          reversalOfId: originalJournal.id,
          createdAt: new Date('2026-12-06T00:00:00Z'),
          postedAt: new Date('2026-12-06T00:00:00Z'),
          entryDate: new Date('2026-12-06T00:00:00Z'),
        }),
      },
      paymentVoucher: { findFirst: vi.fn().mockResolvedValue(null) },
      expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
      invoice: { findFirst: vi.fn().mockResolvedValue(null) },
      customerReceipt: { findFirst: vi.fn().mockResolvedValue(null) },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
    });

    it('blocks reversing a reversal journal of a voided Invoice with 409 REVERSAL_JOURNAL_CANNOT_BE_REVERSED (direct and internal txClient)', async () => {
      const voidedInvoiceReversalJournal = {
        id: JOURNAL_ID,
        companyId: COMPANY_ID,
        voucherNumber: 'JV-2026-0042',
        status: 'POSTED',
        reversalOfId: ORIG_JOURNAL_ID,
        idempotencyKey: `JOURNAL_REV:${ORIG_JOURNAL_ID}`,
        reference: 'REV-JV-2026-0041',
        totalDebit: '10000.0000',
        totalCredit: '10000.0000',
        lines: [],
      };
      const tx = buildReverseTx(voidedInvoiceReversalJournal);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(tx));

      await expect(
        JournalService.reverseJournal(approverUser, JOURNAL_ID, 'Attempting re-book of voided invoice')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED',
      });

      // Even with an internal txClient, reversal-of-reversal must never be allowed
      await expect(
        JournalService.reverseJournal(approverUser, JOURNAL_ID, 'Internal caller attempt', undefined, tx)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED',
      });

      expect(tx.journalEntry.updateMany).not.toHaveBeenCalled();
      expect(tx.journalEntry.create).not.toHaveBeenCalled();
    });

    it('blocks reversing a reversal journal of a voided Customer Receipt and a manual reversal journal with 409 REVERSAL_JOURNAL_CANNOT_BE_REVERSED', async () => {
      for (const journalCase of [
        {
          label: 'voided Customer Receipt reversal',
          reversalOfId: ORIG_JOURNAL_ID,
          idempotencyKey: `JOURNAL_REV:${ORIG_JOURNAL_ID}`,
          reference: 'REV-RCPT-2026-0001',
        },
        {
          label: 'manual journal reversal',
          reversalOfId: ORIG_JOURNAL_ID,
          idempotencyKey: `JOURNAL_REV:${ORIG_JOURNAL_ID}`,
          reference: 'REV-JV-2026-0010',
        },
        {
          label: 'JOURNAL_REV idempotencyKey without reversalOfId',
          reversalOfId: null,
          idempotencyKey: `JOURNAL_REV:${ORIG_JOURNAL_ID}`,
          reference: 'REV-JV-2026-0011',
        },
      ]) {
        const tx = buildReverseTx({
          id: JOURNAL_ID,
          companyId: COMPANY_ID,
          voucherNumber: 'JV-2026-0050',
          status: 'POSTED',
          reversalOfId: journalCase.reversalOfId,
          idempotencyKey: journalCase.idempotencyKey,
          reference: journalCase.reference,
          totalDebit: '500.0000',
          totalCredit: '500.0000',
          lines: [],
        });
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

        await expect(
          JournalService.reverseJournal(approverUser, JOURNAL_ID, `Reverse ${journalCase.label}`)
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED',
        });
      }
    });

    it('blocks direct reversal of Contra CV-* journals and INVOICE_ISSUE:/RECEIPT: idempotency keys via JournalService.reverseJournal', async () => {
      for (const blocked of [
        { voucherNumber: 'CV-2026-0001', idempotencyKey: null, expectedHint: /Contra Vouchers/i },
        { voucherNumber: 'JV-2026-0001', idempotencyKey: 'CONTRA:abc-123', expectedHint: /Contra Vouchers/i },
        { voucherNumber: 'JV-2026-0002', idempotencyKey: 'INVOICE_ISSUE:inv-123', expectedHint: /Billing \/ Invoices/i },
        { voucherNumber: 'JV-2026-0003', idempotencyKey: 'RECEIPT:rcpt-123', expectedHint: /Customer Receipts/i },
      ]) {
        const tx = buildReverseTx({
          id: JOURNAL_ID,
          companyId: COMPANY_ID,
          voucherNumber: blocked.voucherNumber,
          status: 'POSTED',
          reversalOfId: null,
          idempotencyKey: blocked.idempotencyKey,
          reference: blocked.voucherNumber,
          totalDebit: '1000.0000',
          totalCredit: '1000.0000',
          lines: [],
        });
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

        await expect(
          JournalService.reverseJournal(approverUser, JOURNAL_ID, 'Direct journal reversal attempt')
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN',
          message: expect.stringMatching(blocked.expectedHint),
        });
      }
    });

    it('blocks reversing a Contra reversal journal in ContraService.reverseContraEntry with 409 REVERSAL_JOURNAL_CANNOT_BE_REVERSED while allowing original Contra reversal', async () => {
      const contraReversal = {
        id: JOURNAL_ID,
        companyId: COMPANY_ID,
        voucherNumber: 'CV-2026-0002',
        status: 'POSTED',
        reversalOfId: ORIG_JOURNAL_ID,
        idempotencyKey: `JOURNAL_REV:${ORIG_JOURNAL_ID}`,
        totalDebit: '2500.0000',
        totalCredit: '2500.0000',
        lines: [],
      };
      const txBlocked = buildReverseTx(contraReversal);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txBlocked));

      await expect(
        ContraService.reverseContraEntry(approverUser, JOURNAL_ID, 'Re-reverse contra')
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'REVERSAL_JOURNAL_CANNOT_BE_REVERSED',
      });
      expect(txBlocked.journalEntry.updateMany).not.toHaveBeenCalled();

      // Legitimate original Contra entry still reverses normally
      const originalContra = {
        id: ORIG_JOURNAL_ID,
        companyId: COMPANY_ID,
        voucherNumber: 'CV-2026-0001',
        status: 'POSTED',
        reversalOfId: null,
        idempotencyKey: 'CONTRA:key-1',
        entryDate: new Date('2026-12-06T00:00:00Z'),
        fiscalPeriodId: FISCAL_PERIOD_ID,
        narration: 'Cash deposit',
        reference: 'DEP-01',
        totalDebit: '2500.0000',
        totalCredit: '2500.0000',
        createdAt: new Date('2026-12-06T00:00:00Z'),
        postedAt: new Date('2026-12-06T00:00:00Z'),
        lines: [
          {
            id: 'line-1',
            ledgerId: LEDGER_BANK_1,
            lineNumber: 1,
            debit: '2500.0000',
            credit: '0.0000',
            description: 'To Bank',
            ledger: { code: '1001', name: 'Main Bank' },
          },
          {
            id: 'line-2',
            ledgerId: LEDGER_BANK_2,
            lineNumber: 2,
            debit: '0.0000',
            credit: '2500.0000',
            description: 'From Cash',
            ledger: { code: '1002', name: 'Petty Cash' },
          },
        ],
      };
      const txOk = buildReverseTx(originalContra);
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txOk));
      vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
      vi.spyOn(ContraService, 'generateVoucherNumber').mockResolvedValue('CV-2026-0009');
      vi.spyOn(ContraService, 'getContraEntryById').mockResolvedValue({
        id: ORIG_JOURNAL_ID,
        voucherNumber: 'CV-2026-0001',
        status: 'REVERSED',
      } as any);

      const res = await ContraService.reverseContraEntry(approverUser, ORIG_JOURNAL_ID, 'Duplicate deposit');
      expect(res.original.status).toBe('REVERSED');
      expect(res.reversal.voucherNumber).toBe('CV-2026-0009');
    });
  });

  // ============================================================================
  // AUDIT-HIGH-2: Payroll-ledger name detection false exclusions & singular Wage
  // ============================================================================
  describe('AUDIT-HIGH-2: Payroll ledger guard positive/negative matrix & authoritative priority', () => {
    it('protects all departmental, colon/slash, Cloud/SaaS, workforce, and singular Wage payroll ledgers', () => {
      const mustBeProtected = [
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
        'Wage Expense',
        'Software Engineering Salaries',
        'Salaries - Software Engineering',
        'Field Services Wages',
        'Support Team Wages',
        'Audit Department Salaries',
        'Compliance Staff Payroll',
        'StaffSalaries',
        'MonthlyWages',
      ];

      for (const name of mustBeProtected) {
        expect(isPayrollVendorServiceExpenseName(name), `"${name}" must NOT be treated as vendor expense`).toBe(false);
        expect(matchesPayrollExpenseAutoDiscoveryName(name), `"${name}" MUST be protected as payroll`).toBe(true);
      }
    });

    it('excludes legitimate third-party payroll vendor/software/service fee expenses and non-payroll words like Sewage', () => {
      const mustBeExcluded = [
        'Payroll Software Subscription',
        'Payroll Processing Fees',
        'Payroll Platform Subscription',
        'Cloud Payroll Hosting Fees',
        'SaaS Payroll Service Fees',
        'Payroll Service Provider Charges',
        'Payroll Outsourcing Fees',
        'Salary Survey Expense',
        'Payroll Tax Filing Fees',
        'Payroll Advisory Fees',
        'Outsourced Payroll Services',
        'Bank Charges for Payroll',
        'Sewage Maintenance',
      ];

      for (const name of mustBeExcluded) {
        expect(matchesPayrollExpenseAutoDiscoveryName(name), `"${name}" must NOT be blocked as payroll`).toBe(false);
      }
    });

    it('auto-discovers singular Wage ledgers and protects configured & historical payroll ledgers regardless of name', async () => {
      const txMock = {
        accountLedger: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: LEDGER_EXPENSE,
              companyId: COMPANY_ID,
              name: 'Payroll Software Subscription',
              isActive: true,
              paymentClassification: null,
              group: { rootType: 'EXPENSE' },
            },
            {
              id: LEDGER_PAYROLL,
              companyId: COMPANY_ID,
              name: 'Daily Wage',
              isActive: true,
              paymentClassification: null,
              group: { rootType: 'EXPENSE' },
            },
          ]),
        },
      };

      const discovered = await findAutoDiscoveredPayrollExpenseLedger(COMPANY_ID, txMock);
      expect(discovered?.id).toBe(LEDGER_PAYROLL);
      expect(txMock.accountLedger.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([{ name: { contains: 'Wage', mode: 'insensitive' } }]),
          }),
        })
      );

      // Configured PAYROLL_EXPENSE_LEDGER_ID protects even a vendor-like name
      const configuredResult = await checkLedgerProtectedAsPayrollExpense({
        companyId: COMPANY_ID,
        ledgerId: LEDGER_EXPENSE,
        ledgerName: 'Payroll Software Subscription',
        rootType: 'EXPENSE',
        txClient: {
          companySetting: { findUnique: vi.fn().mockResolvedValue({ value: LEDGER_EXPENSE }) },
          payslip: { findMany: vi.fn().mockResolvedValue([]) },
          journalLine: { findFirst: vi.fn().mockResolvedValue(null) },
        },
      });
      expect(configuredResult.protected).toBe(true);
      expect(configuredResult.source).toBe('COMPANY_SETTING');

      // Historically payroll-posted ledger protects regardless of name
      const historicalResult = await checkLedgerProtectedAsPayrollExpense({
        companyId: COMPANY_ID,
        ledgerId: LEDGER_EXPENSE,
        ledgerName: 'Payroll Processing Fees',
        rootType: 'EXPENSE',
        txClient: {
          companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
          payslip: { findMany: vi.fn().mockResolvedValue([]) },
          journalLine: { findFirst: vi.fn().mockResolvedValue({ id: 'jl-1', ledgerId: LEDGER_EXPENSE }) },
        },
      });
      expect(historicalResult.protected).toBe(true);
      expect(historicalResult.source).toBe('POSTED_PAYROLL_HISTORY');
    });
  });

  // ============================================================================
  // AUDIT-MED-1: Bank account inactive-default rejection & activateBankAccount locking
  // ============================================================================
  describe('AUDIT-MED-1: CompanyBankAccountService lifecycle locking & inactive-default guard', () => {
    it('rejects updateBankAccount({ isDefault: true }) on an inactive bank account without silently reactivating it', async () => {
      const inactiveBank = {
        id: BANK_ACC_2,
        companyId: COMPANY_ID,
        bankName: 'Closed Treasury Bank',
        accountHolderName: 'Core Corp',
        accountNumber: '12345678',
        currency: 'USD',
        isActive: false,
        isDefault: false,
        ledgerId: LEDGER_BANK_2,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValue(inactiveBank as any);

      const updateSpy = vi.fn();
      const updateManySpy = vi.fn();
      const txMock = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: BANK_ACC_2 }]),
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([{ id: BANK_ACC_1 }]),
          findUnique: vi.fn().mockResolvedValue(inactiveBank),
          updateMany: updateManySpy,
          update: updateSpy,
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(txMock));

      await expect(
        CompanyBankAccountService.updateBankAccount(creatorUser, BANK_ACC_2, { isDefault: true })
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/inactive bank account as default/i),
      });

      expect(updateManySpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('activates a bank account under canonical sorted locks, retries P2034, clears stale duplicate default, and enforces tenant isolation', async () => {
      const staleDefaultInactiveBank = {
        id: BANK_ACC_2,
        companyId: COMPANY_ID,
        bankName: 'Secondary Bank',
        accountHolderName: 'Core Corp',
        accountNumber: '88776655',
        currency: 'USD',
        isActive: false,
        isDefault: true, // stale flag from legacy data
        ledgerId: LEDGER_BANK_2,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValueOnce(staleDefaultInactiveBank as any);

      const lockedIdsInOrder: string[] = [];
      let updatePayload: any = null;
      let attempts = 0;

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error('Write conflict'), { code: 'P2034' });
        }
        const tx = {
          $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
            if (strings.join(' ').includes('FROM "CompanyBankAccount"')) {
              lockedIdsInOrder.push(String(values[0]));
            }
            return [{ id: values[0] }];
          }),
          companyBankAccount: {
            findMany: vi.fn().mockResolvedValue([{ id: BANK_ACC_1 }]),
            findUnique: vi.fn().mockResolvedValue(staleDefaultInactiveBank),
            findFirst: vi.fn().mockResolvedValue({ id: BANK_ACC_1 }), // another active default exists
            update: vi.fn(async ({ data }: any) => {
              updatePayload = data;
              return { ...staleDefaultInactiveBank, ...data, ledger: null };
            }),
          },
        };
        return cb(tx);
      });

      const activated = await CompanyBankAccountService.activateBankAccount(creatorUser, BANK_ACC_2);
      expect(attempts).toBe(2);
      expect(lockedIdsInOrder).toEqual([BANK_ACC_1, BANK_ACC_2].sort());
      expect(updatePayload).toEqual({ isActive: true, isDefault: false });
      expect(activated.isActive).toBe(true);
      expect(activated.isDefault).toBe(false);

      // Tenant isolation check
      vi.spyOn(prisma.companyBankAccount, 'findUnique').mockResolvedValueOnce({
        ...staleDefaultInactiveBank,
        companyId: '99999999-9999-4999-8999-999999999999',
      } as any);
      await expect(
        CompanyBankAccountService.activateBankAccount(creatorUser, BANK_ACC_2)
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  // ============================================================================
  // AUDIT-MED-2: Unclassified Bank & Customer AR CoA rootType / deactivation protection
  // ============================================================================
  describe('AUDIT-MED-2: CoaService protects bank-mapped and customer-AR-mapped ledgers independently of paymentClassification', () => {
    const buildCoaTx = (opts: {
      ledger: any;
      targetGroup?: any;
      mappedBank?: any;
      mappedCustomer?: any;
    }) => ({
      $queryRaw: vi.fn().mockResolvedValue([{ id: opts.ledger.id }]),
      accountLedger: {
        findUnique: vi.fn().mockResolvedValue(opts.ledger),
        findFirst: vi.fn().mockResolvedValue(null),
        update: vi.fn(async ({ data }: any) => ({
          ...opts.ledger,
          ...data,
          group: opts.targetGroup ?? opts.ledger.group,
        })),
      },
      accountGroup: {
        findUnique: vi.fn().mockResolvedValue(opts.targetGroup ?? opts.ledger.group),
      },
      journalLine: {
        count: vi.fn().mockResolvedValue(0),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      companySetting: { findUnique: vi.fn().mockResolvedValue(null) },
      companyBankAccount: { findFirst: vi.fn().mockResolvedValue(opts.mappedBank ?? null) },
      customer: { findFirst: vi.fn().mockResolvedValue(opts.mappedCustomer ?? null) },
      employee: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      employeeAdvanceAllocation: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      payslip: { findMany: vi.fn().mockResolvedValue([]) },
    });

    it('rejects moving an unclassified bank-mapped ASSET ledger to EXPENSE with 409 BANK_LEDGER_ROOT_TYPE_LOCKED', async () => {
      const bankLedger = {
        id: LEDGER_BANK_1,
        companyId: COMPANY_ID,
        groupId: 'grp-asset',
        code: '1001',
        name: 'Operating Bank GL',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        paymentClassification: null,
        createdAt: new Date(),
        group: { id: 'grp-asset', name: 'Bank Accounts', rootType: 'ASSET' },
      };
      const expenseGroup = {
        id: 'grp-exp',
        companyId: COMPANY_ID,
        name: 'Operating Expenses',
        rootType: 'EXPENSE',
      };
      const tx = buildCoaTx({
        ledger: bankLedger,
        targetGroup: expenseGroup,
        mappedBank: { id: BANK_ACC_1, bankName: 'HDFC Operating' },
      });
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

      await expect(
        CoaService.updateLedger(creatorUser, LEDGER_BANK_1, { groupId: 'grp-exp' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'BANK_LEDGER_ROOT_TYPE_LOCKED',
      });
      expect(tx.accountLedger.update).not.toHaveBeenCalled();
    });

    it('rejects moving an unclassified Customer AR ASSET ledger to LIABILITY with 409 CUSTOMER_AR_ROOT_TYPE_LOCKED', async () => {
      const arLedger = {
        id: LEDGER_AR,
        companyId: COMPANY_ID,
        groupId: 'grp-asset',
        code: '1101',
        name: 'Acme Customer AR',
        currency: 'USD',
        isActive: true,
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        employeeId: null,
        paymentClassification: null,
        createdAt: new Date(),
        group: { id: 'grp-asset', name: 'Accounts Receivable', rootType: 'ASSET' },
      };
      const liabGroup = {
        id: 'grp-liab',
        companyId: COMPANY_ID,
        name: 'Current Liabilities',
        rootType: 'LIABILITY',
      };
      const tx = buildCoaTx({
        ledger: arLedger,
        targetGroup: liabGroup,
        mappedCustomer: { id: 'cust-1', name: 'Acme Corp' },
      });
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

      await expect(
        CoaService.updateLedger(creatorUser, LEDGER_AR, { groupId: 'grp-liab' })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CUSTOMER_AR_ROOT_TYPE_LOCKED',
      });
      expect(tx.accountLedger.update).not.toHaveBeenCalled();
    });

    it('rejects deactivating a ledger mapped to an active CompanyBankAccount with 409 BANK_LEDGER_IN_USE while allowing unmapped ledger deactivation', async () => {
      const bankLedger = {
        id: LEDGER_BANK_1,
        companyId: COMPANY_ID,
        name: 'Operating Bank GL',
        isActive: true,
      };
      const txBlocked = buildCoaTx({
        ledger: bankLedger,
        mappedBank: { id: BANK_ACC_1, bankName: 'HDFC Operating' },
      });
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txBlocked));

      await expect(
        CoaService.toggleLedgerStatus(creatorUser, LEDGER_BANK_1, false)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'BANK_LEDGER_IN_USE',
      });
      expect(txBlocked.accountLedger.update).not.toHaveBeenCalled();

      // Ordinary unmapped ledger can still be deactivated
      const txAllowed = buildCoaTx({
        ledger: { id: LEDGER_EXPENSE, companyId: COMPANY_ID, name: 'Travel Expense', isActive: true },
      });
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txAllowed));
      await CoaService.toggleLedgerStatus(creatorUser, LEDGER_EXPENSE, false);
      expect(txAllowed.accountLedger.update).toHaveBeenCalledWith({
        where: { id: LEDGER_EXPENSE },
        data: { isActive: false },
      });
    });
  });

  // ============================================================================
  // AUDIT-MED-3 & AUDIT-LOW-3: PaymentVoucher create/update/approve locks & post bank-GL drift check
  // ============================================================================
  describe('AUDIT-MED-3 & AUDIT-LOW-3: PaymentVoucher canonical FOR SHARE locks & approved bank GL drift ordering', () => {
    const buildLedger = (overrides: any) => ({
      id: LEDGER_PAYABLE,
      companyId: COMPANY_ID,
      groupId: 'grp-liab',
      code: '2001',
      name: 'Acme Vendor Payable',
      currency: 'USD',
      isActive: true,
      openingBalance: '1000.0000',
      openingBalanceType: 'CREDIT',
      employeeId: null,
      paymentClassification: 'SUPPLIER_PAYABLE',
      group: { name: 'Accounts Payable', rootType: 'LIABILITY' },
      ...overrides,
    });

    it('createPaymentVoucher locks sorted AccountLedgers (FOR SHARE) before CompanyBankAccount (FOR SHARE) and retries on concurrent bank GL remap', async () => {
      const payable = buildLedger({ id: LEDGER_PAYABLE });
      const advance = buildLedger({
        id: LEDGER_ADVANCE,
        code: '1201',
        name: 'Vendor Advance',
        openingBalance: '0.0000',
        openingBalanceType: 'DEBIT',
        paymentClassification: 'VENDOR_ADVANCE',
        group: { name: 'Current Assets', rootType: 'ASSET' },
      });
      const bankGl1 = buildLedger({
        id: LEDGER_BANK_1,
        code: '1001',
        name: 'HDFC GL',
        openingBalance: '50000.0000',
        openingBalanceType: 'DEBIT',
        paymentClassification: null,
        group: { name: 'Bank Accounts', rootType: 'ASSET' },
      });
      const bankGl2 = buildLedger({
        id: LEDGER_BANK_2,
        code: '1002',
        name: 'ICICI GL',
        openingBalance: '50000.0000',
        openingBalanceType: 'DEBIT',
        paymentClassification: null,
        group: { name: 'Bank Accounts', rootType: 'ASSET' },
      });

      const ledgers = new Map<string, any>([
        [LEDGER_PAYABLE, payable],
        [LEDGER_ADVANCE, advance],
        [LEDGER_BANK_1, bankGl1],
        [LEDGER_BANK_2, bankGl2],
      ]);

      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'PV-2026-00001',
      } as any);

      let attempt = 0;
      const locksPerAttempt: string[][] = [];

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        attempt++;
        const locks: string[] = [];
        locksPerAttempt.push(locks);
        let bankFindCount = 0;

        const tx = {
          $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
            const sql = strings.join(' ');
            const mode = sql.includes('FOR SHARE') ? 'SHARE' : 'UPDATE';
            if (sql.includes('FROM "AccountLedger"')) locks.push(`LEDGER:${mode}:${values[0]}`);
            if (sql.includes('FROM "CompanyBankAccount"')) locks.push(`BANK:${mode}:${values[0]}`);
            return [{ id: values[0] }];
          }),
          companySetting: { findMany: vi.fn().mockResolvedValue([]) },
          payslip: { findMany: vi.fn().mockResolvedValue([]) },
          journalLine: {
            findMany: vi.fn().mockResolvedValue([]),
            aggregate: vi.fn().mockResolvedValue({ _sum: { debit: '0.0000', credit: '0.0000' } }),
          },
          customer: {
            findMany: vi.fn().mockResolvedValue([]),
            findFirst: vi.fn().mockResolvedValue(null),
          },
          companyBankAccount: {
            findMany: vi.fn().mockResolvedValue([]),
            findFirst: vi.fn(async () => {
              bankFindCount++;
              // Attempt 1: peek returns LEDGER_BANK_1, locked read returns LEDGER_BANK_2 -> triggers P2034 retry
              const effectiveGl = attempt === 1 && bankFindCount === 1 ? LEDGER_BANK_1 : LEDGER_BANK_2;
              return {
                id: BANK_ACC_1,
                companyId: COMPANY_ID,
                bankName: 'Main Bank',
                accountHolderName: 'Core Corp',
                accountNumber: '1234',
                currency: 'USD',
                isActive: true,
                ledgerId: effectiveGl,
                ledger: ledgers.get(effectiveGl),
              };
            }),
          },
          accountLedger: {
            findFirst: vi.fn(async ({ where }: any) => ledgers.get(where.id) ?? null),
          },
          expenseClaim: {
            aggregate: vi.fn().mockResolvedValue({ _sum: { totalAmount: null }, _count: { _all: 0 } }),
          },
          paymentVoucher: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn(async ({ data }: any) => ({
              id: VOUCHER_ID,
              ...data,
              voucherDate: new Date('2026-12-06T00:00:00Z'),
              createdAt: new Date('2026-12-06T00:00:00Z'),
              updatedAt: new Date('2026-12-06T00:00:00Z'),
              paidToLedger: payable,
              advanceLedger: advance,
              paymentFromLedger: bankGl2,
              bankAccount: { id: BANK_ACC_1, bankName: 'Main Bank', accountNumber: '1234' },
              createdByUser: { fullName: creatorUser.fullName },
            })),
          },
        };
        return cb(tx);
      });

      const created = await PaymentVoucherService.createPaymentVoucher(creatorUser, {
        voucherDate: '2026-12-06',
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: LEDGER_PAYABLE,
        advanceLedgerId: LEDGER_ADVANCE,
        bankAccountId: BANK_ACC_1,
        amount: '1500.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Supplier settlement + advance',
      });

      expect(attempt).toBe(2);
      expect(created.paymentFromLedgerId).toBe(LEDGER_BANK_2);
      expect(locksPerAttempt[1]).toEqual([
        ...[LEDGER_BANK_2, LEDGER_ADVANCE, LEDGER_PAYABLE]
          .sort()
          .map((id) => `LEDGER:SHARE:${id}`),
        `BANK:SHARE:${BANK_ACC_1}`,
      ]);
    });

    it('updatePaymentVoucher and approvePaymentVoucher lock PaymentVoucher (FOR UPDATE) -> sorted AccountLedgers (FOR SHARE) -> CompanyBankAccount (FOR SHARE) and revalidate fresh ledger under lock', async () => {
      const payable = buildLedger({ id: LEDGER_PAYABLE });
      const bankGl1 = buildLedger({
        id: LEDGER_BANK_1,
        code: '1001',
        name: 'HDFC GL',
        openingBalance: '50000.0000',
        openingBalanceType: 'DEBIT',
        paymentClassification: null,
        group: { name: 'Bank Accounts', rootType: 'ASSET' },
      });
      const draftVoucher = {
        id: VOUCHER_ID,
        companyId: COMPANY_ID,
        voucherNumber: 'PV-2026-00002',
        voucherDate: new Date('2026-12-06T00:00:00Z'),
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: LEDGER_PAYABLE,
        advanceLedgerId: null,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK_1,
        currency: 'USD',
        amount: '400.0000',
        paymentMethod: 'BANK_TRANSFER',
        referenceNumber: null,
        narration: 'Initial draft',
        status: 'DRAFT',
        createdByUserId: CREATOR_ID,
        paidToLedger: payable, // stale pre-lock snapshot
      };

      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
      vi.spyOn(PaymentVoucherService, 'getPaymentVoucherById').mockResolvedValue({
        id: VOUCHER_ID,
        status: 'DRAFT',
      } as any);

      // 1. updatePaymentVoucher lock hierarchy
      const updateLocks: string[] = [];
      const updateTx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
          const sql = strings.join(' ');
          const mode = sql.includes('FOR SHARE') ? 'SHARE' : 'UPDATE';
          if (sql.includes('FROM "PaymentVoucher"')) updateLocks.push(`PV:${mode}:${values[0]}`);
          if (sql.includes('FROM "AccountLedger"')) updateLocks.push(`LEDGER:${mode}:${values[0]}`);
          if (sql.includes('FROM "CompanyBankAccount"')) updateLocks.push(`BANK:${mode}:${values[0]}`);
          return [{ id: values[0] }];
        }),
        paymentVoucher: {
          findUnique: vi.fn().mockResolvedValue(draftVoucher),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        companySetting: { findMany: vi.fn().mockResolvedValue([]) },
        payslip: { findMany: vi.fn().mockResolvedValue([]) },
        journalLine: {
          findMany: vi.fn().mockResolvedValue([]),
          aggregate: vi.fn().mockResolvedValue({ _sum: { debit: '0.0000', credit: '0.0000' } }),
        },
        customer: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        companyBankAccount: {
          findMany: vi.fn().mockResolvedValue([]),
          findFirst: vi.fn().mockResolvedValue({
            id: BANK_ACC_1,
            companyId: COMPANY_ID,
            bankName: 'Main Bank',
            currency: 'USD',
            isActive: true,
            ledgerId: LEDGER_BANK_1,
            ledger: bankGl1,
          }),
        },
        accountLedger: {
          findFirst: vi.fn(async ({ where }: any) =>
            where.id === LEDGER_PAYABLE ? payable : where.id === LEDGER_BANK_1 ? bankGl1 : null
          ),
        },
        expenseClaim: {
          aggregate: vi.fn().mockResolvedValue({ _sum: { totalAmount: null }, _count: { _all: 0 } }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(updateTx));

      await PaymentVoucherService.updatePaymentVoucher(creatorUser, VOUCHER_ID, {
        narration: 'Updated narration',
      });
      expect(updateLocks).toEqual([
        `PV:UPDATE:${VOUCHER_ID}`,
        ...[LEDGER_BANK_1, LEDGER_PAYABLE].sort().map((id) => `LEDGER:SHARE:${id}`),
        `BANK:SHARE:${BANK_ACC_1}`,
      ]);

      // 2. approvePaymentVoucher re-fetches paidToLedger AFTER locks and rejects if ledger was deactivated concurrently
      const approveLocks: string[] = [];
      const approveTx = {
        ...updateTx,
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
          const sql = strings.join(' ');
          const mode = sql.includes('FOR SHARE') ? 'SHARE' : 'UPDATE';
          if (sql.includes('FROM "PaymentVoucher"')) approveLocks.push(`PV:${mode}:${values[0]}`);
          if (sql.includes('FROM "AccountLedger"')) approveLocks.push(`LEDGER:${mode}:${values[0]}`);
          if (sql.includes('FROM "CompanyBankAccount"')) approveLocks.push(`BANK:${mode}:${values[0]}`);
          return [{ id: values[0] }];
        }),
        accountLedger: {
          // Fresh post-lock read shows paidToLedger was deactivated even though stale voucher.paidToLedger.isActive === true
          findFirst: vi.fn(async ({ where }: any) =>
            where.id === LEDGER_PAYABLE
              ? { ...payable, isActive: false }
              : where.id === LEDGER_BANK_1
                ? bankGl1
                : null
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(approveTx));

      await expect(
        PaymentVoucherService.approvePaymentVoucher(approverUser, VOUCHER_ID)
      ).rejects.toMatchObject({ statusCode: 400, code: 'INELIGIBLE_LEDGER' });

      expect(approveLocks).toEqual([
        `PV:UPDATE:${VOUCHER_ID}`,
        ...[LEDGER_BANK_1, LEDGER_PAYABLE].sort().map((id) => `LEDGER:SHARE:${id}`),
        `BANK:SHARE:${BANK_ACC_1}`,
      ]);
    });

    it('AUDIT-LOW-3: postPaymentVoucher rejects post-approval bank GL unmapping (null) and remapping (L2) with 409 BANK_ACCOUNT_GL_CHANGED_AFTER_APPROVAL before resolveValidatedBankAccount', async () => {
      const payable = buildLedger({ id: LEDGER_PAYABLE });
      const approvedVoucher = {
        id: VOUCHER_ID,
        companyId: COMPANY_ID,
        voucherNumber: 'PV-2026-00003',
        voucherDate: new Date('2026-12-06T00:00:00Z'),
        category: 'SUPPLIER_VENDOR',
        paidToLedgerId: LEDGER_PAYABLE,
        advanceLedgerId: null,
        bankAccountId: BANK_ACC_1,
        paymentFromLedgerId: LEDGER_BANK_1,
        currency: 'USD',
        amount: '400.0000',
        paymentMethod: 'BANK_TRANSFER',
        narration: 'Approved supplier payment',
        status: 'APPROVED',
        createdByUserId: CREATOR_ID,
        approvedByUserId: APPROVER_ID,
      };

      vi.spyOn(JournalService, 'validateFiscalPeriodForDate').mockResolvedValue(FISCAL_PERIOD_ID);
      const createJournalSpy = vi.spyOn(JournalService, 'createJournal');

      for (const driftedLedgerId of [null, LEDGER_BANK_2]) {
        const tx = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: VOUCHER_ID }]),
          paymentVoucher: { findUnique: vi.fn().mockResolvedValue(approvedVoucher) },
          accountLedger: { findFirst: vi.fn().mockResolvedValue(payable) },
          companySetting: { findMany: vi.fn().mockResolvedValue([]) },
          payslip: { findMany: vi.fn().mockResolvedValue([]) },
          journalLine: { findMany: vi.fn().mockResolvedValue([]) },
          customer: { findMany: vi.fn().mockResolvedValue([]) },
          companyBankAccount: {
            findMany: vi.fn().mockResolvedValue([]),
            findFirst: vi.fn().mockResolvedValue({
              id: BANK_ACC_1,
              companyId: COMPANY_ID,
              bankName: 'Main Bank',
              isActive: true,
              ledgerId: driftedLedgerId,
            }),
          },
        };
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

        await expect(
          PaymentVoucherService.postPaymentVoucher(approverUser, VOUCHER_ID)
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'BANK_ACCOUNT_GL_CHANGED_AFTER_APPROVAL',
        });
      }

      expect(createJournalSpy).not.toHaveBeenCalled();

      // Verify schema.prisma DRIFT GUARD comment for CompanyBankAccount_companyId_default_unique
      const schemaContent = fs.readFileSync(
        path.resolve(import.meta.dirname, '../../prisma/schema.prisma'),
        'utf-8'
      );
      expect(schemaContent).toContain('DRIFT GUARD — SQL-ONLY CONSTRAINT MANAGED IN MIGRATION `20261105000000_phase2_1_company_settings_foundations`');
      expect(schemaContent).toContain('CompanyBankAccount_companyId_default_unique');
    });
  });

  // ============================================================================
  // AUDIT-LOW-1: ExpenseClaimService.getOrCreateDefaultLedgers() skips payroll expense
  // ============================================================================
  describe('AUDIT-LOW-1: ExpenseClaimService.getOrCreateDefaultLedgers() payroll exclusion', () => {
    it('skips protected payroll expense ledgers and selects a valid non-payroll expense ledger', async () => {
      const payableLedger = {
        id: LEDGER_PAYABLE,
        companyId: COMPANY_ID,
        code: '2110',
        name: 'Employee Reimbursements Payable',
        isActive: true,
        group: { rootType: 'LIABILITY' },
      };
      const payrollLedger = {
        id: LEDGER_PAYROLL,
        companyId: COMPANY_ID,
        code: '5001',
        name: 'Salaries: Software Engineering',
        isActive: true,
        group: { rootType: 'EXPENSE' },
      };
      const nonPayrollExpense = {
        id: LEDGER_EXPENSE,
        companyId: COMPANY_ID,
        code: '5105',
        name: 'Travel & Office Expenses',
        isActive: true,
        paymentClassification: 'OPERATING_EXPENSE',
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.accountLedger, 'findMany')
        .mockResolvedValueOnce([payableLedger] as any)
        .mockResolvedValueOnce([payrollLedger, nonPayrollExpense] as any);
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValueOnce([]);
      const createSpy = vi.spyOn(prisma.accountLedger, 'create');

      const result = await ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_ID, approverUser);
      expect(result.payableLedger.id).toBe(LEDGER_PAYABLE);
      expect(result.expenseLedger.id).toBe(LEDGER_EXPENSE);
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('creates a non-duplicate default expense ledger with non-colliding code when only payroll expense ledgers exist', async () => {
      const payableLedger = {
        id: LEDGER_PAYABLE,
        companyId: COMPANY_ID,
        code: '2110',
        name: 'Employee Reimbursements Payable',
        isActive: true,
        group: { rootType: 'LIABILITY' },
      };
      const payrollOnly = {
        id: LEDGER_PAYROLL,
        companyId: COMPANY_ID,
        code: '5100', // occupies default code 5100
        name: 'Salaries & Wages',
        isActive: true,
        group: { rootType: 'EXPENSE' },
      };

      vi.spyOn(prisma.accountLedger, 'findMany')
        .mockResolvedValueOnce([payableLedger] as any)
        .mockResolvedValueOnce([payrollOnly] as any)
        .mockResolvedValueOnce([{ code: '2110' }, { code: '5100' }] as any);
      vi.spyOn(prisma.accountLedger, 'findFirst').mockResolvedValueOnce(null);
      vi.spyOn(prisma.companySetting, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.payslip, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.journalLine, 'findMany').mockResolvedValueOnce([]);
      vi.spyOn(prisma.accountGroup, 'findMany').mockResolvedValueOnce([
        {
          id: 'grp-exp',
          companyId: COMPANY_ID,
          code: '5000',
          name: 'Operating Expenses',
          rootType: 'EXPENSE',
        },
      ] as any);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValueOnce('USD');

      const createSpy = vi.spyOn(prisma.accountLedger, 'create').mockImplementationOnce(
        (async ({ data }: any) => ({
          id: LEDGER_EXPENSE,
          ...data,
          group: { rootType: 'EXPENSE' },
        })) as any
      );

      const result = await ExpenseClaimService.getOrCreateDefaultLedgers(COMPANY_ID, approverUser);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(result.expenseLedger.name).toBe('General Operating & Travel Expenses');
      expect(result.expenseLedger.code).toBe('5110');
    });
  });

  // ============================================================================
  // AUDIT-LOW-2: Canonical PayrollPeriod locking in tx-safety & PayrollService
  // ============================================================================
  describe('AUDIT-LOW-2: PayrollPeriod canonical company-scoped locking', () => {
    it('lockAccountingRowForUpdate and lockAccountingRowForShare support PayrollPeriod with companyId predicate and UUID validation', async () => {
      const calls: Array<{ sql: string; values: any[] }> = [];
      const tx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
          calls.push({ sql: strings.join(' '), values });
          return [{ id: values[0] }];
        }),
      };

      await lockAccountingRowForUpdate(tx, 'PayrollPeriod', COMPANY_ID, PERIOD_ID);
      await lockAccountingRowForShare(tx, 'PayrollPeriod', COMPANY_ID, PERIOD_ID);

      expect(calls[0].sql).toContain('FROM "PayrollPeriod"');
      expect(calls[0].sql).toContain('"companyId"');
      expect(calls[0].sql).toContain('FOR UPDATE');
      expect(calls[0].values).toEqual([PERIOD_ID, COMPANY_ID]);

      expect(calls[1].sql).toContain('FROM "PayrollPeriod"');
      expect(calls[1].sql).toContain('"companyId"');
      expect(calls[1].sql).toContain('FOR SHARE');
      expect(calls[1].values).toEqual([PERIOD_ID, COMPANY_ID]);

      await expect(
        lockAccountingRowForUpdate(tx, 'PayrollPeriod', COMPANY_ID, 'not-a-uuid')
      ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_UUID' });
    });

    it('PayrollService.approveAccounts uses canonical company-scoped PayrollPeriod FOR UPDATE lock', async () => {
      const periodRecord = {
        id: PERIOD_ID,
        companyId: COMPANY_ID,
        year: 2026,
        month: 10,
        name: 'October 2026',
        status: 'PROCESSED',
        startDate: new Date('2026-10-01T00:00:00Z'),
        endDate: new Date('2026-10-31T00:00:00Z'),
        payslips: [{ id: 'ps-1', netPay: '1000.0000' }],
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(periodRecord as any);
      vi.spyOn(PayrollService as any, 'assertMonthEndedForPayroll').mockResolvedValue({
        eligible: true,
        companyTimezone: 'UTC',
        companyTodayStr: '2026-12-06',
        periodEndDateStr: '2026-10-31',
      });
      vi.spyOn(PayrollService, 'getPeriodById').mockResolvedValue({
        id: PERIOD_ID,
        status: 'ACCOUNTS_APPROVED',
      } as any);

      const lockCalls: Array<{ sql: string; values: any[] }> = [];
      const tx = {
        $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
          lockCalls.push({ sql: strings.join(' '), values });
          return [{ id: values[0] }];
        }),
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue({ status: 'PROCESSED', year: 2026, month: 10 }),
          update: vi.fn().mockResolvedValue({ ...periodRecord, status: 'ACCOUNTS_APPROVED' }),
        },
        company: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(tx));

      const approved = await PayrollService.approveAccounts(approverUser, PERIOD_ID, 'Reviewed');
      expect(approved.status).toBe('ACCOUNTS_APPROVED');
      expect(lockCalls).toHaveLength(1);
      expect(lockCalls[0].sql).toContain('FROM "PayrollPeriod"');
      expect(lockCalls[0].sql).toContain('"companyId"');
      expect(lockCalls[0].values).toEqual([PERIOD_ID, COMPANY_ID]);
    });
  });
});
