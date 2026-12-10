import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import {
  PayrollService,
  acquirePayrollPeriodAdvisoryLock,
  derivePayrollMonthEndAdvisoryLockKeys,
} from '../../src/server/services/payroll.service.js';
import { PayrollMonthEndService } from '../../src/server/services/payroll-month-end.service.js';
import { defaultPayrollMonthEndScheduler } from '../../src/server/services/payroll-month-end.scheduler.js';
import {
  WorkPolicyService,
  validateFullCalendarMonthDates,
  evaluateCalendarMonthEndEligibility,
} from '../../src/server/services/work-policy.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { AuditService } from '../../src/server/services/audit.service.js';
import { CompanyService } from '../../src/server/services/company.service.js';
import { JournalService } from '../../src/server/services/journal.service.js';
import { AuthUser } from '../../src/shared/types.js';

describe('Phase 1 & 3: Month-End Payroll Enforcement, BD-1 Full Calendar Months & BD-6 DRAFT Shells', () => {
  const companyId = '11111111-1111-4111-8111-111111111111';
  const periodId = '22222222-2222-4222-8222-222222222222';
  const empId = '33333333-3333-4333-8333-333333333333';

  const payrollAdmin: AuthUser = {
    id: 'user-payroll-admin-me',
    userId: 'user-payroll-admin-me',
    companyId,
    email: 'payroll@coreerp.test',
    fullName: 'Payroll Admin',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const accountsApprover: AuthUser = {
    id: 'user-accounts-approver-me',
    userId: 'user-accounts-approver-me',
    companyId,
    email: 'accounts@coreerp.test',
    fullName: 'Accounts Approver',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(AuditService, 'log').mockResolvedValue(undefined as any);
    vi.spyOn(CompanyService, 'getBaseCurrency').mockResolvedValue('USD');
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
    vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ==========================================================================
  // 1. BD-1 Option A: Complete Calendar-Month Period Validation
  // ==========================================================================
  describe('BD-1 Option A: Full Calendar-Month Period Validation', () => {
    it('accepts exact full calendar months for 28-day non-leap Feb, 29-day leap Feb, 30-day Apr, and 31-day Mar', () => {
      const nonLeapFeb = validateFullCalendarMonthDates(2025, 2, '2025-02-01', '2025-02-28');
      expect(nonLeapFeb.calendarDays).toBe(28);
      expect(nonLeapFeb.startDate.toISOString()).toBe('2025-02-01T00:00:00.000Z');
      expect(nonLeapFeb.endDate.toISOString()).toBe('2025-02-28T00:00:00.000Z');

      const leapFeb = validateFullCalendarMonthDates(2024, 2, '2024-02-01', '2024-02-29');
      expect(leapFeb.calendarDays).toBe(29);
      expect(leapFeb.endDate.toISOString()).toBe('2024-02-29T00:00:00.000Z');

      const apr = validateFullCalendarMonthDates(2026, 4, '2026-04-01', '2026-04-30');
      expect(apr.calendarDays).toBe(30);

      const mar = validateFullCalendarMonthDates(2026, 3, '2026-03-01', '2026-03-31');
      expect(mar.calendarDays).toBe(31);
    });

    it.each([
      ['partial month (mid-month end)', 2026, 3, '2026-03-01', '2026-03-15'],
      ['partial month (mid-month start)', 2026, 3, '2026-03-02', '2026-03-31'],
      ['off-cycle cross-month', 2026, 3, '2026-03-15', '2026-04-14'],
      ['year/month mismatch', 2026, 3, '2026-04-01', '2026-04-30'],
      ['leap day in non-leap year (JS rollover)', 2025, 2, '2025-02-01', '2025-02-29'],
      ['Feb 30 rollover date', 2026, 2, '2026-02-01', '2026-02-30'],
      ['Apr 31 rollover date', 2026, 4, '2026-04-01', '2026-04-31'],
      ['non-YYYY-MM-DD ISO timestamp', 2026, 3, '2026-03-01T00:00:00Z', '2026-03-31'],
      ['malformed date string', 2026, 3, '03/01/2026', '03/31/2026'],
      ['end before start', 2026, 3, '2026-03-31', '2026-03-01'],
      ['invalid month 13', 2026, 13, '2026-13-01', '2026-13-31'],
    ])('rejects %s with 400 INVALID_PAYROLL_PERIOD_DATES', async (_label, year, month, startDate, endDate) => {
      const createSpy = vi.spyOn(prisma.payrollPeriod, 'create');

      await expect(
        PayrollService.createPeriod(payrollAdmin, { year, month, startDate, endDate })
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'INVALID_PAYROLL_PERIOD_DATES',
      });

      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 2. BD-6: Open and Future DRAFT Shells Allowed with Zero Payslips
  // ==========================================================================
  describe('BD-6: Open & Future DRAFT Period Shells Allowed', () => {
    it('allows creating a DRAFT shell for an open current month and a future month with zero payslips', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-15T10:00:00.000Z'));

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(null);
      const payslipCreateSpy = vi.spyOn(prisma.payslip, 'create');

      vi.spyOn(prisma.payrollPeriod, 'create').mockImplementation((async (args: any) => ({
        id: `pp-${args.data.year}-${args.data.month}`,
        ...args.data,
        processedAt: null,
        postedAt: null,
        createdByUser: { fullName: payrollAdmin.fullName },
        createdAt: new Date('2026-03-15T10:00:00.000Z'),
        updatedAt: new Date('2026-03-15T10:00:00.000Z'),
      })) as any);

      // Open current month (March 2026)
      const openShell = await PayrollService.createPeriod(payrollAdmin, {
        year: 2026,
        month: 3,
        startDate: '2026-03-01',
        endDate: '2026-03-31',
      });
      expect(openShell.status).toBe('DRAFT');
      expect(openShell.payslipsCount).toBe(0);
      expect(openShell.isMonthEnded).toBe(false);
      expect(openShell.isProvisional).toBe(true);
      expect(openShell.reconciliationStatus).toBe('PROVISIONAL');
      expect(openShell.eligibleForProcessingFrom).toBe('2026-04-01');

      // Future month (April 2026)
      const futureShell = await PayrollService.createPeriod(payrollAdmin, {
        year: 2026,
        month: 4,
        startDate: '2026-04-01',
        endDate: '2026-04-30',
      });
      expect(futureShell.status).toBe('DRAFT');
      expect(futureShell.payslipsCount).toBe(0);
      expect(futureShell.isMonthEnded).toBe(false);
      expect(futureShell.reconciliationStatus).toBe('PROVISIONAL');
      expect(futureShell.eligibleForProcessingFrom).toBe('2026-05-01');

      expect(payslipCreateSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 3. Company-Timezone Local Midnight Boundaries & Fail-Closed Behavior
  // ==========================================================================
  describe('Company-Timezone Month-End Eligibility & Fail-Closed Guards', () => {
    it('enforces exact local midnight boundary in Asia/Kolkata (UTC+05:30)', () => {
      // 2026-03-31 23:59:59.999 IST == 2026-03-31T18:29:59.999Z -> March NOT ended
      const beforeMidnight = evaluateCalendarMonthEndEligibility(
        2026,
        3,
        'Asia/Kolkata',
        new Date('2026-03-31T18:29:59.999Z')
      );
      expect(beforeMidnight.asOfDate).toBe('2026-03-31');
      expect(beforeMidnight.isMonthEnded).toBe(false);
      expect(beforeMidnight.reconciliationStatus).toBe('PROVISIONAL');
      expect(beforeMidnight.eligibleForProcessingFrom).toBe('2026-04-01');

      // 2026-04-01 00:00:00.000 IST == 2026-03-31T18:30:00.000Z -> March ENDED
      const atMidnight = evaluateCalendarMonthEndEligibility(
        2026,
        3,
        'Asia/Kolkata',
        new Date('2026-03-31T18:30:00.000Z')
      );
      expect(atMidnight.asOfDate).toBe('2026-04-01');
      expect(atMidnight.isMonthEnded).toBe(true);
      expect(atMidnight.reconciliationStatus).toBe('FINAL_ELIGIBLE');
      expect(atMidnight.isProvisional).toBe(false);
    });

    it('enforces exact local midnight across year rollover in America/New_York (UTC-05:00)', () => {
      // 2026-12-31 23:59:59 EST == 2027-01-01T04:59:59.000Z -> Dec 2026 NOT ended even though UTC is 2027!
      const beforeYearEnd = evaluateCalendarMonthEndEligibility(
        2026,
        12,
        'America/New_York',
        new Date('2027-01-01T04:59:59.000Z')
      );
      expect(beforeYearEnd.asOfDate).toBe('2026-12-31');
      expect(beforeYearEnd.isMonthEnded).toBe(false);
      expect(beforeYearEnd.eligibleForProcessingFrom).toBe('2027-01-01');

      // 2027-01-01 00:00:00 EST == 2027-01-01T05:00:00.000Z -> Dec 2026 ENDED
      const atNewYear = evaluateCalendarMonthEndEligibility(
        2026,
        12,
        'America/New_York',
        new Date('2027-01-01T05:00:00.000Z')
      );
      expect(atNewYear.asOfDate).toBe('2027-01-01');
      expect(atNewYear.isMonthEnded).toBe(true);
      expect(atNewYear.reconciliationStatus).toBe('FINAL_ELIGIBLE');
    });

    it('enforces leap-year Feb 29 boundary in UTC', () => {
      const feb29Late = evaluateCalendarMonthEndEligibility(
        2024,
        2,
        'UTC',
        new Date('2024-02-29T23:59:59.999Z')
      );
      expect(feb29Late.isMonthEnded).toBe(false);
      expect(feb29Late.eligibleForProcessingFrom).toBe('2024-03-01');

      const mar1Midnight = evaluateCalendarMonthEndEligibility(
        2024,
        2,
        'UTC',
        new Date('2024-03-01T00:00:00.000Z')
      );
      expect(mar1Midnight.isMonthEnded).toBe(true);
    });

    it('fails closed on missing timezone (400), invalid IANA timezone (400), and DB lookup error (503)', async () => {
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: '' } as any);
      await expect(
        WorkPolicyService.requireCompanyTimezone(companyId, prisma)
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'COMPANY_TIMEZONE_MISSING',
      });

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: 'Mars/Olympus_Mons' } as any);
      await expect(
        WorkPolicyService.requireCompanyTimezone(companyId, prisma)
      ).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'COMPANY_TIMEZONE_INVALID',
      });

      vi.spyOn(prisma.company, 'findUnique').mockRejectedValueOnce(new Error('DB socket timeout'));
      await expect(
        WorkPolicyService.requireCompanyTimezone(companyId, prisma)
      ).rejects.toMatchObject({
        statusCode: 503,
        errorCode: 'COMPANY_TIMEZONE_LOOKUP_FAILED',
      });
    });
  });

  // ==========================================================================
  // 4. Blocking processPeriod, approveAccounts, and postPeriod Before Month-End
  // ==========================================================================
  describe('Blocking Processing, Accounts Approval & Posting Before Month-End', () => {
    it('blocks processPeriod for an open month before entering transaction (zero writes)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-31T23:59:59.000Z'));

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      } as any);

      const txSpy = vi.spyOn(prisma, '$transaction');

      await expect(PayrollService.processPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'PAYROLL_MONTH_NOT_ENDED',
      });

      expect(txSpy).not.toHaveBeenCalled();
    });

    it('rechecks month-end inside transaction AFTER FOR UPDATE and BEFORE payslip.deleteMany', async () => {
      vi.useFakeTimers();
      // UTC is already April 1 02:00, so if company timezone flips to America/New_York inside tx
      // (still March 31 22:00 EDT), the in-tx guard MUST abort before deleteMany!
      vi.setSystemTime(new Date('2026-04-01T02:00:00.000Z'));

      const period = {
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(period as any);
      vi.spyOn(prisma.employee, 'findMany').mockResolvedValue([]);

      // Outer pre-tx check sees UTC (month ended); in-tx check sees America/New_York (still March 31)
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: 'UTC' } as any);

      const deleteManySpy = vi.fn();
      const updateSpy = vi.fn();

      vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => {
        const txMock = {
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
            if (strings.join('?').includes('pg_try_advisory_xact_lock')) {
              return [{ acquired: true }];
            }
            return [{ id: periodId }];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue(period),
            update: updateSpy,
          },
          company: {
            findUnique: vi.fn().mockResolvedValue({ timezone: 'America/New_York' }),
          },
          payslip: {
            deleteMany: deleteManySpy,
          },
        };
        return cb(txMock);
      });

      await expect(PayrollService.processPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'PAYROLL_MONTH_NOT_ENDED',
      });

      expect(deleteManySpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('blocks approveAccounts for an open/future month before transaction', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-20T12:00:00.000Z'));

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue({
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        status: 'PROCESSED',
        payslips: [{ id: 'ps-1' }],
      } as any);
      const txSpy = vi.spyOn(prisma, '$transaction');

      await expect(PayrollService.approveAccounts(accountsApprover, periodId)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'PAYROLL_MONTH_NOT_ENDED',
      });
      expect(txSpy).not.toHaveBeenCalled();
    });

    it('blocks postPeriod for an open/future month without creating journal entries, while preserving POSTED idempotency', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-20T12:00:00.000Z'));

      const createJournalSpy = vi.spyOn(JournalService, 'createJournal');

      // 1. Open month ACCOUNTS_APPROVED -> strictly blocked with PAYROLL_MONTH_NOT_ENDED
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce({
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        status: 'ACCOUNTS_APPROVED',
        accountsApprovedByUserId: accountsApprover.id,
        payslips: [
          {
            id: 'ps-1',
            grossSalary: '3000.00',
            netSalary: '3000.00',
            deductions: '0.00',
            employee: { id: empId, fullName: 'Alice', employeeCode: 'EMP001', ledgerId: null },
          },
        ],
      } as any);

      await expect(PayrollService.postPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 400,
        errorCode: 'PAYROLL_MONTH_NOT_ENDED',
      });
      expect(createJournalSpy).not.toHaveBeenCalled();

      // 2. Historical already-POSTED period -> idempotent return succeeds even if checked during same month
      const alreadyPosted = {
        id: 'pp-already-posted',
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'POSTED',
        processedAt: new Date('2026-03-18T10:00:00.000Z'),
        postedAt: new Date('2026-03-19T10:00:00.000Z'),
        createdByUserId: payrollAdmin.id,
        createdByUser: { fullName: payrollAdmin.fullName },
        payslips: [{ grossSalary: '3000.00', deductions: '0.00', netSalary: '3000.00' }],
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        updatedAt: new Date('2026-03-19T10:00:00.000Z'),
      };
      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(alreadyPosted as any)
        .mockResolvedValueOnce(alreadyPosted as any);

      const idempotentResult = await PayrollService.postPeriod(payrollAdmin, alreadyPosted.id);
      expect(idempotentResult.status).toBe('POSTED');
      expect(createJournalSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 5. Frozen /30 Formula Regression Across 28/29/30/31-Day Completed Months
  // ==========================================================================
  describe('Frozen Fixed /30 Formula Regression Across 28, 29, 30, and 31-Day Months', () => {
    it.each([
      ['28-day non-leap Feb 2025', 2025, 2, '2025-02-01', '2025-02-28', '2025-02-02', '2025-02-04', '2025-02-10', '2025-02-11'],
      ['29-day leap Feb 2024', 2024, 2, '2024-02-01', '2024-02-29', '2024-02-02', '2024-02-04', '2024-02-10', '2024-02-11'],
      ['30-day Apr 2026', 2026, 4, '2026-04-01', '2026-04-30', '2026-04-02', '2026-04-04', '2026-04-10', '2026-04-11'],
      ['31-day Mar 2026', 2026, 3, '2026-03-01', '2026-03-31', '2026-03-02', '2026-03-04', '2026-03-10', '2026-03-11'],
    ])(
      'preserves Daily Rate = Monthly Salary / 30, independent Excess Leave + Short Time, and zero overtimePay in %s',
      async (_label, year, month, startStr, endStr, leaveStart, leaveEnd, shortDate, extraDate) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-06-01T10:00:00.000Z'));

        const createdPayslips: any[] = [];
        const period = {
          id: `22222222-2222-4222-8222-${String(year).padStart(4, '0')}${String(month).padStart(2, '0')}000001`,
          companyId,
          year,
          month,
          name: `${year}-${String(month).padStart(2, '0')} Payroll`,
          startDate: new Date(`${startStr}T00:00:00.000Z`),
          endDate: new Date(`${endStr}T00:00:00.000Z`),
          status: 'DRAFT',
          processedAt: null,
          postedAt: null,
          createdByUserId: payrollAdmin.id,
          createdByUser: { fullName: payrollAdmin.fullName },
          payslips: [],
          createdAt: new Date(`${startStr}T00:00:00.000Z`),
          updatedAt: new Date(`${startStr}T00:00:00.000Z`),
        };

        const emp = {
          id: empId,
          companyId,
          employeeCode: 'EMP-30D',
          fullName: 'Fixed Thirty Worker',
          dateOfJoining: new Date('2023-01-01T00:00:00.000Z'),
          status: 'ACTIVE',
          shiftId: null,
          shift: null,
          dailyWorkingHours: 8,
          monthlyLeaveAllowance: 2,
          ledgerId: null,
          ledger: null,
        };

        vi.spyOn(prisma.payrollPeriod, 'findUnique')
          .mockResolvedValueOnce(period as any)
          .mockResolvedValueOnce(period as any)
          .mockResolvedValueOnce({ ...period, status: 'PROCESSED', payslips: createdPayslips } as any);
        vi.spyOn(prisma.employee, 'findMany').mockResolvedValue([emp] as any);
        vi.spyOn(prisma, '$transaction').mockImplementation(async (cb: any) => cb(prisma));
        vi.spyOn(prisma as any, '$queryRaw').mockImplementation(async (strings: TemplateStringsArray) => {
          if (Array.isArray(strings) && strings.join('?').includes('pg_try_advisory_xact_lock')) {
            return [{ acquired: true }];
          }
          return [{ id: period.id }];
        });
        vi.spyOn(prisma.payslip, 'deleteMany').mockResolvedValue({ count: 0 } as any);
        vi.spyOn(prisma.companySetting, 'findUnique').mockResolvedValue(null);

        // Monthly Salary = 3,000 -> Daily = 3,000 / 30 = 100.00 ALWAYS; Hourly = 100 / 8 = 12.50 ALWAYS
        vi.spyOn(prisma.salaryRevision, 'findMany').mockResolvedValue([
          {
            id: 'sal-30d',
            fixedSalary: '3000.00',
            effectiveFrom: new Date('2023-01-01T00:00:00.000Z'),
            effectiveTo: null,
          },
        ] as any);
        vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
          ...emp,
          salaryRevisions: [
            {
              fixedSalary: '3000.00',
              effectiveFrom: new Date('2023-01-01T00:00:00.000Z'),
              effectiveTo: null,
            },
          ],
        } as any);
        vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
        vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValue([
          { id: 'lt-al', code: 'AL', name: 'Annual', isPaid: true, defaultAllowance: 20, isActive: true },
        ] as any);
        // 3 days approved vs 2-day allowance => 1 excess day => 100.00
        vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([
          {
            id: 'lr-1',
            companyId,
            employeeId: empId,
            leaveTypeId: 'lt-al',
            startDate: new Date(`${leaveStart}T00:00:00.000Z`),
            endDate: new Date(`${leaveEnd}T00:00:00.000Z`),
            totalDays: 3,
            status: 'APPROVED',
          },
        ] as any);
        // 2h short time => 25.00; 3h extra time => informational only (no offset, overtimePay = 0)
        vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([
          {
            id: 'att-short',
            workDate: new Date(`${shortDate}T00:00:00.000Z`),
            actualWorkedMinutes: 360,
            hasIncompletePunch: false,
            punchPairsCount: 1,
            status: 'PRESENT',
            shift: null,
          },
          {
            id: 'att-extra',
            workDate: new Date(`${extraDate}T00:00:00.000Z`),
            actualWorkedMinutes: 660,
            hasIncompletePunch: false,
            punchPairsCount: 1,
            status: 'PRESENT',
            shift: null,
          },
        ] as any);
        vi.spyOn(prisma.payslip, 'create').mockImplementation((async (args: any) => {
          createdPayslips.push(args.data);
          return args.data;
        }) as any);
        vi.spyOn(prisma.payrollPeriod, 'update').mockResolvedValue({ ...period, status: 'PROCESSED' } as any);

        await PayrollService.processPeriod(payrollAdmin, period.id);

        expect(createdPayslips).toHaveLength(1);
        expect(createdPayslips[0].basicSalary.toString()).toBe('3000');
        expect(createdPayslips[0].overtimePay.toString()).toBe('0');
        // Fixed /30 divisor produces identical 100.00 + 25.00 = 125.00 across 28, 29, 30, and 31-day months
        expect(createdPayslips[0].lossOfPayDeduction.toString()).toBe('125');
        expect(createdPayslips[0].netSalary.toString()).toBe('2875');
        expect(AuditService.log).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'PAYROLL_PERIOD_PROCESS',
            details: expect.objectContaining({
              triggerSource: 'MANUAL',
              companyTimezone: 'UTC',
              totalExcessLeaveDeduction: '100.00',
              totalShortHoursDeduction: '25.00',
              totalReconciledLossOfPay: '125.00',
            }),
          }),
          prisma
        );
      }
    );
  });

  // ==========================================================================
  // 6. HTTP API Structured Error Codes & Scheduler Status Endpoint
  // ==========================================================================
  describe('HTTP API Error Code Propagation & Scheduler Status Endpoint', () => {
    it('returns structured error codes for INVALID_PAYROLL_PERIOD_DATES, PAYROLL_MONTH_NOT_ENDED, and COMPANY_TIMEZONE_MISSING', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-15T12:00:00.000Z'));

      const token = AuthService.generateSessionToken(payrollAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(payrollAdmin);

      // 1. Partial period creation -> 400 INVALID_PAYROLL_PERIOD_DATES
      const resBadDates = await request(app)
        .post('/api/payroll/periods')
        .set('Authorization', `Bearer ${token}`)
        .send({
          year: 2026,
          month: 3,
          startDate: '2026-03-01',
          endDate: '2026-03-15',
        });
      expect(resBadDates.status).toBe(400);
      expect(resBadDates.body.error.code).toBe('INVALID_PAYROLL_PERIOD_DATES');

      // 2. Processing open month -> 400 PAYROLL_MONTH_NOT_ENDED
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce({
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      } as any);

      const resOpenMonth = await request(app)
        .post(`/api/payroll/periods/${periodId}/process`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(resOpenMonth.status).toBe(400);
      expect(resOpenMonth.body.error.code).toBe('PAYROLL_MONTH_NOT_ENDED');

      // 3. Missing company timezone -> 400 COMPANY_TIMEZONE_MISSING
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValueOnce({
        id: periodId,
        companyId,
        year: 2026,
        month: 2,
        name: 'Feb 2026',
        startDate: new Date('2026-02-01T00:00:00.000Z'),
        endDate: new Date('2026-02-28T00:00:00.000Z'),
        status: 'DRAFT',
      } as any);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: '' } as any);

      const resMissingTz = await request(app)
        .post(`/api/payroll/periods/${periodId}/process`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(resMissingTz.status).toBe(400);
      expect(resMissingTz.body.error.code).toBe('COMPANY_TIMEZONE_MISSING');

      // 4. GET /api/payroll/scheduler/status returns company-scoped S-1 scheduler status
      const resStatus = await request(app)
        .get('/api/payroll/scheduler/status')
        .set('Authorization', `Bearer ${token}`);
      expect(resStatus.status).toBe(200);
      expect(resStatus.body).toMatchObject({
        scope: 'COMPANY',
        companyId,
        shellStrategy: 'S-1',
        triggerLocalTime: '00:15',
      });
      expect(resStatus.body.lastCycleSummary?.evaluatedCompanies).toBeUndefined();
    });
  });

  // ==========================================================================
  // 7. F-1: Tenant-Scoped Scheduler Status & Sanitized Error Disclosures
  // ==========================================================================
  describe('F-1: Tenant-Scoped Scheduler Status Security & PII-Free Error Sanitization', () => {
    const companyB = '99999999-9999-4999-8999-999999999999';

    const tenantBAdmin: AuthUser = {
      id: 'user-tenant-b-admin',
      userId: 'user-tenant-b-admin',
      companyId: companyB,
      email: 'admin@tenantb.test',
      fullName: 'Tenant B Admin',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 1,
    };

    const employeeActor: AuthUser = {
      id: 'user-emp-no-sched',
      userId: 'user-emp-no-sched',
      companyId,
      email: 'employee@coreerp.test',
      fullName: 'Regular Employee',
      role: 'EMPLOYEE',
      isActive: true,
      tokenVersion: 1,
    };

    it('isolates GET /api/payroll/scheduler/status strictly per company and strips all PII, salary figures, and secrets', async () => {
      vi.spyOn(PayrollMonthEndService, 'runScheduledCycle').mockResolvedValue({
        evaluatedCompanies: 2,
        processedPeriods: 1,
        skippedNonDraft: 0,
        skippedInvalidLegacy: 0,
        lockContended: 0,
        missingShellNotifications: 0,
        deferredBackoff: 0,
        invalidTimezoneCompanies: 0,
        outcomes: [],
        errors: [
          {
            companyId: companyB,
            periodId: 'pp-tenant-b-secret',
            message:
              'Employee Jane Confidential (EMP-SECRET-99) failed salary revision check for $12,345.67 on postgres://admin:supersecret@db.internal:5432/erp',
            errorCode: 'SCHEDULER_PROCESSING_ERROR',
          },
        ],
        companySummaries: {
          [companyId]: {
            companyId,
            processedPeriods: 1,
            skippedNonDraft: 0,
            skippedInvalidLegacy: 0,
            lockContended: 0,
            missingShellNotifications: 0,
            deferredBackoff: 0,
            errorCount: 0,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
          [companyB]: {
            companyId: companyB,
            processedPeriods: 0,
            skippedNonDraft: 0,
            skippedInvalidLegacy: 0,
            lockContended: 0,
            missingShellNotifications: 0,
            deferredBackoff: 0,
            errorCount: 1,
            lastErrorCode: 'SCHEDULER_PROCESSING_ERROR',
            lastErrorMessage:
              'Month-end payroll processing encountered an operational error; retry scheduled.',
          },
        },
      });

      await defaultPayrollMonthEndScheduler.tick(new Date('2026-04-01T00:15:00.000Z'));

      // Tenant A inspects status -> sees ONLY Tenant A summary, zero Tenant B errors or global counts
      const tokenA = AuthService.generateSessionToken(payrollAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(payrollAdmin);
      const resA = await request(app)
        .get('/api/payroll/scheduler/status')
        .set('Authorization', `Bearer ${tokenA}`);

      expect(resA.status).toBe(200);
      expect(resA.body.scope).toBe('COMPANY');
      expect(resA.body.companyId).toBe(companyId);
      expect(resA.body.lastError).toBeNull();
      expect(resA.body.lastErrorCode).toBeNull();
      expect(resA.body.lastCycleSummary).toMatchObject({
        processedPeriods: 1,
        errorCount: 0,
      });
      expect(resA.body.lastCycleSummary.evaluatedCompanies).toBeUndefined();
      const rawBodyA = JSON.stringify(resA.body);
      expect(rawBodyA).not.toContain(companyB);
      expect(rawBodyA).not.toContain('Jane Confidential');
      expect(rawBodyA).not.toContain('EMP-SECRET-99');
      expect(rawBodyA).not.toContain('12,345.67');
      expect(rawBodyA).not.toContain('supersecret');

      // Tenant B inspects status -> sees ONLY sanitized generic error code/message, never raw PII/secrets
      const tokenB = AuthService.generateSessionToken(tenantBAdmin);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(tenantBAdmin);
      const resB = await request(app)
        .get('/api/payroll/scheduler/status')
        .set('Authorization', `Bearer ${tokenB}`);

      expect(resB.status).toBe(200);
      expect(resB.body.scope).toBe('COMPANY');
      expect(resB.body.companyId).toBe(companyB);
      expect(resB.body.lastErrorCode).toBe('SCHEDULER_PROCESSING_ERROR');
      expect(resB.body.lastCycleSummary).toMatchObject({
        processedPeriods: 0,
        errorCount: 1,
      });
      const rawBodyB = JSON.stringify(resB.body);
      expect(rawBodyB).not.toContain(companyId);
      expect(rawBodyB).not.toContain('Jane Confidential');
      expect(rawBodyB).not.toContain('EMP-SECRET-99');
      expect(rawBodyB).not.toContain('12,345.67');
      expect(rawBodyB).not.toContain('supersecret');
    });

    it('rejects EMPLOYEE role from GET /api/payroll/scheduler/status with HTTP 403', async () => {
      const empToken = AuthService.generateSessionToken(employeeActor);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValueOnce(employeeActor);

      const res = await request(app)
        .get('/api/payroll/scheduler/status')
        .set('Authorization', `Bearer ${empToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  // ==========================================================================
  // 8. F-3 & F-4: Fail-Closed Advisory Lock & Manual vs Scheduler Concurrency
  // ==========================================================================
  describe('F-3 & F-4: Fail-Closed Advisory Locks & Manual vs Scheduler Serialization', () => {
    it('fails closed on every non-true advisory lock response and succeeds only on explicit single-row boolean true', async () => {
      // Valid explicit boolean true
      expect(
        await acquirePayrollPeriodAdvisoryLock(
          { $queryRaw: vi.fn().mockResolvedValue([{ acquired: true }]) },
          companyId,
          2026,
          3
        )
      ).toEqual({ acquired: true });

      expect(
        await acquirePayrollPeriodAdvisoryLock(
          { $queryRaw: vi.fn().mockResolvedValue([{ pg_try_advisory_xact_lock: true }]) },
          companyId,
          2026,
          3
        )
      ).toEqual({ acquired: true });

      // Explicit boolean false -> CONTENDED
      expect(
        await acquirePayrollPeriodAdvisoryLock(
          { $queryRaw: vi.fn().mockResolvedValue([{ acquired: false }]) },
          companyId,
          2026,
          3
        )
      ).toMatchObject({ acquired: false, reason: 'CONTENDED' });

      // Empty, malformed, multi-row, missing property, or non-boolean -> UNCONFIRMED (fail-closed!)
      const invalidPayloads: unknown[] = [
        [],
        [{}],
        null,
        'true',
        [{ acquired: 1 }],
        [{ acquired: 'true' }],
        [{ acquired: null }],
        [{ acquired: true }, { acquired: true }],
      ];
      for (const payload of invalidPayloads) {
        const result = await acquirePayrollPeriodAdvisoryLock(
          { $queryRaw: vi.fn().mockResolvedValue(payload) },
          companyId,
          2026,
          3
        );
        expect(result.acquired).toBe(false);
        if (!result.acquired) {
          expect(result.reason).toBe('UNCONFIRMED');
        }
      }

      // Missing $queryRaw -> UNAVAILABLE
      const unavailable = await acquirePayrollPeriodAdvisoryLock({}, companyId, 2026, 3);
      expect(unavailable).toMatchObject({ acquired: false, reason: 'UNAVAILABLE' });

      // Query error -> QUERY_ERROR
      const queryErr = await acquirePayrollPeriodAdvisoryLock(
        { $queryRaw: vi.fn().mockRejectedValue(new Error('connection reset')) },
        companyId,
        2026,
        3
      );
      expect(queryErr).toMatchObject({ acquired: false, reason: 'QUERY_ERROR' });
    });

    it('rejects manual processPeriod with 409 on lock contention and 503 on unconfirmed lock with zero writes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-02T10:00:00.000Z'));

      const draftPeriod = {
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      };

      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(draftPeriod as any);
      const deleteManySpy = vi.fn();
      const updateSpy = vi.fn();

      // 1. Lock contended -> 409 PAYROLL_PERIOD_PROCESSING_IN_PROGRESS
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([{ acquired: false }]),
          payrollPeriod: { findUnique: vi.fn(), update: updateSpy },
          payslip: { deleteMany: deleteManySpy },
        });
      });

      await expect(PayrollService.processPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 409,
        errorCode: 'PAYROLL_PERIOD_PROCESSING_IN_PROGRESS',
      });

      // 2. Empty advisory lock result -> 503 PAYROLL_ADVISORY_LOCK_FAILED (fail-closed)
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          payrollPeriod: { findUnique: vi.fn(), update: updateSpy },
          payslip: { deleteMany: deleteManySpy },
        });
      });

      await expect(PayrollService.processPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 503,
        errorCode: 'PAYROLL_ADVISORY_LOCK_FAILED',
      });

      expect(deleteManySpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(AuditService.log).not.toHaveBeenCalled();
    });

    it('serializes manual processPeriod and scheduler using the same advisory lock keys and loads active employees strictly inside the locked transaction', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-02T10:00:00.000Z'));

      const draftPeriod = {
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
        createdByUserId: payrollAdmin.id,
        createdByUser: { fullName: payrollAdmin.fullName },
        payslips: [],
        createdAt: new Date('2026-03-01T00:00:00.000Z'),
        updatedAt: new Date('2026-03-01T00:00:00.000Z'),
      };

      const expectedKeys = derivePayrollMonthEndAdvisoryLockKeys(companyId, 2026, 3);
      const outerEmployeeFindManySpy = vi.spyOn(prisma.employee, 'findMany');
      const txOrder: string[] = [];
      let manualLockArgs: unknown[] = [];
      let schedulerLockArgs: unknown[] = [];

      vi.spyOn(prisma.payrollPeriod, 'findUnique')
        .mockResolvedValueOnce(draftPeriod as any)
        .mockResolvedValueOnce({ ...draftPeriod, status: 'PROCESSED' } as any);

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        const txMock = {
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join('?');
            if (sql.includes('pg_try_advisory_xact_lock')) {
              txOrder.push('ADVISORY_LOCK');
              manualLockArgs = values;
              return [{ acquired: true }];
            }
            if (sql.includes('FOR UPDATE')) {
              txOrder.push('FOR_UPDATE');
              return [{ id: periodId }];
            }
            return [];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockImplementation(async () => {
              txOrder.push('RECHECK_PERIOD');
              return draftPeriod;
            }),
            update: vi.fn().mockImplementation(async () => {
              txOrder.push('UPDATE_PERIOD');
              return { ...draftPeriod, status: 'PROCESSED' };
            }),
          },
          company: {
            findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }),
          },
          employee: {
            findMany: vi.fn().mockImplementation(async () => {
              txOrder.push('LOAD_EMPLOYEES_IN_TX');
              return [];
            }),
          },
          payslip: {
            deleteMany: vi.fn().mockImplementation(async () => {
              txOrder.push('DELETE_PAYSLIPS');
              return { count: 0 };
            }),
          },
          companySetting: {
            findUnique: vi.fn().mockResolvedValue(null),
          },
        };
        return cb(txMock);
      });

      await PayrollService.processPeriod(payrollAdmin, periodId);

      // Employee snapshot MUST NOT be loaded outside the locked transaction
      expect(outerEmployeeFindManySpy).not.toHaveBeenCalled();
      expect(manualLockArgs).toEqual(expectedKeys);
      expect(txOrder).toEqual([
        'ADVISORY_LOCK',
        'FOR_UPDATE',
        'RECHECK_PERIOD',
        'LOAD_EMPLOYEES_IN_TX',
        'DELETE_PAYSLIPS',
        'UPDATE_PERIOD',
      ]);

      // Scheduler attempting to process the same (companyId, year, month) while manual holds lock gets LOCK_CONTENDED
      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        return cb({
          $queryRaw: vi.fn().mockImplementation(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
            schedulerLockArgs = values;
            return [{ acquired: false }];
          }),
          payrollPeriod: { findUnique: vi.fn(), update: vi.fn() },
          payslip: { deleteMany: vi.fn() },
        });
      });

      const schedOutcome = await PayrollMonthEndService.processDraftPeriodSafely({
        companyId,
        period: draftPeriod,
        referenceNow: new Date('2026-04-02T10:00:00.000Z'),
      });
      expect(schedulerLockArgs).toEqual(expectedKeys);
      expect(schedOutcome.outcome).toBe('LOCK_CONTENDED');
    });

    it('rejects concurrent manual processPeriod with 409 PAYROLL_PERIOD_ALREADY_PROCESSED when scheduler transitions DRAFT -> PROCESSED before manual acquires lock', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-02T10:00:00.000Z'));

      const draftPeriod = {
        id: periodId,
        companyId,
        year: 2026,
        month: 3,
        name: 'March 2026',
        startDate: new Date('2026-03-01T00:00:00.000Z'),
        endDate: new Date('2026-03-31T00:00:00.000Z'),
        status: 'DRAFT',
      };

      // Outer read by manual request saw DRAFT before scheduler committed PROCESSED
      vi.spyOn(prisma.payrollPeriod, 'findUnique').mockResolvedValue(draftPeriod as any);
      const deleteManySpy = vi.fn();
      const updateSpy = vi.fn();
      const employeeFindSpy = vi.fn();

      vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (cb: any) => {
        return cb({
          $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
            if (strings.join('?').includes('pg_try_advisory_xact_lock')) {
              return [{ acquired: true }];
            }
            return [{ id: periodId }];
          }),
          payrollPeriod: {
            findUnique: vi.fn().mockResolvedValue({
              ...draftPeriod,
              status: 'PROCESSED',
            }),
            update: updateSpy,
          },
          employee: { findMany: employeeFindSpy },
          payslip: { deleteMany: deleteManySpy },
        });
      });

      await expect(PayrollService.processPeriod(payrollAdmin, periodId)).rejects.toMatchObject({
        statusCode: 409,
        errorCode: 'PAYROLL_PERIOD_ALREADY_PROCESSED',
      });

      // Scheduler-committed payslips and audit trail must NEVER be deleted or overwritten
      expect(employeeFindSpy).not.toHaveBeenCalled();
      expect(deleteManySpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(AuditService.log).not.toHaveBeenCalled();
    });
  });
});
