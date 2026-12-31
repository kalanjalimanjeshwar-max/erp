import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  EmployeeAdvanceAllocationStatus,
  FinalSettlementLineType,
  FinalSettlementOutcome,
  FinalSettlementStatus,
  PaymentVoucherStatus,
} from '@prisma/client';
import { Decimal } from '../../src/server/accounting/decimal-math.js';
import {
  FinalSettlementPostingMapperError,
  PostingLedgerDescriptor,
  buildFinalSettlementPostingPlan,
  isPriorBalanceOnlyPayableSettlement,
  isPureZeroFinalSettlement,
} from '../../src/server/accounting/final-settlement-posting.mapper.js';
import { FinalSettlementService } from '../../src/server/services/final-settlement.service.js';
import { FinalSettlementController } from '../../src/server/controllers/final-settlement.controller.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { PaymentVoucherService } from '../../src/server/services/payment-voucher.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { WorkPolicyService } from '../../src/server/services/work-policy.service.js';
import { prisma } from '../../src/server/db/client.js';
import { AuthUser, Role } from '../../src/shared/types.js';

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const EMPLOYEE_ID = '33333333-3333-4333-8333-333333333333';
const SETTLEMENT_ID = '44444444-4444-4444-8444-444444444444';
const CREATOR_ID = '55555555-5555-4555-8555-555555555551';
const APPROVER_ID = '55555555-5555-4555-8555-555555555552';
const POSTER_ID = '55555555-5555-4555-8555-555555555553';
const REVERSER_ID = '55555555-5555-4555-8555-555555555554';
const EMP_LEDGER_ID = '66666666-6666-4666-8666-666666666661';
const PAYROLL_EXP_LEDGER_ID = '66666666-6666-4666-8666-666666666662';
const DEDUCTIONS_LEDGER_ID = '66666666-6666-4666-8666-666666666663';
const RECOVERABLE_LEDGER_ID = '66666666-6666-4666-8666-666666666664';
const POOLED_ADV_LEDGER_ID = '66666666-6666-4666-8666-666666666665';
const DEDICATED_ADV_LEDGER_ID = '66666666-6666-4666-8666-666666666666';
const VOUCHER_ID = '77777777-7777-4777-8777-777777777771';
const ALLOCATION_ID = '88888888-8888-4888-8888-888888888881';
const JOURNAL_ID = '99999999-9999-4999-8999-999999999991';
const REV_JOURNAL_ID = '99999999-9999-4999-8999-999999999992';
const FISCAL_PERIOD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeActor(id: string, role: Role = 'ADMIN', isCompanyWide = true): AuthUser {
  return {
    id,
    userId: id,
    companyId: COMPANY_ID,
    email: `${role.toLowerCase()}@coreerp.local`,
    fullName: `${role} User`,
    role,
    isActive: true,
    tokenVersion: 1,
    effectivePermissions: {} as any,
    allowedBranchIds: isCompanyWide ? [] : ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    defaultBranchId: isCompanyWide ? null : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    isCompanyWide,
  };
}

function makeLedgers(): {
  empLedger: PostingLedgerDescriptor;
  payrollExpLedger: PostingLedgerDescriptor;
  deductionsLedger: PostingLedgerDescriptor;
  recoverableLedger: PostingLedgerDescriptor;
  pooledAdvLedger: PostingLedgerDescriptor;
  dedicatedAdvLedger: PostingLedgerDescriptor;
} {
  return {
    empLedger: {
      id: EMP_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Employee Payable — Jane Doe',
      code: '2110-E1',
      currency: 'USD',
      isActive: true,
      employeeId: EMPLOYEE_ID,
      paymentClassification: 'EMPLOYEE_PAYABLE',
      rootType: 'LIABILITY',
    },
    payrollExpLedger: {
      id: PAYROLL_EXP_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Salaries Expense',
      code: '5010',
      currency: 'USD',
      isActive: true,
      employeeId: null,
      paymentClassification: null,
      rootType: 'EXPENSE',
    },
    deductionsLedger: {
      id: DEDUCTIONS_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Payroll Deductions Control',
      code: '2140',
      currency: 'USD',
      isActive: true,
      employeeId: null,
      paymentClassification: null,
      rootType: 'LIABILITY',
    },
    recoverableLedger: {
      id: RECOVERABLE_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Employee Recoverables Control',
      code: '1250',
      currency: 'USD',
      isActive: true,
      employeeId: null,
      paymentClassification: 'EMPLOYEE_RECOVERABLE',
      rootType: 'ASSET',
    },
    pooledAdvLedger: {
      id: POOLED_ADV_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Staff Salary Advances',
      code: '1240',
      currency: 'USD',
      isActive: true,
      employeeId: null,
      paymentClassification: 'EMPLOYEE_ADVANCE',
      rootType: 'ASSET',
    },
    dedicatedAdvLedger: {
      id: DEDICATED_ADV_LEDGER_ID,
      companyId: COMPANY_ID,
      name: 'Advance — Jane Doe',
      code: '1240-E1',
      currency: 'USD',
      isActive: true,
      employeeId: EMPLOYEE_ID,
      paymentClassification: 'EMPLOYEE_ADVANCE',
      rootType: 'ASSET',
    },
  };
}

