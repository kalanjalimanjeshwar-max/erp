import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { EmployeeAdvanceAllocationStatus, Prisma } from '@prisma/client';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CoaService } from '../../src/server/services/coa.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import {
  EmployeeAdvanceAllocationError,
  EmployeeAdvanceAllocationService,
  sumAllocatedAmounts,
} from '../../src/server/services/employee-advance-allocation.service.js';
import type { AuthUser, Role } from '../../src/shared/types.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_1 = '33333333-3333-4333-8333-333333333331';
const BRANCH_2 = '33333333-3333-4333-8333-333333333332';
const MAKER_ID = '44444444-4444-4444-8444-444444444441';
const CHECKER_ID = '44444444-4444-4444-8444-444444444442';
const VIEWER_ID = '44444444-4444-4444-8444-444444444443';
const BRANCH_ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const EMPLOYEE_USER_ID = '44444444-4444-4444-8444-444444444445';
const EMP_E1 = '55555555-5555-4555-8555-555555555501';
const VOUCHER_1 = '66666666-6666-4666-8666-666666666601';
const LINE_1 = '77777777-7777-4777-8777-777777777701';
const LEDGER_POOLED = '88888888-8888-4888-8888-888888888801';
const ALLOC_1 = '99999999-9999-4999-8999-999999999901';
const JOURNAL_1 = 'aaaa0001-1111-4111-8111-111111111111';
const REV_JOURNAL_1 = 'aaaa0002-1111-4111-8111-111111111111';

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: MAKER_ID,
    userId: MAKER_ID,
    companyId: COMPANY_A,
    email: 'maker@coreerp.test',
    fullName: 'Maker User',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
    defaultBranchId: null,
    allowedBranchIds: [],
    effectivePermissions: {
      PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    },
    ...overrides,
  };
}

const makerActor = makeActor({ id: MAKER_ID, userId: MAKER_ID });
const checkerActor = makeActor({
  id: CHECKER_ID,
  userId: CHECKER_ID,
  email: 'checker@coreerp.test',
  fullName: 'Checker User',
});
const branchAdminActor = makeActor({
  id: BRANCH_ADMIN_ID,
  userId: BRANCH_ADMIN_ID,
  role: 'BRANCH_ADMIN',
  defaultBranchId: BRANCH_1,
  allowedBranchIds: [BRANCH_1],
});
const employeeActor = makeActor({
  id: EMPLOYEE_USER_ID,
  userId: EMPLOYEE_USER_ID,
  role: 'EMPLOYEE',
});

function makeVoucher(overrides: Record<string, any> = {}) {
  return {
    id: VOUCHER_1,
    companyId: COMPANY_A,
    voucherNumber: 'PV-ADV-001',
    voucherDate: new Date('2026-12-01T00:00:00.000Z'),
    status: 'POSTED',
    category: 'EMPLOYEE_ADVANCE',
    currency: 'USD',
    amount: new Prisma.Decimal('1000.0000'),
    branchId: BRANCH_1,
    advanceLedgerId: LEDGER_POOLED,
    paidToLedgerId: LEDGER_POOLED,
    paymentFromLedgerId: '88888888-8888-4888-8888-888888888899',
    bankAccountId: null,
    journalEntryId: JOURNAL_1,
    narration: 'Pooled advance',
    payeeName: 'Staff Advance Pool',
    lines: [],
    ...overrides,
  };
}

function makeLedger(overrides: Record<string, any> = {}) {
  return {
    id: LEDGER_POOLED,
    companyId: COMPANY_A,
    code: '1250',
    name: 'Pooled Employee Advances',
    employeeId: null,
    paymentClassification: 'EMPLOYEE_ADVANCE',
    currency: 'USD',
    isActive: true,
    ...overrides,
  };
}

function makeEmployee(overrides: Record<string, any> = {}) {
  return {
    id: EMP_E1,
    companyId: COMPANY_A,
    employeeCode: 'EMP-001',
    fullName: 'Alice Worker',
    status: 'ACTIVE',
    branchId: BRANCH_1,
    previousEmployeeId: null,
    ...overrides,
  };
}

