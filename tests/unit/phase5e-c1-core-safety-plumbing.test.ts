import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import {
  FinalSettlementLineType,
  FinalSettlementOutcome,
  FinalSettlementStatus,
  PayrollStatus,
  PayslipStatus,
} from '@prisma/client';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { DocumentSequenceService } from '../../src/server/services/document-sequence.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { FinalSettlementCalculationService } from '../../src/server/services/final-settlement-calculation.service.js';
import {
  assertCanApproveFinalSettlementAccounts,
  assertFinalSettlementReadyForPostingGate,
  assertLedgerBalanceSeparationInvariant,
  assertThreePersonSeparationOfDuties,
  computeLedgerSeparationTotals,
  findConflictingPayrollPayslipForResignationMonth,
  isResignationMonthOwnedByFinalSettlement,
} from '../../src/server/security/final-settlement-safety.policy.js';
import { lockAccountingRowForUpdate, lockAccountingRowForShare } from '../../src/server/db/tx-safety.js';
import { AuthUser, Role } from '../../src/shared/types.js';
import { installUnitPrismaGuard } from '../helpers/unit-prisma-guard.js';

const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const BRANCH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BRANCH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

const USER_CREATOR = '10000000-0000-4000-8000-000000000001';
const USER_APPROVER = '10000000-0000-4000-8000-000000000002';
const USER_POSTER = '10000000-0000-4000-8000-000000000003';
const USER_VICE = '10000000-0000-4000-8000-000000000004';
const USER_BRANCH_A = '10000000-0000-4000-8000-000000000005';
const USER_EMPLOYEE = '10000000-0000-4000-8000-000000000006';
const USER_COMPANY_B = '20000000-0000-4000-8000-000000000001';

const EMP_E1 = '30000000-0000-4000-8000-000000000001';
const EMP_E2 = '30000000-0000-4000-8000-000000000002';
const EMP_E3 = '30000000-0000-4000-8000-000000000003';
const EMP_BRANCH_B = '30000000-0000-4000-8000-000000000004';

const LEDGER_E1 = '40000000-0000-4000-8000-000000000001';
const LEDGER_E2 = '40000000-0000-4000-8000-000000000002';
const LEDGER_EXP = '40000000-0000-4000-8000-000000000010';
const LEDGER_PAY = '40000000-0000-4000-8000-000000000011';

const SETTLEMENT_1 = '50000000-0000-4000-8000-000000000001';
const SETTLEMENT_2 = '50000000-0000-4000-8000-000000000002';
const PERIOD_JUNE = '60000000-0000-4000-8000-000000000006';

function makeActor(overrides: Partial<AuthUser> & { id: string; role: Role; companyId?: string }): AuthUser {
  const role = overrides.role;
  const isCompanyWide =
    overrides.isCompanyWide ?? (role === 'SUPER_ADMIN' || role === 'ADMIN' || role === 'VICE_ADMIN');
  return {
    id: overrides.id,
    userId: overrides.userId ?? overrides.id,
    companyId: overrides.companyId ?? COMPANY_A,
    email: `${role.toLowerCase()}@coreerp.local`,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
    isCompanyWide,
    allowedBranchIds: overrides.allowedBranchIds ?? (role === 'BRANCH_ADMIN' ? [BRANCH_A] : []),
    defaultBranchId: overrides.defaultBranchId ?? (role === 'BRANCH_ADMIN' ? BRANCH_A : null),
  };
}

function makeToken(actor: AuthUser): string {
  return AuthService.generateSessionToken({
    userId: actor.userId,
    companyId: actor.companyId,
    email: actor.email,
    role: actor.role,
    tokenVersion: actor.tokenVersion,
  });
}

function makeSettlementRow(overrides: Record<string, any> = {}) {
  return {
    id: SETTLEMENT_1,
    companyId: COMPANY_A,
    settlementNumber: 'FNF-2026-0001',
    employeeId: EMP_E1,
    branchId: BRANCH_A,
    ledgerId: LEDGER_E1,
    resignationDate: new Date('2026-06-05T00:00:00.000Z'),
    lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
    periodStartDate: new Date('2026-06-01T00:00:00.000Z'),
    periodEndDate: new Date('2026-06-30T00:00:00.000Z'),
    currency: 'INR',
    status: FinalSettlementStatus.CALCULATED,
    outcome: FinalSettlementOutcome.PAYABLE,
    grossEarnings: new Decimal('2100.0000'),
    totalDeductions: new Decimal('200.0000'),
    advanceRecoveryTotal: new Decimal('0.0000'),
    priorLedgerBalanceSnapshot: new Decimal('600.0000'),
    newEarningsTotal: new Decimal('1500.0000'),
    newDeductionsTotal: new Decimal('200.0000'),
    netSettlementAmount: new Decimal('1900.0000'),
    netPayableAmount: new Decimal('1900.0000'),
    recoverableInitialAmount: new Decimal('0.0000'),
    recoverableCollectedAmount: new Decimal('0.0000'),
    recoverableWrittenOffAmount: new Decimal('0.0000'),
    recoverableRemainingAmount: new Decimal('0.0000'),
    calculationSnapshot: { secretSalary: '3000.00' },
    journalEntryId: null,
    reversalJournalEntryId: null,
    payoutPaymentVoucherId: null,
    createdByUserId: USER_CREATOR,
    createdByUser: { id: USER_CREATOR, fullName: 'Creator Admin' },
    calculatedAt: new Date('2026-06-16T10:00:00.000Z'),
    accountsApprovedByUserId: null,
    accountsApprovedByUser: null,
    accountsApprovedAt: null,
    postedByUserId: null,
    postedByUser: null,
    postedAt: null,
    settledAt: null,
    reversedByUserId: null,
    reversedAt: null,
    reversalReason: null,
    cancelledByUserId: null,
    cancelledAt: null,
    cancellationReason: null,
    notes: 'Confidential settlement note: salary 3000 INR',
    createdAt: new Date('2026-06-16T09:00:00.000Z'),
    updatedAt: new Date('2026-06-16T10:00:00.000Z'),
    employee: {
      id: EMP_E1,
      employeeCode: 'EMP-001',
      fullName: 'Alice E1',
      status: 'EXITED',
      branchId: BRANCH_A,
      previousEmployeeId: null,
      branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch Alpha' },
    },
    branch: { id: BRANCH_A, code: 'BR-A', name: 'Branch Alpha' },
    ledger: { id: LEDGER_E1, code: 'SAL-E1', name: 'Alice E1 Payable' },
    lines: [
      {
        id: '70000000-0000-4000-8000-000000000001',
        lineNumber: 1,
        lineType: FinalSettlementLineType.PRORATED_SALARY,
        description: 'Prorated salary',
        ledgerId: LEDGER_E1,
        ledger: { id: LEDGER_E1, code: 'SAL-E1', name: 'Alice E1 Payable' },
        isDeduction: false,
        amount: new Decimal('1500.0000'),
        sourceEntityType: 'EMPLOYEE',
        sourceEntityId: EMP_E1,
      },
      {
        id: '70000000-0000-4000-8000-000000000002',
        lineNumber: 2,
        lineType: FinalSettlementLineType.OTHER_EARNING,
        description: 'Prior unpaid payable balance',
        ledgerId: LEDGER_E1,
        ledger: { id: LEDGER_E1, code: 'SAL-E1', name: 'Alice E1 Payable' },
        isDeduction: false,
        amount: new Decimal('600.0000'),
        sourceEntityType: 'ACCOUNT_LEDGER',
        sourceEntityId: LEDGER_E1,
      },
    ],
    ...overrides,
  };
}

