import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmployeeAdvanceAllocationStatus, FinalSettlementStatus, Prisma } from '@prisma/client';
import { prisma } from '../../src/server/db/client.js';
import {
  ADVANCE_ALLOCATION_AUDIT_ENTITY,
  computeRecoveryStateTransition,
  computeReversalStateTransition,
  EmployeeAdvanceAllocationError,
  EmployeeAdvanceAllocationService,
} from '../../src/server/services/employee-advance-allocation.service.js';
import { EmployeeAdvanceAllocationController } from '../../src/server/controllers/employee-advance-allocation.controller.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import type { AuthUser } from '../../src/shared/types.js';

vi.mock('../../src/server/db/client.js', () => {
  const mockPrisma: any = {
    paymentVoucher: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    paymentVoucherLine: {
      findFirst: vi.fn(),
    },
    employee: {
      findFirst: vi.fn(),
    },
    accountLedger: {
      findFirst: vi.fn(),
    },
    employeeAdvanceAllocation: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    finalSettlementAdvanceRecovery: {
      findFirst: vi.fn(),
    },
    auditLog: {
      findMany: vi.fn(),
      create: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(async (cb: any) => (typeof cb === 'function' ? cb(mockPrisma) : cb)),
  };
  return { prisma: mockPrisma };
});

vi.mock('../../src/server/services/audit.service.js', () => ({
  AuditService: {
    log: vi.fn(),
  },
}));

const db = prisma as any;

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_1 = '33333333-3333-4333-8333-333333333331';
const MAKER_ID = '44444444-4444-4444-8444-444444444441';
const CHECKER_ID = '44444444-4444-4444-8444-444444444442';
const BRANCH_ADMIN_ID = '44444444-4444-4444-8444-444444444443';
const EMPLOYEE_USER_ID = '44444444-4444-4444-8444-444444444444';

const EMP_E1 = '55555555-5555-4555-8555-555555555501';
const EMP_E2 = '55555555-5555-4555-8555-555555555502';
const EMP_E3 = '55555555-5555-4555-8555-555555555503';

const VOUCHER_1 = '66666666-6666-4666-8666-666666666601';
const VOUCHER_2 = '66666666-6666-4666-8666-666666666602';
const LINE_1 = '77777777-7777-4777-8777-777777777701';
const LEDGER_POOLED = '88888888-8888-4888-8888-888888888801';
const LEDGER_DEDICATED_E1 = '88888888-8888-4888-8888-888888888802';
const ALLOC_1 = '99999999-9999-4999-8999-999999999901';
const ALLOC_2 = '99999999-9999-4999-8999-999999999902';

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: MAKER_ID,
    companyId: COMPANY_A,
    email: 'maker@coreerp.test',
    fullName: 'Maker User',
    role: 'ADMIN',
    isActive: true,
    defaultBranchId: null,
    allowedBranchIds: [],
    effectivePermissions: {
      PAYMENT_VOUCHER: { VIEW: true, CREATE: true, EDIT: true, APPROVE: true },
    },
    ...overrides,
  } as AuthUser;
}