function makeAllocationRow(overrides: Record<string, any> = {}) {
  return {
    id: ALLOC_1,
    companyId: COMPANY_A,
    employeeId: EMP_E1,
    paymentVoucherId: VOUCHER_1,
    paymentVoucherLineId: null,
    advanceLedgerId: LEDGER_POOLED,
    currency: 'USD',
    allocatedAmount: new Prisma.Decimal('400.0000'),
    recoveredAmount: new Prisma.Decimal('0.0000'),
    remainingAmount: new Prisma.Decimal('400.0000'),
    status: EmployeeAdvanceAllocationStatus.DRAFT,
    notes: null,
    createdByUserId: MAKER_ID,
    approvedByUserId: null,
    approvedAt: null,
    releasedByUserId: null,
    releasedAt: null,
    releaseReason: null,
    voidedByUserId: null,
    voidedAt: null,
    voidReason: null,
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    updatedAt: new Date('2026-12-10T10:00:00.000Z'),
    employee: makeEmployee(),
    paymentVoucher: makeVoucher(),
    paymentVoucherLine: null,
    advanceLedger: makeLedger(),
    createdByUser: { id: MAKER_ID, fullName: 'Maker' },
    approvedByUser: null,
    releasedByUser: null,
    voidedByUser: null,
    finalSettlementRecoveries: [],
    ...overrides,
  };
}