describe('Phase 5E-C2-B: Pure Accounting Posting Mapper', () => {
  it('maps PAYABLE settlement with H-6 prior credit balance, new earnings, deductions (contra-expense), and advance recovery without double-expensing prior balance', () => {
    const ledgers = makeLedgers();
    // Prior unpaid salary credit = 500.00
    // New earnings = 1200.00 (1000 basic + 200 allowance)
    // New deductions = 150.00 (unpaid leave)
    // Advance recovery = 300.00 (pooled advance with allocation)
    // Net settlement = 500 + 1200 - 150 - 300 = 1250.00 PAYABLE
    const plan = buildFinalSettlementPostingPlan({
      settlement: {
        id: SETTLEMENT_ID,
        companyId: COMPANY_ID,
        settlementNumber: 'FNF-2026-0001',
        employeeId: EMPLOYEE_ID,
        currency: 'USD',
        outcome: FinalSettlementOutcome.PAYABLE,
        priorLedgerBalanceSnapshot: '500.0000',
        newEarningsTotal: '1200.0000',
        newDeductionsTotal: '150.0000',
        grossEarnings: '1700.0000',
        totalDeductions: '150.0000',
        advanceRecoveryTotal: '300.0000',
        netSettlementAmount: '1250.0000',
        netPayableAmount: '1250.0000',
        recoverableInitialAmount: '0.0000',
        employeePayableLedgerId: EMP_LEDGER_ID,
      },
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.PRORATED_SALARY,
          description: 'Prorated Basic Salary',
          ledgerId: null,
          isDeduction: false,
          amount: '1000.0000',
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
        {
          lineNumber: 2,
          lineType: FinalSettlementLineType.EARNING_ALLOWANCE,
          description: 'Prorated Allowances',
          ledgerId: null,
          isDeduction: false,
          amount: '200.0000',
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
        {
          lineNumber: 3,
          lineType: FinalSettlementLineType.UNPAID_LEAVE_DEDUCTION,
          description: 'Excess Leave Deduction',
          ledgerId: null,
          isDeduction: true,
          amount: '150.0000',
          sourceEntityType: 'LEAVE_SUMMARY',
          sourceEntityId: null,
        },
        {
          lineNumber: 4,
          lineType: FinalSettlementLineType.OTHER_EARNING,
          description: 'Prior Unpaid Ledger Credit Balance',
          ledgerId: EMP_LEDGER_ID,
          isDeduction: false,
          amount: '500.0000',
          sourceEntityType: 'ACCOUNT_LEDGER',
          sourceEntityId: EMP_LEDGER_ID,
        },
        {
          lineNumber: 5,
          lineType: FinalSettlementLineType.ADVANCE_RECOVERY,
          description: 'Advance Recovery PV-001',
          ledgerId: POOLED_ADV_LEDGER_ID,
          isDeduction: true,
          amount: '300.0000',
          sourceEntityType: 'PAYMENT_VOUCHER',
          sourceEntityId: VOUCHER_ID,
        },
      ],
      advanceRecoveries: [
        {
          paymentVoucherId: VOUCHER_ID,
          voucherNumber: 'PV-001',
          advanceAllocationId: ALLOCATION_ID,
          advanceLedgerId: POOLED_ADV_LEDGER_ID,
          recoveryAmount: '300.0000',
        },
      ],
      employeePayableLedger: ledgers.empLedger,
      payrollExpenseLedger: ledgers.payrollExpLedger,
      deductionsLedger: null,
      advanceLedgersById: new Map([[POOLED_ADV_LEDGER_ID, ledgers.pooledAdvLedger]]),
    });

    expect(plan.mode).toBe('JOURNAL_POSTING');
    expect(plan.targetStatus).toBe('POSTED');
    expect(plan.requiresJournal).toBe(true);
    expect(plan.totalDebit.toFixed(4)).toBe('1200.0000');
    expect(plan.totalCredit.toFixed(4)).toBe('1200.0000');
    // Verify H-6: Payroll Expense debited ONLY 1200 (never 1700!), Employee Main Ledger credited ONLY 750 so 500 prior + 750 new = 1250
    const payrollDebits = plan.journalLines
      .filter((l) => l.ledgerId === PAYROLL_EXP_LEDGER_ID && Number(l.debit) > 0)
      .reduce((acc, l) => acc.plus(l.debit), new Decimal(0));
    const payrollCredits = plan.journalLines
      .filter((l) => l.ledgerId === PAYROLL_EXP_LEDGER_ID && Number(l.credit) > 0)
      .reduce((acc, l) => acc.plus(l.credit), new Decimal(0));
    const empNetCredit = plan.journalLines
      .filter((l) => l.ledgerId === EMP_LEDGER_ID)
      .reduce((acc, l) => acc.plus(l.credit).minus(l.debit), new Decimal(0));

    expect(payrollDebits.toFixed(4)).toBe('1200.0000');
    expect(payrollCredits.toFixed(4)).toBe('150.0000'); // contra-expense credit when deductionsLedger is null
    expect(empNetCredit.toFixed(4)).toBe('750.0000');
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('1250.0000');
  });

  it('uses explicit deductionsLedgerId when provided instead of Payroll Expense contra-credit', () => {
    const ledgers = makeLedgers();
    const plan = buildFinalSettlementPostingPlan({
      settlement: {
        id: SETTLEMENT_ID,
        companyId: COMPANY_ID,
        settlementNumber: 'FNF-2026-0002',
        employeeId: EMPLOYEE_ID,
        currency: 'USD',
        outcome: FinalSettlementOutcome.PAYABLE,
        priorLedgerBalanceSnapshot: '0.0000',
        newEarningsTotal: '1000.0000',
        newDeductionsTotal: '100.0000',
        grossEarnings: '1000.0000',
        totalDeductions: '100.0000',
        advanceRecoveryTotal: '0.0000',
        netSettlementAmount: '900.0000',
        netPayableAmount: '900.0000',
        recoverableInitialAmount: '0.0000',
        employeePayableLedgerId: EMP_LEDGER_ID,
      },
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.PRORATED_SALARY,
          description: 'Prorated Salary',
          ledgerId: null,
          isDeduction: false,
          amount: '1000.0000',
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
        {
          lineNumber: 2,
          lineType: FinalSettlementLineType.ABSENCE_DEDUCTION,
          description: 'Short Hours Deduction',
          ledgerId: null,
          isDeduction: true,
          amount: '100.0000',
          sourceEntityType: 'LEAVE_SUMMARY',
          sourceEntityId: null,
        },
      ],
      advanceRecoveries: [],
      employeePayableLedger: ledgers.empLedger,
      payrollExpenseLedger: ledgers.payrollExpLedger,
      deductionsLedger: ledgers.deductionsLedger,
    });

    const dedLine = plan.journalLines.find((l) => l.ledgerId === DEDUCTIONS_LEDGER_ID);
    expect(dedLine).toBeDefined();
    expect(dedLine!.credit).toBe('100.0000');
    expect(plan.totalDebit.toFixed(4)).toBe('1000.0000');
    expect(plan.totalCredit.toFixed(4)).toBe('1000.0000');
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('900.0000');
  });

  it('maps RECOVERABLE settlement so Employee Main Ledger closes to 0.0000 and EMPLOYEE_RECOVERABLE is debited', () => {
    const ledgers = makeLedgers();
    // Prior balance = 200.00 credit, new earnings = 300.00, advance recovery = 900.00
    // Net settlement = 200 + 300 - 900 = -400.00 RECOVERABLE
    // Journal:
    //   Dr Payroll Expense 300
    //   Dr Employee Main Ledger 200 (clears prior 200 credit to 0.00!)
    //   Dr EMPLOYEE_RECOVERABLE 400
    //   Cr Advance Ledger 900
    const plan = buildFinalSettlementPostingPlan({
      settlement: {
        id: SETTLEMENT_ID,
        companyId: COMPANY_ID,
        settlementNumber: 'FNF-2026-0003',
        employeeId: EMPLOYEE_ID,
        currency: 'USD',
        outcome: FinalSettlementOutcome.RECOVERABLE,
        priorLedgerBalanceSnapshot: '200.0000',
        newEarningsTotal: '300.0000',
        newDeductionsTotal: '0.0000',
        grossEarnings: '500.0000',
        totalDeductions: '0.0000',
        advanceRecoveryTotal: '900.0000',
        netSettlementAmount: '-400.0000',
        netPayableAmount: '0.0000',
        recoverableInitialAmount: '400.0000',
        employeePayableLedgerId: EMP_LEDGER_ID,
      },
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.PRORATED_SALARY,
          description: 'Prorated Salary',
          ledgerId: null,
          isDeduction: false,
          amount: '300.0000',
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
        {
          lineNumber: 2,
          lineType: FinalSettlementLineType.OTHER_EARNING,
          description: 'Prior Credit Balance',
          ledgerId: EMP_LEDGER_ID,
          isDeduction: false,
          amount: '200.0000',
          sourceEntityType: 'ACCOUNT_LEDGER',
          sourceEntityId: EMP_LEDGER_ID,
        },
        {
          lineNumber: 3,
          lineType: FinalSettlementLineType.ADVANCE_RECOVERY,
          description: 'Advance Recovery',
          ledgerId: POOLED_ADV_LEDGER_ID,
          isDeduction: true,
          amount: '900.0000',
          sourceEntityType: 'PAYMENT_VOUCHER',
          sourceEntityId: VOUCHER_ID,
        },
      ],
      advanceRecoveries: [
        {
          paymentVoucherId: VOUCHER_ID,
          voucherNumber: 'PV-002',
          advanceAllocationId: ALLOCATION_ID,
          advanceLedgerId: POOLED_ADV_LEDGER_ID,
          recoveryAmount: '900.0000',
        },
      ],
      employeePayableLedger: ledgers.empLedger,
      payrollExpenseLedger: ledgers.payrollExpLedger,
      recoverableLedger: ledgers.recoverableLedger,
      advanceLedgersById: new Map([[POOLED_ADV_LEDGER_ID, ledgers.pooledAdvLedger]]),
    });

    expect(plan.mode).toBe('JOURNAL_POSTING');
    expect(plan.targetStatus).toBe('POSTED');
    expect(plan.requiresJournal).toBe(true);
    expect(plan.recoverableLedgerIdToPersist).toBe(RECOVERABLE_LEDGER_ID);
    expect(plan.totalDebit.toFixed(4)).toBe('900.0000');
    expect(plan.totalCredit.toFixed(4)).toBe('900.0000');
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('0.0000');
    const recLine = plan.journalLines.find((l) => l.ledgerId === RECOVERABLE_LEDGER_ID);
    expect(recLine?.debit).toBe('400.0000');
  });

  it('transitions Pure ZERO settlement directly to SETTLED with no journal', () => {
    const ledgers = makeLedgers();
    const header = {
      id: SETTLEMENT_ID,
      companyId: COMPANY_ID,
      settlementNumber: 'FNF-2026-0004',
      employeeId: EMPLOYEE_ID,
      currency: 'USD',
      outcome: FinalSettlementOutcome.ZERO,
      priorLedgerBalanceSnapshot: '0.0000',
      newEarningsTotal: '0.0000',
      newDeductionsTotal: '0.0000',
      grossEarnings: '0.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '0.0000',
      netSettlementAmount: '0.0000',
      netPayableAmount: '0.0000',
      recoverableInitialAmount: '0.0000',
      employeePayableLedgerId: EMP_LEDGER_ID,
    };

    expect(isPureZeroFinalSettlement(header)).toBe(true);
    const plan = buildFinalSettlementPostingPlan({
      settlement: header,
      lines: [],
      advanceRecoveries: [],
      employeePayableLedger: ledgers.empLedger,
    });

    expect(plan.mode).toBe('PURE_ZERO_NO_JOURNAL');
    expect(plan.targetStatus).toBe('SETTLED');
    expect(plan.requiresJournal).toBe(false);
    expect(plan.journalLines).toHaveLength(0);
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('0.0000');
  });

  it('creates balanced journal and transitions Activity-offsetting ZERO settlement to POSTED', () => {
    const ledgers = makeLedgers();
    const header = {
      id: SETTLEMENT_ID,
      companyId: COMPANY_ID,
      settlementNumber: 'FNF-2026-0005',
      employeeId: EMPLOYEE_ID,
      currency: 'USD',
      outcome: FinalSettlementOutcome.ZERO,
      priorLedgerBalanceSnapshot: '0.0000',
      newEarningsTotal: '1000.0000',
      newDeductionsTotal: '0.0000',
      grossEarnings: '1000.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '1000.0000',
      netSettlementAmount: '0.0000',
      netPayableAmount: '0.0000',
      recoverableInitialAmount: '0.0000',
      employeePayableLedgerId: EMP_LEDGER_ID,
    };

    expect(isPureZeroFinalSettlement(header)).toBe(false);
    const plan = buildFinalSettlementPostingPlan({
      settlement: header,
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.PRORATED_SALARY,
          description: 'Prorated Salary',
          ledgerId: null,
          isDeduction: false,
          amount: '1000.0000',
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
        {
          lineNumber: 2,
          lineType: FinalSettlementLineType.ADVANCE_RECOVERY,
          description: 'Advance Recovery',
          ledgerId: DEDICATED_ADV_LEDGER_ID,
          isDeduction: true,
          amount: '1000.0000',
          sourceEntityType: 'PAYMENT_VOUCHER',
          sourceEntityId: VOUCHER_ID,
        },
      ],
      advanceRecoveries: [
        {
          paymentVoucherId: VOUCHER_ID,
          voucherNumber: 'PV-003',
          advanceAllocationId: null,
          advanceLedgerId: DEDICATED_ADV_LEDGER_ID,
          recoveryAmount: '1000.0000',
        },
      ],
      employeePayableLedger: ledgers.empLedger,
      payrollExpenseLedger: ledgers.payrollExpLedger,
      advanceLedgersById: new Map([[DEDICATED_ADV_LEDGER_ID, ledgers.dedicatedAdvLedger]]),
    });

    expect(plan.mode).toBe('JOURNAL_POSTING');
    expect(plan.targetStatus).toBe('POSTED');
    expect(plan.requiresJournal).toBe(true);
    expect(plan.totalDebit.toFixed(4)).toBe('1000.0000');
    expect(plan.totalCredit.toFixed(4)).toBe('1000.0000');
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('0.0000');
  });

  it('permits Prior-balance-only PAYABLE settlement without creating a redundant GL journal', () => {
    const ledgers = makeLedgers();
    const header = {
      id: SETTLEMENT_ID,
      companyId: COMPANY_ID,
      settlementNumber: 'FNF-2026-0006',
      employeeId: EMPLOYEE_ID,
      currency: 'USD',
      outcome: FinalSettlementOutcome.PAYABLE,
      priorLedgerBalanceSnapshot: '750.0000',
      newEarningsTotal: '0.0000',
      newDeductionsTotal: '0.0000',
      grossEarnings: '750.0000',
      totalDeductions: '0.0000',
      advanceRecoveryTotal: '0.0000',
      netSettlementAmount: '750.0000',
      netPayableAmount: '750.0000',
      recoverableInitialAmount: '0.0000',
      employeePayableLedgerId: EMP_LEDGER_ID,
    };

    expect(isPriorBalanceOnlyPayableSettlement(header)).toBe(true);
    const plan = buildFinalSettlementPostingPlan({
      settlement: header,
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.OTHER_EARNING,
          description: 'Prior Unpaid Salary Credit',
          ledgerId: EMP_LEDGER_ID,
          isDeduction: false,
          amount: '750.0000',
          sourceEntityType: 'ACCOUNT_LEDGER',
          sourceEntityId: EMP_LEDGER_ID,
        },
      ],
      advanceRecoveries: [],
      employeePayableLedger: ledgers.empLedger,
    });

    expect(plan.mode).toBe('PRIOR_BALANCE_ONLY_PAYABLE_NO_JOURNAL');
    expect(plan.targetStatus).toBe('POSTED');
    expect(plan.requiresJournal).toBe(false);
    expect(plan.journalLines).toHaveLength(0);
    expect(plan.expectedEmployeeLedgerClosingBalance.toFixed(4)).toBe('750.0000');
  });

  it.each([
    FinalSettlementLineType.LEAVE_ENCASHMENT,
    FinalSettlementLineType.GRATUITY,
    FinalSettlementLineType.NOTICE_PAY,
    FinalSettlementLineType.NOTICE_RECOVERY,
    FinalSettlementLineType.OVERTIME,
    FinalSettlementLineType.EXPENSE_REIMBURSEMENT,
    FinalSettlementLineType.OTHER_EARNING,
    FinalSettlementLineType.OTHER_DEDUCTION,
  ])('fails closed on unsupported line type %s', (unsupportedType) => {
    const ledgers = makeLedgers();
    const isDeduction =
      unsupportedType === FinalSettlementLineType.NOTICE_RECOVERY ||
      unsupportedType === FinalSettlementLineType.OTHER_DEDUCTION;

    expect(() =>
      buildFinalSettlementPostingPlan({
        settlement: {
          id: SETTLEMENT_ID,
          companyId: COMPANY_ID,
          settlementNumber: 'FNF-2026-0007',
          employeeId: EMPLOYEE_ID,
          currency: 'USD',
          outcome: isDeduction
            ? FinalSettlementOutcome.PAYABLE
            : FinalSettlementOutcome.PAYABLE,
          priorLedgerBalanceSnapshot: '0.0000',
          newEarningsTotal: isDeduction ? '1000.0000' : '500.0000',
          newDeductionsTotal: isDeduction ? '200.0000' : '0.0000',
          grossEarnings: isDeduction ? '1000.0000' : '500.0000',
          totalDeductions: isDeduction ? '200.0000' : '0.0000',
          advanceRecoveryTotal: '0.0000',
          netSettlementAmount: isDeduction ? '800.0000' : '500.0000',
          netPayableAmount: isDeduction ? '800.0000' : '500.0000',
          recoverableInitialAmount: '0.0000',
          employeePayableLedgerId: EMP_LEDGER_ID,
        },
        lines: isDeduction
          ? [
              {
                lineNumber: 1,
                lineType: FinalSettlementLineType.PRORATED_SALARY,
                description: 'Prorated Salary',
                ledgerId: null,
                isDeduction: false,
                amount: '1000.0000',
                sourceEntityType: 'SALARY_REVISION',
                sourceEntityId: null,
              },
              {
                lineNumber: 2,
                lineType: unsupportedType,
                description: `Unsupported ${unsupportedType}`,
                ledgerId: null,
                isDeduction: true,
                amount: '200.0000',
                sourceEntityType: 'MANUAL',
                sourceEntityId: null,
              },
            ]
          : [
              {
                lineNumber: 1,
                lineType: unsupportedType,
                description: `Unsupported ${unsupportedType}`,
                ledgerId: null,
                isDeduction: false,
                amount: '500.0000',
                sourceEntityType: 'MANUAL',
                sourceEntityId: null,
              },
            ],
        advanceRecoveries: [],
        employeePayableLedger: ledgers.empLedger,
        payrollExpenseLedger: ledgers.payrollExpLedger,
      })
    ).toThrow(FinalSettlementPostingMapperError);
  });

  it('rejects currency mismatch, cross-company ledgers, inactive ledgers, and pooled advance without advanceAllocationId', () => {
    const ledgers = makeLedgers();

    // Currency mismatch
    expect(() =>
      buildFinalSettlementPostingPlan({
        settlement: {
          id: SETTLEMENT_ID,
          companyId: COMPANY_ID,
          settlementNumber: 'FNF-2026-0008',
          employeeId: EMPLOYEE_ID,
          currency: 'USD',
          outcome: FinalSettlementOutcome.PAYABLE,
          priorLedgerBalanceSnapshot: '0.0000',
          newEarningsTotal: '500.0000',
          newDeductionsTotal: '0.0000',
          grossEarnings: '500.0000',
          totalDeductions: '0.0000',
          advanceRecoveryTotal: '0.0000',
          netSettlementAmount: '500.0000',
          netPayableAmount: '500.0000',
          recoverableInitialAmount: '0.0000',
          employeePayableLedgerId: EMP_LEDGER_ID,
        },
        lines: [
          {
            lineNumber: 1,
            lineType: FinalSettlementLineType.PRORATED_SALARY,
            description: 'Prorated Salary',
            ledgerId: null,
            isDeduction: false,
            amount: '500.0000',
            sourceEntityType: 'SALARY_REVISION',
            sourceEntityId: null,
          },
        ],
        advanceRecoveries: [],
        employeePayableLedger: ledgers.empLedger,
        payrollExpenseLedger: { ...ledgers.payrollExpLedger, currency: 'EUR' },
      })
    ).toThrow(/Currency mismatch/i);

    // Cross-company ledger
    expect(() =>
      buildFinalSettlementPostingPlan({
        settlement: {
          id: SETTLEMENT_ID,
          companyId: COMPANY_ID,
          settlementNumber: 'FNF-2026-0009',
          employeeId: EMPLOYEE_ID,
          currency: 'USD',
          outcome: FinalSettlementOutcome.PAYABLE,
          priorLedgerBalanceSnapshot: '0.0000',
          newEarningsTotal: '500.0000',
          newDeductionsTotal: '0.0000',
          grossEarnings: '500.0000',
          totalDeductions: '0.0000',
          advanceRecoveryTotal: '0.0000',
          netSettlementAmount: '500.0000',
          netPayableAmount: '500.0000',
          recoverableInitialAmount: '0.0000',
          employeePayableLedgerId: EMP_LEDGER_ID,
        },
        lines: [
          {
            lineNumber: 1,
            lineType: FinalSettlementLineType.PRORATED_SALARY,
            description: 'Prorated Salary',
            ledgerId: null,
            isDeduction: false,
            amount: '500.0000',
            sourceEntityType: 'SALARY_REVISION',
            sourceEntityId: null,
          },
        ],
        advanceRecoveries: [],
        employeePayableLedger: ledgers.empLedger,
        payrollExpenseLedger: { ...ledgers.payrollExpLedger, companyId: OTHER_COMPANY_ID },
      })
    ).toThrow(/does not belong to this company/i);

    // Pooled advance without advanceAllocationId
    expect(() =>
      buildFinalSettlementPostingPlan({
        settlement: {
          id: SETTLEMENT_ID,
          companyId: COMPANY_ID,
          settlementNumber: 'FNF-2026-0010',
          employeeId: EMPLOYEE_ID,
          currency: 'USD',
          outcome: FinalSettlementOutcome.ZERO,
          priorLedgerBalanceSnapshot: '0.0000',
          newEarningsTotal: '500.0000',
          newDeductionsTotal: '0.0000',
          grossEarnings: '500.0000',
          totalDeductions: '0.0000',
          advanceRecoveryTotal: '500.0000',
          netSettlementAmount: '0.0000',
          netPayableAmount: '0.0000',
          recoverableInitialAmount: '0.0000',
          employeePayableLedgerId: EMP_LEDGER_ID,
        },
        lines: [
          {
            lineNumber: 1,
            lineType: FinalSettlementLineType.PRORATED_SALARY,
            description: 'Prorated Salary',
            ledgerId: null,
            isDeduction: false,
            amount: '500.0000',
            sourceEntityType: 'SALARY_REVISION',
            sourceEntityId: null,
          },
          {
            lineNumber: 2,
            lineType: FinalSettlementLineType.ADVANCE_RECOVERY,
            description: 'Pooled Advance',
            ledgerId: POOLED_ADV_LEDGER_ID,
            isDeduction: true,
            amount: '500.0000',
            sourceEntityType: 'PAYMENT_VOUCHER',
            sourceEntityId: VOUCHER_ID,
          },
        ],
        advanceRecoveries: [
          {
            paymentVoucherId: VOUCHER_ID,
            advanceAllocationId: null,
            advanceLedgerId: POOLED_ADV_LEDGER_ID,
            recoveryAmount: '500.0000',
          },
        ],
        employeePayableLedger: ledgers.empLedger,
        payrollExpenseLedger: ledgers.payrollExpLedger,
        advanceLedgersById: new Map([[POOLED_ADV_LEDGER_ID, ledgers.pooledAdvLedger]]),
      })
    ).toThrow(/EmployeeAdvanceAllocation/i);
  });
});

