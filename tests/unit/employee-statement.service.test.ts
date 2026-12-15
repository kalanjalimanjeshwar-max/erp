import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prisma } from '../../src/server/db/client.js';
import { AccountingReportService } from '../../src/server/services/accounting-report.service.js';
import {
  EmployeeStatementService,
  classifyEmployeeStatementSource,
} from '../../src/server/services/employee-statement.service.js';
import {
  DEFAULT_REPORT_FROM_DATE,
  DEFAULT_REPORT_TO_DATE,
} from '../../src/server/accounting/calendar-date.js';

describe('Batch 5 — EmployeeStatementService Unit & Algorithmic Parity Tests (Mocked Prisma)', () => {
  const companyA = '11111111-1111-4111-8111-111111111111';
  const companyB = '22222222-2222-4222-8222-222222222222';
  const employeeIdA = '33333333-3333-4333-8333-333333333333';
  const userIdA = '44444444-4444-4444-8444-444444444444';
  const ledgerIdA = '55555555-5555-4555-8555-555555555555';
  const groupIdA = '66666666-6666-4666-8666-666666666666';

  const makeEmployee = (overrides: Record<string, unknown> = {}) => ({
    id: employeeIdA,
    companyId: companyA,
    userId: userIdA,
    employeeCode: 'EMP-001',
    fullName: 'Asha Rao',
    status: 'ACTIVE' as const,
    dateOfJoining: new Date('2025-01-15T00:00:00.000Z'),
    ledgerId: ledgerIdA,
    department: { name: 'Engineering' },
    designation: { name: 'Senior Engineer' },
    ...overrides,
  });

  const makeLedger = (overrides: Record<string, unknown> = {}) => ({
    id: ledgerIdA,
    companyId: companyA,
    groupId: groupIdA,
    code: '2100-001',
    name: 'Asha Rao (EMP-001)',
    description: 'Employee Main Ledger',
    currency: 'INR',
    isActive: true,
    openingBalance: '0.0000',
    openingBalanceType: 'CREDIT' as const,
    paymentClassification: 'EMPLOYEE_PAYABLE' as const,
    createdAt: new Date('2025-01-15T00:00:00.000Z'),
    group: {
      id: groupIdA,
      name: 'Employees & Payroll',
      rootType: 'LIABILITY' as const,
    },
    ...overrides,
  });

  const makeJournalLine = (params: {
    id: string;
    journalId: string;
    lineNumber: number;
    voucherNumber: string;
    entryDate: string;
    debit: string;
    credit: string;
    narration: string;
    description?: string | null;
    reference?: string | null;
    status?: 'POSTED' | 'REVERSED';
    idempotencyKey?: string | null;
    reversalOfId?: string | null;
    payslips?: Array<{ id: string }>;
    expenseClaims?: Array<{ id: string }>;
    expensePaymentClaims?: Array<{ id: string }>;
    paymentVouchers?: Array<{ id: string; category: string }>;
    paymentVoucherReversals?: Array<{ id: string }>;
  }) => ({
    id: params.id,
    journalId: params.journalId,
    companyId: companyA,
    ledgerId: ledgerIdA,
    lineNumber: params.lineNumber,
    debit: params.debit,
    credit: params.credit,
    description: params.description ?? null,
    journal: {
      id: params.journalId,
      voucherNumber: params.voucherNumber,
      idempotencyKey: params.idempotencyKey ?? null,
      entryDate: new Date(`${params.entryDate}T00:00:00.000Z`),
      narration: params.narration,
      reference: params.reference ?? null,
      status: params.status ?? 'POSTED',
      reversalOfId: params.reversalOfId ?? null,
      payslips: params.payslips ?? [],
      expenseClaims: params.expenseClaims ?? [],
      expensePaymentClaims: params.expensePaymentClaims ?? [],
      paymentVouchers: params.paymentVouchers ?? [],
      paymentVoucherReversals: params.paymentVoucherReversals ?? [],
    },
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses exact AccountingReportService default date range (1970-01-01 to 2099-12-31) when dates are omitted or empty', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(makeLedger() as any);
    const findManySpy = vi
      .spyOn(prisma.journalLine, 'findMany')
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce([] as any);

    const omittedResult = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA);
    expect(omittedResult.fromDate).toBe(DEFAULT_REPORT_FROM_DATE);
    expect(omittedResult.toDate).toBe(DEFAULT_REPORT_TO_DATE);

    const emptyResult = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '',
      toDate: '',
    });
    expect(emptyResult.fromDate).toBe('1970-01-01');
    expect(emptyResult.toDate).toBe('2099-12-31');

    // Verify exact pre-period and period query predicates + EFFECTIVE_JOURNAL_STATUSES
    const preQuery = findManySpy.mock.calls[0]?.[0] as any;
    expect(preQuery.where).toEqual({
      ledgerId: ledgerIdA,
      companyId: companyA,
      journal: {
        companyId: companyA,
        status: { in: ['POSTED', 'REVERSED'] },
        entryDate: { lt: new Date('1970-01-01T00:00:00.000Z') },
      },
    });

    const periodQuery = findManySpy.mock.calls[1]?.[0] as any;
    expect(periodQuery.where).toEqual({
      ledgerId: ledgerIdA,
      companyId: companyA,
      journal: {
        companyId: companyA,
        status: { in: ['POSTED', 'REVERSED'] },
        entryDate: {
          gte: new Date('1970-01-01T00:00:00.000Z'),
          lt: new Date('2100-01-01T00:00:00.000Z'),
        },
      },
    });
    expect(periodQuery.orderBy).toEqual([
      { journal: { entryDate: 'asc' } },
      { journal: { voucherNumber: 'asc' } },
      { lineNumber: 'asc' },
      { id: 'asc' },
    ]);
  });

  it('rejects malformed dates, impossible calendar dates, and inverted ranges with HTTP 400', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);

    await expect(
      EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
        fromDate: '2026-02-30',
        toDate: '2026-03-01',
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
        fromDate: '2026-05-01',
        toDate: '2026-04-01',
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
        fromDate: '2026-05-01T00:00:00Z',
        toDate: '2026-05-31',
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('calculates exact Decimal opening, running, and closing balances across CREDIT -> 0 -> DEBIT -> CREDIT flips', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(
      makeLedger({ openingBalance: '100.1000', openingBalanceType: 'CREDIT' }) as any
    );

    // Pre-period: Cr 1000.2000, Dr 500.0000 => opening = 100.1000 + 1000.2000 - 500.0000 = 600.3000 CREDIT
    const preLines = [
      { debit: '0.0000', credit: '1000.2000' },
      { debit: '500.0000', credit: '0.0000' },
    ];

    const periodLines = [
      makeJournalLine({
        id: 'jl-1',
        journalId: 'je-1',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0001',
        entryDate: '2026-03-31',
        debit: '0.0000',
        credit: '5000.0000',
        narration: 'Payroll March 2026',
        description: 'Salary payable: Asha Rao (EMP-001)',
        reference: 'PAYROLL-2026-03',
        idempotencyKey: 'PAYROLL-period-mar',
      }),
      makeJournalLine({
        id: 'jl-2',
        journalId: 'je-2',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0002',
        entryDate: '2026-04-01',
        debit: '5600.3000',
        credit: '0.0000',
        narration: 'Payment Voucher PV-001',
        reference: 'PV-001',
        idempotencyKey: 'PV_POST:pv-1',
        paymentVouchers: [{ id: 'pv-1', category: 'SALARY_EMPLOYEE' }],
      }),
      makeJournalLine({
        id: 'jl-3',
        journalId: 'je-3',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0003',
        entryDate: '2026-04-05',
        debit: '750.5000',
        credit: '0.0000',
        narration: 'Manual employee advance adjustment',
        reference: 'ADV-01',
      }),
      makeJournalLine({
        id: 'jl-4',
        journalId: 'je-4',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0004',
        entryDate: '2026-04-10',
        debit: '0.0000',
        credit: '1250.5000',
        narration: 'Approved expense claim EXP-2026-001',
        reference: 'EXP-2026-001',
        idempotencyKey: 'EXPENSE_AP:claim-1',
      }),
      makeJournalLine({
        id: 'jl-5',
        journalId: 'je-5',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0005',
        entryDate: '2026-04-12',
        debit: '500.0000',
        credit: '0.0000',
        narration: 'Expense reimbursement EXP-2026-001',
        reference: 'NEFT-991',
        idempotencyKey: 'EXPENSE_PAY:claim-1',
      }),
    ];

    vi.spyOn(prisma.journalLine, 'findMany')
      .mockResolvedValueOnce(preLines as any)
      .mockResolvedValueOnce(periodLines as any);

    const stmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '2026-03-01',
      toDate: '2026-04-30',
    });

    expect(stmt.openingBalance).toBe('600.3000');
    expect(stmt.openingBalanceType).toBe('CREDIT');
    expect(stmt.transactionCount).toBe(5);

    expect(stmt.lines[0]).toMatchObject({
      lineId: 'jl-1',
      sourceType: 'SALARY_POSTING',
      sourceLabel: 'Salary Posting',
      credit: '5000.0000',
      runningBalance: '5600.3000',
      runningBalanceType: 'CREDIT',
    });
    expect(stmt.lines[1]).toMatchObject({
      lineId: 'jl-2',
      sourceType: 'SALARY_SETTLEMENT',
      sourceLabel: 'Salary Settlement',
      debit: '5600.3000',
      runningBalance: '0.0000',
      runningBalanceType: 'CREDIT',
    });
    expect(stmt.lines[2]).toMatchObject({
      lineId: 'jl-3',
      sourceType: 'MANUAL_JOURNAL',
      debit: '750.5000',
      runningBalance: '750.5000',
      runningBalanceType: 'DEBIT',
    });
    expect(stmt.lines[3]).toMatchObject({
      lineId: 'jl-4',
      sourceType: 'EXPENSE_CLAIM_ACCRUAL',
      credit: '1250.5000',
      runningBalance: '500.0000',
      runningBalanceType: 'CREDIT',
    });
    expect(stmt.lines[4]).toMatchObject({
      lineId: 'jl-5',
      sourceType: 'EXPENSE_CLAIM_PAYMENT',
      debit: '500.0000',
      runningBalance: '0.0000',
      runningBalanceType: 'CREDIT',
    });

    expect(stmt.totalCredit).toBe('6250.5000');
    expect(stmt.totalDebit).toBe('6850.8000');
    expect(stmt.closingBalance).toBe('0.0000');
    expect(stmt.closingBalanceType).toBe('CREDIT');
  });

  it('classifies reversed salary posting and compensating reversal entry accurately and nets to 0.0000 within the same period', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(makeLedger() as any);

    const periodLines = [
      makeJournalLine({
        id: 'jl-orig',
        journalId: 'je-sal-orig',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0010',
        entryDate: '2026-05-31',
        debit: '0.0000',
        credit: '4200.0000',
        narration: 'Payroll May 2026',
        reference: 'PAYROLL-2026-05',
        status: 'REVERSED',
        idempotencyKey: 'PAYROLL-period-may',
        reversalOfId: null,
      }),
      makeJournalLine({
        id: 'jl-rev',
        journalId: 'je-sal-rev',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0011',
        entryDate: '2026-05-31',
        debit: '4200.0000',
        credit: '0.0000',
        narration: 'Reversal of JV-2026-0010: Corrected posting',
        reference: 'REV-JV-2026-0010',
        status: 'POSTED',
        idempotencyKey: 'JOURNAL_REV:je-sal-orig',
        reversalOfId: 'je-sal-orig',
      }),
    ];

    vi.spyOn(prisma.journalLine, 'findMany')
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce(periodLines as any);

    const stmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '2026-05-01',
      toDate: '2026-05-31',
    });

    // Original reversed salary journal retains SALARY_POSTING with isReversedOriginal = true
    expect(stmt.lines[0]).toMatchObject({
      journalId: 'je-sal-orig',
      sourceType: 'SALARY_POSTING',
      sourceLabel: 'Salary Posting',
      journalStatus: 'REVERSED',
      isReversedOriginal: true,
      isReversalEntry: false,
      reversalOfId: null,
      credit: '4200.0000',
      debit: '0.0000',
      runningBalance: '4200.0000',
      runningBalanceType: 'CREDIT',
    });

    // Compensating reversal journal classifies as REVERSAL with isReversalEntry = true
    expect(stmt.lines[1]).toMatchObject({
      journalId: 'je-sal-rev',
      sourceType: 'REVERSAL',
      sourceLabel: 'Reversal Entry',
      journalStatus: 'POSTED',
      isReversedOriginal: false,
      isReversalEntry: true,
      reversalOfId: 'je-sal-orig',
      debit: '4200.0000',
      credit: '0.0000',
      runningBalance: '0.0000',
      runningBalanceType: 'CREDIT',
    });

    expect(stmt.totalCredit).toBe('4200.0000');
    expect(stmt.totalDebit).toBe('4200.0000');
    expect(stmt.closingBalance).toBe('0.0000');
    expect(stmt.closingBalanceType).toBe('CREDIT');
  });

  it('preserves cross-period reversal balance integrity without retroactively restating the prior period', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(makeLedger() as any);

    // Month 1 (May): original salary posting (later reversed in June)
    const mayLine = makeJournalLine({
      id: 'jl-may-orig',
      journalId: 'je-may-orig',
      lineNumber: 2,
      voucherNumber: 'JV-2026-0020',
      entryDate: '2026-05-31',
      debit: '0.0000',
      credit: '5000.0000',
      narration: 'Payroll May 2026',
      reference: 'PAYROLL-2026-05',
      status: 'REVERSED',
      idempotencyKey: 'PAYROLL-may-2026',
    });

    // Month 2 (June): compensating reversal dated June 2
    const juneReversalLine = makeJournalLine({
      id: 'jl-jun-rev',
      journalId: 'je-jun-rev',
      lineNumber: 2,
      voucherNumber: 'JV-2026-0021',
      entryDate: '2026-06-02',
      debit: '5000.0000',
      credit: '0.0000',
      narration: 'Reversal of JV-2026-0020: Adjustment',
      reference: 'REV-JV-2026-0020',
      status: 'POSTED',
      idempotencyKey: 'JOURNAL_REV:je-may-orig',
      reversalOfId: 'je-may-orig',
    });

    const findManySpy = vi.spyOn(prisma.journalLine, 'findMany');
    // Call 1 & 2: Month 1 (May)
    findManySpy.mockResolvedValueOnce([] as any).mockResolvedValueOnce([mayLine] as any);
    // Call 3 & 4: Month 2 (June) — May posting appears in pre-period!
    findManySpy
      .mockResolvedValueOnce([{ debit: '0.0000', credit: '5000.0000' }] as any)
      .mockResolvedValueOnce([juneReversalLine] as any);

    const mayStmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '2026-05-01',
      toDate: '2026-05-31',
    });

    expect(mayStmt.openingBalance).toBe('0.0000');
    expect(mayStmt.closingBalance).toBe('5000.0000');
    expect(mayStmt.closingBalanceType).toBe('CREDIT');
    expect(mayStmt.lines[0].sourceType).toBe('SALARY_POSTING');
    expect(mayStmt.lines[0].isReversedOriginal).toBe(true);

    const juneStmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
    });

    expect(juneStmt.openingBalance).toBe('5000.0000');
    expect(juneStmt.openingBalanceType).toBe('CREDIT');
    expect(juneStmt.lines).toHaveLength(1);
    expect(juneStmt.lines[0]).toMatchObject({
      sourceType: 'REVERSAL',
      isReversalEntry: true,
      debit: '5000.0000',
      runningBalance: '0.0000',
      runningBalanceType: 'CREDIT',
    });
    expect(juneStmt.closingBalance).toBe('0.0000');
    expect(juneStmt.closingBalanceType).toBe('CREDIT');
  });

  it('preserves duplicate references across journals and multiple lines within the same journal distinctly by lineId', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(makeLedger() as any);

    const periodLines = [
      makeJournalLine({
        id: 'jl-dup-1',
        journalId: 'je-dup-a',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0030',
        entryDate: '2026-06-10',
        debit: '0.0000',
        credit: '1000.0000',
        narration: 'Bonus part 1',
        reference: 'REF-SAME',
      }),
      makeJournalLine({
        id: 'jl-dup-2',
        journalId: 'je-dup-a',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0030',
        entryDate: '2026-06-10',
        debit: '0.0000',
        credit: '500.0000',
        narration: 'Bonus part 2',
        reference: 'REF-SAME',
      }),
      makeJournalLine({
        id: 'jl-dup-3',
        journalId: 'je-dup-b',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0031',
        entryDate: '2026-06-10',
        debit: '300.0000',
        credit: '0.0000',
        narration: 'Partial payout',
        reference: 'REF-SAME',
      }),
    ];

    vi.spyOn(prisma.journalLine, 'findMany')
      .mockResolvedValueOnce([] as any)
      .mockResolvedValueOnce(periodLines as any);

    const stmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, {
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
    });

    expect(stmt.lines).toHaveLength(3);
    expect(stmt.lines.map((l) => l.lineId)).toEqual(['jl-dup-1', 'jl-dup-2', 'jl-dup-3']);
    expect(stmt.lines.map((l) => l.reference)).toEqual(['REF-SAME', 'REF-SAME', 'REF-SAME']);
    expect(stmt.lines.map((l) => l.runningBalance)).toEqual(['1000.0000', '1500.0000', '1200.0000']);
    expect(stmt.closingBalance).toBe('1200.0000');
  });

  it('fails closed with HTTP 422 when employee has no linked Employee Main Ledger and HTTP 404 for cross-company isolation', async () => {
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce(
      makeEmployee({ ledgerId: null }) as any
    );

    await expect(
      EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA)
    ).rejects.toMatchObject({
      statusCode: 422,
      code: 'EMPLOYEE_LEDGER_NOT_LINKED',
    });

    // Cross-company employee lookup returns null -> 404
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce(null);
    await expect(
      EmployeeStatementService.getEmployeeStatement(companyB, employeeIdA)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'EMPLOYEE_NOT_FOUND',
    });

    // Cross-company ledger fails closed with 404
    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValueOnce(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValueOnce(
      makeLedger({ companyId: companyB }) as any
    );
    await expect(
      EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'EMPLOYEE_LEDGER_NOT_FOUND',
    });
  });

  it('matches AccountingReportService.getLedgerStatement field-for-field on identical mocked datasets (Mocked Algorithmic Parity)', async () => {
    const ledger = makeLedger({ openingBalance: '250.5000', openingBalanceType: 'CREDIT' });
    const preLines = [
      { debit: '100.2500', credit: '800.7500' }, // net pre-period: +700.5000 CR => opening = 951.0000 CR
    ];
    const periodLines = [
      makeJournalLine({
        id: 'jl-p1',
        journalId: 'je-p1',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0100',
        entryDate: '2026-04-01',
        debit: '0.0000',
        credit: '3000.0000',
        narration: 'Payroll Apr 2026',
        description: 'Salary payable: Asha Rao',
        reference: 'PAYROLL-2026-04',
        idempotencyKey: 'PAYROLL-apr',
      }),
      makeJournalLine({
        id: 'jl-p2',
        journalId: 'je-p2',
        lineNumber: 1,
        voucherNumber: 'JV-2026-0101',
        entryDate: '2026-04-05',
        debit: '4500.0000',
        credit: '0.0000',
        narration: 'Salary & advance payout',
        reference: 'PV-2026-010',
        idempotencyKey: 'PV_POST:pv-10',
        paymentVouchers: [{ id: 'pv-10', category: 'SALARY_EMPLOYEE' }],
      }),
      makeJournalLine({
        id: 'jl-p3',
        journalId: 'je-p3',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0102',
        entryDate: '2026-04-12',
        debit: '0.0000',
        credit: '800.2500',
        narration: 'Expense claim EXP-012',
        reference: 'EXP-012',
        status: 'REVERSED',
        idempotencyKey: 'EXPENSE_AP:exp-12',
      }),
      makeJournalLine({
        id: 'jl-p4',
        journalId: 'je-p4',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0103',
        entryDate: '2026-04-14',
        debit: '800.2500',
        credit: '0.0000',
        narration: 'Reversal of JV-2026-0102',
        reference: 'REV-JV-2026-0102',
        status: 'POSTED',
        idempotencyKey: 'JOURNAL_REV:je-p3',
        reversalOfId: 'je-p3',
      }),
      makeJournalLine({
        id: 'jl-p5',
        journalId: 'je-p5',
        lineNumber: 2,
        voucherNumber: 'JV-2026-0104',
        entryDate: '2026-04-20',
        debit: '0.0000',
        credit: '900.0000',
        narration: 'Corrected adjustment',
        reference: 'ADJ-001',
      }),
    ];

    vi.spyOn(prisma.employee, 'findFirst').mockResolvedValue(makeEmployee() as any);
    vi.spyOn(prisma.accountLedger, 'findUnique').mockResolvedValue(ledger as any);
    const findManySpy = vi.spyOn(prisma.journalLine, 'findMany');
    // First pair of calls -> EmployeeStatementService
    findManySpy.mockResolvedValueOnce(preLines as any).mockResolvedValueOnce(periodLines as any);
    // Second pair of calls -> AccountingReportService
    findManySpy.mockResolvedValueOnce(preLines as any).mockResolvedValueOnce(periodLines as any);

    const range = { fromDate: '2026-04-01', toDate: '2026-04-30' };
    const empStmt = await EmployeeStatementService.getEmployeeStatement(companyA, employeeIdA, range);
    const glStmt = await AccountingReportService.getLedgerStatement(companyA, ledgerIdA, range);

    // Explicit field-by-field parity assertions
    expect(empStmt.fromDate).toBe(glStmt.fromDate);
    expect(empStmt.toDate).toBe(glStmt.toDate);
    expect(empStmt.openingBalance).toBe(glStmt.openingBalance);
    expect(empStmt.openingBalanceType).toBe(glStmt.openingBalanceType);
    expect(empStmt.totalDebit).toBe(glStmt.totalDebit);
    expect(empStmt.totalCredit).toBe(glStmt.totalCredit);
    expect(empStmt.closingBalance).toBe(glStmt.closingBalance);
    expect(empStmt.closingBalanceType).toBe(glStmt.closingBalanceType);
    expect(empStmt.lines.length).toBe(glStmt.lines.length);

    for (let i = 0; i < glStmt.lines.length; i++) {
      expect(empStmt.lines[i].journalId).toBe(glStmt.lines[i].journalId);
      expect(empStmt.lines[i].voucherNumber).toBe(glStmt.lines[i].voucherNumber);
      expect(empStmt.lines[i].entryDate).toBe(glStmt.lines[i].entryDate);
      expect(empStmt.lines[i].narration).toBe(glStmt.lines[i].narration);
      expect(empStmt.lines[i].reference).toBe(glStmt.lines[i].reference);
      expect(empStmt.lines[i].debit).toBe(glStmt.lines[i].debit);
      expect(empStmt.lines[i].credit).toBe(glStmt.lines[i].credit);
      expect(empStmt.lines[i].runningBalance).toBe(glStmt.lines[i].runningBalance);
      expect(empStmt.lines[i].runningBalanceType).toBe(glStmt.lines[i].runningBalanceType);
    }

    // Confirm expected exact values too
    expect(empStmt.openingBalance).toBe('951.0000');
    expect(empStmt.openingBalanceType).toBe('CREDIT');
    expect(empStmt.closingBalance).toBe('351.0000');
    expect(empStmt.closingBalanceType).toBe('CREDIT');
  });

  it('classifies helper edge cases (non-salary payment voucher, relation-based fallback without idempotencyKey)', () => {
    const pvOther = classifyEmployeeStatementSource({
      id: 'je-pv-other',
      voucherNumber: 'JV-1',
      idempotencyKey: 'PV_POST:pv-2',
      entryDate: new Date('2026-04-01T00:00:00.000Z'),
      narration: 'General disbursement',
      status: 'POSTED',
      paymentVouchers: [{ id: 'pv-2', category: 'OTHER_GENERAL_PAYMENT' }],
    });
    expect(pvOther).toMatchObject({
      sourceType: 'PAYMENT_VOUCHER',
      sourceLabel: 'Payment Voucher',
      isReversedOriginal: false,
      isReversalEntry: false,
    });

    const relSalary = classifyEmployeeStatementSource({
      id: 'je-sal-rel',
      voucherNumber: 'JV-2',
      idempotencyKey: null,
      entryDate: new Date('2026-04-01T00:00:00.000Z'),
      narration: 'Payroll run',
      status: 'REVERSED',
      payslips: [{ id: 'ps-1' }],
    });
    expect(relSalary).toMatchObject({
      sourceType: 'SALARY_POSTING',
      isReversedOriginal: true,
      isReversalEntry: false,
    });
  });
});