describe('Phase 5E-B2-B Remediation Unit & HTTP RBAC Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
  });

  // --------------------------------------------------------------------------
  // H-1: PaymentVoucherService.reversePaymentVoucher blocks active allocations
  // --------------------------------------------------------------------------
  describe('H-1: PaymentVoucherService.reversePaymentVoucher active allocation guard', () => {
    const activeStatuses: EmployeeAdvanceAllocationStatus[] = [
      'DRAFT',
      'APPROVED',
      'PARTIALLY_RECOVERED',
      'RECOVERED',
    ];

    for (const status of activeStatuses) {
      it(`blocks voucher reversal with 409 when a ${status} allocation exists`, async () => {
        const updateMany = vi.fn();
        const findFirstAlloc = vi.fn().mockResolvedValue({ id: ALLOC_1, status });
        const reverseJournalSpy = vi.spyOn(JournalService, 'reverseJournal');

        const txMock: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: VOUCHER_1 }]),
          paymentVoucher: {
            findUnique: vi.fn().mockResolvedValue(makeVoucher()),
            updateMany,
          },
          employeeAdvanceAllocation: {
            findFirst: findFirstAlloc,
          },
        };

        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));

        await expect(
          PaymentVoucherService.reversePaymentVoucher(checkerActor, VOUCHER_1, 'Attempt reversal')
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS',
        });

        expect(findFirstAlloc).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              companyId: COMPANY_A,
              paymentVoucherId: VOUCHER_1,
              status: { in: ['DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED'] },
            },
          })
        );
        expect(reverseJournalSpy).not.toHaveBeenCalled();
        expect(updateMany).not.toHaveBeenCalled();
      });
    }

    it('allows voucher reversal when no active allocations exist (RELEASED/VOIDED/none)', async () => {
      const voucher = makeVoucher();
      const reversedVoucher = makeVoucher({
        status: 'REVERSED',
        reversalJournalEntryId: REV_JOURNAL_1,
      });
      const findFirstAlloc = vi.fn().mockResolvedValue(null);
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const reverseJournalSpy = vi.spyOn(JournalService, 'reverseJournal').mockResolvedValue({
        original: { id: JOURNAL_1, status: 'REVERSED' } as any,
        reversal: { id: REV_JOURNAL_1, voucherNumber: 'JV-REV-001', status: 'POSTED' } as any,
      });

      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: VOUCHER_1 }]),
        paymentVoucher: {
          findUnique: vi.fn().mockResolvedValue(voucher),
          findFirst: vi.fn().mockResolvedValue(reversedVoucher),
          updateMany,
        },
        employeeAdvanceAllocation: {
          findFirst: findFirstAlloc,
        },
      };

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));
      vi.spyOn(PaymentVoucherService, 'getPaymentVoucherById').mockResolvedValue({
        id: VOUCHER_1,
        status: 'REVERSED',
      } as any);

      const res = await PaymentVoucherService.reversePaymentVoucher(
        checkerActor,
        VOUCHER_1,
        'Only released/voided allocations existed'
      );

      expect(res.status).toBe('REVERSED');
      expect(reverseJournalSpy).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
    });
  });

  // --------------------------------------------------------------------------
  // M-1: COA deactivation guard & allocation ledger activity/currency checks
  // --------------------------------------------------------------------------
  describe('M-1: COA toggleLedgerStatus & allocation ledger activity/currency validation', () => {
    it('blocks deactivating an advance ledger referenced by any active EmployeeAdvanceAllocation', async () => {
      for (const status of ['DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED']) {
        const update = vi.fn();
        const findFirstAlloc = vi.fn().mockResolvedValue({ id: ALLOC_1, status });
        const txMock: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_POOLED }]),
          accountLedger: {
            findUnique: vi.fn().mockResolvedValue(makeLedger()),
            update,
          },
          paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
          companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
          employee: { findFirst: vi.fn().mockResolvedValue(null) },
          employeeAdvanceAllocation: { findFirst: findFirstAlloc },
        };

        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));

        await expect(
          CoaService.toggleLedgerStatus(checkerActor, LEDGER_POOLED, false)
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'ADVANCE_LEDGER_IN_USE',
        });

        expect(findFirstAlloc).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              companyId: COMPANY_A,
              advanceLedgerId: LEDGER_POOLED,
              status: { in: ['DRAFT', 'APPROVED', 'PARTIALLY_RECOVERED', 'RECOVERED'] },
            },
          })
        );
        expect(update).not.toHaveBeenCalled();
      }
    });

    it('allows deactivating an advance ledger when only RELEASED/VOIDED/no allocations exist', async () => {
      const update = vi.fn().mockResolvedValue(makeLedger({ isActive: false }));
      const txMock: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: LEDGER_POOLED }]),
        accountLedger: {
          findUnique: vi.fn().mockResolvedValue(makeLedger()),
          update,
        },
        paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
        companyBankAccount: { findFirst: vi.fn().mockResolvedValue(null) },
        employee: { findFirst: vi.fn().mockResolvedValue(null) },
        employeeAdvanceAllocation: { findFirst: vi.fn().mockResolvedValue(null) },
      };

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txMock));

      await CoaService.toggleLedgerStatus(checkerActor, LEDGER_POOLED, false);
      expect(update).toHaveBeenCalledWith({
        where: { id: LEDGER_POOLED },
        data: { isActive: false },
      });
    });

    it('rejects inactive advance ledger and currency mismatch during createAllocation and approveAllocation', async () => {
      // Inactive during create
      const txInactiveCreate: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        paymentVoucher: { findFirst: vi.fn().mockResolvedValue(makeVoucher()) },
        employee: { findFirst: vi.fn().mockResolvedValue(makeEmployee()) },
        accountLedger: { findFirst: vi.fn().mockResolvedValue(makeLedger({ isActive: false })) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txInactiveCreate));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'ADVANCE_LEDGER_INACTIVE' });

      // Currency mismatch during create
      const txCurrCreate: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        paymentVoucher: { findFirst: vi.fn().mockResolvedValue(makeVoucher({ currency: 'USD' })) },
        employee: { findFirst: vi.fn().mockResolvedValue(makeEmployee()) },
        accountLedger: { findFirst: vi.fn().mockResolvedValue(makeLedger({ currency: 'INR' })) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txCurrCreate));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'ADVANCE_LEDGER_CURRENCY_MISMATCH' });

      // Inactive before approve
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
        employeeId: EMP_E1,
        advanceLedgerId: LEDGER_POOLED,
      } as any);
      const txInactiveApprove: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(
            makeAllocationRow({ advanceLedger: makeLedger({ isActive: false }) })
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txInactiveApprove));
      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(checkerActor, ALLOC_1)
      ).rejects.toMatchObject({ statusCode: 409, code: 'ADVANCE_LEDGER_INACTIVE' });

      // Currency mismatch before approve
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
        employeeId: EMP_E1,
        advanceLedgerId: LEDGER_POOLED,
      } as any);
      const txCurrApprove: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(
            makeAllocationRow({ advanceLedger: makeLedger({ currency: 'EUR' }) })
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txCurrApprove));
      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(checkerActor, ALLOC_1)
      ).rejects.toMatchObject({ statusCode: 409, code: 'ADVANCE_LEDGER_CURRENCY_MISMATCH' });
    });
  });

  // --------------------------------------------------------------------------
  // M-2: Multi-line voucher requires explicit paymentVoucherLineId
  // --------------------------------------------------------------------------
  describe('M-2: Multi-line voucher header-level allocation blocked', () => {
    it('suppresses header ledger fields in listEligibleVouchers when lines exist and caps line availability by voucher remaining', async () => {
      vi.spyOn(prisma.paymentVoucher, 'findMany').mockResolvedValueOnce([
        {
          ...makeVoucher({ amount: new Prisma.Decimal('500.0000') }),
          advanceLedger: makeLedger(),
          paidToLedger: makeLedger(),
          lines: [
            {
              id: LINE_1,
              lineNumber: 1,
              amount: new Prisma.Decimal('400.0000'),
              description: 'Line 1',
              ledger: makeLedger(),
              advanceLedger: makeLedger(),
            },
          ],
        },
      ] as any);
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findMany').mockResolvedValueOnce([
        {
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: null, // hypothetical legacy header row consuming 300
          allocatedAmount: new Prisma.Decimal('300.0000'),
        },
      ] as any);

      const res = await EmployeeAdvanceAllocationService.listEligibleVouchers(makerActor);
      expect(res).toHaveLength(1);
      expect(res[0].hasLines).toBe(true);
      expect(res[0].headerAdvanceLedgerId).toBeNull();
      expect(res[0].availableAmount).toBe('200.0000');
      // Effective line availability capped to voucher remaining (200.0000 < 400.0000)
      expect(res[0].lines[0].availableAmount).toBe('200.0000');
    });

    it('rejects header-level createAllocation and approveAllocation on a multi-line voucher', async () => {
      const txCreate: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        paymentVoucher: {
          findFirst: vi.fn().mockResolvedValue(makeVoucher({ lines: [{ id: LINE_1 }] })),
        },
        employee: { findFirst: vi.fn().mockResolvedValue(makeEmployee()) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txCreate));

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({ statusCode: 400, code: 'LINE_SELECTION_REQUIRED' });

      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
        employeeId: EMP_E1,
        advanceLedgerId: LEDGER_POOLED,
      } as any);
      const txApprove: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(
            makeAllocationRow({ paymentVoucher: makeVoucher({ lines: [{ id: LINE_1 }] }) })
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txApprove));

      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(checkerActor, ALLOC_1)
      ).rejects.toMatchObject({ statusCode: 409, code: 'LINE_SELECTION_REQUIRED' });
    });
  });

  // --------------------------------------------------------------------------
  // M-5: Fail-closed stored Decimal validation
  // --------------------------------------------------------------------------
  describe('M-5: Fail-closed INVALID_STORED_AMOUNT validation', () => {
    it('sumAllocatedAmounts rejects null, malformed strings, zero, and negative values', () => {
      for (const bad of [null, undefined, 'abc', 'NaN', '0.0000', '-5.0000']) {
        expect(() => sumAllocatedAmounts([{ allocatedAmount: bad }])).toThrowError(
          EmployeeAdvanceAllocationError
        );
        try {
          sumAllocatedAmounts([{ allocatedAmount: bad }]);
        } catch (err: any) {
          expect(err.code).toBe('INVALID_STORED_AMOUNT');
          expect(err.statusCode).toBe(500);
        }
      }
      expect(
        sumAllocatedAmounts([
          { allocatedAmount: new Prisma.Decimal('10.2500') },
          { allocatedAmount: '20.7500' },
        ]).toFixed(4)
      ).toBe('31.0000');
    });

    it('createAllocation fails closed on malformed voucher.amount and line.amount', async () => {
      const txBadVoucher: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        paymentVoucher: {
          findFirst: vi.fn().mockResolvedValue(makeVoucher({ amount: 'NOT_A_DECIMAL' })),
        },
        employee: { findFirst: vi.fn().mockResolvedValue(makeEmployee()) },
        accountLedger: { findFirst: vi.fn().mockResolvedValue(makeLedger()) },
        employeeAdvanceAllocation: { findMany: vi.fn().mockResolvedValue([]) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txBadVoucher));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '10.0000',
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'INVALID_STORED_AMOUNT' });

      const txBadLine: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        paymentVoucher: {
          findFirst: vi.fn().mockResolvedValue(makeVoucher({ lines: [{ id: LINE_1 }] })),
        },
        employee: { findFirst: vi.fn().mockResolvedValue(makeEmployee()) },
        paymentVoucherLine: {
          findFirst: vi.fn().mockResolvedValue({
            id: LINE_1,
            paymentVoucherId: VOUCHER_1,
            lineNumber: 1,
            ledgerId: LEDGER_POOLED,
            advanceLedgerId: LEDGER_POOLED,
            amount: null,
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txBadLine));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: '10.0000',
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'INVALID_STORED_AMOUNT' });
    });

    it('approveAllocation, releaseAllocation, and voidAllocation fail closed on malformed stored amounts', async () => {
      // approve malformed allocatedAmount
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
        employeeId: EMP_E1,
        advanceLedgerId: LEDGER_POOLED,
      } as any);
      const txApproveBad: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(makeAllocationRow({ allocatedAmount: 'CORRUPT' })),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txApproveBad));
      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(checkerActor, ALLOC_1)
      ).rejects.toMatchObject({ statusCode: 500, code: 'INVALID_STORED_AMOUNT' });

      // release malformed recoveredAmount (must NOT coerce to 0)
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
      } as any);
      const txReleaseBad: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(
            makeAllocationRow({
              status: EmployeeAdvanceAllocationStatus.APPROVED,
              recoveredAmount: null,
            })
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txReleaseBad));
      await expect(
        EmployeeAdvanceAllocationService.releaseAllocation(checkerActor, ALLOC_1, 'Reason')
      ).rejects.toMatchObject({ statusCode: 500, code: 'INVALID_STORED_AMOUNT' });

      // void malformed recoveredAmount (must NOT coerce to 0)
      vi.spyOn(prisma.employeeAdvanceAllocation, 'findFirst').mockResolvedValueOnce({
        id: ALLOC_1,
        paymentVoucherId: VOUCHER_1,
      } as any);
      const txVoidBad: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: 'ok' }]),
        employeeAdvanceAllocation: {
          findFirst: vi.fn().mockResolvedValue(
            makeAllocationRow({
              status: EmployeeAdvanceAllocationStatus.APPROVED,
              recoveredAmount: 'BAD',
            })
          ),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txVoidBad));
      await expect(
        EmployeeAdvanceAllocationService.voidAllocation(checkerActor, ALLOC_1, 'Reason')
      ).rejects.toMatchObject({ statusCode: 500, code: 'INVALID_STORED_AMOUNT' });
    });
  });

  // --------------------------------------------------------------------------
  // M-4 & M-3(#12): Paginated employee lookup & Express HTTP RBAC middleware
  // --------------------------------------------------------------------------
  describe('M-4 & Express HTTP Route/Middleware RBAC', () => {
    const app = createApp();

    function mockPerm(allowed: Record<string, boolean>) {
      vi.spyOn(prisma.rolePermission, 'findUnique').mockImplementation((async (args: any) => {
        const key = `${args.where.companyId_role_module_action.role}:${args.where.companyId_role_module_action.module}:${args.where.companyId_role_module_action.action}`;
        if (key in allowed) {
          return { isGranted: allowed[key] } as any;
        }
        return null;
      }) as any);
    }

    it('returns minimal employee identity fields only, honors pagination >200 & clamps limit <= 100, and scopes by company/branch', async () => {
      const findMany = vi.fn().mockResolvedValue([
        {
          id: EMP_E1,
          employeeCode: 'EMP-205',
          fullName: 'Page Nine Worker',
          status: 'ACTIVE',
          branchId: BRANCH_1,
          previousEmployeeId: null,
        },
      ]);
      const count = vi.fn().mockResolvedValue(250);
      vi.spyOn(prisma.employee, 'findMany').mockImplementation(findMany as any);
      vi.spyOn(prisma.employee, 'count').mockImplementation(count as any);

      const res = await EmployeeAdvanceAllocationService.listAllocationEmployeeOptions(
        branchAdminActor,
        { search: 'Page Nine', page: 9, limit: 250 }
      );

      expect(res.total).toBe(250);
      expect(res.page).toBe(9);
      expect(res.limit).toBe(100); // clamped
      expect(res.totalPages).toBe(3);
      expect(Object.keys(res.items[0]).sort()).toEqual([
        'branchId',
        'employeeCode',
        'fullName',
        'id',
        'previousEmployeeId',
        'status',
      ]);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            branchId: BRANCH_1,
          }),
          skip: 800,
          take: 100,
        })
      );
      expect(findMany.mock.calls[0][0].where.companyId).not.toBe(COMPANY_B);
      expect(findMany.mock.calls[0][0].where.branchId).not.toBe(BRANCH_2);
    });

    it('enforces unauthenticated 401, EMPLOYEE 403, BRANCH_ADMIN 403, and allows Finance VIEW without EMPLOYEE:VIEW on /api/advance-allocations/employees', async () => {
      // Unauthenticated
      const unauth = await request(app).get('/api/advance-allocations/employees');
      expect(unauth.status).toBe(401);

      // Stub token verification so requireAuth proceeds to validateSessionUser
      vi.spyOn(AuthService, 'verifySessionToken').mockReturnValue({
        userId: VIEWER_ID,
        companyId: COMPANY_A,
        role: 'VICE_ADMIN' as Role,
        tokenVersion: 1,
      } as any);

      // EMPLOYEE denied
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(employeeActor);
      const empRes = await request(app)
        .get('/api/advance-allocations/employees')
        .set('Authorization', 'Bearer tok');
      expect(empRes.status).toBe(403);
      expect(empRes.body.error.code).toBe('FORBIDDEN_PERMISSION_DENIED');

      // BRANCH_ADMIN denied (company-wide enforced)
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(branchAdminActor);
      mockPerm({ 'BRANCH_ADMIN:PAYMENT_VOUCHER:VIEW': true });
      const baRes = await request(app)
        .get('/api/advance-allocations/employees')
        .set('Authorization', 'Bearer tok');
      expect(baRes.status).toBe(403);

      // Finance user with PAYMENT_VOUCHER:VIEW ONLY (no EMPLOYEE:VIEW, no CREATE/APPROVE)
      const financeViewer = makeActor({
        id: VIEWER_ID,
        userId: VIEWER_ID,
        role: 'VICE_ADMIN' as Role,
      });
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(financeViewer);
      mockPerm({
        'VICE_ADMIN:PAYMENT_VOUCHER:VIEW': true,
        'VICE_ADMIN:EMPLOYEE:VIEW': false,
        'VICE_ADMIN:PAYMENT_VOUCHER:CREATE': false,
        'VICE_ADMIN:PAYMENT_VOUCHER:APPROVE': false,
      });
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValueOnce([
        {
          id: EMP_E1,
          employeeCode: 'EMP-001',
          fullName: 'Alice Worker',
          status: 'ACTIVE',
          branchId: BRANCH_1,
          previousEmployeeId: null,
        },
      ] as any);
      vi.spyOn(prisma.employee, 'count').mockResolvedValueOnce(1);

      // Route ordering check: /employees does NOT collide with /:id
      const okEmp = await request(app)
        .get('/api/advance-allocations/employees?page=1&limit=25')
        .set('Authorization', 'Bearer tok');
      expect(okEmp.status).toBe(200);
      expect(okEmp.body.items).toHaveLength(1);

      // Invalid pagination param -> 400
      const badPage = await request(app)
        .get('/api/advance-allocations/employees?page=0')
        .set('Authorization', 'Bearer tok');
      expect(badPage.status).toBe(400);

      // Viewer cannot mutate
      const deniedCreate = await request(app)
        .post('/api/advance-allocations')
        .set('Authorization', 'Bearer tok')
        .send({
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '10.0000',
        });
      expect(deniedCreate.status).toBe(403);

      const deniedApprove = await request(app)
        .post(`/api/advance-allocations/${ALLOC_1}/approve`)
        .set('Authorization', 'Bearer tok');
      expect(deniedApprove.status).toBe(403);

      const deniedRelease = await request(app)
        .post(`/api/advance-allocations/${ALLOC_1}/release`)
        .set('Authorization', 'Bearer tok')
        .send({ reason: 'Try' });
      expect(deniedRelease.status).toBe(403);

      const deniedVoid = await request(app)
        .post(`/api/advance-allocations/${ALLOC_1}/void`)
        .set('Authorization', 'Bearer tok')
        .send({ reason: 'Try' });
      expect(deniedVoid.status).toBe(403);
    });
  });
});