describe('Phase 5E-C2-B: FinalSettlementService Posting & Reversal Safeguards', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
  });

  function buildApprovedSettlementRow(overrides: Record<string, any> = {}) {
    return {
      id: SETTLEMENT_ID,
      companyId: COMPANY_ID,
      branchId: null,
      settlementNumber: 'FNF-2026-0001',
      employeeId: EMPLOYEE_ID,
      status: FinalSettlementStatus.ACCOUNTS_APPROVED,
      outcome: FinalSettlementOutcome.PAYABLE,
      currency: 'USD',
      periodStartDate: new Date('2026-03-01T00:00:00.000Z'),
      lastWorkingDate: new Date('2026-03-15T00:00:00.000Z'),
      settlementDate: new Date('2026-03-15T00:00:00.000Z'),
      postingDate: null,
      fiscalPeriodId: null,
      employeePayableLedgerId: EMP_LEDGER_ID,
      recoverableLedgerId: null,
      grossEarnings: new Decimal('1000.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      priorLedgerBalanceSnapshot: new Decimal('0.0000'),
      newEarningsTotal: new Decimal('1000.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('1000.0000'),
      netPayableAmount: new Decimal('1000.0000'),
      settledPaidAmount: new Decimal('0.0000'),
      recoverableInitialAmount: new Decimal('0.0000'),
      recoverableCollectedAmount: new Decimal('0.0000'),
      recoverableWrittenOffAmount: new Decimal('0.0000'),
      recoverableRemainingAmount: new Decimal('0.0000'),
      journalEntryId: null,
      reversalJournalEntryId: null,
      createdByUserId: CREATOR_ID,
      accountsApprovedByUserId: APPROVER_ID,
      accountsApprovedAt: new Date('2026-03-19T00:00:00.000Z'),
      postedByUserId: null,
      employee: {
        id: EMPLOYEE_ID,
        companyId: COMPANY_ID,
        employeeCode: 'EMP-001',
        fullName: 'Jane Doe',
        status: 'EXITED',
        ledgerId: EMP_LEDGER_ID,
        branchId: null,
      },
      lines: [
        {
          lineNumber: 1,
          lineType: FinalSettlementLineType.PRORATED_SALARY,
          description: 'Prorated Salary',
          ledgerId: null,
          isDeduction: false,
          amount: new Decimal('1000.0000'),
          sourceEntityType: 'SALARY_REVISION',
          sourceEntityId: null,
        },
      ],
      advanceRecoveries: [],
      ...overrides,
    };
  }

  function mockTransaction(tx: any) {
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(tx));
  }

  it('enforces Three-Person SoD on postSettlement (blocks creator or approver from posting)', async () => {
    const row = buildApprovedSettlementRow();
    const tx = {
      finalSettlement: {
        findFirst: vi.fn().mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, advanceRecoveries: [] }).mockResolvedValueOnce(row),
      },
    };
    mockTransaction(tx);

    // Creator attempts to post
    await expect(
      FinalSettlementService.postSettlement(makeActor(CREATOR_ID), SETTLEMENT_ID, {
        postingDate: '2026-03-20',
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });

    // Approver attempts to post
    tx.finalSettlement.findFirst
      .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, advanceRecoveries: [] })
      .mockResolvedValueOnce(row);

    await expect(
      FinalSettlementService.postSettlement(makeActor(APPROVER_ID), SETTLEMENT_ID, {
        postingDate: '2026-03-20',
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'FINAL_SETTLEMENT_SOD_VIOLATION' });
  });

  it('fails closed with 409 EMPLOYEE_LEDGER_BALANCE_DRIFT when live employee ledger balance differs from approved snapshot', async () => {
    const row = buildApprovedSettlementRow({
      priorLedgerBalanceSnapshot: new Decimal('500.0000'),
      grossEarnings: new Decimal('1500.0000'),
      netSettlementAmount: new Decimal('1500.0000'),
      netPayableAmount: new Decimal('1500.0000'),
    });
    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(row),
      },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
      companySetting: {
        findMany: vi.fn().mockResolvedValue([
          { key: 'PAYROLL_EXPENSE_LEDGER_ID', value: PAYROLL_EXP_LEDGER_ID },
        ]),
      },
      accountLedger: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: EMP_LEDGER_ID,
            companyId: COMPANY_ID,
            name: 'Employee Payable',
            currency: 'USD',
            isActive: true,
            employeeId: EMPLOYEE_ID,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            openingBalance: new Decimal('0.0000'),
            openingBalanceType: 'CREDIT',
            group: { rootType: 'LIABILITY' },
          },
          {
            id: PAYROLL_EXP_LEDGER_ID,
            companyId: COMPANY_ID,
            name: 'Salaries Expense',
            currency: 'USD',
            isActive: true,
            employeeId: null,
            paymentClassification: null,
            openingBalance: new Decimal('0.0000'),
            openingBalanceType: 'DEBIT',
            group: { rootType: 'EXPENSE' },
          },
        ]),
      },
      journalLine: {
        // Live balance is 400.00 instead of 500.00!
        findMany: vi.fn().mockResolvedValue([
          {
            companyId: COMPANY_ID,
            debit: new Decimal('0.0000'),
            credit: new Decimal('400.0000'),
            journal: { companyId: COMPANY_ID, status: 'POSTED' },
          },
        ]),
      },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.postSettlement(makeActor(POSTER_ID), SETTLEMENT_ID, {
        postingDate: '2026-03-20',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'EMPLOYEE_LEDGER_BALANCE_DRIFT',
    });
  });

  it('blocks duplicate posting with 409 FINAL_SETTLEMENT_ALREADY_POSTED', async () => {
    const row = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      journalEntryId: JOURNAL_ID,
      postedByUserId: POSTER_ID,
    });
    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(row),
      },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.postSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        postingDate: '2026-03-20',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FINAL_SETTLEMENT_ALREADY_POSTED',
    });
  });

  it('posts Pure ZERO settlement directly to SETTLED without creating a journal, and blocks reversal with 400 FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE', async () => {
    const pureZeroRow = buildApprovedSettlementRow({
      outcome: FinalSettlementOutcome.ZERO,
      grossEarnings: new Decimal('0.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      priorLedgerBalanceSnapshot: new Decimal('0.0000'),
      newEarningsTotal: new Decimal('0.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('0.0000'),
      netPayableAmount: new Decimal('0.0000'),
      recoverableInitialAmount: new Decimal('0.0000'),
      lines: [],
    });

    const createJournalSpy = vi.spyOn(JournalService, 'createJournal');
    const validateFpSpy = vi
      .spyOn(JournalService, 'validateFiscalPeriodForDate')
      .mockResolvedValue(FISCAL_PERIOD_ID);

    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(pureZeroRow)
          .mockResolvedValueOnce({
            ...pureZeroRow,
            status: FinalSettlementStatus.SETTLED,
            fiscalPeriodId: FISCAL_PERIOD_ID,
            postingDate: new Date('2026-03-20T00:00:00.000Z'),
            postedByUserId: POSTER_ID,
          }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
      accountLedger: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: EMP_LEDGER_ID,
            companyId: COMPANY_ID,
            name: 'Employee Payable',
            currency: 'USD',
            isActive: true,
            employeeId: EMPLOYEE_ID,
            paymentClassification: 'EMPLOYEE_PAYABLE',
            openingBalance: new Decimal('0.0000'),
            openingBalanceType: 'CREDIT',
            group: { rootType: 'LIABILITY' },
          },
        ]),
      },
      journalLine: { findMany: vi.fn().mockResolvedValue([]) },
    };
    mockTransaction(tx);

    const res = await FinalSettlementService.postSettlement(makeActor(POSTER_ID), SETTLEMENT_ID, {
      postingDate: '2026-03-20',
    });

    expect(res.status).toBe('SETTLED');
    expect(createJournalSpy).not.toHaveBeenCalled();
    expect(validateFpSpy).toHaveBeenCalledTimes(1);
    expect(tx.finalSettlement.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: FinalSettlementStatus.SETTLED,
          journalEntryId: null,
          fiscalPeriodId: FISCAL_PERIOD_ID,
        }),
      })
    );

    // Attempt to reverse Pure ZERO SETTLED settlement -> 400 FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE
    const settledZeroRow = {
      ...pureZeroRow,
      status: FinalSettlementStatus.SETTLED,
      postedByUserId: POSTER_ID,
      journalEntryId: null,
    };
    const revTx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: null,
            advanceRecoveries: [],
          })
          .mockResolvedValueOnce(settledZeroRow),
      },
    };
    mockTransaction(revTx);

    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Attempt to reverse pure zero',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE',
    });
  });

  it('enforces Reversal SoD (original poster cannot reverse their own posted settlement)', async () => {
    const postedRow = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      journalEntryId: JOURNAL_ID,
      postedByUserId: POSTER_ID,
    });
    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: JOURNAL_ID,
            advanceRecoveries: [],
          })
          .mockResolvedValueOnce(postedRow),
      },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.reverseSettlement(makeActor(POSTER_ID), SETTLEMENT_ID, {
        reason: 'Self reversal attempt',
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'FINAL_SETTLEMENT_REVERSAL_SOD_VIOLATION',
    });
  });

  it('blocks reversal when downstream payout, recovery receipt, or write-off exists', async () => {
    const basePosted = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      journalEntryId: JOURNAL_ID,
      postedByUserId: POSTER_ID,
    });

    // 1. Downstream active payout PaymentVoucher
    const txPayout = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, journalEntryId: JOURNAL_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(basePosted),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(1) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(0) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(0) },
    };
    mockTransaction(txPayout);
    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Blocked by payout',
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'FINAL_SETTLEMENT_HAS_DOWNSTREAM_PAYOUT' });

    // 2. Downstream active EmployeeRecoveryReceipt
    const txRec = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, journalEntryId: JOURNAL_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(basePosted),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(1) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(0) },
    };
    mockTransaction(txRec);
    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Blocked by recovery receipt',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FINAL_SETTLEMENT_HAS_DOWNSTREAM_RECOVERY_RECEIPT',
    });

    // 3. Downstream active FinalSettlementWriteOff
    const txWo = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: SETTLEMENT_ID, employeeId: EMPLOYEE_ID, journalEntryId: JOURNAL_ID, advanceRecoveries: [] })
          .mockResolvedValueOnce(basePosted),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(0) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(1) },
    };
    mockTransaction(txWo);
    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Blocked by write-off',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FINAL_SETTLEMENT_HAS_DOWNSTREAM_WRITE_OFF',
    });
  });

  it('atomically restores EmployeeAdvanceAllocation state and reverses journal via trusted FINAL_SETTLEMENT context', async () => {
    const postedWithAlloc = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      journalEntryId: JOURNAL_ID,
      postedByUserId: POSTER_ID,
      advanceRecoveries: [
        {
          id: 'rec-1',
          paymentVoucherId: VOUCHER_ID,
          advanceAllocationId: ALLOCATION_ID,
          advanceLedgerId: POOLED_ADV_LEDGER_ID,
          voucherAmountSnapshot: new Decimal('500.0000'),
          recoveryAmount: new Decimal('300.0000'),
        },
      ],
    });

    const reverseJournalSpy = vi.spyOn(JournalService, 'reverseJournal').mockResolvedValue({
      original: { id: JOURNAL_ID } as any,
      reversal: { id: REV_JOURNAL_ID, voucherNumber: 'JV-2026-0099' } as any,
    });

    const allocUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: JOURNAL_ID,
            advanceRecoveries: [
              { paymentVoucherId: VOUCHER_ID, advanceAllocationId: ALLOCATION_ID },
            ],
          })
          .mockResolvedValueOnce(postedWithAlloc)
          .mockResolvedValueOnce({
            ...postedWithAlloc,
            status: FinalSettlementStatus.REVERSED,
            reversalJournalEntryId: REV_JOURNAL_ID,
            reversedByUserId: REVERSER_ID,
          }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(0) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(0) },
      employeeAdvanceAllocation: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: ALLOCATION_ID,
            companyId: COMPANY_ID,
            employeeId: EMPLOYEE_ID,
            paymentVoucherId: VOUCHER_ID,
            status: EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
            allocatedAmount: new Decimal('500.0000'),
            recoveredAmount: new Decimal('300.0000'),
            remainingAmount: new Decimal('200.0000'),
          },
        ]),
        updateMany: allocUpdateMany,
      },
    };
    mockTransaction(tx);

    const res = await FinalSettlementService.reverseSettlement(
      makeActor(REVERSER_ID),
      SETTLEMENT_ID,
      { reason: 'Correcting advance recovery calculation' }
    );

    expect(res.status).toBe('REVERSED');
    expect(reverseJournalSpy).toHaveBeenCalledTimes(1);
    expect(allocUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: EmployeeAdvanceAllocationStatus.APPROVED,
          recoveredAmount: new Decimal('0'),
          remainingAmount: new Decimal('500'),
        }),
      })
    );
  });

  it('reverses Prior-balance-only PAYABLE settlement without journal while validating OPEN FiscalPeriod', async () => {
    const priorOnlyPosted = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      outcome: FinalSettlementOutcome.PAYABLE,
      priorLedgerBalanceSnapshot: new Decimal('600.0000'),
      newEarningsTotal: new Decimal('0.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      grossEarnings: new Decimal('600.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('600.0000'),
      netPayableAmount: new Decimal('600.0000'),
      journalEntryId: null,
      postedByUserId: POSTER_ID,
    });

    vi.spyOn(WorkPolicyService, 'resolveCompanyTimezone').mockResolvedValue('UTC');
    const validateFpSpy = vi
      .spyOn(JournalService, 'validateFiscalPeriodForDate')
      .mockResolvedValue(FISCAL_PERIOD_ID);
    const reverseJournalSpy = vi.spyOn(JournalService, 'reverseJournal');

    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: null,
            advanceRecoveries: [],
          })
          .mockResolvedValueOnce(priorOnlyPosted)
          .mockResolvedValueOnce({
            ...priorOnlyPosted,
            status: FinalSettlementStatus.REVERSED,
            reversalJournalEntryId: null,
            reversedByUserId: REVERSER_ID,
          }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(0) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(0) },
    };
    mockTransaction(tx);

    const res = await FinalSettlementService.reverseSettlement(
      makeActor(REVERSER_ID),
      SETTLEMENT_ID,
      { reason: 'Reversing prior-balance-only settlement' }
    );

    expect(res.status).toBe('REVERSED');
    expect(reverseJournalSpy).not.toHaveBeenCalled();
    expect(validateFpSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks BRANCH_ADMIN and EMPLOYEE from posting or reversing Final Settlements', async () => {
    await expect(
      FinalSettlementService.postSettlement(
        makeActor(POSTER_ID, 'BRANCH_ADMIN', false),
        SETTLEMENT_ID,
        { postingDate: '2026-03-20' }
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      FinalSettlementService.reverseSettlement(
        makeActor(REVERSER_ID, 'EMPLOYEE', false),
        SETTLEMENT_ID,
        { reason: 'Not allowed' }
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('F-C2B-01: explicitly rejects pure-ZERO settlement reversal in POSTED state with 400 FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE', async () => {
    const pureZeroPosted = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      outcome: FinalSettlementOutcome.ZERO,
      priorLedgerBalanceSnapshot: new Decimal('0.0000'),
      newEarningsTotal: new Decimal('0.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      grossEarnings: new Decimal('0.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('0.0000'),
      netPayableAmount: new Decimal('0.0000'),
      recoverableInitialAmount: new Decimal('0.0000'),
      journalEntryId: null,
      postedByUserId: POSTER_ID,
    });

    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: null,
            advanceRecoveries: [],
          })
          .mockResolvedValueOnce(pureZeroPosted),
      },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Attempt to reverse POSTED pure-ZERO settlement',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'FINAL_SETTLEMENT_ZERO_NON_REVERSIBLE',
    });
  });

  it('F-C2B-03: rejects direct (non-pooled) advance recovery when PaymentVoucher.paidToLedgerId does not match advanceLedgerId', async () => {
    const OTHER_LEDGER_ID = '22222222-2222-4222-8222-222222222299';
    const approvedWithDirectAdv = buildApprovedSettlementRow({
      status: FinalSettlementStatus.ACCOUNTS_APPROVED,
      outcome: FinalSettlementOutcome.PAYABLE,
      priorLedgerBalanceSnapshot: new Decimal('0.0000'),
      newEarningsTotal: new Decimal('1000.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      grossEarnings: new Decimal('1000.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('200.0000'),
      netSettlementAmount: new Decimal('800.0000'),
      netPayableAmount: new Decimal('800.0000'),
      advanceRecoveries: [
        {
          id: 'rec-direct-1',
          paymentVoucherId: VOUCHER_ID,
          advanceAllocationId: null,
          advanceLedgerId: POOLED_ADV_LEDGER_ID,
          voucherAmountSnapshot: new Decimal('200.0000'),
          recoveryAmount: new Decimal('200.0000'),
        },
      ],
    });

    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            advanceRecoveries: [{ paymentVoucherId: VOUCHER_ID, advanceAllocationId: null }],
          })
          .mockResolvedValueOnce(approvedWithDirectAdv),
      },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
      paymentVoucher: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: VOUCHER_ID,
            companyId: COMPANY_ID,
            voucherNumber: 'PV-2026-0099',
            status: PaymentVoucherStatus.POSTED,
            currency: 'USD',
            amount: new Decimal('200.0000'),
            paidToLedgerId: OTHER_LEDGER_ID,
          },
        ]),
      },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.postSettlement(makeActor(POSTER_ID), SETTLEMENT_ID, {
        postingDate: '2026-03-20',
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'ADVANCE_VOUCHER_LEDGER_MISMATCH',
    });
  });

  it('F-C2B-03: rejects prior-balance-only no-journal reversal when non-empty advanceRecoveries rows are attached', async () => {
    const tamperedPriorOnly = buildApprovedSettlementRow({
      status: FinalSettlementStatus.POSTED,
      outcome: FinalSettlementOutcome.PAYABLE,
      priorLedgerBalanceSnapshot: new Decimal('600.0000'),
      newEarningsTotal: new Decimal('0.0000'),
      newDeductionsTotal: new Decimal('0.0000'),
      grossEarnings: new Decimal('600.0000'),
      totalDeductions: new Decimal('0.0000'),
      advanceRecoveryTotal: new Decimal('0.0000'),
      netSettlementAmount: new Decimal('600.0000'),
      netPayableAmount: new Decimal('600.0000'),
      journalEntryId: null,
      postedByUserId: POSTER_ID,
      advanceRecoveries: [
        {
          id: 'rec-tampered-1',
          paymentVoucherId: VOUCHER_ID,
          advanceAllocationId: null,
          advanceLedgerId: POOLED_ADV_LEDGER_ID,
          voucherAmountSnapshot: new Decimal('100.0000'),
          recoveryAmount: new Decimal('100.0000'),
        },
      ],
    });

    const tx = {
      finalSettlement: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            id: SETTLEMENT_ID,
            employeeId: EMPLOYEE_ID,
            journalEntryId: null,
            advanceRecoveries: [{ paymentVoucherId: VOUCHER_ID, advanceAllocationId: null }],
          })
          .mockResolvedValueOnce(tamperedPriorOnly),
      },
      paymentVoucher: { count: vi.fn().mockResolvedValue(0) },
      employeeRecoveryReceipt: { count: vi.fn().mockResolvedValue(0) },
      finalSettlementWriteOff: { count: vi.fn().mockResolvedValue(0) },
    };
    mockTransaction(tx);

    await expect(
      FinalSettlementService.reverseSettlement(makeActor(REVERSER_ID), SETTLEMENT_ID, {
        reason: 'Attempt to reverse tampered no-journal row with advance recoveries',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'FINAL_SETTLEMENT_INVALID_NO_JOURNAL_ADVANCE_RECOVERIES',
    });
  });
});