const makerActor = makeActor({ id: MAKER_ID, email: 'maker@coreerp.test', fullName: 'Maker' });
const checkerActor = makeActor({
  id: CHECKER_ID,
  email: 'checker@coreerp.test',
  fullName: 'Checker',
});
const branchAdminActor = makeActor({
  id: BRANCH_ADMIN_ID,
  role: 'BRANCH_ADMIN',
  defaultBranchId: BRANCH_1,
  allowedBranchIds: [BRANCH_1],
  email: 'branch@coreerp.test',
  fullName: 'Branch Admin',
});
const employeeActor = makeActor({
  id: EMPLOYEE_USER_ID,
  role: 'EMPLOYEE',
  email: 'emp@coreerp.test',
  fullName: 'Employee User',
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
    narration: 'Pooled advance payout',
    payeeName: 'Staff Advance Pool',
    lines: [],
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
    notes: 'Travel advance',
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

function extractSqlTableFromCall(callArgs: unknown[]): string {
  const queryArg = callArgs[0] as any;
  const text = Array.isArray(queryArg)
    ? queryArg.join(' ')
    : queryArg?.strings
    ? queryArg.strings.join(' ')
    : String(queryArg ?? '');
  if (text.includes('"PaymentVoucher"')) return 'PaymentVoucher';
  if (text.includes('"EmployeeAdvanceAllocation"')) return 'EmployeeAdvanceAllocation';
  if (text.includes('"Employee"')) return 'Employee';
  if (text.includes('"AccountLedger"')) return 'AccountLedger';
  return text;
}

describe('Phase 5E-B2-B: EmployeeAdvanceAllocationService & Controller Unit Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.$queryRaw.mockResolvedValue([{ id: 'locked' }]);
    db.$transaction.mockImplementation(async (cb: any) =>
      typeof cb === 'function' ? cb(db) : cb
    );
    (AuditService.log as any).mockResolvedValue(undefined);
  });

  // --------------------------------------------------------------------------
  // Creation & Attribution
  // --------------------------------------------------------------------------
  describe('createAllocation', () => {
    it('creates a valid header-level allocation from a pooled POSTED advance voucher in canonical lock order', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([]);
      db.employeeAdvanceAllocation.create.mockResolvedValue(
        makeAllocationRow({ allocatedAmount: new Prisma.Decimal('350.1234'), remainingAmount: new Prisma.Decimal('350.1234') })
      );

      const result = await EmployeeAdvanceAllocationService.createAllocation(
        makerActor,
        {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '350.1234',
          notes: 'Field travel',
        },
        'corr-1'
      );

      expect(result.status).toBe('DRAFT');
      expect(result.allocatedAmount).toBe('350.1234');
      expect(result.recoveredAmount).toBe('0.0000');
      expect(result.remainingAmount).toBe('350.1234');
      expect(result.isPooledAdvanceLedger).toBe(true);

      const lockOrder = db.$queryRaw.mock.calls.map(extractSqlTableFromCall);
      expect(lockOrder).toEqual(['PaymentVoucher', 'Employee', 'AccountLedger']);

      expect(AuditService.log).toHaveBeenCalledTimes(1);
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: COMPANY_A,
          entity: ADVANCE_ALLOCATION_AUDIT_ENTITY,
          action: 'EMPLOYEE_ADVANCE_ALLOCATION_CREATED',
          correlationId: 'corr-1',
        }),
        db
      );
    });

    it('supports valid line-level allocation when voucher header ledger is null (M-1 parity)', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(
        makeVoucher({
          advanceLedgerId: null,
          paidToLedgerId: null,
          lines: [{ id: LINE_1, paymentVoucherId: VOUCHER_1 }],
        })
      );
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.paymentVoucherLine.findFirst.mockResolvedValue({
        id: LINE_1,
        paymentVoucherId: VOUCHER_1,
        lineNumber: 1,
        amount: new Prisma.Decimal('600.0000'),
        advanceLedgerId: LEDGER_POOLED,
        ledgerId: LEDGER_POOLED,
      });
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([]);
      db.employeeAdvanceAllocation.create.mockResolvedValue(
        makeAllocationRow({
          paymentVoucherLineId: LINE_1,
          paymentVoucherLine: { id: LINE_1, lineNumber: 1 },
          allocatedAmount: new Prisma.Decimal('250.0000'),
          remainingAmount: new Prisma.Decimal('250.0000'),
        })
      );

      const result = await EmployeeAdvanceAllocationService.createAllocation(makerActor, {
        employeeId: EMP_E1,
        paymentVoucherId: VOUCHER_1,
        paymentVoucherLineId: LINE_1,
        allocatedAmount: '250.0000',
      });

      expect(result.paymentVoucherLineId).toBe(LINE_1);
      expect(result.allocatedAmount).toBe('250.0000');
    });

    it('rejects header-level allocation when voucher header has no explicit advance ledger (M-1)', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(
        makeVoucher({ advanceLedgerId: null, paidToLedgerId: null })
      );
      db.employee.findFirst.mockResolvedValue(makeEmployee());

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'MISSING_HEADER_ADVANCE_LEDGER',
        statusCode: 400,
      });
    });

    it('rejects pooled advance allocation without explicit employeeId', async () => {
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: '',
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toBeInstanceOf(EmployeeAdvanceAllocationError);
    });

    it('rejects duplicate active header allocation for the same employee and voucher', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([
        {
          id: ALLOC_2,
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: null,
          allocatedAmount: new Prisma.Decimal('200.0000'),
          status: EmployeeAdvanceAllocationStatus.APPROVED,
        },
      ]);

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'DUPLICATE_ACTIVE_ALLOCATION',
        statusCode: 409,
      });
    });

    it('rejects duplicate active line allocation for the same employee, voucher, and line', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.paymentVoucherLine.findFirst.mockResolvedValue({
        id: LINE_1,
        paymentVoucherId: VOUCHER_1,
        lineNumber: 1,
        amount: new Prisma.Decimal('500.0000'),
        advanceLedgerId: LEDGER_POOLED,
        ledgerId: LEDGER_POOLED,
      });
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([
        {
          id: ALLOC_2,
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: new Prisma.Decimal('150.0000'),
          status: EmployeeAdvanceAllocationStatus.DRAFT,
        },
      ]);

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'DUPLICATE_ACTIVE_ALLOCATION',
        statusCode: 409,
      });
    });

    it('maps PostgreSQL unique violation (23505) to 409 DUPLICATE_ACTIVE_ALLOCATION', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([]);
      db.employeeAdvanceAllocation.create.mockRejectedValue({ code: '23505' });

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'DUPLICATE_ACTIVE_ALLOCATION',
        statusCode: 409,
      });
    });

    it('enforces exact Decimal(18, 4) voucher capacity and rejects 0.0001 overflow', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(
        makeVoucher({ amount: new Prisma.Decimal('1000.0000') })
      );
      db.employee.findFirst.mockResolvedValue(makeEmployee({ id: EMP_E2 }));
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([
        {
          id: ALLOC_2,
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: null,
          allocatedAmount: new Prisma.Decimal('700.0000'),
          status: EmployeeAdvanceAllocationStatus.APPROVED,
        },
      ]);

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E2,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '300.0001',
        })
      ).rejects.toMatchObject({
        code: 'EXCEEDS_VOUCHER_CAPACITY',
      });
    });

    it('enforces exact line capacity even when voucher header has ample total amount', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(
        makeVoucher({ amount: new Prisma.Decimal('1000.0000') })
      );
      db.employee.findFirst.mockResolvedValue(makeEmployee({ id: EMP_E2 }));
      db.paymentVoucherLine.findFirst.mockResolvedValue({
        id: LINE_1,
        paymentVoucherId: VOUCHER_1,
        lineNumber: 1,
        amount: new Prisma.Decimal('300.0000'),
        advanceLedgerId: LEDGER_POOLED,
        ledgerId: LEDGER_POOLED,
      });
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([
        {
          id: ALLOC_2,
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: new Prisma.Decimal('200.0000'),
          status: EmployeeAdvanceAllocationStatus.APPROVED,
        },
      ]);

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E2,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: '100.0001',
        })
      ).rejects.toMatchObject({
        code: 'EXCEEDS_LINE_CAPACITY',
      });
    });

    it('rejects voucher line belonging to a different voucher (VOUCHER_LINE_MISMATCH)', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.paymentVoucherLine.findFirst.mockResolvedValue({
        id: LINE_1,
        paymentVoucherId: VOUCHER_2,
        lineNumber: 1,
        amount: new Prisma.Decimal('300.0000'),
        advanceLedgerId: LEDGER_POOLED,
        ledgerId: LEDGER_POOLED,
      });

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          paymentVoucherLineId: LINE_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'VOUCHER_LINE_MISMATCH',
      });
    });

    it('rejects cross-employee dedicated advance ledger attribution', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(
        makeVoucher({ advanceLedgerId: LEDGER_DEDICATED_E1, paidToLedgerId: LEDGER_DEDICATED_E1 })
      );
      db.employee.findFirst.mockResolvedValue(makeEmployee({ id: EMP_E2 }));
      db.accountLedger.findFirst.mockResolvedValue(
        makeLedger({ id: LEDGER_DEDICATED_E1, employeeId: EMP_E1 })
      );

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E2,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({
        code: 'ADVANCE_LEDGER_EMPLOYEE_MISMATCH',
      });
    });

    it('rejects non-POSTED or wrong-category payment vouchers', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher({ status: 'DRAFT' }));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toBeInstanceOf(EmployeeAdvanceAllocationError);

      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher({ category: 'EXPENSE' }));
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(makerActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toBeInstanceOf(EmployeeAdvanceAllocationError);
    });

    it('enforces cross-company isolation when voucher or employee is outside actor company', async () => {
      db.paymentVoucher.findFirst.mockResolvedValue(null);
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(
          makeActor({ companyId: COMPANY_B }),
          {
            employeeId: EMP_E1,
            paymentVoucherId: VOUCHER_1,
            allocatedAmount: '100.0000',
          }
        )
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('rejects EMPLOYEE and BRANCH_ADMIN mutation attempts with 403 FORBIDDEN', async () => {
      await expect(
        EmployeeAdvanceAllocationService.createAllocation(employeeActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });

      await expect(
        EmployeeAdvanceAllocationService.createAllocation(branchAdminActor, {
          employeeId: EMP_E1,
          paymentVoucherId: VOUCHER_1,
          allocatedAmount: '100.0000',
        })
      ).rejects.toMatchObject({ code: 'COMPANY_WIDE_ROLE_REQUIRED', statusCode: 403 });
    });
  });

  // --------------------------------------------------------------------------
  // Four-Eyes Approval & Concurrency
  // --------------------------------------------------------------------------
  describe('approveAllocation', () => {
    it('blocks creator from approving their own allocation (four-eyes violation)', async () => {
      db.employeeAdvanceAllocation.findFirst.mockResolvedValue(
        makeAllocationRow({ createdByUserId: MAKER_ID, status: EmployeeAdvanceAllocationStatus.DRAFT })
      );

      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(makerActor, ALLOC_1)
      ).rejects.toMatchObject({
        code: 'FOUR_EYES_VIOLATION',
        statusCode: 403,
      });
    });

    it('approves atomically with independent checker in canonical lock order and writes audit log', async () => {
      const draftRow = makeAllocationRow({
        createdByUserId: MAKER_ID,
        status: EmployeeAdvanceAllocationStatus.DRAFT,
      });
      const approvedRow = makeAllocationRow({
        createdByUserId: MAKER_ID,
        approvedByUserId: CHECKER_ID,
        approvedAt: new Date('2026-12-11T09:00:00.000Z'),
        status: EmployeeAdvanceAllocationStatus.APPROVED,
        approvedByUser: { id: CHECKER_ID, fullName: 'Checker' },
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({
          id: ALLOC_1,
          paymentVoucherId: VOUCHER_1,
          employeeId: EMP_E1,
          advanceLedgerId: LEDGER_POOLED,
        })
        .mockResolvedValueOnce(draftRow)
        .mockResolvedValueOnce(approvedRow);
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([draftRow]);
      db.employeeAdvanceAllocation.updateMany.mockResolvedValue({ count: 1 });

      const result = await EmployeeAdvanceAllocationService.approveAllocation(
        checkerActor,
        ALLOC_1,
        'corr-approve'
      );

      expect(result.status).toBe('APPROVED');
      expect(result.approvedByUserId).toBe(CHECKER_ID);

      const lockOrder = db.$queryRaw.mock.calls.map(extractSqlTableFromCall);
      expect(lockOrder).toEqual([
        'PaymentVoucher',
        'EmployeeAdvanceAllocation',
        'Employee',
        'AccountLedger',
      ]);

      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'EMPLOYEE_ADVANCE_ALLOCATION_APPROVED',
          userId: CHECKER_ID,
          correlationId: 'corr-approve',
        }),
        db
      );
    });

    it('rejects concurrent approval conflict when updateMany count is 0', async () => {
      const draftRow = makeAllocationRow({
        createdByUserId: MAKER_ID,
        status: EmployeeAdvanceAllocationStatus.DRAFT,
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({
          id: ALLOC_1,
          paymentVoucherId: VOUCHER_1,
          employeeId: EMP_E1,
          advanceLedgerId: LEDGER_POOLED,
        })
        .mockResolvedValueOnce(draftRow);
      db.paymentVoucher.findFirst.mockResolvedValue(makeVoucher());
      db.employee.findFirst.mockResolvedValue(makeEmployee());
      db.accountLedger.findFirst.mockResolvedValue(makeLedger());
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([draftRow]);
      db.employeeAdvanceAllocation.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        EmployeeAdvanceAllocationService.approveAllocation(checkerActor, ALLOC_1)
      ).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
        statusCode: 409,
      });
    });
  });

  // --------------------------------------------------------------------------
  // Release & Void
  // --------------------------------------------------------------------------
  describe('releaseAllocation & voidAllocation', () => {
    it('requires a non-blank reason for both release and void', async () => {
      await expect(
        EmployeeAdvanceAllocationService.releaseAllocation(checkerActor, ALLOC_1, '   ')
      ).rejects.toMatchObject({ code: 'RELEASE_REASON_REQUIRED' });

      await expect(
        EmployeeAdvanceAllocationService.voidAllocation(checkerActor, ALLOC_1, '')
      ).rejects.toMatchObject({ code: 'VOID_REASON_REQUIRED' });
    });

    it('releases an APPROVED allocation with zero recovery and logs audit record', async () => {
      const approvedRow = makeAllocationRow({
        status: EmployeeAdvanceAllocationStatus.APPROVED,
        approvedByUserId: CHECKER_ID,
        approvedAt: new Date('2026-12-11T09:00:00.000Z'),
      });
      const releasedRow = makeAllocationRow({
        status: EmployeeAdvanceAllocationStatus.RELEASED,
        releasedByUserId: CHECKER_ID,
        releasedAt: new Date('2026-12-12T09:00:00.000Z'),
        releaseReason: 'Employee cancelled trip',
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(approvedRow)
        .mockResolvedValueOnce(releasedRow);
      db.finalSettlementAdvanceRecovery.findFirst.mockResolvedValue(null);
      db.employeeAdvanceAllocation.updateMany.mockResolvedValue({ count: 1 });

      const result = await EmployeeAdvanceAllocationService.releaseAllocation(
        checkerActor,
        ALLOC_1,
        'Employee cancelled trip'
      );

      expect(result.status).toBe('RELEASED');
      expect(result.releaseReason).toBe('Employee cancelled trip');
      expect(AuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'EMPLOYEE_ADVANCE_ALLOCATION_RELEASED' }),
        db
      );
    });

    it('rejects release and void when recoveredAmount > 0', async () => {
      const partialRow = makeAllocationRow({
        status: EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
        recoveredAmount: new Prisma.Decimal('100.0000'),
        remainingAmount: new Prisma.Decimal('300.0000'),
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(partialRow);

      await expect(
        EmployeeAdvanceAllocationService.releaseAllocation(checkerActor, ALLOC_1, 'Try release')
      ).rejects.toMatchObject({ code: 'ALLOCATION_HAS_RECOVERY' });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(partialRow);

      await expect(
        EmployeeAdvanceAllocationService.voidAllocation(checkerActor, ALLOC_1, 'Try void')
      ).rejects.toMatchObject({ code: 'ALLOCATION_HAS_RECOVERY' });
    });

    it('rejects release and void when an active FinalSettlementAdvanceRecovery exists', async () => {
      const approvedRow = makeAllocationRow({
        status: EmployeeAdvanceAllocationStatus.APPROVED,
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(approvedRow);
      db.finalSettlementAdvanceRecovery.findFirst.mockResolvedValue({ id: 'rec-active' });

      await expect(
        EmployeeAdvanceAllocationService.releaseAllocation(checkerActor, ALLOC_1, 'Reason')
      ).rejects.toMatchObject({ code: 'ALLOCATION_HAS_ACTIVE_RECOVERY' });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(approvedRow);
      db.finalSettlementAdvanceRecovery.findFirst.mockResolvedValue({ id: 'rec-active' });

      await expect(
        EmployeeAdvanceAllocationService.voidAllocation(checkerActor, ALLOC_1, 'Reason')
      ).rejects.toMatchObject({ code: 'ALLOCATION_HAS_ACTIVE_RECOVERY' });
    });

    it('voids a DRAFT allocation and stores voidedByUserId, while tolerating null voidedByUserId on read', async () => {
      const draftRow = makeAllocationRow({ status: EmployeeAdvanceAllocationStatus.DRAFT });
      const voidedRow = makeAllocationRow({
        status: EmployeeAdvanceAllocationStatus.VOIDED,
        voidedByUserId: CHECKER_ID,
        voidedAt: new Date('2026-12-12T09:00:00.000Z'),
        voidReason: 'Created in error',
      });

      db.employeeAdvanceAllocation.findFirst
        .mockResolvedValueOnce({ id: ALLOC_1, paymentVoucherId: VOUCHER_1 })
        .mockResolvedValueOnce(draftRow)
        .mockResolvedValueOnce(voidedRow);
      db.finalSettlementAdvanceRecovery.findFirst.mockResolvedValue(null);
      db.employeeAdvanceAllocation.updateMany.mockResolvedValue({ count: 1 });

      const result = await EmployeeAdvanceAllocationService.voidAllocation(
        checkerActor,
        ALLOC_1,
        'Created in error'
      );
      expect(result.status).toBe('VOIDED');
      expect(result.voidedByUserId).toBe(CHECKER_ID);

      // Historical row with nullable voidedByUserId reads safely
      db.employeeAdvanceAllocation.findFirst.mockResolvedValueOnce(
        makeAllocationRow({
          status: EmployeeAdvanceAllocationStatus.VOIDED,
          voidedByUserId: null,
          voidedByUser: null,
          voidedAt: new Date('2026-12-12T09:00:00.000Z'),
          voidReason: 'Historical migration void',
        })
      );
      db.employeeAdvanceAllocation.findMany.mockResolvedValueOnce([]);
      db.auditLog.findMany.mockResolvedValueOnce([]);

      const detail = await EmployeeAdvanceAllocationService.getAllocationById(checkerActor, ALLOC_1);
      expect(detail.voidedByUserId).toBeNull();
      expect(detail.voidedByUserName).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // E1/E2/E3 Employment Isolation & Redaction
  // --------------------------------------------------------------------------
  describe('Employment Isolation & BRANCH_ADMIN Redaction', () => {
    it('queries eligible settlement allocations strictly for a single employeeId (never traverses previousEmployeeId)', async () => {
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([
        makeAllocationRow({
          employeeId: EMP_E3,
          employee: makeEmployee({ id: EMP_E3, previousEmployeeId: EMP_E2 }),
          status: EmployeeAdvanceAllocationStatus.APPROVED,
        }),
      ]);

      await EmployeeAdvanceAllocationService.getEligibleAllocationsForSettlement(
        checkerActor,
        EMP_E3
      );

      expect(db.employeeAdvanceAllocation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: COMPANY_A,
            employeeId: EMP_E3,
            status: {
              in: [
                EmployeeAdvanceAllocationStatus.APPROVED,
                EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
              ],
            },
          }),
        })
      );
      const whereClause = db.employeeAdvanceAllocation.findMany.mock.calls[0][0].where;
      expect(whereClause.employeeId).toBe(EMP_E3);
      expect(whereClause.employeeId).not.toBe(EMP_E1);
      expect(whereClause.employeeId).not.toBe(EMP_E2);
    });

    it('redacts financial amounts and omits audit history when BRANCH_ADMIN reads an allocation in their branch', async () => {
      db.employeeAdvanceAllocation.findFirst.mockResolvedValue(
        makeAllocationRow({
          employee: makeEmployee({ branchId: BRANCH_1 }),
          finalSettlementRecoveries: [
            {
              id: 'rec-1',
              finalSettlementId: 'fs-1',
              recoveryAmount: new Prisma.Decimal('100.0000'),
              notes: null,
              createdAt: new Date(),
              finalSettlement: {
                id: 'fs-1',
                settlementNumber: 'FS-001',
                status: FinalSettlementStatus.DRAFT,
              },
            },
          ],
        })
      );
      db.employeeAdvanceAllocation.findMany.mockResolvedValue([]);

      const detail = await EmployeeAdvanceAllocationService.getAllocationById(
        branchAdminActor,
        ALLOC_1
      );

      expect(detail.financialRedacted).toBe(true);
      expect(detail.allocatedAmount).toBeNull();
      expect(detail.recoveredAmount).toBeNull();
      expect(detail.remainingAmount).toBeNull();
      expect(detail.linkedRecoveries[0].recoveryAmount).toBeNull();
      expect(detail.history).toEqual([]);
      expect(db.auditLog.findMany).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // Phase 5E-C Pure State Transition Helpers
  // --------------------------------------------------------------------------
  describe('Phase 5E-C Boundary Pure Helpers', () => {
    it('computes exact Decimal partial and full recovery transitions', () => {
      const partial = computeRecoveryStateTransition(
        {
          id: ALLOC_1,
          status: EmployeeAdvanceAllocationStatus.APPROVED,
          allocatedAmount: '100.0000',
          recoveredAmount: '0.0000',
          remainingAmount: '100.0000',
        },
        new Decimal('33.3333')
      );
      expect(partial.nextStatus).toBe(EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED);
      expect(partial.formatted.recoveredAmount).toBe('33.3333');
      expect(partial.formatted.remainingAmount).toBe('66.6667');

      const full = computeRecoveryStateTransition(
        {
          id: ALLOC_1,
          status: EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
          allocatedAmount: '100.0000',
          recoveredAmount: '33.3333',
          remainingAmount: '66.6667',
        },
        new Decimal('66.6667')
      );
      expect(full.nextStatus).toBe(EmployeeAdvanceAllocationStatus.RECOVERED);
      expect(full.formatted.recoveredAmount).toBe('100.0000');
      expect(full.formatted.remainingAmount).toBe('0.0000');
    });

    it('rejects recovery overflow and invalid starting statuses', () => {
      expect(() =>
        computeRecoveryStateTransition(
          {
            id: ALLOC_1,
            status: EmployeeAdvanceAllocationStatus.APPROVED,
            allocatedAmount: '100.0000',
            recoveredAmount: '0.0000',
            remainingAmount: '100.0000',
          },
          new Decimal('100.0001')
        )
      ).toThrowError(/exceed/i);

      expect(() =>
        computeRecoveryStateTransition(
          {
            id: ALLOC_1,
            status: EmployeeAdvanceAllocationStatus.DRAFT,
            allocatedAmount: '100.0000',
            recoveredAmount: '0.0000',
            remainingAmount: '100.0000',
          },
          new Decimal('10.0000')
        )
      ).toThrow(EmployeeAdvanceAllocationError);
    });

    it('computes exact reversal transitions back to PARTIALLY_RECOVERED or APPROVED', () => {
      const partialRev = computeReversalStateTransition(
        {
          id: ALLOC_1,
          status: EmployeeAdvanceAllocationStatus.RECOVERED,
          allocatedAmount: '100.0000',
          recoveredAmount: '100.0000',
          remainingAmount: '0.0000',
        },
        '40.0000'
      );
      expect(partialRev.nextStatus).toBe(EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED);
      expect(partialRev.formatted.recoveredAmount).toBe('60.0000');
      expect(partialRev.formatted.remainingAmount).toBe('40.0000');

      const fullRev = computeReversalStateTransition(
        {
          id: ALLOC_1,
          status: EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
          allocatedAmount: '100.0000',
          recoveredAmount: '60.0000',
          remainingAmount: '40.0000',
        },
        '60.0000'
      );
      expect(fullRev.nextStatus).toBe(EmployeeAdvanceAllocationStatus.APPROVED);
      expect(fullRev.formatted.recoveredAmount).toBe('0.0000');
      expect(fullRev.formatted.remainingAmount).toBe('100.0000');
    });
  });

  // --------------------------------------------------------------------------
  // Controller Zod Validation
  // --------------------------------------------------------------------------
  describe('EmployeeAdvanceAllocationController Zod validation', () => {
    it('rejects numeric float allocatedAmount, zero, and 5dp strings via Zod', async () => {
      const next = vi.fn();
      const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };

      await EmployeeAdvanceAllocationController.create(
        {
          user: makerActor,
          body: {
            employeeId: EMP_E1,
            paymentVoucherId: VOUCHER_1,
            allocatedAmount: 100.5, // float rejected — must be string
          },
        } as any,
        res,
        next
      );
      expect(next).toHaveBeenCalledTimes(1);

      next.mockClear();
      await EmployeeAdvanceAllocationController.create(
        {
          user: makerActor,
          body: {
            employeeId: EMP_E1,
            paymentVoucherId: VOUCHER_1,
            allocatedAmount: '0.0000',
          },
        } as any,
        res,
        next
      );
      expect(next).toHaveBeenCalledTimes(1);

      next.mockClear();
      await EmployeeAdvanceAllocationController.create(
        {
          user: makerActor,
          body: {
            employeeId: EMP_E1,
            paymentVoucherId: VOUCHER_1,
            allocatedAmount: '12.34567',
          },
        } as any,
        res,
        next
      );
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('rejects blank release reason and invalid UUID route param', async () => {
      const next = vi.fn();
      const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };

      await EmployeeAdvanceAllocationController.release(
        {
          user: checkerActor,
          params: { id: ALLOC_1 },
          body: { reason: '   ' },
        } as any,
        res,
        next
      );
      expect(next).toHaveBeenCalledTimes(1);

      next.mockClear();
      await EmployeeAdvanceAllocationController.approve(
        {
          user: checkerActor,
          params: { id: 'not-a-uuid' },
        } as any,
        res,
        next
      );
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVALID_UUID', statusCode: 400 })
      );
    });
  });
});
