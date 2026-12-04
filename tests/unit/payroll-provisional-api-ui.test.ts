import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/server/app.js';
import { prisma } from '../../src/server/db/client.js';
import { LeaveService } from '../../src/server/services/leave.service.js';
import { PayrollService } from '../../src/server/services/payroll.service.js';
import { AuthService } from '../../src/server/services/auth.service.js';
import { PermissionService } from '../../src/server/services/permission.service.js';
import {
  getUtcCalendarMonthBounds,
  getLocalYearMonthInTimezone,
  resolveCompanyDefaultYearMonth,
  syncCompanyTimezoneYearMonth,
} from '../../src/shared/timezone.js';
import { AuthUser, MonthlyLeaveSummary } from '../../src/shared/types.js';
import {
  getCreatePeriodDefaultMonthYear,
  getPayrollPeriodEligibilityDisplay,
  PayrollPeriodEligibilityBadge,
} from '../../src/client/pages/PayrollPage.js';
import { LeaveMonthlySummaryInspectorPanel } from '../../src/client/pages/LeavePage.js';
import { EssMonthlyWorkingHoursSummaryCard } from '../../src/client/pages/EmployeeSelfServicePage.js';

describe('Phase 2 & 3: Provisional vs Final-Eligible API Metadata, Timezone Defaults & UI Rendering', () => {
  const companyId = '44444444-4444-4444-8444-444444444444';
  const empId = '55555555-5555-4555-8555-555555555555';

  const adminActor: AuthUser = {
    id: 'user-admin-p2',
    userId: 'user-admin-p2',
    companyId,
    email: 'admin@p2.test',
    fullName: 'Admin P2',
    role: 'ADMIN',
    isActive: true,
    tokenVersion: 1,
  };

  const app = createApp();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PermissionService, 'hasPermission').mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ==========================================================================
  // 1. Timezone-Independent Calendar Month Bounds & Local Year/Month Defaults
  // ==========================================================================
  describe('Shared Timezone & UTC Calendar Month Helpers', () => {
    it('computes exact 28, 29, 30, and 31-day bounds independent of local machine timezone', () => {
      expect(getUtcCalendarMonthBounds(2025, 2)).toEqual({
        startDate: '2025-02-01',
        endDate: '2025-02-28',
        lastDay: 28,
      });
      expect(getUtcCalendarMonthBounds(2024, 2)).toEqual({
        startDate: '2024-02-01',
        endDate: '2024-02-29',
        lastDay: 29,
      });
      expect(getUtcCalendarMonthBounds(2026, 4)).toEqual({
        startDate: '2026-04-01',
        endDate: '2026-04-30',
        lastDay: 30,
      });
      expect(getUtcCalendarMonthBounds(2026, 3)).toEqual({
        startDate: '2026-03-01',
        endDate: '2026-03-31',
        lastDay: 31,
      });
    });

    it('resolves different local year/month at month boundary for Asia/Kolkata vs America/New_York', () => {
      const boundaryInstant = new Date('2026-03-31T20:00:00.000Z');
      // 2026-04-01 01:30 IST
      expect(getLocalYearMonthInTimezone('Asia/Kolkata', boundaryInstant)).toEqual({
        year: 2026,
        month: 4,
        dateStr: '2026-04-01',
      });
      // 2026-03-31 16:00 EDT
      expect(getLocalYearMonthInTimezone('America/New_York', boundaryInstant)).toEqual({
        year: 2026,
        month: 3,
        dateStr: '2026-03-31',
      });
    });
  });

  // ==========================================================================
  // 2. LeaveService.getMonthlyLeaveSummary Provisional vs Final-Eligible Metadata
  // ==========================================================================
  describe('LeaveService.getMonthlyLeaveSummary Provisional/Final-Eligible Metadata', () => {
    const setupEmployeeSummaryMocks = () => {
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: empId,
        companyId,
        employeeCode: 'EMP-P2',
        fullName: 'Priya Provisional',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        status: 'ACTIVE',
        shiftId: null,
        shift: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 2,
        salaryRevisions: [
          {
            fixedSalary: '3000.00',
            effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
            effectiveTo: null,
          },
        ],
      } as any);
      vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([]);
    };

    it('marks open current month as PROVISIONAL and completed prior month as FINAL_ELIGIBLE using company timezone', async () => {
      vi.useFakeTimers();
      // 2026-04-01 01:30 IST (March ended in IST, April open in IST)
      vi.setSystemTime(new Date('2026-03-31T20:00:00.000Z'));

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      setupEmployeeSummaryMocks();

      const openApril = await LeaveService.getMonthlyLeaveSummary(adminActor, {
        employeeId: empId,
        year: 2026,
        month: 4,
      });
      expect(openApril.reconciliationStatus).toBe('PROVISIONAL');
      expect(openApril.isProvisional).toBe(true);
      expect(openApril.isMonthEnded).toBe(false);
      expect(openApril.asOfDate).toBe('2026-04-01');
      expect(openApril.companyTimezone).toBe('Asia/Kolkata');
      expect(openApril.eligibleForProcessingFrom).toBe('2026-05-01');

      const completedMarch = await LeaveService.getMonthlyLeaveSummary(adminActor, {
        employeeId: empId,
        year: 2026,
        month: 3,
      });
      expect(completedMarch.reconciliationStatus).toBe('FINAL_ELIGIBLE');
      expect(completedMarch.isProvisional).toBe(false);
      expect(completedMarch.isMonthEnded).toBe(true);
      expect(completedMarch.asOfDate).toBe('2026-04-01');
      expect(completedMarch.companyTimezone).toBe('Asia/Kolkata');
      expect(completedMarch.eligibleForProcessingFrom).toBe('2026-04-01');
    });

    it('defaults omitted year/month in GET /api/leave/summary using company timezone rather than UTC', async () => {
      vi.useFakeTimers();
      // UTC is March 31 20:00, IST is April 1 01:30 -> omitted params must resolve to 2026-04!
      vi.setSystemTime(new Date('2026-03-31T20:00:00.000Z'));

      const token = AuthService.generateSessionToken(adminActor);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(adminActor);
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'Asia/Kolkata' } as any);
      setupEmployeeSummaryMocks();

      const res = await request(app)
        .get(`/api/leave/summary?employeeId=${empId}`)
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body.year).toBe(2026);
      expect(res.body.month).toBe(4);
      expect(res.body.reconciliationStatus).toBe('PROVISIONAL');
      expect(res.body.companyTimezone).toBe('Asia/Kolkata');
    });
  });

  // ==========================================================================
  // 3. PayrollService.listPeriods / getPeriodById Server Eligibility Metadata
  // ==========================================================================
  describe('PayrollService Server-Provided Eligibility Metadata', () => {
    it('attaches PROVISIONAL for open months and FINAL_ELIGIBLE for completed months on listPeriods()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-10T10:00:00.000Z'));

      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: 'UTC' } as any);
      vi.spyOn(prisma.payrollPeriod, 'findMany').mockResolvedValue([
        {
          id: 'pp-apr',
          companyId,
          year: 2026,
          month: 4,
          name: 'April 2026',
          startDate: new Date('2026-04-01T00:00:00.000Z'),
          endDate: new Date('2026-04-30T00:00:00.000Z'),
          status: 'DRAFT',
          processedAt: null,
          postedAt: null,
          createdByUserId: adminActor.id,
          createdByUser: { fullName: adminActor.fullName },
          payslips: [],
          createdAt: new Date('2026-04-01T00:00:00.000Z'),
          updatedAt: new Date('2026-04-01T00:00:00.000Z'),
        },
        {
          id: 'pp-mar',
          companyId,
          year: 2026,
          month: 3,
          name: 'March 2026',
          startDate: new Date('2026-03-01T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
          status: 'DRAFT',
          processedAt: null,
          postedAt: null,
          createdByUserId: adminActor.id,
          createdByUser: { fullName: adminActor.fullName },
          payslips: [],
          createdAt: new Date('2026-03-01T00:00:00.000Z'),
          updatedAt: new Date('2026-03-01T00:00:00.000Z'),
        },
      ] as any);

      const list = await PayrollService.listPeriods(adminActor);
      expect(list).toHaveLength(2);

      const apr = list.find((p) => p.id === 'pp-apr')!;
      expect(apr.isMonthEnded).toBe(false);
      expect(apr.isProvisional).toBe(true);
      expect(apr.reconciliationStatus).toBe('PROVISIONAL');
      expect(apr.eligibleForProcessingFrom).toBe('2026-05-01');

      const mar = list.find((p) => p.id === 'pp-mar')!;
      expect(mar.isMonthEnded).toBe(true);
      expect(mar.isProvisional).toBe(false);
      expect(mar.reconciliationStatus).toBe('FINAL_ELIGIBLE');
      expect(mar.eligibleForProcessingFrom).toBe('2026-04-01');
    });
  });

  // ==========================================================================
  // 4. UI SSR Verification: LeavePage Inspector & ESS Monthly Summary Card
  // ==========================================================================
  describe('UI Component Rendering: Provisional vs Final-Eligible Badges & Banners', () => {
    const buildSummary = (overrides: Partial<MonthlyLeaveSummary>): MonthlyLeaveSummary => ({
      employeeId: empId,
      employeeName: 'Priya Provisional',
      employeeCode: 'EMP-P2',
      year: 2026,
      month: 4,
      totalRequestedDays: 3,
      approvedDays: 3,
      pendingDays: 0,
      rejectedDays: 0,
      approvedCount: 1,
      pendingCount: 0,
      rejectedCount: 0,
      totalAnnualEntitlement: 20,
      annualUsedDays: 3,
      annualRemainingBalance: 17,
      excessLeaveDays: 1,
      monthlyLeaveAllowance: 2,
      monthApprovedDays: 3,
      monthRemainingLeave: 0,
      monthlyExcessLeaveDays: 1,
      monthlySalary: '3000.00',
      dailySalaryRate: '100.00',
      hourlySalaryRate: '12.50',
      excessLeaveDeduction: '100.00',
      totalRequiredMinutes: 9600,
      totalActualWorkedMinutes: 9480,
      deductibleShortHours: 2,
      shortTimeHours: 2,
      shortTimeMinutes: 120,
      extraTimeHours: 1,
      extraTimeMinutes: 60,
      shortHoursDeduction: '25.00',
      totalSalaryDeductions: '125.00',
      configuredDailyWorkingHours: 8,
      shiftSchedule: '09:00–17:00',
      incompleteAttendanceCount: 0,
      warnings: [],
      byType: [],
      ...overrides,
    });

    it('renders PROVISIONAL badge/banner in LeaveMonthlySummaryInspectorPanel and never renders Authoritative label for open month', () => {
      const html = renderToStaticMarkup(
        React.createElement(LeaveMonthlySummaryInspectorPanel, {
          summary: buildSummary({
            reconciliationStatus: 'PROVISIONAL',
            isProvisional: true,
            isMonthEnded: false,
            asOfDate: '2026-04-15',
            companyTimezone: 'Asia/Kolkata',
            eligibleForProcessingFrom: '2026-05-01',
          }),
          baseCurrency: 'USD',
        })
      );

      expect(html).toContain('PROVISIONAL');
      expect(html).toContain('2026-05-01');
      expect(html).not.toContain('Authoritative Leave &amp; Hours Computation');
      expect(html).not.toContain('Authoritative Leave & Hours Computation');
    });

    it('renders FINAL_ELIGIBLE badge/banner in LeaveMonthlySummaryInspectorPanel clarifying it does not indicate approval or posting', () => {
      const html = renderToStaticMarkup(
        React.createElement(LeaveMonthlySummaryInspectorPanel, {
          summary: buildSummary({
            month: 3,
            reconciliationStatus: 'FINAL_ELIGIBLE',
            isProvisional: false,
            isMonthEnded: true,
            asOfDate: '2026-04-02',
            companyTimezone: 'Asia/Kolkata',
            eligibleForProcessingFrom: '2026-04-01',
          }),
          baseCurrency: 'USD',
        })
      );

      expect(html).toContain('FINAL_ELIGIBLE');
      expect(html).toContain('Eligibility does not indicate that payroll has been approved or posted to the General Ledger.');
    });

    it('renders PROVISIONAL and FINAL_ELIGIBLE states accurately in EssMonthlyWorkingHoursSummaryCard', () => {
      const provisionalHtml = renderToStaticMarkup(
        React.createElement(EssMonthlyWorkingHoursSummaryCard, {
          leaveSummary: buildSummary({
            reconciliationStatus: 'PROVISIONAL',
            isProvisional: true,
            isMonthEnded: false,
            asOfDate: '2026-04-15',
            companyTimezone: 'UTC',
            eligibleForProcessingFrom: '2026-05-01',
          }),
          selectedYear: 2026,
          selectedMonth: 4,
          baseCurrency: 'USD',
        })
      );
      expect(provisionalHtml).toContain('PROVISIONAL');
      expect(provisionalHtml).toContain('Provisional Estimate (PROVISIONAL):');
      expect(provisionalHtml).toContain('2026-05-01');

      const finalHtml = renderToStaticMarkup(
        React.createElement(EssMonthlyWorkingHoursSummaryCard, {
          leaveSummary: buildSummary({
            month: 3,
            reconciliationStatus: 'FINAL_ELIGIBLE',
            isProvisional: false,
            isMonthEnded: true,
            asOfDate: '2026-04-02',
            companyTimezone: 'UTC',
            eligibleForProcessingFrom: '2026-04-01',
          }),
          selectedYear: 2026,
          selectedMonth: 3,
          baseCurrency: 'USD',
        })
      );
      expect(finalHtml).toContain('FINAL_ELIGIBLE');
      expect(finalHtml).toContain('Official payslip amounts are finalized only after payroll approval and posting.');
    });

    it('renders timezone-required provisional guidance (never FINAL_ELIGIBLE) in Leave & ESS cards when companyTimezone is null', () => {
      const leaveHtml = renderToStaticMarkup(
        React.createElement(LeaveMonthlySummaryInspectorPanel, {
          summary: buildSummary({
            month: 3,
            reconciliationStatus: 'PROVISIONAL',
            isProvisional: true,
            isMonthEnded: false,
            asOfDate: null,
            companyTimezone: null,
            eligibleForProcessingFrom: '2026-04-01',
          }),
          baseCurrency: 'USD',
        })
      );
      expect(leaveHtml).toContain('PROVISIONAL');
      expect(leaveHtml).toContain('Company timezone is not configured');
      expect(leaveHtml).not.toContain('FINAL_ELIGIBLE');

      const essHtml = renderToStaticMarkup(
        React.createElement(EssMonthlyWorkingHoursSummaryCard, {
          leaveSummary: buildSummary({
            month: 3,
            reconciliationStatus: 'PROVISIONAL',
            isProvisional: true,
            isMonthEnded: false,
            asOfDate: null,
            companyTimezone: null,
            eligibleForProcessingFrom: '2026-04-01',
          }),
          selectedYear: 2026,
          selectedMonth: 3,
          baseCurrency: 'USD',
        })
      );
      expect(essHtml).toContain('PROVISIONAL');
      expect(essHtml).toContain('Company timezone is not configured');
      expect(essHtml).not.toContain('FINAL_ELIGIBLE');
    });
  });

  // ==========================================================================
  // 5. F-2: Fail-Closed Leave Summary Timezone Handling (No Silent UTC Fallback)
  // ==========================================================================
  describe('F-2: Fail-Closed Leave Summary Timezone Handling & Payroll Parity', () => {
    const setupEmployeeSummaryMocks = () => {
      vi.spyOn(prisma.employee, 'findUnique').mockResolvedValue({
        id: empId,
        companyId,
        employeeCode: 'EMP-F2',
        fullName: 'Farah FailClosed',
        dateOfJoining: new Date('2025-01-01T00:00:00.000Z'),
        status: 'ACTIVE',
        shiftId: null,
        shift: null,
        dailyWorkingHours: 8,
        monthlyLeaveAllowance: 2,
        salaryRevisions: [
          {
            fixedSalary: '3000.00',
            effectiveFrom: new Date('2025-01-01T00:00:00.000Z'),
            effectiveTo: null,
          },
        ],
      } as any);
      vi.spyOn((prisma as any).employeeWorkPolicyRevision, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.leaveType, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.leaveRequest, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.attendance, 'findMany').mockResolvedValue([]);
    };

    it.each([
      ['null timezone', async () => ({ timezone: null })],
      ['blank timezone', async () => ({ timezone: '   ' })],
      ['invalid IANA timezone', async () => ({ timezone: 'Mars/Olympus_Mons' })],
      ['company lookup DB failure', async () => { throw new Error('DB timeout'); }],
    ])(
      'fails closed in LeaveService.getMonthlyLeaveSummary for %s (never silently falls back to UTC or marks FINAL_ELIGIBLE)',
      async (_label, resolver) => {
        vi.useFakeTimers();
        // UTC is already 2026-04-01T02:00:00Z, while UTC-negative tenants (e.g. America/New_York) are STILL March 31!
        vi.setSystemTime(new Date('2026-04-01T02:00:00.000Z'));

        vi.spyOn(prisma.company, 'findUnique').mockImplementation(resolver as any);
        setupEmployeeSummaryMocks();

        const summary = await LeaveService.getMonthlyLeaveSummary(adminActor, {
          employeeId: empId,
          year: 2026,
          month: 3,
        });

        expect(summary.reconciliationStatus).toBe('PROVISIONAL');
        expect(summary.isProvisional).toBe(true);
        expect(summary.isMonthEnded).toBe(false);
        expect(summary.asOfDate).toBeNull();
        expect(summary.companyTimezone).toBeNull();
        expect(summary.eligibleForProcessingFrom).toBe('2026-04-01');
      }
    );

    it('keeps UTC-negative America/New_York March summary PROVISIONAL at 2026-04-01T02:00:00Z and matches PayrollService fail-closed metadata when timezone is missing', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-01T02:00:00.000Z'));
      setupEmployeeSummaryMocks();

      // 1. Valid America/New_York -> still 2026-03-31 22:00 EDT -> PROVISIONAL
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: 'America/New_York' } as any);
      const nySummary = await LeaveService.getMonthlyLeaveSummary(adminActor, {
        employeeId: empId,
        year: 2026,
        month: 3,
      });
      expect(nySummary.reconciliationStatus).toBe('PROVISIONAL');
      expect(nySummary.isMonthEnded).toBe(false);
      expect(nySummary.asOfDate).toBe('2026-03-31');
      expect(nySummary.companyTimezone).toBe('America/New_York');

      // 2. Missing timezone -> LeaveService and PayrollService produce identical fail-closed metadata
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValue({ timezone: null } as any);
      vi.spyOn(prisma.payrollPeriod, 'findMany').mockResolvedValue([
        {
          id: 'pp-mar-missing-tz',
          companyId,
          year: 2026,
          month: 3,
          name: 'March 2026',
          startDate: new Date('2026-03-01T00:00:00.000Z'),
          endDate: new Date('2026-03-31T00:00:00.000Z'),
          status: 'DRAFT',
          processedAt: null,
          postedAt: null,
          createdByUserId: adminActor.id,
          createdByUser: { fullName: adminActor.fullName },
          payslips: [],
          createdAt: new Date('2026-03-01T00:00:00.000Z'),
          updatedAt: new Date('2026-03-01T00:00:00.000Z'),
        },
      ] as any);

      const leaveMissingTz = await LeaveService.getMonthlyLeaveSummary(adminActor, {
        employeeId: empId,
        year: 2026,
        month: 3,
      });
      const [payrollMissingTz] = await PayrollService.listPeriods(adminActor);

      expect({
        reconciliationStatus: leaveMissingTz.reconciliationStatus,
        isProvisional: leaveMissingTz.isProvisional,
        isMonthEnded: leaveMissingTz.isMonthEnded,
        asOfDate: leaveMissingTz.asOfDate,
        companyTimezone: leaveMissingTz.companyTimezone,
      }).toEqual({
        reconciliationStatus: payrollMissingTz.reconciliationStatus,
        isProvisional: payrollMissingTz.isProvisional,
        isMonthEnded: payrollMissingTz.isMonthEnded,
        asOfDate: payrollMissingTz.asOfDate,
        companyTimezone: payrollMissingTz.companyTimezone,
      });
      expect(leaveMissingTz.companyTimezone).toBeNull();
      expect(leaveMissingTz.asOfDate).toBeNull();
      expect(leaveMissingTz.reconciliationStatus).toBe('PROVISIONAL');
    });

    it('fails closed in GET /api/leave/summary when year or month is omitted and company timezone is missing, invalid, or unavailable', async () => {
      const token = AuthService.generateSessionToken(adminActor);
      vi.spyOn(AuthService, 'validateSessionUser').mockResolvedValue(adminActor);

      // Missing timezone -> 400 COMPANY_TIMEZONE_MISSING
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: '' } as any);
      const resMissing = await request(app)
        .get(`/api/leave/summary?employeeId=${empId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(resMissing.status).toBe(400);
      expect(resMissing.body.error.code).toBe('COMPANY_TIMEZONE_MISSING');

      // Invalid timezone -> 400 COMPANY_TIMEZONE_INVALID
      vi.spyOn(prisma.company, 'findUnique').mockResolvedValueOnce({ timezone: 'Invalid/Zone' } as any);
      const resInvalid = await request(app)
        .get(`/api/leave/summary?employeeId=${empId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(resInvalid.status).toBe(400);
      expect(resInvalid.body.error.code).toBe('COMPANY_TIMEZONE_INVALID');

      // DB lookup failure -> 503 COMPANY_TIMEZONE_LOOKUP_FAILED
      vi.spyOn(prisma.company, 'findUnique').mockRejectedValueOnce(new Error('ECONNRESET'));
      const resErr = await request(app)
        .get(`/api/leave/summary?employeeId=${empId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(resErr.status).toBe(503);
      expect(resErr.body.error.code).toBe('COMPANY_TIMEZONE_LOOKUP_FAILED');
    });
  });

  // ==========================================================================
  // 6. F-5: UI Company-Local Defaults, Async Profile Sync & Badge Distinction
  // ==========================================================================
  describe('F-5: UI Company-Local Defaults, Async Timezone Sync & Missing-Timezone Badges', () => {
    it('computes create-period defaults from company timezone (and deterministic UTC when missing/invalid, never browser local)', () => {
      const boundaryInstant = new Date('2026-03-31T20:00:00.000Z');

      // Asia/Kolkata is already 2026-04-01 -> defaults to April 2026
      expect(getCreatePeriodDefaultMonthYear('Asia/Kolkata', boundaryInstant)).toMatchObject({
        year: 2026,
        month: 4,
        hasValidCompanyTimezone: true,
      });

      // America/New_York is still 2026-03-31 -> defaults to March 2026
      expect(getCreatePeriodDefaultMonthYear('America/New_York', boundaryInstant)).toMatchObject({
        year: 2026,
        month: 3,
        hasValidCompanyTimezone: true,
      });

      // Missing or invalid timezone -> deterministic UTC (2026-03), never browser local
      expect(resolveCompanyDefaultYearMonth(null, boundaryInstant)).toMatchObject({
        year: 2026,
        month: 3,
        hasValidCompanyTimezone: false,
      });
      expect(getCreatePeriodDefaultMonthYear('Invalid/Timezone', boundaryInstant)).toMatchObject({
        year: 2026,
        month: 3,
        hasValidCompanyTimezone: false,
      });
    });

    it('syncs async companyProfile timezone load and refresh without clobbering manual user selection', () => {
      const boundaryInstant = new Date('2026-03-31T20:00:00.000Z');

      // 1. Async companyProfile arrives after mount -> updates default to Asia/Kolkata (2026-04)
      const afterLoad = syncCompanyTimezoneYearMonth({
        companyTimezone: 'Asia/Kolkata',
        lastSyncedTimezone: null,
        userManuallySelected: false,
        referenceDate: boundaryInstant,
      });
      expect(afterLoad).toMatchObject({
        shouldUpdate: true,
        nextSyncedTimezone: 'Asia/Kolkata',
        nextYear: 2026,
        nextMonth: 4,
      });

      // 2. Re-render with same timezone -> no-op
      const sameTz = syncCompanyTimezoneYearMonth({
        companyTimezone: 'Asia/Kolkata',
        lastSyncedTimezone: 'Asia/Kolkata',
        userManuallySelected: false,
        referenceDate: boundaryInstant,
      });
      expect(sameTz.shouldUpdate).toBe(false);

      // 3. Company timezone changes to America/New_York while user has NOT manually selected -> syncs to 2026-03
      const refreshedTz = syncCompanyTimezoneYearMonth({
        companyTimezone: 'America/New_York',
        lastSyncedTimezone: 'Asia/Kolkata',
        userManuallySelected: false,
        referenceDate: boundaryInstant,
      });
      expect(refreshedTz).toMatchObject({
        shouldUpdate: true,
        nextSyncedTimezone: 'America/New_York',
        nextYear: 2026,
        nextMonth: 3,
      });

      // 4. User manually selected a different month/year -> async profile load/refresh MUST preserve user choice
      const manualPreserved = syncCompanyTimezoneYearMonth({
        companyTimezone: 'Asia/Kolkata',
        lastSyncedTimezone: null,
        userManuallySelected: true,
        referenceDate: boundaryInstant,
      });
      expect(manualPreserved.shouldUpdate).toBe(false);
    });

    it('distinguishes PROVISIONAL · Timezone Required from PROVISIONAL · Month Open in PayrollPage list & detail badges', () => {
      const missingTzDisplay = getPayrollPeriodEligibilityDisplay({
        status: 'DRAFT',
        isMonthEnded: false,
        reconciliationStatus: 'PROVISIONAL',
        companyTimezone: null,
      });
      expect(missingTzDisplay.isBlocked).toBe(true);
      expect(missingTzDisplay.isMissingTimezone).toBe(true);
      expect(missingTzDisplay.listBadgeTone).toBe('rose');
      expect(missingTzDisplay.listBadgeLabel).toBe('PROVISIONAL · Timezone Required');

      const missingTzHtml = renderToStaticMarkup(
        React.createElement(PayrollPeriodEligibilityBadge, {
          period: {
            status: 'DRAFT',
            isMonthEnded: false,
            reconciliationStatus: 'PROVISIONAL',
            companyTimezone: null,
          },
        })
      );
      expect(missingTzHtml).toContain('PROVISIONAL · Timezone Required');
      expect(missingTzHtml).not.toContain('PROVISIONAL · Month Open');

      const openMonthHtml = renderToStaticMarkup(
        React.createElement(PayrollPeriodEligibilityBadge, {
          period: {
            status: 'DRAFT',
            isMonthEnded: false,
            reconciliationStatus: 'PROVISIONAL',
            companyTimezone: 'Asia/Kolkata',
            eligibleForProcessingFrom: '2026-05-01',
          },
        })
      );
      expect(openMonthHtml).toContain('PROVISIONAL · Month Open');
      expect(openMonthHtml).not.toContain('Timezone Required');

      const finalHtml = renderToStaticMarkup(
        React.createElement(PayrollPeriodEligibilityBadge, {
          period: {
            status: 'DRAFT',
            isMonthEnded: true,
            reconciliationStatus: 'FINAL_ELIGIBLE',
            companyTimezone: 'Asia/Kolkata',
            eligibleForProcessingFrom: '2026-04-01',
          },
        })
      );
      expect(finalHtml).toContain('FINAL_ELIGIBLE');
    });
  });
});