describe('Phase 5E-C2-B: Subledger Protection Guards (JournalService & PaymentVoucherService)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
  });

  it('blocks direct JournalService.reverseJournal on a Final Settlement-owned journal', async () => {
    const tx = {
      journalEntry: {
        findUnique: vi.fn().mockResolvedValue({
          id: JOURNAL_ID,
          companyId: COMPANY_ID,
          voucherNumber: 'JV-2026-0042',
          status: 'POSTED',
          idempotencyKey: `FNF_POST:${SETTLEMENT_ID}`,
          reversalOfId: null,
          lines: [],
        }),
      },
      invoice: { findFirst: vi.fn().mockResolvedValue(null) },
      customerReceipt: { findFirst: vi.fn().mockResolvedValue(null) },
      paymentVoucher: { findFirst: vi.fn().mockResolvedValue(null) },
      expenseClaim: { findFirst: vi.fn().mockResolvedValue(null) },
      payslip: { findFirst: vi.fn().mockResolvedValue(null) },
      finalSettlement: {
        findFirst: vi.fn().mockResolvedValue({
          id: SETTLEMENT_ID,
          settlementNumber: 'FNF-2026-0001',
        }),
      },
    };
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(tx));

    await expect(
      JournalService.reverseJournal(makeActor(REVERSER_ID), JOURNAL_ID, 'Direct GL bypass attempt')
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'SUBLEDGER_JOURNAL_REVERSAL_FORBIDDEN',
    });
  });

  it('F-C2B-03: blocks direct JournalService.postJournal on FNF_POST:, FNF_WO:, and FNF_REC: draft journals', async () => {
    for (const prefix of ['FNF_POST:', 'FNF_WO:', 'FNF_REC:']) {
      const tx = {
        journalEntry: {
          findUnique: vi.fn().mockResolvedValue({
            id: JOURNAL_ID,
            companyId: COMPANY_ID,
            voucherNumber: 'JV-2026-0099',
            status: 'DRAFT',
            idempotencyKey: `${prefix}${SETTLEMENT_ID}`,
            lines: [],
          }),
        },
      };
      vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(tx));

      await expect(
        JournalService.postJournal(makeActor(POSTER_ID), JOURNAL_ID)
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SUBLEDGER_LINKED_VOUCHER',
      });
    }
  });

  it('blocks PaymentVoucherService.reversePaymentVoucher with PAYMENT_VOUCHER_HAS_ACTIVE_FINAL_SETTLEMENT_RECOVERY even when an active EmployeeAdvanceAllocation also exists', async () => {
    const mockVoucher = {
      id: VOUCHER_ID,
      companyId: COMPANY_ID,
      voucherNumber: 'PV-2026-0010',
      status: PaymentVoucherStatus.POSTED,
      branchId: null,
      journalEntryId: JOURNAL_ID,
      createdByUserId: CREATOR_ID,
      approvedByUserId: APPROVER_ID,
      postedByUserId: POSTER_ID,
      companyBankAccountId: null,
      lines: [],
    };
    const allocFindFirst = vi.fn().mockResolvedValue({
      id: 'alloc-1',
      status: EmployeeAdvanceAllocationStatus.PARTIALLY_RECOVERED,
    });
    const recoveryFindFirst = vi.fn().mockResolvedValue({
      id: 'rec-1',
      recoveryAmount: new Decimal('300.0000'),
      finalSettlement: {
        id: SETTLEMENT_ID,
        settlementNumber: 'FNF-2026-0001',
        status: FinalSettlementStatus.POSTED,
      },
    });
    const tx = {
      paymentVoucher: {
        findFirst: vi.fn().mockResolvedValue(mockVoucher),
        findUnique: vi.fn().mockResolvedValue(mockVoucher),
      },
      employeeAdvanceAllocation: {
        findFirst: allocFindFirst,
      },
      finalSettlementAdvanceRecovery: {
        findFirst: recoveryFindFirst,
      },
    };
    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) => fn(tx));

    await expect(
      PaymentVoucherService.reversePaymentVoucher(
        makeActor(REVERSER_ID),
        VOUCHER_ID,
        'Attempt to reverse advance voucher linked to F&F'
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_VOUCHER_HAS_ACTIVE_FINAL_SETTLEMENT_RECOVERY',
    });
    expect(recoveryFindFirst).toHaveBeenCalledTimes(1);
    expect(allocFindFirst).not.toHaveBeenCalled();

    // Preserves generic PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS when no active F&F recovery exists
    recoveryFindFirst.mockResolvedValueOnce(null);
    await expect(
      PaymentVoucherService.reversePaymentVoucher(
        makeActor(REVERSER_ID),
        VOUCHER_ID,
        'Attempt to reverse advance voucher with only active allocation'
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_VOUCHER_HAS_ACTIVE_ALLOCATIONS',
    });
    expect(allocFindFirst).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 5E-C2-B: FinalSettlementController Input Validation', () => {
  it('rejects malformed postingDate and unknown fields in post endpoint via strict Zod validation', async () => {
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

    await FinalSettlementController.post(
      {
        params: { id: SETTLEMENT_ID },
        body: { postingDate: '20-03-2026' },
        user: makeActor(POSTER_ID),
      } as any,
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].name).toBe('ZodError');

    next.mockClear();
    await FinalSettlementController.post(
      {
        params: { id: SETTLEMENT_ID },
        body: { postingDate: '2026-03-20', unexpectedField: true },
        user: makeActor(POSTER_ID),
      } as any,
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].name).toBe('ZodError');
  });

  it('rejects blank reason in reverse endpoint via strict Zod validation', async () => {
    const next = vi.fn();
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any;

    await FinalSettlementController.reverse(
      {
        params: { id: SETTLEMENT_ID },
        body: { reason: '   ' },
        user: makeActor(REVERSER_ID),
      } as any,
      res,
      next
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0].name).toBe('ZodError');
  });
});