describe('CoreERP Phase 5E-C1 — Core Safety Plumbing (Unit & Route Security)', () => {
  const app = createApp();

  const creatorActor = makeActor({ id: USER_CREATOR, role: 'ADMIN' });
  const approverActor = makeActor({ id: USER_APPROVER, role: 'ADMIN' });
  const posterActor = makeActor({ id: USER_POSTER, role: 'SUPER_ADMIN' });
  const viceActor = makeActor({ id: USER_VICE, role: 'VICE_ADMIN' });
  const branchAdminA = makeActor({
    id: USER_BRANCH_A,
    role: 'BRANCH_ADMIN',
    allowedBranchIds: [BRANCH_A],
    defaultBranchId: BRANCH_A,
    isCompanyWide: false,
  });
  const employeeActor = makeActor({ id: USER_EMPLOYEE, role: 'EMPLOYEE', isCompanyWide: false });
  const companyBAdmin = makeActor({ id: USER_COMPANY_B, role: 'SUPER_ADMIN', companyId: COMPANY_B });

  beforeEach(() => {
    installUnitPrismaGuard();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // =========================================================================
  // 1. Three-Person Separation of Duties (SoD) & Fail-Closed Identity Policy
  // =========================================================================
  describe('1. Three-Person Separation of Duties (SoD) & self-approval rejection', () => {
    it('rejects self-approval and missing creator/approver identities in Accounts Approval', () => {
      expect(() =>
        assertCanApproveFinalSettlementAccounts({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_CREATOR,
        })
      ).toThrowError(/cannot perform Accounts Approval/i);

      expect(() =>
        assertCanApproveFinalSettlementAccounts({
          createdByUserId: null,
          accountsApprovedByUserId: USER_APPROVER,
        })
      ).toThrowError(/missing creator identity/i);

      expect(() =>
        assertCanApproveFinalSettlementAccounts({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: '   ',
        })
      ).toThrowError(/missing accounts approver identity/i);

      expect(() =>
        assertCanApproveFinalSettlementAccounts({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_APPROVER,
        })
      ).not.toThrow();
    });

    it('enforces pairwise distinct Creator != Accounts Approver != Poster in three-person SoD gate', () => {
      // Missing any identity fails closed
      expect(() =>
        assertThreePersonSeparationOfDuties({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: null,
          postedByUserId: USER_POSTER,
        })
      ).toThrowError(/accountsApprovedByUserId is missing/i);

      // Creator == Approver fails
      expect(() =>
        assertThreePersonSeparationOfDuties({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_CREATOR,
          postedByUserId: USER_POSTER,
        })
      ).toThrowError(/Creator and Accounts Approver must be distinct/i);

      // Creator == Poster fails
      expect(() =>
        assertThreePersonSeparationOfDuties({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_APPROVER,
          postedByUserId: USER_CREATOR,
        })
      ).toThrowError(/created this final settlement cannot post/i);

      // Approver == Poster fails
      expect(() =>
        assertThreePersonSeparationOfDuties({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_APPROVER,
          postedByUserId: USER_APPROVER,
        })
      ).toThrowError(/Accounts Approval cannot post/i);

      // Three distinct users succeed
      expect(() =>
        assertThreePersonSeparationOfDuties({
          createdByUserId: USER_CREATOR,
          accountsApprovedByUserId: USER_APPROVER,
          postedByUserId: USER_POSTER,
        })
      ).not.toThrow();
    });

    it('enforces three-person SoD and status check in FinalSettlementService.approveAccounts and verifyReadyForPosting', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

      const calculatedRow = makeSettlementRow({ status: FinalSettlementStatus.CALCULATED });
      const mockTx: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: SETTLEMENT_1 }]),
        finalSettlement: {
          findFirst: vi.fn().mockResolvedValue(calculatedRow),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        payslip: {
          findFirst: vi.fn().mockResolvedValue(null),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      // Self-approval by creator MUST fail with 403 FINAL_SETTLEMENT_SOD_VIOLATION and emit ZERO audit logs
      await expect(
        FinalSettlementService.approveAccounts(creatorActor, SETTLEMENT_1)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'FINAL_SETTLEMENT_SOD_VIOLATION',
      });
      expect(mockTx.finalSettlement.updateMany).not.toHaveBeenCalled();
      expect(auditSpy).not.toHaveBeenCalled();

      // Distinct accounts approver succeeds and logs atomically on tx
      const approvedRow = makeSettlementRow({
        status: FinalSettlementStatus.ACCOUNTS_APPROVED,
        accountsApprovedByUserId: USER_APPROVER,
        accountsApprovedAt: new Date('2026-06-16T11:00:00.000Z'),
      });
      mockTx.finalSettlement.findFirst
        .mockResolvedValueOnce({ id: SETTLEMENT_1, employeeId: EMP_E1 })
        .mockResolvedValueOnce(calculatedRow)
        .mockResolvedValueOnce(approvedRow);

      const approved = await FinalSettlementService.approveAccounts(
        approverActor,
        SETTLEMENT_1,
        'Verified math and H-6 separation'
      );
      expect(approved.status).toBe('ACCOUNTS_APPROVED');
      expect(approved.accountsApprovedByUserId).toBe(USER_APPROVER);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'FINAL_SETTLEMENT_ACCOUNTS_APPROVED',
          entity: 'FinalSettlement',
          entityId: SETTLEMENT_1,
        }),
        mockTx
      );

      // Pre-posting gate blocks Creator (USER_CREATOR) and Accounts Approver (USER_APPROVER), allows 3rd distinct user (USER_POSTER)
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValue(approvedRow as any);
      await expect(
        FinalSettlementService.verifyReadyForPosting(creatorActor, SETTLEMENT_1)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });

      await expect(
        FinalSettlementService.verifyReadyForPosting(approverActor, SETTLEMENT_1)
      ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });

      const ready = await FinalSettlementService.verifyReadyForPosting(posterActor, SETTLEMENT_1);
      expect(ready.ready).toBe(true);
      expect(ready.createdByUserId).toBe(USER_CREATOR);
      expect(ready.accountsApprovedByUserId).toBe(USER_APPROVER);
      expect(ready.verifiedPosterUserId).toBe(USER_POSTER);
    });

    it('fails closed when actor object has forged mismatched id vs userId', () => {
      const forgedActor = { ...posterActor, id: USER_POSTER, userId: USER_CREATOR };
      expect(() =>
        assertFinalSettlementReadyForPostingGate(
          makeSettlementRow({
            status: FinalSettlementStatus.ACCOUNTS_APPROVED,
            accountsApprovedByUserId: USER_APPROVER,
            accountsApprovedAt: new Date(),
          }),
          forgedActor
        )
      ).toThrowError(/Actor identity mismatch/i);
    });
  });

  // =========================================================================
  // 2. H-6 Employee Ledger Balance Separation
  // =========================================================================
  describe('2. H-6 Employee Ledger Balance Separation', () => {
    it('separates positive, negative, and zero prior Employee.ledgerId balances from new F&F accruals', () => {
      // Positive prior payable (+600) + new salary (+1500) - new deduction (-200)
      const pos = computeLedgerSeparationTotals({
        priorLedgerBalanceSnapshot: new Decimal('600.00'),
        lines: [
          { lineType: FinalSettlementLineType.PRORATED_SALARY, isDeduction: false, amount: '1500.00', sourceEntityType: 'EMPLOYEE' },
          { lineType: FinalSettlementLineType.OTHER_EARNING, isDeduction: false, amount: '600.00', sourceEntityType: 'ACCOUNT_LEDGER' },
          { lineType: FinalSettlementLineType.UNPAID_LEAVE_DEDUCTION, isDeduction: true, amount: '200.00', sourceEntityType: 'EMPLOYEE' },
        ],
      });
      expect(pos.priorLedgerBalanceSnapshot.toFixed(2)).toBe('600.00');
      expect(pos.newEarningsTotal.toFixed(2)).toBe('1500.00');
      expect(pos.newDeductionsTotal.toFixed(2)).toBe('200.00');
      expect(pos.grossEarnings.toFixed(2)).toBe('2100.00');
      expect(pos.totalDeductions.toFixed(2)).toBe('200.00');
      expect(pos.netSettlementAmount.toFixed(2)).toBe('1900.00');

      // Negative prior debit (-400) + new salary (+1500) - advance recovery (-300)
      const neg = computeLedgerSeparationTotals({
        priorLedgerBalanceSnapshot: new Decimal('-400.00'),
        lines: [
          { lineType: FinalSettlementLineType.PRORATED_SALARY, isDeduction: false, amount: '1500.00', sourceEntityType: 'EMPLOYEE' },
          { lineType: FinalSettlementLineType.OTHER_DEDUCTION, isDeduction: true, amount: '400.00', sourceEntityType: 'ACCOUNT_LEDGER' },
          { lineType: FinalSettlementLineType.ADVANCE_RECOVERY, isDeduction: true, amount: '300.00', sourceEntityType: 'PAYMENT_VOUCHER' },
        ],
      });
      expect(neg.priorLedgerBalanceSnapshot.toFixed(2)).toBe('-400.00');
      expect(neg.newEarningsTotal.toFixed(2)).toBe('1500.00');
      expect(neg.newDeductionsTotal.toFixed(2)).toBe('0.00');
      expect(neg.grossEarnings.toFixed(2)).toBe('1500.00');
      expect(neg.totalDeductions.toFixed(2)).toBe('400.00');
      expect(neg.advanceRecoveryTotal.toFixed(2)).toBe('300.00');
      expect(neg.netSettlementAmount.toFixed(2)).toBe('800.00');

      // Zero prior balance
      const zero = computeLedgerSeparationTotals({
        priorLedgerBalanceSnapshot: new Decimal('0.00'),
        lines: [
          { lineType: FinalSettlementLineType.PRORATED_SALARY, isDeduction: false, amount: '1500.00', sourceEntityType: 'EMPLOYEE' },
        ],
      });
      expect(zero.priorLedgerBalanceSnapshot.toFixed(2)).toBe('0.00');
      expect(zero.newEarningsTotal.toFixed(2)).toBe('1500.00');
      expect(zero.newDeductionsTotal.toFixed(2)).toBe('0.00');
    });

    it('fails closed if prior ledger balance is commingled or double-counted into new accruals', () => {
      // Attempt to claim newEarningsTotal includes priorLedgerBalanceSnapshot (double-expensing H-6 bug!)
      expect(() =>
        assertLedgerBalanceSeparationInvariant({
          priorLedgerBalanceSnapshot: '600.00',
          newEarningsTotal: '2100.00', // BUG: includes prior 600 again!
          newDeductionsTotal: '0.00',
          grossEarnings: '2100.00',
          totalDeductions: '0.00',
          advanceRecoveryTotal: '0.00',
          netSettlementAmount: '2100.00',
        })
      ).toThrowError(/H-6 Ledger Separation violation/i);

      // Attempt to pass mismatched ACCOUNT_LEDGER line vs priorLedgerBalanceSnapshot
      expect(() =>
        computeLedgerSeparationTotals({
          priorLedgerBalanceSnapshot: '600.00',
          lines: [
            { lineType: FinalSettlementLineType.PRORATED_SALARY, isDeduction: false, amount: '1500.00', sourceEntityType: 'EMPLOYEE' },
            { lineType: FinalSettlementLineType.OTHER_EARNING, isDeduction: false, amount: '300.00', sourceEntityType: 'ACCOUNT_LEDGER' },
          ],
        })
      ).toThrowError(/H-6 Employee Ledger Separation violation/i);
    });
  });

  // =========================================================================
  // 3. Payroll Duplicate Prevention & E1/E2/E3 Employment Isolation
  // =========================================================================
  describe('3. Payroll duplicate prevention & E1/E2/E3 employment isolation', () => {
    it('excludes ONLY the exact employeeId owned by an active FinalSettlement during PayrollService.processPeriod while keeping rehired E2 paid', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-05T12:00:00.000Z'));

      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('INR');
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

      // E1 resigned 2026-06-15 (owned by active F&F), rehired E2 joined 2026-06-16 (active, NO F&F)
      const empE1Row = {
        id: EMP_E1,
        companyId: COMPANY_A,
        employeeCode: 'EMP-E1',
        fullName: 'Alice E1',
        status: 'EXITED',
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
        previousEmployeeId: null,
        ledgerId: LEDGER_E1,
        ledger: { id: LEDGER_E1, code: 'SAL-E1', name: 'Alice E1 Payable' },
      };
      const empE2Row = {
        id: EMP_E2,
        companyId: COMPANY_A,
        employeeCode: 'EMP-E2',
        fullName: 'Alice E2 (Rehired)',
        status: 'ACTIVE',
        dateOfJoining: new Date('2026-06-16T00:00:00.000Z'),
        lastWorkingDate: null,
        previousEmployeeId: EMP_E1,
        ledgerId: LEDGER_E2,
        ledger: { id: LEDGER_E2, code: 'SAL-E2', name: 'Alice E2 Payable' },
      };

      const createdPayslips: any[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
          if (sql.includes('pg_try_advisory_xact_lock')) {
            return [{ acquired: true }];
          }
          return [{ id: PERIOD_JUNE }];
        }),
        company: {
          findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, timezone: 'UTC', currency: 'INR' }),
        },
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue({
            id: PERIOD_JUNE,
            companyId: COMPANY_A,
            year: 2026,
            month: 6,
            name: 'June 2026',
            startDate: new Date('2026-06-01T00:00:00.000Z'),
            endDate: new Date('2026-06-30T00:00:00.000Z'),
            status: 'DRAFT',
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        payslip: {
          count: vi.fn().mockResolvedValue(0),
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          create: vi.fn().mockImplementation(async ({ data }: any) => {
            createdPayslips.push(data);
            return { id: `ps-${createdPayslips.length}`, ...data };
          }),
        },
        employee: {
          findMany: vi.fn().mockResolvedValue([empE1Row, empE2Row]),
        },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: SETTLEMENT_1,
              companyId: COMPANY_A,
              settlementNumber: 'FNF-2026-0001',
              employeeId: EMP_E1,
              status: FinalSettlementStatus.DRAFT,
              lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
            },
          ]),
        },
        companySetting: {
          findUnique: vi.fn().mockResolvedValue({ value: 'CALENDAR_DAYS' }),
        },
        salaryRevision: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'rev-e2',
              companyId: COMPANY_A,
              employeeId: EMP_E2,
              fixedSalary: new Decimal('30000.00'),
              allowances: new Decimal('0.00'),
              effectiveFrom: new Date('2026-06-16T00:00:00.000Z'),
              effectiveTo: null,
              createdAt: new Date('2026-06-16T00:00:00.000Z'),
            },
          ]),
        },
      };

      vi.spyOn(prisma.payslip, 'count').mockResolvedValue(0 as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({
        id: PERIOD_JUNE,
        companyId: COMPANY_A,
        year: 2026,
        month: 6,
        name: 'June 2026',
        startDate: new Date('2026-06-01T00:00:00.000Z'),
        endDate: new Date('2026-06-30T00:00:00.000Z'),
        status: 'DRAFT',
      } as any);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: COMPANY_A,
        timezone: 'UTC',
        currency: 'INR',
      } as any);
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));
      vi.spyOn(LeaveService, 'getMonthlyLeaveSummary').mockResolvedValue({
        excessLeaveDeduction: '0.00',
        shortHoursDeduction: '0.00',
        shortTimeHours: 0,
        extraTimeHours: 0,
        monthlyLeaveAllowance: 4,
        warnings: [],
      } as any);
      vi.spyOn(PayrollService, 'getPeriodById').mockResolvedValue({
        id: PERIOD_JUNE,
        companyId: COMPANY_A,
        name: 'June 2026',
        status: 'PROCESSED',
        payslipsCount: 1,
      } as any);

      const res = await PayrollService.processPeriod(creatorActor, PERIOD_JUNE);
      expect(res.status).toBe('PROCESSED');
      expect(createdPayslips).toHaveLength(1);
      // Strictly E2 was paid; E1 (owned by active F&F) was excluded!
      expect(createdPayslips[0].employeeId).toBe(EMP_E2);

      // Atomic audit log records excluded Final Settlement employee metadata
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PAYROLL_PERIOD_PROCESS',
          details: expect.objectContaining({
            employeesCount: 1,
            excludedFinalSettlementEmployeesCount: 1,
            excludedFinalSettlementEmployees: [
              expect.objectContaining({
                employeeId: EMP_E1,
                settlementNumber: 'FNF-2026-0001',
              }),
            ],
          }),
        }),
        mockTx
      );
    });

    it('releases payroll ownership when FinalSettlement is CANCELLED or REVERSED', () => {
      expect(
        isResignationMonthOwnedByFinalSettlement(
          { status: FinalSettlementStatus.DRAFT, lastWorkingDate: '2026-06-15' },
          2026,
          6
        )
      ).toBe(true);
      expect(
        isResignationMonthOwnedByFinalSettlement(
          { status: FinalSettlementStatus.ACCOUNTS_APPROVED, lastWorkingDate: '2026-06-15' },
          2026,
          6
        )
      ).toBe(true);
      expect(
        isResignationMonthOwnedByFinalSettlement(
          { status: FinalSettlementStatus.CANCELLED, lastWorkingDate: '2026-06-15' },
          2026,
          6
        )
      ).toBe(false);
      expect(
        isResignationMonthOwnedByFinalSettlement(
          { status: FinalSettlementStatus.REVERSED, lastWorkingDate: '2026-06-15' },
          2026,
          6
        )
      ).toBe(false);
      // Different month is never blocked
      expect(
        isResignationMonthOwnedByFinalSettlement(
          { status: FinalSettlementStatus.POSTED, lastWorkingDate: '2026-06-15' },
          2026,
          5
        )
      ).toBe(false);
    });

    it('fails closed in PayrollService.postPeriod (409 PAYROLL_OWNED_BY_FINAL_SETTLEMENT) if an active F&F was created concurrently after processPeriod', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-07-05T12:00:00.000Z'));

      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('INR');

      const periodObj = {
        id: PERIOD_JUNE,
        companyId: COMPANY_A,
        year: 2026,
        month: 6,
        name: 'June 2026',
        startDate: new Date('2026-06-01T00:00:00.000Z'),
        endDate: new Date('2026-06-30T00:00:00.000Z'),
        status: 'ACCOUNTS_APPROVED',
        processedAt: new Date('2026-07-01T00:00:00.000Z'),
        accountsApprovedAt: new Date('2026-07-02T00:00:00.000Z'),
        accountsApprovedByUserId: USER_APPROVER,
        payslips: [
          {
            id: 'ps-e1',
            employeeId: EMP_E1,
            grossSalary: new Decimal('15000'),
            deductions: new Decimal('0'),
            netSalary: new Decimal('15000'),
            employee: {
              id: EMP_E1,
              fullName: 'Alice E1',
              employeeCode: 'EMP-E1',
              ledgerId: LEDGER_E1,
              userId: null,
            },
          },
        ],
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(periodObj as any);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: COMPANY_A,
        timezone: 'UTC',
        currency: 'INR',
      } as any);
      vi.spyOn(prisma.companySetting, 'findUnique').mockImplementation((async ({ where }: any) => {
        if (where?.companyId_key?.key === 'PAYROLL_EXPENSE_LEDGER_ID') return { value: LEDGER_EXP };
        if (where?.companyId_key?.key === 'PAYROLL_PAYABLE_LEDGER_ID') return { value: LEDGER_PAY };
        return null;
      }) as any);
      vi.spyOn(prisma.paymentVoucher, 'count').mockResolvedValue(0 as any);
      vi.spyOn(prisma.accountLedger, 'findUnique').mockImplementation((async ({ where }: any) => {
        if (where?.id === LEDGER_EXP) {
          return { id: LEDGER_EXP, companyId: COMPANY_A, name: 'Salaries Exp', isActive: true, group: { rootType: 'EXPENSE' } };
        }
        if (where?.id === LEDGER_PAY) {
          return { id: LEDGER_PAY, companyId: COMPANY_A, name: 'Salaries Pay', isActive: true, group: { rootType: 'LIABILITY' } };
        }
        return null;
      }) as any);

      const lockCalls: string[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          lockCalls.push(strings.join(' ').replace(/\s+/g, ' ').trim());
          return [{ id: PERIOD_JUNE }];
        }),
        company: {
          findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, timezone: 'UTC', currency: 'INR' }),
        },
        companySetting: {
          findUnique: vi.fn().mockImplementation(async ({ where }: any) => {
            if (where?.companyId_key?.key === 'PAYROLL_EXPENSE_LEDGER_ID') return { value: LEDGER_EXP };
            if (where?.companyId_key?.key === 'PAYROLL_PAYABLE_LEDGER_ID') return { value: LEDGER_PAY };
            return null;
          }),
        },
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue(periodObj),
        },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: SETTLEMENT_1,
              companyId: COMPANY_A,
              settlementNumber: 'FNF-2026-0001',
              employeeId: EMP_E1,
              status: FinalSettlementStatus.CALCULATED,
              lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
            },
          ]),
        },
        journalEntry: {
          create: vi.fn(),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await expect(PayrollService.postPeriod(posterActor, PERIOD_JUNE)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_OWNED_BY_FINAL_SETTLEMENT',
      });

      // Verified canonical lock order: PayrollPeriod FOR UPDATE acquired BEFORE Employee FOR SHARE
      expect(lockCalls.some((s) => s.includes('FROM "PayrollPeriod"') && s.includes('FOR UPDATE'))).toBe(true);
      expect(lockCalls.some((s) => s.includes('FROM "Employee"') && s.includes('FOR SHARE'))).toBe(true);
      expect(mockTx.journalEntry.create).not.toHaveBeenCalled();
    });

    it('fails closed in PayrollService.approveAccounts (409 PAYROLL_OWNED_BY_FINAL_SETTLEMENT) when an active F&F owns a payslip employee resignation month', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const periodObj = {
        id: PERIOD_JUNE,
        companyId: COMPANY_A,
        year: 2026,
        month: 6,
        name: 'June 2026',
        startDate: new Date('2026-06-01T00:00:00.000Z'),
        endDate: new Date('2026-06-30T00:00:00.000Z'),
        status: 'PROCESSED',
        payslips: [{ id: 'ps-e1', employeeId: EMP_E1 }],
      };

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({
        id: COMPANY_A,
        timezone: 'UTC',
        currency: 'INR',
      } as any);
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(periodObj as any);

      const lockCalls: string[] = [];
      const mockTx: any = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          lockCalls.push(strings.join(' ').replace(/\s+/g, ' ').trim());
          return [{ id: PERIOD_JUNE }];
        }),
        company: {
          findUnique: vi.fn().mockResolvedValue({ id: COMPANY_A, timezone: 'UTC', currency: 'INR' }),
        },
        payrollPeriod: {
          findUnique: vi.fn().mockResolvedValue({ status: 'PROCESSED', year: 2026, month: 6 }),
          update: vi.fn(),
        },
        payslip: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'ps-e1',
              employeeId: EMP_E1,
              employee: { employeeCode: 'EMP-E1', fullName: 'Alice E1' },
            },
          ]),
        },
        finalSettlement: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: SETTLEMENT_1,
              companyId: COMPANY_A,
              settlementNumber: 'FNF-2026-0001',
              employeeId: EMP_E1,
              status: FinalSettlementStatus.DRAFT,
              lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
            },
          ]),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(mockTx));

      await expect(PayrollService.approveAccounts(approverActor, PERIOD_JUNE)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PAYROLL_OWNED_BY_FINAL_SETTLEMENT',
      });

      expect(lockCalls.some((s) => s.includes('FROM "PayrollPeriod"') && s.includes('FOR UPDATE'))).toBe(true);
      expect(lockCalls.some((s) => s.includes('FROM "Employee"') && s.includes('FOR SHARE'))).toBe(true);
      expect(mockTx.payrollPeriod.update).not.toHaveBeenCalled();
    });

    it('blocks duplicate active FinalSettlement creation (409) and conflicting APPROVED/POSTED payroll (409) while preserving E1/E2/E3 isolation', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const exitedEmployee = {
        id: EMP_E1,
        companyId: COMPANY_A,
        employeeCode: 'EMP-E1',
        fullName: 'Alice E1',
        status: 'EXITED',
        dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
        resignationDate: new Date('2026-06-05T00:00:00.000Z'),
        lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
        branchId: BRANCH_A,
        previousEmployeeId: null,
        ledgerId: LEDGER_E1,
        company: { currency: 'INR' },
        ledger: {
          id: LEDGER_E1,
          companyId: COMPANY_A,
          employeeId: EMP_E1,
          currency: 'INR',
          paymentClassification: 'EMPLOYEE_PAYABLE',
        },
      };

      // Case A: Active settlement already exists for EMP_E1 -> 409 ACTIVE_FINAL_SETTLEMENT_EXISTS
      const txDuplicate: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_E1 }]),
        employee: { findFirst: vi.fn().mockResolvedValue(exitedEmployee) },
        finalSettlement: {
          findFirst: vi.fn().mockResolvedValue({
            id: SETTLEMENT_1,
            settlementNumber: 'FNF-2026-0001',
            status: FinalSettlementStatus.DRAFT,
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txDuplicate));

      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACTIVE_FINAL_SETTLEMENT_EXISTS',
      });

      // Case B: Resignation month already in POSTED payroll -> 409 RESIGNATION_MONTH_ALREADY_IN_PAYROLL
      const txPayrollConflict: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_E1 }]),
        employee: { findFirst: vi.fn().mockResolvedValue(exitedEmployee) },
        finalSettlement: { findFirst: vi.fn().mockResolvedValue(null) },
        payslip: {
          findFirst: vi.fn().mockResolvedValue({
            id: 'ps-approved-1',
            status: PayslipStatus.APPROVED,
            payrollPeriodId: PERIOD_JUNE,
            payrollPeriod: {
              id: PERIOD_JUNE,
              name: 'June 2026',
              status: PayrollStatus.POSTED,
              year: 2026,
              month: 6,
            },
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txPayrollConflict));

      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'RESIGNATION_MONTH_ALREADY_IN_PAYROLL',
      });

      // Case C: Concurrent PG unique constraint violation (23505) maps cleanly to 409 ACTIVE_FINAL_SETTLEMENT_EXISTS
      const pgUniqueErr = Object.assign(new Error('duplicate key violates unique constraint'), {
        code: 'P2002',
        meta: { target: ['companyId', 'employeeId'] },
      });
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(pgUniqueErr);

      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACTIVE_FINAL_SETTLEMENT_EXISTS',
      });
    });

    it('queries strictly valid Prisma PayslipStatus and PayrollStatus enums in findConflictingPayrollPayslipForResignationMonth and excludes CANCELLED periods', async () => {
      const validPayslipStatuses = new Set<string>(Object.values(PayslipStatus));
      const validPayrollStatuses = new Set<string>(Object.values(PayrollStatus));
      expect(validPayslipStatuses.has('POSTED')).toBe(false);

      const capturedQueries: any[] = [];
      const txMock: any = {
        payslip: {
          findFirst: vi.fn().mockImplementation(async (args: any) => {
            capturedQueries.push(args);
            return null;
          }),
        },
      };

      const noConflict = await findConflictingPayrollPayslipForResignationMonth(
        txMock,
        COMPANY_A,
        EMP_E1,
        2026,
        6
      );
      expect(noConflict).toBeNull();
      expect(capturedQueries).toHaveLength(1);

      const where = capturedQueries[0].where;
      expect(where.companyId).toBe(COMPANY_A);
      expect(where.employeeId).toBe(EMP_E1);
      expect(where.payrollPeriod).toEqual({
        companyId: COMPANY_A,
        year: 2026,
        month: 6,
        status: { not: PayrollStatus.CANCELLED },
      });

      const payslipStatusBranch = where.OR.find((clause: any) => clause?.status?.in);
      const payrollPeriodStatusBranch = where.OR.find(
        (clause: any) => clause?.payrollPeriod?.status?.in
      );

      expect(payslipStatusBranch.status.in).toEqual([PayslipStatus.APPROVED, PayslipStatus.PAID]);
      for (const s of payslipStatusBranch.status.in) {
        expect(validPayslipStatuses.has(s)).toBe(true);
      }

      expect(payrollPeriodStatusBranch.payrollPeriod.status.in).toEqual([
        PayrollStatus.ACCOUNTS_APPROVED,
        PayrollStatus.POSTED,
      ]);
      for (const s of payrollPeriodStatusBranch.payrollPeriod.status.in) {
        expect(validPayrollStatuses.has(s)).toBe(true);
      }
      expect(validPayrollStatuses.has(where.payrollPeriod.status.not)).toBe(true);
    });
  });

  // =========================================================================
  // 4. Concurrency, Row Locking, Retry & Atomic Audit Rollback
  // =========================================================================
  describe('4. Transaction safety, FinalSettlement row locks, retries & rollback atomicity', () => {
    it('supports FinalSettlement in lockAccountingRowForUpdate and lockAccountingRowForShare with parameterized SQL', async () => {
      const queries: string[] = [];
      const mockTx = {
        $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
          queries.push(strings.join(' ').replace(/\s+/g, ' ').trim());
          return [{ id: SETTLEMENT_1 }];
        }),
      };

      await lockAccountingRowForUpdate(mockTx, 'FinalSettlement', COMPANY_A, SETTLEMENT_1);
      await lockAccountingRowForShare(mockTx, 'FinalSettlement', COMPANY_A, SETTLEMENT_1);

      expect(queries[0]).toContain('FROM "FinalSettlement"');
      expect(queries[0]).toContain('FOR UPDATE');
      expect(queries[1]).toContain('FROM "FinalSettlement"');
      expect(queries[1]).toContain('FOR SHARE');
    });

    it('retries cleanly on PostgreSQL serialization failure (40001) and fails closed on concurrent lifecycle modification', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

      // 1. Retry on 40001 succeeds on second attempt
      const serialErr = Object.assign(new Error('could not serialize access'), { code: '40001' });
      const calculatedRow = makeSettlementRow({ status: FinalSettlementStatus.CALCULATED });
      const cancelledRow = makeSettlementRow({
        status: FinalSettlementStatus.CANCELLED,
        cancelledByUserId: USER_CREATOR,
        cancellationReason: 'Employee withdrew resignation',
      });

      let attempt = 0;
      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        attempt++;
        if (attempt === 1) throw serialErr;
        const tx: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: SETTLEMENT_1 }]),
          finalSettlement: {
            findFirst: vi
              .fn()
              .mockResolvedValueOnce({ id: SETTLEMENT_1, employeeId: EMP_E1 })
              .mockResolvedValueOnce(calculatedRow)
              .mockResolvedValueOnce(cancelledRow),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
        };
        return cb(tx);
      });

      const res = await FinalSettlementService.cancelSettlement(
        creatorActor,
        SETTLEMENT_1,
        'Employee withdrew resignation'
      );
      expect(attempt).toBe(2);
      expect(res.status).toBe('CANCELLED');
      expect(auditSpy).toHaveBeenCalledTimes(1);

      // 2. Concurrent lifecycle conflict (updateMany count === 0) throws 409 and emits NO audit log
      auditSpy.mockClear();
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: SETTLEMENT_1 }]),
          finalSettlement: {
            findFirst: vi
              .fn()
              .mockResolvedValueOnce({ id: SETTLEMENT_1, employeeId: EMP_E1 })
              .mockResolvedValueOnce(calculatedRow),
            updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          },
          payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        };
        return cb(tx);
      });

      await expect(
        FinalSettlementService.approveAccounts(approverActor, SETTLEMENT_1)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'CONCURRENT_FINAL_SETTLEMENT_MODIFICATION',
      });
      expect(auditSpy).not.toHaveBeenCalled();
    });

    it('aborts transaction when atomic in-transaction AuditService.log fails and blocks cancelling POSTED/SETTLED/REVERSED rows', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(DocumentSequenceService, 'allocateNextNumber').mockResolvedValue({
        formattedNumber: 'FNF-2026-0099',
      } as any);
      vi.spyOn(AuditService, 'log').mockRejectedValueOnce(new Error('Audit write failure'));

      const txRollback: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_E3 }]),
        employee: {
          findFirst: vi.fn().mockResolvedValue({
            id: EMP_E3,
            companyId: COMPANY_A,
            employeeCode: 'EMP-E3',
            fullName: 'Alice E3',
            status: 'EXITED',
            dateOfJoining: new Date('2026-01-01T00:00:00.000Z'),
            resignationDate: new Date('2026-06-01T00:00:00.000Z'),
            lastWorkingDate: new Date('2026-06-15T00:00:00.000Z'),
            branchId: BRANCH_A,
            previousEmployeeId: EMP_E2,
            ledgerId: LEDGER_E1,
            company: { currency: 'INR' },
            ledger: { id: LEDGER_E1, companyId: COMPANY_A, employeeId: EMP_E3, currency: 'INR', paymentClassification: null },
          }),
        },
        finalSettlement: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue(makeSettlementRow({ id: SETTLEMENT_2, employeeId: EMP_E3 })),
        },
        payslip: { findFirst: vi.fn().mockResolvedValue(null) },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(txRollback));

      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E3 })
      ).rejects.toThrowError('Audit write failure');

      // Blocking cancellation of POSTED/SETTLED/REVERSED rows
      for (const terminalStatus of [
        FinalSettlementStatus.POSTED,
        FinalSettlementStatus.SETTLED,
        FinalSettlementStatus.REVERSED,
        FinalSettlementStatus.CANCELLED,
      ]) {
        vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) =>
          cb({
            $queryRaw: vi.fn().mockResolvedValue([{ id: SETTLEMENT_1 }]),
            finalSettlement: {
              findFirst: vi
                .fn()
                .mockResolvedValueOnce({ id: SETTLEMENT_1, employeeId: EMP_E1 })
                .mockResolvedValueOnce(makeSettlementRow({ status: terminalStatus })),
            },
          })
        );
        await expect(
          FinalSettlementService.cancelSettlement(creatorActor, SETTLEMENT_1, 'Invalid cancel attempt')
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'INVALID_FINAL_SETTLEMENT_TRANSITION',
        });
      }
    });
  });

  // =========================================================================
  // 5. RBAC (`FINAL_SETTLEMENT`), Company & Branch Isolation, & BRANCH_ADMIN Financial Redaction
  // =========================================================================
  describe('5. RBAC enforcement, company/branch isolation, and BRANCH_ADMIN financial redaction', () => {
    it('enforces FINAL_SETTLEMENT module defaults and hard privilege-escalation ceilings for BRANCH_ADMIN and EMPLOYEE', async () => {
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);

      // Baseline defaults
      expect(await PermissionService.hasPermission(COMPANY_A, 'SUPER_ADMIN', 'FINAL_SETTLEMENT', 'APPROVE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'FINAL_SETTLEMENT', 'VIEW')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'FINAL_SETTLEMENT', 'CREATE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'FINAL_SETTLEMENT', 'EDIT')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'ADMIN', 'FINAL_SETTLEMENT', 'APPROVE')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'VICE_ADMIN', 'FINAL_SETTLEMENT', 'VIEW')).toBe(true);
      expect(await PermissionService.hasPermission(COMPANY_A, 'VICE_ADMIN', 'FINAL_SETTLEMENT', 'CREATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'VIEW')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'CREATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'EMPLOYEE', 'FINAL_SETTLEMENT', 'VIEW')).toBe(false);

      // Even with malicious DB override isGranted=true, hard ceiling blocks BRANCH_ADMIN mutations & ALL EMPLOYEE actions
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue({ isGranted: true } as any);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'CREATE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'EDIT')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'APPROVE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'DELETE')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'EMPLOYEE', 'FINAL_SETTLEMENT', 'VIEW')).toBe(false);
      expect(await PermissionService.hasPermission(COMPANY_A, 'EMPLOYEE', 'FINAL_SETTLEMENT', 'CREATE')).toBe(false);

      // Explicit DB override CAN grant BRANCH_ADMIN read-only VIEW (which is strictly branch-scoped & redacted!)
      expect(await PermissionService.hasPermission(COMPANY_A, 'BRANCH_ADMIN', 'FINAL_SETTLEMENT', 'VIEW')).toBe(true);

      // PATCH /api/permissions/override rejects granting FINAL_SETTLEMENT:APPROVE to BRANCH_ADMIN with 403
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(posterActor);
      const overrideRes = await request(app)
        .patch('/api/permissions/override')
        .set('Authorization', `Bearer ${makeToken(posterActor)}`)
        .send({
          role: 'BRANCH_ADMIN',
          module: 'FINAL_SETTLEMENT',
          action: 'APPROVE',
          isGranted: true,
        });
      expect(overrideRes.status).toBe(403);
      expect(overrideRes.body.error.code).toBe('FORBIDDEN_PRIVILEGE_ESCALATION');
    });

    it('redacts ALL financial details, ledger IDs, snapshot, lines, and audit history for BRANCH_ADMIN while enforcing branch and company isolation', async () => {
      const inBranchRow = makeSettlementRow({ id: SETTLEMENT_1, branchId: BRANCH_A });
      const otherBranchRow = makeSettlementRow({
        id: SETTLEMENT_2,
        employeeId: EMP_BRANCH_B,
        branchId: BRANCH_B,
        employee: {
          id: EMP_BRANCH_B,
          employeeCode: 'EMP-B1',
          fullName: 'Bob Branch B',
          status: 'EXITED',
          branchId: BRANCH_B,
          previousEmployeeId: null,
          branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch Beta' },
        },
        branch: { id: BRANCH_B, code: 'BR-B', name: 'Branch Beta' },
      });

      // 1. Default BRANCH_ADMIN (without VIEW override) is denied with 403
      vi.spyOn(prisma.rolePermission, 'findUnique').mockResolvedValue(null);
      await expect(FinalSettlementService.listSettlements(branchAdminA)).rejects.toMatchObject({
        statusCode: 403,
        code: 'FORBIDDEN_PERMISSION_DENIED',
      });

      // 2. When explicit VIEW override is granted to BRANCH_ADMIN:
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_c, role, mod, act) => role === 'BRANCH_ADMIN' && mod === 'FINAL_SETTLEMENT' && act === 'VIEW'
      );

      // List clamps query strictly to BRANCH_A and redacts ALL financial values
      const findManySpy = vi.spyOn(prisma.finalSettlement, 'findMany').mockResolvedValueOnce([inBranchRow] as any);
      const list = await FinalSettlementService.listSettlements(branchAdminA);
      expect(findManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyId: COMPANY_A, branchId: BRANCH_A }),
        })
      );
      expect(list).toHaveLength(1);
      expect(list[0].financialRedacted).toBe(true);
      expect(list[0].grossEarnings).toBeNull();
      expect(list[0].totalDeductions).toBeNull();
      expect(list[0].advanceRecoveryTotal).toBeNull();
      expect(list[0].priorLedgerBalanceSnapshot).toBeNull();
      expect(list[0].newEarningsTotal).toBeNull();
      expect(list[0].newDeductionsTotal).toBeNull();
      expect(list[0].netSettlementAmount).toBeNull();
      expect(list[0].netPayableAmount).toBeNull();
      expect(list[0].recoverableInitialAmount).toBeNull();
      expect(list[0].ledgerId).toBeNull();
      expect(list[0].ledgerName).toBeNull();
      expect(list[0].notes).toBeNull();
      // Non-financial metadata remains visible
      expect(list[0].settlementNumber).toBe('FNF-2026-0001');
      expect(list[0].status).toBe('CALCULATED');

      // Detail for in-branch settlement redacts snapshot, lines, and history (never even queries AuditLog)
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(inBranchRow as any);
      const auditFindManySpy = vi.spyOn(prisma.auditLog, 'findMany');
      const detail = await FinalSettlementService.getSettlementById(branchAdminA, SETTLEMENT_1);
      expect(detail.financialRedacted).toBe(true);
      expect(detail.calculationSnapshot).toBeNull();
      expect(detail.lines).toEqual([]);
      expect(detail.history).toEqual([]);
      expect(auditFindManySpy).not.toHaveBeenCalled();

      // Cross-branch detail attempt -> 403 CROSS_BRANCH_ACCESS_FORBIDDEN
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(otherBranchRow as any);
      await expect(
        FinalSettlementService.getSettlementById(branchAdminA, SETTLEMENT_2)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
      });

      // Cross-branch list query parameter -> 403 CROSS_BRANCH_ACCESS_FORBIDDEN
      await expect(
        FinalSettlementService.listSettlements(branchAdminA, { branchId: BRANCH_B })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'CROSS_BRANCH_ACCESS_FORBIDDEN',
      });

      // Cross-company isolation: Company B admin gets 404 for Company A settlement
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(null);
      await expect(
        FinalSettlementService.getSettlementById(companyBAdmin, SETTLEMENT_1)
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'FINAL_SETTLEMENT_NOT_FOUND',
      });

      // VICE_ADMIN can view unredacted, but cannot mutate
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_c, role, _m, act) => role === 'VICE_ADMIN' && act === 'VIEW'
      );
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(inBranchRow as any);
      vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as any);
      const viceDetail = await FinalSettlementService.getSettlementById(viceActor, SETTLEMENT_1);
      expect(viceDetail.financialRedacted).toBeUndefined();
      expect(viceDetail.netSettlementAmount).toBe('1900.0000');
      expect(viceDetail.priorLedgerBalanceSnapshot).toBe('600.0000');
      expect(viceDetail.newEarningsTotal).toBe('1500.0000');

      await expect(
        FinalSettlementService.createDraftSettlement(viceActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_PERMISSION_DENIED' });

      // EMPLOYEE is strictly blocked on all FinalSettlement endpoints
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(employeeActor);
      const empRes = await request(app)
        .get('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(employeeActor)}`);
      expect(empRes.status).toBe(403);

      // BRANCH_ADMIN HTTP route check: GET /api/final-settlements?branchId=BRANCH_B -> 403, POST /api/final-settlements -> 403
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdminA);
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_c, role, mod, act) => role === 'BRANCH_ADMIN' && mod === 'FINAL_SETTLEMENT' && act === 'VIEW'
      );
      const crossBranchHttpRes = await request(app)
        .get(`/api/final-settlements?branchId=${BRANCH_B}`)
        .set('Authorization', `Bearer ${makeToken(branchAdminA)}`);
      expect(crossBranchHttpRes.status).toBe(403);
      expect(crossBranchHttpRes.body.error.code).toBe('CROSS_BRANCH_ACCESS_FORBIDDEN');

      const mutateHttpRes = await request(app)
        .post('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(branchAdminA)}`)
        .send({ employeeId: EMP_E1 });
      expect(mutateHttpRes.status).toBe(403);
    });

    it('creates zero journal entries during calculateAndSaveSettlement and persists H-6 separated totals cleanly', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      const auditSpy = vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

      const draftRow = makeSettlementRow({ status: FinalSettlementStatus.DRAFT });
      const calculatedPersistedRow = makeSettlementRow({ status: FinalSettlementStatus.CALCULATED });

      vi.spyOn(FinalSettlementCalculationService, 'calculate').mockResolvedValueOnce({
        companyId: COMPANY_A,
        branchId: BRANCH_A,
        employeeId: EMP_E1,
        employeeCode: 'EMP-001',
        fullName: 'Alice E1',
        employmentStatus: 'EXITED',
        previousEmployeeId: null,
        ledgerId: LEDGER_E1,
        currency: 'INR',
        finalSettlementId: SETTLEMENT_1,
        dateOfJoining: '2026-01-01',
        resignationDate: '2026-06-05',
        lastWorkingDate: '2026-06-15',
        periodYear: 2026,
        periodMonth: 6,
        periodStartDate: '2026-06-01',
        periodEndDate: '2026-06-30',
        eligibleStartDate: '2026-06-01',
        eligibleEndDate: '2026-06-15',
        calendarDaysInMonth: 30,
        eligibleDays: 15,
        isFullMonthWorked: false,
        policyFlags: {
          leaveEncashmentEnabled: false,
          noticePayEnabled: false,
          noticeRecoveryEnabled: false,
          gratuityEnabled: false,
          severanceEnabled: false,
        },
        sourceSnapshot: {
          salaryIntervals: [],
          ledgerSnapshot: {} as any,
          selectedAdvanceVoucherIds: [],
          leaveSummarySource: {} as any,
          unpaidAbsenceSummarySource: { totalUnpaidDays: '0.00', clippedLeaveCount: 0 },
        },
        salaryComponents: {
          proratedBasicSalary: new Decimal('1500.00'),
          proratedAllowances: new Decimal('0.00'),
          overtimePay: new Decimal('0.00'),
          totalProratedSalary: new Decimal('1500.00'),
          formatted: {
            proratedBasicSalary: '1500.00',
            proratedAllowances: '0.00',
            overtimePay: '0.00',
            totalProratedSalary: '1500.00',
          },
        },
        leaveReconciliation: {
          year: 2026,
          month: 6,
          monthlyLeaveAllowance: 4,
          monthApprovedDays: 0,
          monthlyExcessLeaveDays: 0,
          excessLeaveDeduction: new Decimal('200.00'),
          shortHoursDeduction: new Decimal('0.00'),
          shortTimeHours: 0,
          extraTimeHours: 0,
          incompleteAttendanceCount: 0,
          deductionSource: 'LEAVE_SERVICE_RECONCILED',
          doubleDeductionPrevented: true,
          warnings: [],
          formatted: {
            excessLeaveDeduction: '200.00',
            shortHoursDeduction: '0.00',
            totalLeaveAndAttendanceDeductions: '200.00',
          },
        },
        unpaidAbsenceVerification: {} as any,
        ledgerSnapshot: {
          ledgerId: LEDGER_E1,
          ledgerCode: 'SAL-E1',
          ledgerName: 'Alice E1 Payable',
          groupRootType: 'LIABILITY',
          paymentClassification: 'EMPLOYEE_PAYABLE',
          currency: 'INR',
          openingBalance: new Decimal('0.00'),
          openingBalanceType: 'CREDIT',
          effectiveJournalLineCount: 1,
          reversedJournalLineCount: 0,
          postLastWorkingDateJournalLineCount: 0,
          totalDebit: new Decimal('0.00'),
          totalCredit: new Decimal('600.00'),
          normalSide: 'CREDIT',
          signedNaturalBalance: new Decimal('600.00'),
          payableBalance: new Decimal('600.00'),
          formatted: {
            openingBalance: '0.00',
            totalDebit: '0.00',
            totalCredit: '600.00',
            signedNaturalBalance: '600.00',
            payableBalance: '600.00',
          },
        },
        advanceRecoveries: [],
        lines: [
          {
            lineNumber: 1,
            lineType: FinalSettlementLineType.PRORATED_SALARY,
            description: 'Prorated salary',
            ledgerId: LEDGER_E1,
            isDeduction: false,
            amount: new Decimal('1500.00'),
            sourceEntityType: 'EMPLOYEE',
            sourceEntityId: EMP_E1,
            formattedAmount: '1500.00',
          },
          {
            lineNumber: 2,
            lineType: FinalSettlementLineType.OTHER_EARNING,
            description: 'Prior unpaid balance',
            ledgerId: LEDGER_E1,
            isDeduction: false,
            amount: new Decimal('600.00'),
            sourceEntityType: 'ACCOUNT_LEDGER',
            sourceEntityId: LEDGER_E1,
            formattedAmount: '600.00',
          },
          {
            lineNumber: 3,
            lineType: FinalSettlementLineType.UNPAID_LEAVE_DEDUCTION,
            description: 'Unpaid leave',
            ledgerId: LEDGER_E1,
            isDeduction: true,
            amount: new Decimal('200.00'),
            sourceEntityType: 'EMPLOYEE',
            sourceEntityId: EMP_E1,
            formattedAmount: '200.00',
          },
        ],
        grossEarnings: new Decimal('2100.00'),
        totalDeductions: new Decimal('200.00'),
        advanceRecoveryTotal: new Decimal('0.00'),
        priorLedgerBalanceSnapshot: new Decimal('600.00'),
        newEarningsTotal: new Decimal('1500.00'),
        newDeductionsTotal: new Decimal('200.00'),
        netSettlementAmount: new Decimal('1900.00'),
        netPayableAmount: new Decimal('1900.00'),
        recoverableInitialAmount: new Decimal('0.00'),
        outcome: 'POSITIVE',
        dbOutcome: FinalSettlementOutcome.PAYABLE,
        formatted: {
          grossEarnings: '2100.00',
          totalDeductions: '200.00',
          advanceRecoveryTotal: '0.00',
          priorLedgerBalanceSnapshot: '600.00',
          newEarningsTotal: '1500.00',
          newDeductionsTotal: '200.00',
          netSettlementAmount: '1900.00',
          netPayableAmount: '1900.00',
          recoverableInitialAmount: '0.00',
        },
        warnings: [],
        calculatedAt: '2026-06-16T10:00:00.000Z',
        readOnly: true,
        accountingSideEffects: false,
      });

      const mockTx: any = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: SETTLEMENT_1 }]),
        finalSettlement: {
          findFirst: vi
            .fn()
            .mockResolvedValueOnce({ id: SETTLEMENT_1, employeeId: EMP_E1 })
            .mockResolvedValueOnce(draftRow)
            .mockResolvedValueOnce(calculatedPersistedRow),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        finalSettlementLine: {
          deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
          createMany: vi.fn().mockResolvedValue({ count: 3 }),
        },
        payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        journalEntry: { create: vi.fn() },
        finalSettlementAdvanceRecovery: { create: vi.fn() },
      };
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(mockTx));

      const detail = await FinalSettlementService.calculateAndSaveSettlement(
        creatorActor,
        SETTLEMENT_1
      );

      expect(detail.status).toBe('CALCULATED');
      expect(detail.priorLedgerBalanceSnapshot).toBe('600.0000');
      expect(detail.newEarningsTotal).toBe('1500.0000');
      expect(detail.newDeductionsTotal).toBe('200.0000');
      expect(detail.grossEarnings).toBe('2100.0000');
      expect(detail.netSettlementAmount).toBe('1900.0000');
      expect(mockTx.journalEntry.create).not.toHaveBeenCalled();
      expect(mockTx.finalSettlementAdvanceRecovery.create).not.toHaveBeenCalled();
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'FINAL_SETTLEMENT_CALCULATED' }),
        mockTx
      );
    });
  });

  // =========================================================================
  // 6. Independent Audit Remediations (F-01, F-02, F-03, F-04)
  // =========================================================================
  describe('6. Independent audit remediations (F-01 to F-04)', () => {
    it('F-01: enforces 64-character idempotencyKey bound at both HTTP controller and service layers while preserving trimming and replay', async () => {
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(creatorActor);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      const key64 = 'k'.repeat(64);
      const key65 = 'k'.repeat(65);
      const replayedRow = makeSettlementRow({
        id: SETTLEMENT_1,
        employeeId: EMP_E1,
        idempotencyKey: key64,
      });

      // 1. Direct service call with 65-char key throws 400 VALIDATION_ERROR without opening a transaction
      const txSpy = vi.spyOn(prisma, '$transaction');
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, {
          employeeId: EMP_E1,
          idempotencyKey: key65,
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
      });
      expect(txSpy).not.toHaveBeenCalled();

      // 2. HTTP POST with 65-char key returns 400 validation error
      const oversizedHttpRes = await request(app)
        .post('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`)
        .send({ employeeId: EMP_E1, idempotencyKey: key65 });
      expect(oversizedHttpRes.status).toBe(400);
      expect(txSpy).not.toHaveBeenCalled();

      // 3. HTTP POST with 64-char key padded with whitespace trims to 64 chars and replays cleanly
      txSpy.mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_E1 }]),
          finalSettlement: {
            findFirst: vi.fn().mockResolvedValueOnce(replayedRow),
          },
        })
      );
      const validHttpRes = await request(app)
        .post('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`)
        .send({ employeeId: EMP_E1, idempotencyKey: `  ${key64}  ` });
      expect(validHttpRes.status).toBe(201);
      expect(validHttpRes.body.id).toBe(SETTLEMENT_1);

      // 4. Reusing a valid 64-char idempotency key for a different employee still yields 409 IDEMPOTENCY_KEY_CONFLICT
      txSpy.mockImplementationOnce(async (cb: any) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([{ id: EMP_E2 }]),
          finalSettlement: {
            findFirst: vi.fn().mockResolvedValueOnce(replayedRow),
          },
        })
      );
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, {
          employeeId: EMP_E2,
          idempotencyKey: key64,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });
    });

    it('F-02: redacts outcome and cancellationReason for BRANCH_ADMIN on both list and detail endpoints while preserving visibility for Finance users', async () => {
      const cancelledRecoverableRow = makeSettlementRow({
        id: SETTLEMENT_1,
        branchId: BRANCH_A,
        status: FinalSettlementStatus.CANCELLED,
        outcome: FinalSettlementOutcome.RECOVERABLE,
        cancelledByUserId: USER_CREATOR,
        cancelledAt: new Date('2026-06-17T08:30:00.000Z'),
        cancellationReason: 'Employee disputed 25000 INR advance recovery deduction',
      });

      // 1. BRANCH_ADMIN (with VIEW override) on HTTP GET /api/final-settlements and GET /api/final-settlements/:id
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(branchAdminA);
      vi.spyOn(PermissionService, 'hasPermission').mockImplementation(
        async (_c, role, mod, act) =>
          role === 'BRANCH_ADMIN' && mod === 'FINAL_SETTLEMENT' && act === 'VIEW'
      );
      vi.spyOn(prisma.finalSettlement, 'findMany').mockResolvedValueOnce([
        cancelledRecoverableRow,
      ] as any);
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(
        cancelledRecoverableRow as any
      );
      const auditSpy = vi.spyOn(prisma.auditLog, 'findMany');

      const branchListRes = await request(app)
        .get('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(branchAdminA)}`);
      expect(branchListRes.status).toBe(200);
      expect(branchListRes.body).toHaveLength(1);
      expect(branchListRes.body[0].financialRedacted).toBe(true);
      expect(branchListRes.body[0].outcome).toBeNull();
      expect(branchListRes.body[0].cancellationReason).toBeNull();
      // Non-financial operational fields remain intact
      expect(branchListRes.body[0].settlementNumber).toBe('FNF-2026-0001');
      expect(branchListRes.body[0].status).toBe('CANCELLED');
      expect(branchListRes.body[0].cancelledByUserId).toBe(USER_CREATOR);
      expect(branchListRes.body[0].cancelledAt).toBe('2026-06-17T08:30:00.000Z');
      expect(branchListRes.body[0].branchId).toBe(BRANCH_A);

      const branchDetailRes = await request(app)
        .get(`/api/final-settlements/${SETTLEMENT_1}`)
        .set('Authorization', `Bearer ${makeToken(branchAdminA)}`);
      expect(branchDetailRes.status).toBe(200);
      expect(branchDetailRes.body.financialRedacted).toBe(true);
      expect(branchDetailRes.body.outcome).toBeNull();
      expect(branchDetailRes.body.cancellationReason).toBeNull();
      expect(branchDetailRes.body.lines).toEqual([]);
      expect(branchDetailRes.body.history).toEqual([]);
      expect(branchDetailRes.body.calculationSnapshot).toBeNull();
      expect(branchDetailRes.body.status).toBe('CANCELLED');
      expect(auditSpy).not.toHaveBeenCalled();

      // 2. Authorized Finance user (ADMIN) sees outcome and cancellationReason on both list and detail
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(creatorActor);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(prisma.finalSettlement, 'findMany').mockResolvedValueOnce([
        cancelledRecoverableRow,
      ] as any);
      vi.spyOn(prisma.finalSettlement, 'findFirst').mockResolvedValueOnce(
        cancelledRecoverableRow as any
      );
      vi.spyOn(prisma.auditLog, 'findMany').mockResolvedValueOnce([] as any);

      const financeListRes = await request(app)
        .get('/api/final-settlements')
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`);
      expect(financeListRes.status).toBe(200);
      expect(financeListRes.body[0].financialRedacted).toBeUndefined();
      expect(financeListRes.body[0].outcome).toBe('RECOVERABLE');
      expect(financeListRes.body[0].cancellationReason).toBe(
        'Employee disputed 25000 INR advance recovery deduction'
      );

      const financeDetailRes = await request(app)
        .get(`/api/final-settlements/${SETTLEMENT_1}`)
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`);
      expect(financeDetailRes.status).toBe(200);
      expect(financeDetailRes.body.financialRedacted).toBeUndefined();
      expect(financeDetailRes.body.outcome).toBe('RECOVERABLE');
      expect(financeDetailRes.body.cancellationReason).toBe(
        'Employee disputed 25000 INR advance recovery deduction'
      );
    });

    it('F-03: enforces 200-char search query limit and Decimal(18,4) bounds on recoveryAmount', async () => {
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(creatorActor);
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // 1. Search query length boundary: 200 chars passes, 201 chars -> 400 VALIDATION_ERROR
      const findManySpy = vi.spyOn(prisma.finalSettlement, 'findMany').mockResolvedValue([] as any);

      const okSearchRes = await request(app)
        .get(`/api/final-settlements?search=${'a'.repeat(200)}`)
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`);
      expect(okSearchRes.status).toBe(200);
      expect(findManySpy).toHaveBeenCalledTimes(1);

      findManySpy.mockClear();
      const badSearchRes = await request(app)
        .get(`/api/final-settlements?search=${'a'.repeat(201)}`)
        .set('Authorization', `Bearer ${makeToken(creatorActor)}`);
      expect(badSearchRes.status).toBe(400);
      expect(badSearchRes.body.error.code).toBe('VALIDATION_ERROR');
      expect(findManySpy).not.toHaveBeenCalled();

      // Direct service guard also rejects >200 chars
      await expect(
        FinalSettlementService.listSettlements(creatorActor, { search: 'b'.repeat(201) })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
      });

      // 2. Decimal(18,4) recoveryAmount boundary tests via POST /api/final-settlements/:id/calculate
      const voucherUuid = '80000000-0000-4000-8000-000000000001';
      const calcSpy = vi
        .spyOn(FinalSettlementService, 'calculateAndSaveSettlement')
        .mockResolvedValue({ id: SETTLEMENT_1, status: 'CALCULATED' } as any);

      // Valid boundary values: min positive 4dp and max Decimal(18,4) (14 integer digits + 4 decimals)
      for (const validAmount of ['0.0001', '1', '99999999999999', '99999999999999.9999']) {
        const res = await request(app)
          .post(`/api/final-settlements/${SETTLEMENT_1}/calculate`)
          .set('Authorization', `Bearer ${makeToken(creatorActor)}`)
          .send({
            selectedAdvanceRecoveries: [
              { paymentVoucherId: voucherUuid, recoveryAmount: validAmount },
            ],
          });
        expect(res.status, `expected ${validAmount} to be accepted`).toBe(200);
      }
      expect(calcSpy).toHaveBeenCalledTimes(4);

      // Invalid values: >14 integer digits, >4 decimals, zero, negative, malformed
      calcSpy.mockClear();
      for (const invalidAmount of [
        '100000000000000', // 15 integer digits (exceeds Decimal(18,4))
        '100000000000000.0001', // 15 integer digits + 4 decimals
        '0.00001', // 5 decimal places
        '0',
        '0.0000',
        '-10.00',
        '1e5',
        '10.',
        '.50',
        'abc',
      ]) {
        const res = await request(app)
          .post(`/api/final-settlements/${SETTLEMENT_1}/calculate`)
          .set('Authorization', `Bearer ${makeToken(creatorActor)}`)
          .send({
            selectedAdvanceRecoveries: [
              { paymentVoucherId: voucherUuid, recoveryAmount: invalidAmount },
            ],
          });
        expect(res.status, `expected ${invalidAmount} to be rejected with 400`).toBe(400);
      }
      expect(calcSpy).not.toHaveBeenCalled();
    });

    it('F-04: classifies idempotencyKey, settlementNumber, and active employeeId unique violations into distinct HTTP 409 error codes', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);

      // 1. Idempotency key unique constraint violation -> 409 IDEMPOTENCY_KEY_CONFLICT
      const idempotencyErr = Object.assign(
        new Error('Unique constraint failed on FinalSettlement_companyId_idempotencyKey_key'),
        {
          code: 'P2002',
          meta: { target: ['companyId', 'idempotencyKey'] },
        }
      );
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(idempotencyErr);
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, {
          employeeId: EMP_E1,
          idempotencyKey: 'idem-key-1',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });

      // 2. Settlement number unique constraint violation -> 409 SETTLEMENT_NUMBER_CONFLICT
      const settlementNumberErr = Object.assign(
        new Error('Unique constraint failed on FinalSettlement_companyId_settlementNumber_key'),
        {
          code: 'P2002',
          meta: { target: ['companyId', 'settlementNumber'] },
        }
      );
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(settlementNumberErr);
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SETTLEMENT_NUMBER_CONFLICT',
      });

      // Also verify raw PostgreSQL 23505 driver-adapter constraint format for settlement_number
      const pgSettlementNumberErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
        constraint: 'FinalSettlement_companyId_settlementNumber_key',
      });
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(pgSettlementNumberErr);
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SETTLEMENT_NUMBER_CONFLICT',
      });

      // 3. Active Final Settlement partial unique index violation -> 409 ACTIVE_FINAL_SETTLEMENT_EXISTS
      const activeEmployeeErr = Object.assign(
        new Error('duplicate key value violates unique constraint "FinalSettlement_companyId_employeeId_active_key"'),
        {
          code: '23505',
          meta: {
            driverAdapterError: {
              cause: {
                constraint: { index: 'FinalSettlement_companyId_employeeId_active_key' },
              },
            },
          },
        }
      );
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(activeEmployeeErr);
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'ACTIVE_FINAL_SETTLEMENT_EXISTS',
      });

      // 4. Unrecognized unique constraint target does not masquerade as ACTIVE_FINAL_SETTLEMENT_EXISTS
      const unknownUniqueErr = Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: { target: ['someOtherUniqueField'] },
      });
      vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(unknownUniqueErr);
      await expect(
        FinalSettlementService.createDraftSettlement(creatorActor, { employeeId: EMP_E1 })
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'FINAL_SETTLEMENT_UNIQUE_CONFLICT',
      });
    });

    it('F-05: forwards lastWorkingDateUtc to DocumentSequenceService.allocateNextNumber so fiscal-year prefix follows previous or current FY last working date', async () => {
      vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
      vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as never);

      // Spy on allocateNextNumber and resolve fiscal year via the real DocumentSequenceService.resolveFiscalYear
      const allocSpy = vi
        .spyOn(DocumentSequenceService, 'allocateNextNumber')
        .mockImplementation(async (companyId, documentType, options = {}) => {
          const fy = DocumentSequenceService.resolveFiscalYear(options.date, options.fiscalYear, 1);
          const formattedNumber = DocumentSequenceService.formatDocumentNumber('FNF', fy, 1, 5);
          return {
            formattedNumber,
            sequenceNumber: 1,
            prefix: 'FNF',
            fiscalYear: fy,
            documentType,
            companyId,
            branchId: null,
            paddingZeros: 5,
          };
        });

      const makeTxForLastWorkingDate = (employeeId: string, lastWorkingDateIso: string) => {
        const lastWorkingDate = new Date(lastWorkingDateIso);
        const tx: any = {
          $queryRaw: vi.fn().mockResolvedValue([{ id: employeeId }]),
          employee: {
            findFirst: vi.fn().mockResolvedValue({
              id: employeeId,
              companyId: COMPANY_A,
              employeeCode: 'EMP-FY',
              fullName: 'Fiscal Year Test Employee',
              status: 'EXITED',
              dateOfJoining: new Date('2024-01-01T00:00:00.000Z'),
              resignationDate: new Date('2025-12-01T00:00:00.000Z'),
              lastWorkingDate,
              branchId: BRANCH_A,
              previousEmployeeId: null,
              ledgerId: LEDGER_E1,
              company: { currency: 'INR' },
              ledger: {
                id: LEDGER_E1,
                companyId: COMPANY_A,
                employeeId,
                currency: 'INR',
                paymentClassification: null,
              },
            }),
          },
          finalSettlement: {
            findFirst: vi.fn().mockResolvedValue(null),
            create: vi.fn().mockImplementation(async ({ data }: any) =>
              makeSettlementRow({
                id: SETTLEMENT_1,
                employeeId,
                settlementNumber: data.settlementNumber,
                lastWorkingDate: data.lastWorkingDate,
                periodStartDate: data.periodStartDate,
                status: FinalSettlementStatus.DRAFT,
                outcome: FinalSettlementOutcome.ZERO,
              })
            ),
          },
          payslip: { findFirst: vi.fn().mockResolvedValue(null) },
        };
        return tx;
      };

      // 1. Previous fiscal year lastWorkingDate (2025-12-20) -> FNF-2025-00001
      const prevFyTx = makeTxForLastWorkingDate(EMP_E1, '2025-12-20T14:30:00.000Z');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(prevFyTx));

      const prevFyResult = await FinalSettlementService.createDraftSettlement(creatorActor, {
        employeeId: EMP_E1,
      });

      expect(prevFyResult.settlementNumber).toBe('FNF-2025-00001');
      expect(allocSpy).toHaveBeenNthCalledWith(1, COMPANY_A, 'FINAL_SETTLEMENT', {
        tx: prevFyTx,
        date: new Date('2025-12-20T00:00:00.000Z'),
      });

      // 2. Current fiscal year lastWorkingDate (2026-06-15) -> FNF-2026-00001
      const currFyTx = makeTxForLastWorkingDate(EMP_E2, '2026-06-15T09:15:00.000Z');
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => cb(currFyTx));

      const currFyResult = await FinalSettlementService.createDraftSettlement(creatorActor, {
        employeeId: EMP_E2,
      });

      expect(currFyResult.settlementNumber).toBe('FNF-2026-00001');
      expect(allocSpy).toHaveBeenNthCalledWith(2, COMPANY_A, 'FINAL_SETTLEMENT', {
        tx: currFyTx,
        date: new Date('2026-06-15T00:00:00.000Z'),
      });
    });
  });
});
